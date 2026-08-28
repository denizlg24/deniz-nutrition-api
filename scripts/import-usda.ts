import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { Pool } from "pg";

import {
  micronutrientKeys,
  nutrientKeys,
  countMeasured,
  type NutrientKey,
  type NutrientValues,
} from "../src/db/nutrients";
import {
  shouldQuarantine,
  validateNutrition,
  type QualityFlag,
} from "../src/db/validation";
import {
  items,
  nutritionData,
  type ItemSource,
  type NewItem,
  type NewNutritionData,
  type NutrientProvenance,
} from "../src/db/schema";
import { readFoundation, readSrLegacy, type ParsedFood } from "./usda/read-usda";

const FOUNDATION_FILE =
  "data/FoodData_Central_foundation_food_json_2026-04-30.json";
const SR_LEGACY_FILE = "data/FoodData_Central_sr_legacy_food_json_2018-04.json";

/** USDA publishes Foundation and SR Legacy nutrient amounts per 100 g. */
const BASIS_QUANTITY = 100;
const BASIS_UNIT = "g";
const BASIS_LABEL = "100 g";

const BATCH_SIZE = 500;

interface MergedFood {
  ndbNumber: string;
  name: string;
  source: ItemSource;
  sourceId: string;
  values: NutrientValues;
  provenance: NutrientProvenance;
  flags: QualityFlag[];
  quarantined: boolean;
}

const parseArgs = () => {
  const args = Bun.argv.slice(2);
  return {
    dryRun: args.includes("--dry-run"),
    limit: (() => {
      const index = args.indexOf("--limit");
      if (index < 0) return undefined;
      const parsed = Number(args[index + 1]);
      return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
    })(),
  };
};

/**
 * Foundation is lab-analyzed and newer, so it wins per nutrient. SR Legacy
 * fills anything Foundation did not measure. Merging per nutrient rather than
 * per row is what keeps a sparse Foundation entry from discarding SR Legacy's
 * complete micronutrient panel for the same food.
 */
const mergeFood = (
  foundation: ParsedFood | undefined,
  legacy: ParsedFood | undefined,
): MergedFood | undefined => {
  const primary = foundation ?? legacy;
  if (!primary) return undefined;

  const values: NutrientValues = {};
  const provenance: NutrientProvenance = {};

  for (const key of nutrientKeys) {
    const fromFoundation = foundation?.values[key];
    if (fromFoundation !== undefined && fromFoundation !== null) {
      values[key] = fromFoundation;
      provenance[key] = "usda_foundation";
      continue;
    }

    const fromLegacy = legacy?.values[key];
    if (fromLegacy !== undefined && fromLegacy !== null) {
      values[key] = fromLegacy;
      provenance[key] = "usda_sr_legacy";
    }
  }

  const name = primary.description;
  const flags = validateNutrition({
    ...values,
    basisQuantity: BASIS_QUANTITY,
    name,
  });

  return {
    ndbNumber: primary.ndbNumber,
    name,
    source: foundation ? "usda_foundation" : "usda_sr_legacy",
    sourceId: String(primary.fdcId),
    values,
    provenance,
    flags,
    quarantined: shouldQuarantine(flags),
  };
};

const toRows = (food: MergedFood) => {
  const item: NewItem = {
    barcode: `usda:${food.ndbNumber}`,
    name: food.name,
    brand: null,
    source: food.source,
    sourceId: food.sourceId,
    ndbNumber: food.ndbNumber,
    qualityFlags: food.flags,
    quarantined: food.quarantined,
    servingLabel: BASIS_LABEL,
    // Denormalized display projection for search results. nutrition_data is the
    // source of truth and keeps null for anything the source did not measure.
    caloriesPerServing: food.values.calories ?? 0,
    proteinPerServing: food.values.protein ?? 0,
    carbsPerServing: food.values.carbs ?? 0,
    fatPerServing: food.values.fat ?? 0,
  };

  const nutrition: Omit<NewNutritionData, "itemId"> = {
    servingLabel: BASIS_LABEL,
    servingQnty: BASIS_QUANTITY,
    servingUnit: BASIS_UNIT,
    provenance: food.provenance,
    ...Object.fromEntries(
      nutrientKeys.map((key) => [key, food.values[key] ?? null]),
    ),
  } as Omit<NewNutritionData, "itemId">;

  return { item, nutrition };
};

const main = async () => {
  const args = parseArgs();
  const databaseUrl = Bun.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");

  const stats = { unitMismatches: 0 };

  console.log("Reading Foundation…");
  const foundation = await readFoundation(FOUNDATION_FILE, stats);
  const foundationByNdb = new Map(foundation.map((f) => [f.ndbNumber, f]));
  console.log(`  ${foundation.length} foods`);

  console.log("Reading SR Legacy…");
  const legacyByNdb = new Map<string, ParsedFood>();
  for await (const food of readSrLegacy(SR_LEGACY_FILE, stats)) {
    legacyByNdb.set(food.ndbNumber, food);
  }
  console.log(`  ${legacyByNdb.size} foods`);

  const allNdb = new Set([...foundationByNdb.keys(), ...legacyByNdb.keys()]);
  const merged: MergedFood[] = [];
  let overlaps = 0;

  for (const ndb of allNdb) {
    const f = foundationByNdb.get(ndb);
    const l = legacyByNdb.get(ndb);
    if (f && l) overlaps += 1;
    const food = mergeFood(f, l);
    if (food) merged.push(food);
  }

  merged.sort((a, b) => a.ndbNumber.localeCompare(b.ndbNumber));
  const selected = args.limit ? merged.slice(0, args.limit) : merged;

  const flagCounts = new Map<QualityFlag, number>();
  for (const food of merged) {
    for (const flag of food.flags) {
      flagCounts.set(flag, (flagCounts.get(flag) ?? 0) + 1);
    }
  }

  const microCounts = merged.map((food) =>
    countMeasured(food.values, micronutrientKeys),
  );
  const filledFromLegacy = merged.reduce(
    (total, food) =>
      total +
      Object.values(food.provenance).filter((s) => s === "usda_sr_legacy")
        .length,
    0,
  );

  console.log("\n=== Merge summary ===");
  console.log(`  unique foods (by ndbNumber): ${merged.length}`);
  console.log(`  ndbNumber overlaps merged:   ${overlaps}`);
  console.log(`  nutrient values from legacy: ${filledFromLegacy}`);
  console.log(`  unit mismatches skipped:     ${stats.unitMismatches}`);
  console.log(
    `  mean micronutrients/food:    ${(
      microCounts.reduce((a, b) => a + b, 0) / (microCounts.length || 1)
    ).toFixed(1)} of ${micronutrientKeys.length}`,
  );
  console.log(`  quarantined:                 ${merged.filter((f) => f.quarantined).length}`);
  console.log("  quality flags:");
  for (const [flag, count] of [...flagCounts.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`    ${flag.padEnd(26)} ${count}`);
  }

  if (args.dryRun) {
    console.log("\nDry run — sample rows:");
    for (const food of selected.slice(0, 5)) {
      const micros = countMeasured(food.values, micronutrientKeys);
      console.log(
        `  ${food.ndbNumber.padEnd(6)} ${food.name.slice(0, 58).padEnd(58)} ` +
          `kcal=${String(food.values.calories ?? "null").padStart(6)} micros=${micros}/22 ` +
          `${food.flags.length ? `flags=${food.flags.join(",")}` : ""}`,
      );
    }
    console.log("\nNo database changes were made.");
    return;
  }

  const pool = new Pool({ connectionString: databaseUrl, max: 5 });
  const database = drizzle(pool);

  try {
    const deleted = await database.execute(
      sql`delete from ${items} where ${items.barcode} like 'usda:%' or ${items.source} in ('usda_foundation', 'usda_sr_legacy')`,
    );
    console.log(`\nDeleted previous USDA rows: ${deleted.rowCount ?? 0}`);

    let inserted = 0;
    for (let offset = 0; offset < selected.length; offset += BATCH_SIZE) {
      const batch = selected.slice(offset, offset + BATCH_SIZE);

      await database.transaction(async (tx) => {
        for (const food of batch) {
          const { item, nutrition } = toRows(food);
          const [row] = await tx
            .insert(items)
            .values(item)
            .onConflictDoUpdate({ target: items.barcode, set: { ...item, updatedAt: new Date() } })
            .returning({ id: items.id });

          if (!row) throw new Error(`failed to upsert ${item.barcode}`);

          await tx
            .insert(nutritionData)
            .values({ ...nutrition, itemId: row.id })
            .onConflictDoUpdate({
              target: nutritionData.itemId,
              set: { ...nutrition, updatedAt: new Date() },
            });

          inserted += 1;
        }
      });

      console.log(`  inserted ${inserted}/${selected.length}`);
    }

    console.log(`\nImport complete: ${inserted} foods`);
  } finally {
    await pool.end();
  }
};

await main();
