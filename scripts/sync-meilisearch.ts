import { Pool } from "pg";

import { buildSearchName, sourceRankFor } from "./search/document";

const readOption = (name: string, fallback: string) => {
  const index = Bun.argv.indexOf(name);
  return index === -1 ? fallback : Bun.argv[index + 1] ?? fallback;
};

const args = {
  batchSize: Number(readOption("--batch-size", "10000")),
  includeQuarantined: Bun.argv.includes("--include-quarantined"),
  recreate: Bun.argv.includes("--recreate"),
  dryRun: Bun.argv.includes("--dry-run"),
};

interface ItemRow {
  id: string;
  barcode: string;
  name: string;
  brand: string | null;
  iconKey: string;
  source: string;
  servingLabel: string;
  caloriesPerServing: number;
  proteinPerServing: number;
  carbsPerServing: number;
  fatPerServing: number;
}

interface ItemDocument extends ItemRow {
  /** Flattened name so inverted USDA descriptions match natural queries. */
  searchName: string;
  /** Tiebreaker so authoritative sources win when relevance is comparable. */
  sourceRank: number;
}

const main = async () => {
  const host = Bun.env.MEILISEARCH_HOST?.replace(/\/+$/, "");
  const apiKey = Bun.env.MEILISEARCH_API_KEY;
  const index = Bun.env.MEILISEARCH_INDEX;
  const databaseUrl = Bun.env.DATABASE_URL;

  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  if (!host || !index) throw new Error("MEILISEARCH_HOST and MEILISEARCH_INDEX are required");
  if (!apiKey) {
    throw new Error(
      "MEILISEARCH_API_KEY is required (it is empty in .env). A key with write " +
        "scope on the index is needed; search-only keys cannot reindex.",
    );
  }

  const headers = {
    authorization: `Bearer ${apiKey}`,
    "content-type": "application/json",
  };

  const request = async (path: string, init?: RequestInit) => {
    const response = await fetch(`${host}${path}`, { ...init, headers });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`${init?.method ?? "GET"} ${path} -> ${response.status}: ${body}`);
    }
    return body ? JSON.parse(body) : undefined;
  };

  const pool = new Pool({ connectionString: databaseUrl, max: 5 });

  try {
    const where = args.includeQuarantined ? "" : "where quarantined = false";
    const { rows: countRows } = await pool.query(
      `select count(*)::bigint as n from items ${where}`,
    );
    const total = Number(countRows[0].n);
    console.log(`Syncing ${total} items (quarantined ${args.includeQuarantined ? "included" : "excluded"})`);

    if (args.dryRun) {
      console.log("Dry run — nothing sent to Meilisearch.");
      return;
    }

    if (args.recreate) {
      // Stale documents survive an upsert-only sync; deleting first is the only
      // way to drop items that no longer exist in Postgres.
      console.log("Clearing existing documents…");
      await request(`/indexes/${encodeURIComponent(index)}/documents`, {
        method: "DELETE",
      });
    }

    await request(`/indexes/${encodeURIComponent(index)}/settings/searchable-attributes`, {
      method: "PUT",
      body: JSON.stringify(["searchName", "name", "brand", "barcode"]),
    });
    await request(`/indexes/${encodeURIComponent(index)}/settings/filterable-attributes`, {
      method: "PUT",
      body: JSON.stringify(["brand", "source", "iconKey", "sourceRank"]),
    });
    await request(`/indexes/${encodeURIComponent(index)}/settings/sortable-attributes`, {
      method: "PUT",
      body: JSON.stringify(["sourceRank"]),
    });
    // sourceRank sits between wordPosition and exactness: late enough that a
    // genuinely better text match still wins (so "nutella" and "coca cola"
    // return products), early enough to break the tie that otherwise buries
    // 7965 lab-analyzed foods under a million product labels. Placing it before
    // attributeRank was tried and over-corrected, surfacing banana peppers for
    // "banana".
    await request(`/indexes/${encodeURIComponent(index)}/settings/ranking-rules`, {
      method: "PUT",
      body: JSON.stringify([
        "words",
        "typo",
        "proximity",
        "attributeRank",
        "sort",
        "wordPosition",
        "sourceRank:desc",
        "exactness",
      ]),
    });

    let sent = 0;
    let lastId = "00000000-0000-0000-0000-000000000000";

    for (;;) {
      const { rows } = await pool.query<ItemRow>(
        `select id, barcode, name, brand, icon_key as "iconKey", source,
                serving_label as "servingLabel",
                calories_per_serving::float as "caloriesPerServing",
                protein_per_serving::float as "proteinPerServing",
                carbs_per_serving::float as "carbsPerServing",
                fat_per_serving::float as "fatPerServing"
         from items
         ${where ? `${where} and` : "where"} id > $1
         order by id limit $2`,
        [lastId, args.batchSize],
      );

      if (rows.length === 0) break;

      const documents: ItemDocument[] = rows.map((row) => ({
        ...row,
        searchName: buildSearchName(row.name, row.source),
        sourceRank: sourceRankFor(row.source),
      }));

      await request(
        `/indexes/${encodeURIComponent(index)}/documents?primaryKey=id`,
        { method: "POST", body: JSON.stringify(documents) },
      );

      sent += rows.length;
      lastId = rows[rows.length - 1].id;
      console.log(`  queued ${sent}/${total}`);
    }

    console.log(`\nQueued ${sent} documents. Meilisearch indexes asynchronously; ` +
      `check /tasks on the instance for completion.`);
  } finally {
    await pool.end();
  }
};

await main();
