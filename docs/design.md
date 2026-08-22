# deniz-nutrition-api

## Goal

This system serves clients with nutrition data. Users can request nutrition data by text search or barcode lookup and contribute manually entered data.

---

## Technology

| Layer | Choice |
|---|---|
| **Package Manager** | [Bun](https://bun.sh/) |
| **Framework** | [Elysia.js](https://elysiajs.com/) |
| **Database** | PostgreSQL |
| **Search** | Meilisearch |

---

## Data Models

### `item`

The lightweight, searchable representation of a food product.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID / serial | Primary key |
| `barcode` | text | Primary key |
| `name` | text | Product name |
| `brand` | text | Optional |
| `icon_key` | text | Foreign key → `food_icons.key`; defaults to `other-001` |
| `serving_label` | text | Human-readable serving description (e.g. "1 cup") |
| `calories_per_serving` | numeric | |
| `protein_per_serving` | numeric | |
| `carbs_per_serving` | numeric | |
| `fat_per_serving` | numeric | |

---

### `food_icons`

Stores each reusable image once. Item rows reference the asset by key rather than duplicating base64 data.

| Column | Type | Notes |
|---|---|---|
| `key` | text | Primary key, e.g. `other-001` |
| `food_group` | text | Source tab/group |
| `media_type` | text | Defaults to `image/png` |
| `image_base64` | text | Raw base64 without the data-URL prefix |

---

### `nutrition_data`

The full, detailed nutrition breakdown linked to an item.

#### General

| Column | Notes |
|---|---|
| `item_id` | Foreign key → `item.id` |
| `serving_label` | Human-readable label |
| `serving_qnty` | Numeric quantity |
| `serving_unit` | e.g. `g`, `ml`, `oz` |
| `calories` | |
| `water` | |
| `alcohol` | |
| `caffeine` | |
| `cholesterol` | |
| `choline` | |

#### Carbohydrates

| Column |
|---|
| `carbs` |
| `fiber` |
| `sugar` |
| `added_sugar` |
| `polyols` |

#### Fats

| Column |
|---|
| `fat` |
| `mono_unsaturated` |
| `poly_unsaturated` |
| `omega_3` |
| `omega_3_ala` |
| `omega_3_dha` |
| `omega_3_epa` |
| `omega_6` |
| `saturated` |
| `trans_fat` |

#### Protein & Amino Acids

| Column |
|---|
| `protein` |
| `cysteine` |
| `histidine` |
| `isoleucine` |
| `leucine` |
| `lysine` |
| `methionine` |
| `phenylalanine` |
| `threonine` |
| `tryptophan` |
| `tyrosine` |
| `valine` |

#### Vitamins

| Column | Vitamin |
|---|---|
| `a` | Vitamin A |
| `b1` | Thiamine |
| `b2` | Riboflavin |
| `b3` | Niacin |
| `b5` | Pantothenic Acid |
| `b6` | Pyridoxine |
| `b12` | Cobalamin |
| `c` | Vitamin C |
| `d` | Vitamin D |
| `e` | Vitamin E |
| `k` | Vitamin K |
| `folate` | Folate / B9 |

#### Minerals

| Column |
|---|
| `calcium` |
| `copper` |
| `iron` |
| `magnesium` |
| `manganese` |
| `phosphorus` |
| `potassium` |
| `selenium` |
| `sodium` |
| `zinc` |

---

### Search

Item search is served by Meilisearch using the `deniz-nutrition-api_foods` index by default. PostgreSQL remains the source of truth for item lookup, nutrition data, and writes.

**Supported languages:** `english`, `portuguese`, `spanish`, `french`

**Query behavior:**
- The caller provides `q`, `brand`, or both.
- `q` and `brand` are combined into a Meilisearch query string.
- The caller may still provide an optional `lang` parameter for API compatibility.
- `rank` and `score` are derived from Meilisearch's ranking score.
- Icon keys are refreshed from PostgreSQL after ranking so assignments do not depend on Meilisearch reindex timing.

---

## API Endpoints

### Items — Search & Lookup

| Method | Path | Description |
|---|---|---|
| `GET` | `/items/search?q={query}&brand={brand}&lang={lang}&minScore={score}&limit={limit}` | Full-text search for items by name, brand, or both |
| `GET` | `/items/barcode/{barcode}` | Look up an item by barcode |
| `GET` | `/items/{id}` | Get item summary by ID |
| `GET` | `/items/{id}/nutrition` | Get full nutrition data for an item |

### Items — Contribution

| Method | Path | Description |
|---|---|---|
| `POST` | `/items` | Manually create a new item with nutrition data |
| `PUT` | `/items/{id}` | Update an existing item's core fields |
| `PUT` | `/items/{id}/nutrition` | Update full nutrition data for an item |

### Food Icons

| Method | Path | Description |
|---|---|---|
| `GET` | `/food-icons` | List reusable icon metadata |
| `GET` | `/food-icons/{key}` | Get one icon as raw base64 and a data URL |
