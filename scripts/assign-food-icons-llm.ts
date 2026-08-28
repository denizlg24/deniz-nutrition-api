import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Pool } from "pg";

import { defaultFoodIconKey } from "../src/db/schema";
import { buildIconCatalog, renderCatalog } from "./food-icons/catalog";

const readOption = (name: string, fallback: string) => {
  const index = Bun.argv.indexOf(name);
  return index === -1 ? fallback : Bun.argv[index + 1] ?? fallback;
};

const args = {
  rules: readOption("--rules", "config/food-icons/rules.json"),
  source: readOption("--source", "usda_foundation,usda_sr_legacy"),
  batchSize: Number(readOption("--batch-size", "80")),
  limit: Number(readOption("--limit", "0")),
  model: readOption("--model", "gpt-5.6-luna"),
  concurrency: Number(readOption("--concurrency", "3")),
  dryRun: Bun.argv.includes("--dry-run"),
};

interface Candidate {
  id: string;
  name: string;
  brand: string | null;
}

const buildPrompt = (catalog: string, batch: Candidate[]) =>
  `You are assigning food icons. Below is the icon catalog: each line is an icon key followed by the foods it depicts.

<catalog>
${catalog}
</catalog>

Assign the best icon key to each food. Rules:
- The key MUST be copied exactly from the catalog above.
- Match the food's dominant visual identity, not its nutrition. "Beef, ground, raw" is beef, not "meat dish".
- Preparation words (raw, cooked, boiled, drained, canned) do not change the icon.
- If nothing in the catalog is a reasonable depiction, use "${defaultFoodIconKey}".

<foods>
${batch.map((item, index) => `${index}. ${item.name}${item.brand ? ` [${item.brand}]` : ""}`).join("\n")}
</foods>

Reply with ONLY a JSON array, no prose and no code fences, in this exact shape:
[{"i":0,"key":"baked-goods-002"}, ...]
There must be exactly ${batch.length} entries, one per food, in order.`;

/**
 * Codex prints an agent transcript, so the reply is recovered by taking the
 * last JSON array in stdout rather than assuming the whole stream is JSON.
 */
const extractJsonArray = (output: string) => {
  const end = output.lastIndexOf("]");
  if (end === -1) return undefined;

  let depth = 0;
  for (let index = end; index >= 0; index -= 1) {
    const char = output[index];
    if (char === "]") depth += 1;
    else if (char === "[") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(output.slice(index, end + 1)) as unknown;
        } catch {
          return undefined;
        }
      }
    }
  }

  return undefined;
};

const classifyBatch = async (
  catalog: string,
  batch: Candidate[],
  validKeys: Set<string>,
): Promise<Map<string, string>> => {
  const dir = join(tmpdir(), `icon-llm-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  const promptPath = join(dir, "prompt.txt");
  await writeFile(promptPath, buildPrompt(catalog, batch));

  try {
    const proc = Bun.spawn(
      [
        "codex",
        "exec",
        "-m",
        args.model,
        "-s",
        "read-only",
        "--skip-git-repo-check",
        "-",
      ],
      {
        stdin: Bun.file(promptPath),
        stdout: "pipe",
        stderr: "pipe",
        cwd: dir,
      },
    );

    const output = await new Response(proc.stdout).text();
    await proc.exited;

    const parsed = extractJsonArray(output);
    const result = new Map<string, string>();

    if (!Array.isArray(parsed)) return result;

    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const { i, key } = entry as { i?: unknown; key?: unknown };
      if (typeof i !== "number" || typeof key !== "string") continue;
      const candidate = batch[i];
      // Reject anything the model invented; the rule-based assignment stands.
      if (!candidate || !validKeys.has(key)) continue;
      result.set(candidate.id, key);
    }

    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const main = async () => {
  const databaseUrl = Bun.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");

  const catalog = renderCatalog(await buildIconCatalog(args.rules));
  const pool = new Pool({ connectionString: databaseUrl, max: 5 });

  try {
    const { rows: iconRows } = await pool.query<{ key: string }>(
      "select key from food_icons",
    );
    const validKeys = new Set(iconRows.map((row) => row.key));

    const sources = args.source.split(",").map((s) => s.trim()).filter(Boolean);
    const { rows: candidates } = await pool.query<Candidate>(
      `select id, name, brand from items
       where icon_key = $1 and source = any($2::text[])
       order by id ${args.limit > 0 ? `limit ${args.limit}` : ""}`,
      [defaultFoodIconKey, sources],
    );

    console.log(
      `Candidates on the default icon: ${candidates.length} (sources: ${sources.join(", ")})`,
    );
    if (candidates.length === 0) return;

    const batches: Candidate[][] = [];
    for (let i = 0; i < candidates.length; i += args.batchSize) {
      batches.push(candidates.slice(i, i + args.batchSize));
    }
    console.log(`Batches: ${batches.length} of up to ${args.batchSize}, model=${args.model}`);

    const assignments = new Map<string, string>();
    let done = 0;

    // Bounded parallelism: each codex run is a separate agent process.
    const workers = Array.from({ length: Math.max(1, args.concurrency) }, async () => {
      for (;;) {
        const batch = batches.shift();
        if (!batch) return;
        try {
          const result = await classifyBatch(catalog, batch, validKeys);
          for (const [id, key] of result) assignments.set(id, key);
          done += 1;
          console.log(`  batch ${done}: ${result.size}/${batch.length} assigned`);
        } catch (error) {
          done += 1;
          console.warn(`  batch ${done} failed: ${error instanceof Error ? error.message : error}`);
        }
      }
    });
    await Promise.all(workers);

    console.log(`\nAssigned ${assignments.size}/${candidates.length}`);

    const counts = new Map<string, number>();
    for (const key of assignments.values()) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    console.log("Top icons chosen:");
    for (const [key, count] of [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
      console.log(`  ${key.padEnd(24)} ${count}`);
    }

    if (args.dryRun) {
      console.log("\nDry run — no changes written.");
      const sample = [...assignments.entries()].slice(0, 15);
      for (const [id, key] of sample) {
        const item = candidates.find((c) => c.id === id);
        console.log(`  ${key.padEnd(24)} ${item?.name.slice(0, 60)}`);
      }
      return;
    }

    const ids = [...assignments.keys()];
    const keys = ids.map((id) => assignments.get(id)!);
    const result = await pool.query(
      `update items set icon_key = u.icon_key, updated_at = now()
       from unnest($1::uuid[], $2::text[]) as u(id, icon_key)
       where items.id = u.id and items.icon_key is distinct from u.icon_key`,
      [ids, keys],
    );
    console.log(`Updated ${result.rowCount} items`);
  } finally {
    await pool.end();
  }
};

await main();
