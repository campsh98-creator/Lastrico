# LASTRICO — Phase 4.45: Routing Optimization (`A2-alt2`) — Execution Prompt

- **Date:** 2026-12-02
- **Base Branch:** `feat/phase444-routing-intelligence-benchmark` @ `17c3180`
- **Target Branch:** `feat/phase445-routing-optimization` (isolated development branch)
- **Project Classification:** DEVELOPMENT / PERSONAL BETA (AI-HUB development-first policy; free-only, KISS/YAGNI, smallest justified implementation)

---

## 1. Scope & Objectives

1. **Integrate Proven Valhalla `A2-alt2` Optimization:**
   - Update `app/api/routes/route.ts` pass-1 penalized search to call `fetchValhallaCustomizedRoutes(..., !navigationRequest, ...)` (`alternates: 2` in planner mode, `alternates: 0` in navigation reroute mode), while preserving `maxSlices = 4` (`buildLinearCostFactors(roughSlices, 15.0, 4)`).
   - Hydrate D1/static coverage (`ensureRouteCovered`), apply live traffic (`adoptTraffic`), and enforce the confirmed-stone guard (`keepsPenalisedRoute`) on every candidate in `firstBatch`.
   - Preserve anti-pavé preferences (`balanced`/`strong`/`maximum`), ZTL/access restrictions, D1 4-tier evidence separation (`fieldVerifiedMeters`, `osmClassifiedMeters`, `aiPredictedMeters`, `unknownMeters`), rerouting behavior, and provider request limits (`7` planner / `4` navigation).

2. **Investigate the Anomalous 21 km vs 10.3 km Route (`trace-10 r1`):**
   - Analyze offline the recorded `trace-10 r1` candidate pool and Phase 4.42 vs Phase 4.43/4.45 D1 `milan-metro.sqlite` scoring without sending private coordinates externally or leaking coordinates, street names, filenames, or timestamps.
   - Measure `shorterRouteInstead` sensitivity without introducing arbitrary route exceptions or weakening anti-regression guards.

3. **Update Affected Provider Fixtures with Genuine Reproducible Responses:**
   - Identify the provider fixtures affected by `alternates: 2` on planner pass-1 penalized requests (`tests/fixtures/phase431-anti-pave/provider/`, `tests/fixtures/phase437/provider/`, `tests/fixtures/region/provider/`).
   - Record genuine, reproducible FOSSGIS Valhalla responses serially (`>= 1.2 s` pacing, honest `User-Agent`, public OSM landmarks/junctions only) and retain existing navigation (`alternates: 0`) and hardcoded fixtures.

4. **Controlled Before/After Benchmarks (Phase 4.43 vs Phase 4.45):**
   - Compare Phase 4.43 baseline (`valhalla-A0.json`) against actual modified `app/api/routes/route.ts` on the identical 60 Milan journeys (`tests/fixtures/phase425-milan-journeys.json` × 3 modes) + 4 shifted stability pairs (12 pairs) using the identical Phase 4.43 `milan-metro.sqlite` D1 dataset.
   - Re-verify all 10 existing GPS traces offline (30 routes, 134,755 m) for 100% parity and zero decision differences.
   - Require measurable routing improvements (pavé exposure reduction and provider call reduction) without material regressions; revert any change introducing material regressions.

---

## 2. Limitations & Isolation Guardrails

- **Free-Only:** Zero paid APIs, zero new architecture, zero unnecessary dependencies.
- **Strict Branch & Environment Isolation:** Never modify, merge into, or deploy to `main`, `feat/anti-pave-main-integration`, `feat/phase443-autonomous-road-intelligence`, `lastrico-pilot`, `lastrico-preview-442`, `lastrico-preview-443`, or production/remote D1 databases.
- **Push Scope:** Push only the validated `feat/phase444-routing-intelligence-benchmark` and `feat/phase445-routing-optimization` development branches to GitHub after verification. No merge, no deployment.
- **Data Integrity:** Keep existing D1 data and 4-tier evidence classifications unchanged.

---

## 3. Acceptance Criteria, Tests & Release Conditions

- Measurable routing improvements over Phase 4.43 on the 60-case Milan benchmark (pavé reduction, confirmed pavé reduction, provider requests reduction, `0` illegal ZTL routes) with no material regressions.
- Offline 10-GPS-trace regression parity confirmed (134,755 m, 0 replay decision differences).
- All affected provider fixtures updated with genuine FOSSGIS responses and all 9 fixture-backed test suites passing offline.
- New Phase 4.45 unit tests (`tests/phase445-routing-optimization.test.mjs`), full non-Chrome regression suite, `npx.cmd tsc --noEmit`, `npm.cmd run lint`, `npm.cmd run build`, and ECC `code-reviewer` review passing with 0 unresolved Critical/High/Medium issues.
- Italian technical report saved under `outputs/phase445-routing-optimization-report.md` with GO/NO-GO recommendation for field testing.
