# LASTRICO — Phase 4.44: Open-Source Intelligence & Routing Benchmark — Execution Prompt

- **Date:** 2026-12-02
- **Base Branch:** `feat/phase443-autonomous-road-intelligence` @ `c037676`
- **Target Branch:** `feat/phase444-routing-intelligence-benchmark` (isolated experimental branch)
- **Project Classification:** DEVELOPMENT / PERSONAL BETA (AI-HUB development-first policy; free-only, KISS/YAGNI, smallest justified implementation).

---

## 1. Scope & Objectives

1. **Codebase & Capability Audit (Zero Duplicate Development):**
   - Inspect existing routing, scoring, D1 storage, vision experiments, GPS recording, and observation models in LASTRICO (`lib/routing-providers.ts`, `lib/surface-aware-routing.ts`, `lib/route-optimization.ts`, `app/api/routes/route.ts`, `lib/road-intelligence-scoring.ts`, `lib/d1-road-tiles.ts`, `lib/road-observations.ts`, `lib/free-recording.ts`, `experiments/surface-vision/surfvis/`).
   - Explicitly list already-implemented vs partially-implemented vs missing capabilities so existing features are never rebuilt or claimed as new.

2. **Experiment A — Valhalla Routing & Costing Benchmark:**
   - Probe `valhalla1.openstreetmap.de` (Valhalla 3.9.3) for `linear_cost_factors` factor behavior/saturation, `alternates` support alongside `linear_cost_factors`, and native costing options (`bicycle.avoid_bad_surfaces`, `bicycle.bicycle_type`, `auto.exclude_unpaved`, `motorcycle.exclude_unpaved`).
   - Run a controlled before/after benchmark against identical Milan test cases and identical Phase 4.43 `milan-metro.sqlite` surface evidence (`A0` baseline vs `A1` bicycle `avoid_bad_surfaces` vs `A2` penalized search enhancements).

3. **Experiment B — GraphHopper 11.1 Independent Benchmark:**
   - Inspect `graphhopper/graphhopper` (Apache-2.0, v11.1) and run a real local instance against a Milan Metro OSM extract (`nord-ovest-latest.osm.pbf` clipped with PyOsmium) with `surface` and `smoothness` encoded values and custom models (`GH-Base`, `GH-AntiPave`, `GH-AntiPave-ConservativeUnknown`).
   - Score every returned GraphHopper route with LASTRICO's exact `scoreRoadIntelligence` + `milan-metro.sqlite` and measure CPU, RAM, disk, query latency, pavé exposure, unknown exposure, detour efficiency, and access compliance.
   - Evaluate objectively whether replacing Valhalla is justified under free-tier constraints.

4. **Experiment C — Physical Road Intelligence:**
   - Audit `debi910/rollmap` (MIT), `neerajkumar-n/asphalt` (Apache-2.0), and `kauevestena/deep_pavements_project` (MIT).
   - Evaluate free iOS PWA foreground sensor feasibility (`DeviceMotionEvent.requestPermission()`, gravity-projected road-normal acceleration, ISO 2631-1 $W_k$ weighting, speed-gated spike/roughness detection) vs native iOS necessity.
   - Run a deterministic offline signal-processing benchmark proving the separation between measured vibration, inferred road roughness, and pavement material.

5. **Controlled Offline Regression on Real GPS Traces:**
   - Verify all 10 existing GPS traces offline against Phase 4.43 `milan-metro.sqlite` with zero coordinate/timestamp leakage.

6. **Conditional Implementation Gate:**
   - Implement ONLY changes with clear, measured improvements over baseline (or clean, minimal data-model/module foundations if directly justified), preserving the 4-tier evidence separation (`fieldVerifiedMeters`, `osmClassifiedMeters`, `aiPredictedMeters`, `unknownMeters`) and provenance/licensing/verification rules.

---

## 2. Limitations & Safety Guardrails

- **Strict Isolation:** Never merge into or modify `main`, `feat/anti-pave-main-integration`, `feat/phase443-autonomous-road-intelligence`, `lastrico-pilot`, `site-creator-d1`, `lastrico-preview-442`, or `lastrico-preview-443`.
- **No Deploy / No Unapproved Push:** Never deploy to Cloudflare Workers, modify remote D1, or push experimental commits to GitHub without explicit authorization.
- **Privacy:** Never send private GPS trace coordinates to external APIs or export coordinates, street names, or raw timestamps into reports/JSON outputs.
- **Free-Only:** No paid APIs, subscriptions, or paid infrastructure; external downloads/caches stay outside Git under `%LOCALAPPDATA%\lastrico-cache\phase444\`.
- **Honest Evidence:** Never promote AI, vibration, or OSM tags to `fieldVerified`; never claim routing gains from OSM coverage changes alone; keep measured vibration, inferred roughness, and pavement material strictly distinct.

---

## 3. Acceptance Criteria, Tests & Release Conditions

- Reproducible benchmark artifacts saved under `outputs/phase444-benchmark/` with identical Milan fixtures and identical D1 surface dataset across all variants.
- All 10 existing GPS traces re-verified offline with zero unintended regressions.
- If any repository code or test files are changed: `npx.cmd tsc --noEmit`, `npm.cmd run lint`, `npm.cmd run build`, focused Phase 4.44 unit tests, full non-Chrome test suite, and ECC `code-reviewer` review pass with 0 unresolved Critical/High/Medium issues.
- Concise Italian technical report (`outputs/phase444-routing-intelligence-benchmark-report.md`) covering all 8 required sections, proposed commits (if any), and final recommendation (`integrate`, `continue experimenting`, or `stop`).
