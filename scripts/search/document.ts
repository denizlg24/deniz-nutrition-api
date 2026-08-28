import type { ItemSource } from "../../src/db/schema";

/**
 * USDA descriptions are comma-inverted ("Chicken, broiler or fryers, breast,
 * skinless, boneless, meat only, raw"), which scores badly against a natural
 * query like "chicken breast": the words are present but far apart, and a
 * branded product literally named "Chicken Breast" wins on proximity and
 * exactness. Dropping the commas puts the descriptive terms in one flat phrase
 * and pulls the head noun and its qualifier closer together.
 */
export const buildSearchName = (name: string, source: string) => {
  if (source !== "usda_foundation" && source !== "usda_sr_legacy") return name;

  const segments = name
    .split(",")
    .map((segment) => segment.trim())
    .filter(Boolean);

  if (segments.length < 2) return name;

  const [head, ...rest] = segments;
  // Parenthetical asides ("(Includes foods for USDA's Food Distribution
  // Program)") are noise for matching.
  const cleaned = rest
    .map((segment) => segment.replace(/\([^)]*\)/g, "").trim())
    .filter(Boolean);

  const flattened = [head, ...cleaned].join(" ");
  const alias = cleaned.length > 0 ? `${cleaned[0]} ${head}` : undefined;

  // Both word orders live in one attribute so either phrasing matches at the
  // same attribute rank. A separate lower-ranked field loses to a branded
  // product that happens to match in `name`.
  return alias ? `${flattened} ${alias}` : flattened;
};

/**
 * The un-inverted short form of a USDA description: "Rice, white, long grain"
 * searches as "white rice". buildSearchName keeps the original order, which
 * only helps when the head noun already precedes its qualifier ("Chicken,
 * breast" -> "chicken breast"). This supplies the opposite order so a natural
 * query matches whichever way round the description was written.
 */
export const buildSearchAlias = (name: string, source: string) => {
  if (source !== "usda_foundation" && source !== "usda_sr_legacy") return undefined;

  const segments = name
    .split(",")
    .map((segment) => segment.replace(/\([^)]*\)/g, "").trim())
    .filter(Boolean);

  if (segments.length < 2) return undefined;

  return `${segments[1]} ${segments[0]}`;
};

/**
 * Preference between sources when text relevance is otherwise comparable.
 * Lab-analyzed USDA data outranks crowd-sourced product entries.
 */
export const sourceRankFor = (source: string) => {
  switch (source) {
    case "usda_foundation":
      return 4;
    case "usda_sr_legacy":
      return 3;
    case "user":
      return 2;
    case "openfoodfacts":
      return 1;
    default:
      return 0;
  }
};
