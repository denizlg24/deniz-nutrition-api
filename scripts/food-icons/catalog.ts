import { readFile } from "node:fs/promises";

import type { FoodIconRules } from "../../src/modules/food-icons/classifier";

export interface IconCatalogEntry {
  key: string;
  terms: string[];
}

/**
 * The icon assets carry no captions, only sprite-sheet coordinates. The curated
 * regex rules are the only description of what each icon depicts, so the LLM
 * catalog is derived from them: every rule pattern is stripped back to the
 * plain words a human wrote it for.
 */
const patternToTerms = (pattern: string) =>
  pattern
    .replace(/\(\?:/g, "(")
    .replace(/\\b/g, "")
    .replace(/[\\^$*+?()[\]{}|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export const buildIconCatalog = async (
  rulesPath: string,
): Promise<IconCatalogEntry[]> => {
  const config = JSON.parse(await readFile(rulesPath, "utf8")) as FoodIconRules;
  const byKey = new Map<string, Set<string>>();

  for (const rule of config.rules) {
    const terms = byKey.get(rule.iconKey) ?? new Set<string>();
    for (const pattern of rule.patterns) {
      const term = patternToTerms(pattern);
      if (term) terms.add(term);
    }
    byKey.set(rule.iconKey, terms);
  }

  return [...byKey.entries()]
    .map(([key, terms]) => ({ key, terms: [...terms].slice(0, 8) }))
    .sort((a, b) => a.key.localeCompare(b.key));
};

export const renderCatalog = (entries: IconCatalogEntry[]) =>
  entries.map((entry) => `${entry.key} = ${entry.terms.join(", ")}`).join("\n");
