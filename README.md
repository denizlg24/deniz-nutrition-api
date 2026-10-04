> **Archived.** This API now lives in the [denizlg24.com monorepo](https://github.com/denizlg24/denizlg24.com/tree/main/apps/nutrition) at `apps/nutrition`, deployed by Forge. This repository is kept for history only.

# Deniz Nutrition API

Type-safe nutrition data API built with Bun, Elysia, Drizzle ORM, PostgreSQL, Meilisearch, and Redis-backed rate limiting.

The API serves searchable food item summaries, barcode lookup, full nutrition data, and contribution endpoints for manually entered food data.

## Features

- Fast item search by name and/or brand through Meilisearch.
- Barcode and item ID lookup.
- Reusable food icons with per-item icon assignment.
- Full nutrition data storage with quick item summaries derived from nutrition payloads.
- Redis-backed fixed-window rate limiting.
- Database-backed API keys for trusted clients that should bypass rate limits.
- PostgreSQL schema and migrations managed by Drizzle Kit.
- Global request IDs, structured JSON logs, centralized error responses, `/health`, and `/ready`.
- Type-safe OpenAPI documentation generated from Elysia schemas and TypeScript route types.
- Unit tests with Bun coverage.

## Tech Stack

- Runtime: Bun
- Framework: Elysia
- Database: PostgreSQL
- ORM: Drizzle ORM
- Search: Meilisearch
- Cache/rate limits: Redis
- Language: TypeScript

## Requirements

- Bun 1.3+
- PostgreSQL database
- Redis, or Docker Compose for the bundled Redis service

## Environment

Create a local `.env` from the example:

```bash
cp .env.example .env
```

Required variables:

```env
API_PORT=3000
DATABASE_URL=postgres://postgres:postgres@localhost:5432/deniz_nutrition
REDIS_URL=redis://localhost:6379
MEILISEARCH_API_KEY=
```

Optional variables:

```env
MEILISEARCH_HOST=https://search.denizlg24.com
MEILISEARCH_INDEX=deniz-nutrition-api_foods
MEILISEARCH_TIMEOUT_MS=5000
NODE_ENV=development
LOG_LEVEL=info
RATE_LIMIT_MAX=120
RATE_LIMIT_WINDOW_MS=60000
```

When using Docker Compose, `DATABASE_URL` is read from your `.env` file and `REDIS_URL` is set to the Compose Redis service automatically.

## Local Development

Install dependencies:

```bash
bun install
```

Run database migrations:

```bash
bun run db:migrate
```

Start the API in watch mode:

```bash
bun run dev
```

The API listens on `http://localhost:3000` by default.

OpenAPI documentation is available at:

- Scalar UI: `http://localhost:3000/docs`
- Raw OpenAPI JSON: `http://localhost:3000/docs/json`

## Pi Cloud Deployment

Production runs on Pi Cloud from the included Docker image. Apply database migrations against the production `DATABASE_URL` before rolling out an image that expects a newer schema:

```bash
bun run db:migrate
bun run icons:import
bun run icons:assign -- --dry-run
bun run icons:assign
docker compose up -d --build
```

The dry run reports the proposed icon counts without changing items. Review it before running the write pass. The import and assignment commands are idempotent, so they can safely be rerun when assets or matching rules change.

PostgreSQL remains the source of truth. Redis stores rate-limit state and Meilisearch provides ranking; neither replaces the database.

## Docker Compose

Docker Compose starts the API and a Redis instance. PostgreSQL is not started by Compose because the API uses the `DATABASE_URL` already defined in your environment.

```bash
docker compose up -d --build
```

Useful commands:

```bash
docker compose logs -f api
docker compose ps
docker compose down
```

Run migrations before or after the container starts, using the same `.env`:

```bash
bun run db:migrate
```

## Scripts

```bash
bun run dev            # Start API in watch mode
bun run api-key:generate -- --name local-client # Create an API key
bun run import:openfoodfacts # Import OpenFoodFacts TSV export
bun run import:usda    # Rebuild common foods from Foundation + SR Legacy
bun run quality:audit -- --dry-run # Score every row against the validation gates
bun run search:sync -- --recreate  # Reindex Meilisearch from PostgreSQL
bun run db:backup      # Dump every table to backups/<timestamp>/
bun run icons:process -- crop # Crop screenshot icon grids
bun run icons:import    # Store each processed icon once in PostgreSQL
bun run icons:assign -- --dry-run # Preview regex icon assignment
bun run icons:assign:llm -- --dry-run # Preview LLM icon assignment for the leftovers
bun run start          # Start API
bun run typecheck      # Type-check the project
bun run test           # Run unit tests
bun run test:coverage  # Run tests with coverage
bun run db:generate    # Generate Drizzle migrations
bun run db:migrate     # Apply Drizzle migrations
```

## API Keys

Create a key with a human-readable name:

```bash
bun run api-key:generate -- --name "mobile-app"
```

Only the SHA-256 hash is stored in `api_keys`; the full key is printed once. Send it as either:

```http
x-api-key: dnut_...
authorization: Bearer dnut_...
```

Valid, non-revoked keys bypass Redis rate limits. Invalid or missing keys continue through normal rate limiting.

## Data Quality Model

Nutrient columns on `nutrition_data` are nullable. A `null` means the source did
not measure that nutrient; a `0` means it measured zero. These are different
facts and are never collapsed into one another. The denormalized
`*_per_serving` columns on `items` are a display projection for search results
and fall back to `0`; `GET /items/{id}/nutrition` is the authoritative view.

Each item records where it came from:

| Column | Notes |
|---|---|
| `source` | `usda_foundation`, `usda_sr_legacy`, `openfoodfacts`, `user`, `unknown` |
| `source_id` | fdcId, OpenFoodFacts code, or barcode |
| `ndb_number` | USDA identity, and the join key between Foundation and SR Legacy |
| `quality_flags` | Validation failures found for the row |
| `quarantined` | Excluded from search; still readable by id |

`nutrition_data.provenance` is a JSON map of nutrient to the source that
supplied that particular value, so a merged food records that (for example) its
calcium came from Foundation and its selenium from SR Legacy.

### Validation gates

`bun run quality:audit` scores every row against arithmetic that no real food can
violate, writes `quality_flags`, and sets `quarantined`:

- energy above 902 kcal per 100 g, and nutrients past physiological ceilings
  (skipped below a 5 g basis, where a supplement legitimately exceeds them)
- protein + fat + carbs + water + ash + alcohol exceeding the serving basis
- Atwater energy disagreeing with the macros by more than 30%
- containment breaches: sugar over carbs, added sugar over sugar, fatty acid
  fractions over total fat, omega-3 fractions over total omega-3
- rows with no energy or no macros at all
- USDA dry-matter entries, detected from a "(0% moisture)" name

```bash
bun run quality:audit -- --dry-run
bun run quality:audit -- --source openfoodfacts
bun run quality:audit -- --flag nutrient_over_ceiling  # reapply a changed rule
```

Quarantined rows stay in the database and remain reachable by id; they are
excluded from the search index by `bun run search:sync`.

## USDA Import

`bun run import:usda` rebuilds the common-foods catalog from Foundation and SR
Legacy. Both datasets publish per-100 g amounts, so every row is stored on a
100 g basis rather than trusting a household serving label.

Foundation and SR Legacy overlap on `ndbNumber`. The importer merges those pairs
**per nutrient**: the lab-analyzed Foundation reading wins where it exists, and
SR Legacy fills everything Foundation did not measure. That keeps a sparse
Foundation entry from discarding SR Legacy's complete micronutrient panel for
the same food.

```bash
bun run import:usda -- --dry-run   # merge report, no writes
bun run import:usda                # replaces every usda_* row
```

The import is a full replacement: it deletes rows whose source is `usda_foundation`
or `usda_sr_legacy` and reinserts from the source files. Rows from OpenFoodFacts
and user contributions are untouched. Barcodes are `usda:{ndbNumber}`.

Nutrient readings are unit-checked against `nutrient.unitName` rather than
assumed, and a reading that cannot be converted into the column's unit is
dropped instead of written at the wrong magnitude.

## OpenFoodFacts Import

The OpenFoodFacts importer streams `data/openfoodfacts-products.jsonl` (81 GB,
~4.7M products) and upserts by product barcode. Values are stored **per 100 g/ml**,
matching the USDA import, so rows from either source are directly comparable.

### Choosing the nutrition basis

OpenFoodFacts derives `*_100g` from `*_serving` when a contributor supplies only a
serving panel. When that contributor actually typed per-100 g numbers into the
serving fields, the derived `*_100g` is inflated by 100/serving — almonds arrive as
2280 kcal with 191 g of fat. Measured across a 120k-product sample, **16.2% of
products carrying energy data are affected**.

The importer therefore picks the basis by physical coherence rather than by field
name. A panel is accepted as per-100 g when its macros fit in 100 g, its energy is
under 902 kcal, and Atwater agrees with the stated calories:

1. `*_100g` if that panel is coherent
2. otherwise `*_serving` read as per-100 g — but only when a `*_100g` panel exists
   and is impossible, which is what proves the derivation was corrupt
3. otherwise `*_serving` scaled up by 100/serving
4. otherwise `*_100g` as-is, left for the quality gates to flag

Step 2 is deliberately narrow: without an impossible `*_100g` panel, a genuine 30 g
serving panel can look plausible as 100 g, and reinterpreting it would understate
the food threefold.

The product's declared serving is preserved in `package_serving_label`,
`package_serving_qnty` and `package_serving_unit` rather than used as the basis.

Batches upsert in two statements per 500 rows. `icon_key` is excluded from the
conflict clause so a re-import never clears assigned icons.

Import a bounded slice:

```bash
bun run import:openfoodfacts -- --start 0 --limit 10000
```

Resume from the latest checkpoint:

```bash
bun run import:openfoodfacts -- --resume
```

Useful options:

```bash
--file data/openfoodfacts-products.jsonl
--start 50000
--limit 10000
--batch-size 500
--resume
--checkpoint .import-state/openfoodfacts-import-checkpoint.json
--dry-run
```

The default checkpoint path is `.import-state/openfoodfacts-import-checkpoint.json`, which is ignored by Git.

## Search Index

PostgreSQL is the source of truth; Meilisearch only ranks. After any import or
quality audit the index must be resynced or search will return stale ids:
### Relevance

Two document fields exist purely for ranking:

- **`searchName`** — for USDA rows, the comma-inverted description flattened and
  followed by its un-inverted short form, so `Rice, white, long grain` indexes as
  `Rice white long grain ... white Rice` and matches either phrasing. Non-USDA
  rows use the name unchanged. Both orders live in one attribute deliberately: a
  separate lower-ranked field loses to a branded product matching in `name`.
- **`sourceRank`** — 4 Foundation, 3 SR Legacy, 2 user, 1 OpenFoodFacts.

The ranking rules place `sourceRank:desc` between `wordPosition` and `exactness`.
Without it the 7,965 USDA foods returned **zero hits in the top 100** for
"chicken breast", "white rice", "olive oil", "banana" or "cheddar" — buried under
a million branded products. Placing it earlier (before `attributeRank`) was tried
and over-corrected: "coca cola" returned a POWERADE entry and "banana" returned
banana peppers.

At the current placement, brand queries resolve to products and most whole-food
queries resolve to USDA. Queries where a branded product carries the exact
generic name ("Olive oil", "Cheddar", "Almonds") still return that product,
because an exact full-name match wins before `sourceRank` applies. Moving the
rule earlier trades those back against brand queries; it is a product decision,
not a correctness one.

### Another writer

A separate process also writes to this index in 100-document batches, adding the
raw snake_case columns (`search_vector_*`, `created_at`, `ndb_number`). It is not
in this repository. Document updates merge by primary key, so `searchName` and
`sourceRank` survive it — but if that process ever switches to full replacement
it will strip them and relevance will silently regress.


```bash
bun run search:sync -- --dry-run
bun run search:sync -- --recreate   # drops stale documents first
```

This needs `MEILISEARCH_API_KEY` to hold a key with **write** scope on the index.
A search-only key returns 403.

## Backups

`bun run db:backup` writes every table to `backups/<timestamp>/*.jsonl.gz` using
only the `pg` driver, so it needs no `pg_dump` on the host. Run it before any
destructive import.

## Food Icons

Each item stores an `iconKey`; the corresponding PNG base64 is stored once in `food_icons`. This avoids duplicating the same image across many item rows. Existing and newly inserted items default to `other-001`.

The screenshot workflow supports continued grids, optional connected-background removal, deterministic cell splitting, database import, and prioritized regex assignment. See [Food icon processing](docs/food-icons.md) for the complete workflow.

## API Overview

OpenAPI:

- `GET /docs`
- `GET /docs/json`

Health and readiness:

- `GET /health`
- `GET /ready`

Items:

- `GET /items/search?q={query}&brand={brand}&lang={lang}&minScore={score}&limit={limit}`
- `GET /items/barcode/{barcode}`
- `GET /items/{id}`
- `GET /items/{id}/nutrition`
- `POST /items`
- `PUT /items/{id}`
- `PUT /items/{id}/nutrition`

Food icons:

- `GET /food-icons`
- `GET /food-icons/{key}`

Item create requests accept core item identity plus a required `nutrition` payload. The item summary fields are calculated from that nutrition payload and refreshed whenever nutrition data is updated.

## Observability

Every request receives or reuses an `x-request-id`. Logs are emitted as structured JSON with method, path, status, duration, and request ID. Unexpected errors are logged centrally and returned as stable API error envelopes.

## Testing

Run all tests:

```bash
bun run test
```

Run coverage:

```bash
bun run test:coverage
```
