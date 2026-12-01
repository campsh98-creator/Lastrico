# LASTRICO — Phase 4.43: Autonomous Road Intelligence — Execution Plan

- **Date:** 2026-12-01
- **Branch:** `feat/phase443-autonomous-road-intelligence` (from `fdb3faf`)
- **Classification:** DEVELOPMENT / PERSONAL BETA
- **Preview Isolation:** Separate worker (`lastrico-preview-443`) + separate preview D1 database (`lastrico-preview-443-d1`). Never modifies `main`, `feat/anti-pave-main-integration`, `lastrico-pilot`, `site-creator-d1`, `lastrico-preview-442`, `lastrico-preview-437`, `lastrico-free-test`, or Rome data.

## Scope & Objectives
Reduce genuinely unknown road surface coverage across Milan and its metropolitan area (`MILAN_METRO_BOUNDS`: `8.95..9.45`, `45.30..45.65`) and build a persistent, attribution-preserving D1 road-intelligence layer without exceeding Cloudflare Workers Free / D1 free-tier limits or bundle size limits.

1. **Geofabrik + PyOsmium Metro Coverage:** Extract Milan Metro drivable/cyclable OSM ways from `nord-ovest-latest.osm.pbf` (ODbL 1.0), preserving conditional-access ways so timed closures (`lib/access-conditions.ts`) are evaluated at departure time instead of missing surface tags. Compile self-contained `0.01° × 0.01°` tiles into D1 (`road_surface_tiles`). Never assume untagged roads are asphalt.
2. **AI Surface Classification Evaluation:** Train locally on StreetSurfaceVis V1.0 (CC BY-SA 4.0) using `experiments/surface-vision/surfvis/` features + calibrated `HistGradientBoostingClassifier` with abstention (`confidence < 0.70 -> unknown`). Evaluate precision/recall/ECE on representative Milan segments using free street-level imagery (Panoramax + KartaView, CC BY-SA 4.0; Mapillary token-gated status documented honestly). Store only compact metadata predictions (`road_surface_predictions`) with `verification_status` strictly `'probable'` or `'unknown'` — **never** `'verified'`, zero raw imagery in Git or D1.
3. **GPS-to-Road Matching & Valhalla Meili Evaluation:** Measure local geometric matching across all 10 real GPS traces before/after metro tile expansion and benchmark Valhalla Meili (`trace_attributes`) on noisy synthetic traces derived strictly from public `PILOT_JOURNEYS`.
4. **D1 Persistence & Routing Integration:** Wire `road_surface_tiles` and `road_surface_predictions` into `app/api/routes/route.ts` and `lib/surface-coverage.ts`, keeping `verified`, `probable`, and `unknown` evidence tiers strictly separated in scoring and API output.

## Limitations & Guardrails
- Private GPS trace coordinates are never sent to external APIs or printed in outputs/reports.
- Probable AI classifications never overwrite verified OSM or operator-verified D1 observations and never produce `confirmed_rough` or `confirmed_smooth`.
- Unlicensed model weights (`SurfaceAI/models-moved`) are not used.

## Acceptance Criteria & Release Conditions
- `tsc --noEmit`, `npm run lint`, and `npm test` (including new Phase 4.43 tests) pass cleanly.
- ECC `database-reviewer`, `code-reviewer`, and `security-reviewer` reviews completed with zero unresolved Critical/High/Medium issues.
- Before/after unknown-surface coverage, AI classification metrics, D1 storage usage, and routing improvements measured on all 10 real GPS traces (30 routes).
- Cloudflare Workers Free limits (< 3 MiB compressed Worker, D1 < 500 MB and < 100k rows/day) satisfied before isolated preview deployment and HTTPS smoke tests.
