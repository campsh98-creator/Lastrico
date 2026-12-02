# LASTRICO — Phase 4.44: Benchmark Open-Source di Routing e Road Intelligence

**Data:** 2 dicembre 2026  
**Branch sperimentale isolato:** `feat/phase444-routing-intelligence-benchmark` (da `feat/phase443-autonomous-road-intelligence` @ `c037676`; `main`, `feat/anti-pave-main-integration`, `lastrico-pilot`, `lastrico-preview-442`, `lastrico-preview-443` e database remoti invariati)  
**Classificazione:** DEVELOPMENT / PERSONAL BETA (solo strumenti e sorgenti gratuite; nessuna API a pagamento; nessun deploy o push eseguito)

---

## 1. Capacità già esistenti in LASTRICO (audit iniziale)

Dall'analisi diretta di codice, branch e report precedenti (Phase 4.20–4.43), LASTRICO dispone già di:

- **Routing anti-pavé con Valhalla FOSSGIS (`valhalla1.openstreetmap.de`, v3.9.3):**
  - Generazione penalizzata tramite `linear_cost_factors` (`factor = 15.0`, fino a `4` tratti in pass 1 e `12` in raffinamento in [app/api/routes/route.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/app/api/routes/route.ts), più fattori `8.0` per rotaie tram e `6.0` per traffico live).
  - Esclusione poligonale (`exclude_polygons`, max `8` anelli / `90` vertici) per ZTL/chiusure orarie e per pietra residua con `avoid=maximum`.
  - Deviazioni geometriche fallback (`offsetPoint`), selezione multi-obiettivo su frontiera di Pareto con penalità conservativa sui tratti `unknown` ([lib/route-optimization.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/lib/route-optimization.ts)), penalità `60 s` per svolte a U, guardia `addsConfirmedPave`, regola `shorterRouteInstead`, pacing `1,05 s` per isolate, tetto esplicito richieste (`7` pianificatore / `4` ricalcolo), memoization `4 min`, `startHeading` (`60°`), fallback OSRM solo auto.
- **Copertura D1 e separazione rigorosa su 4 livelli ([db/schema.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/db/schema.ts), [lib/d1-road-tiles.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/lib/d1-road-tiles.ts), [lib/road-intelligence-scoring.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/lib/road-intelligence-scoring.ts)):**
  - `1.910` tile Milano Metro in D1 (`53,36 MB` JSON, ODbL 1.0) e distinzione esatta `fieldVerifiedMeters` ≠ `osmClassifiedMeters` ≠ `aiPredictedMeters` ≠ `unknownMeters`.
- **Visione offline e street-level ([experiments/surface-vision/surfvis/](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/experiments/surface-vision/surfvis/)):**
  - Pipeline `texture_hgb` valutata su StreetSurfaceVis v1.0 (CC BY-SA 4.0) e audit su Panoramax/KartaView Milano (`outputs/phase443-ai-evaluation.json`).
- **Registrazione GPS e prototipo osservazioni ([lib/free-recording.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/lib/free-recording.ts), [lib/road-observations.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/lib/road-observations.ts)):**
  - Registrazione GPS foreground PWA con gestione esplicita delle pause/sospensioni iOS (`page-hidden`, `app-closed`), più modulo prototipo con `rough_ride`, canale `gps-roughness`, decadimento a 120 giorni, clustering (`35 m` / `3` segnalatori indipendenti) e regola unidirezionale di sola cautela. **Mancavano:** campionamento sensori fisici (`DeviceMotionEvent`) e vincoli formali di licenza, stato di verifica e separazione vibrazione/rugosità/materiale.

---

## 2. Repository valutati, licenze e compatibilità

| Repository | Licenza | Stato & Linguaggio | Compatibilità con LASTRICO (MIT / Free-Only) |
| --- | --- | --- | --- |
| `valhalla/valhalla` (v3.9.3 FOSSGIS) | MIT | Attivo (C++) | **Compatibile**, già in produzione via endpoint gratuito `valhalla1.openstreetmap.de`. |
| `graphhopper/graphhopper` (v11.1) | Apache-2.0 | Attivo (Java) | **Licenza compatibile**, ma **incompatibile con Cloudflare Workers Free / costo zero** per uso runtime (`1,66 GB` Peak RAM JVM per sola area Milano Metro; nessun endpoint pubblico gratuito per custom model). |
| `debi910/rollmap` | MIT | Attivo (TypeScript PWA) | **Pienamente compatibile**. Eccellente riferimento per filtraggio ISO 2631-1 $W_k$, VDV e rilevamento urti in PWA foreground. |
| `neerajkumar-n/asphalt` | Apache-2.0 | Attivo (Kotlin Android + Go) | **Compatibile** per algoritmo fisico (proiezione su vettore gravità, gate velocità `>= 15 km/h`, mediana mobile + conferma giroscopio). L'SDK Android nativo non si applica a iPhone PWA. |
| `kauevestena/deep_pavements_project` + sub-repo | MIT (`_project`, `_dataset`, `_trainer`), Apache-2.0 (`_sample_picker`), **GPL-3.0 (`_labeler`)** | Notebook / Python | Dataset/trainer MIT utilizzabili offline; `_labeler` (**GPL-3.0**) **escluso** da integrazioni nel repo MIT. L'uso di patch globali eterogenee non risolve la scarsità di immagini street-level su Milano già misurata in Phase 4.43 (`5/60` vie GT coperte su Panoramax/KartaView). |

---

## 3. Esperimenti effettivamente eseguiti

Tutti i confronti di routing (A e B) hanno usato gli **identici 20 viaggi stratificati pubblici di Milano** (`tests/fixtures/phase425-milan-journeys.json`) × `3` modalità (`car`, `motorcycle`, `bicycle`) + `4` coppie spostate di stabilità (`72` casi per variante), partenza fissa `2026-11-09T12:00` e **identico database D1 Phase 4.43** (`milan-metro.sqlite`), escludendo così qualsiasi effetto dovuto alla sola copertura OSM:

1. **Esperimento A — Valhalla (`outputs/phase444-benchmark/experiment-a-probe.json`, `experiment-a-valhalla.json`):**
   - Micro-sonda (`16` richieste) + verifica sorgente C++ (`src/sif/bicyclecost.cc`, `dynamiccost.h`): test scaling `linear_cost_factors` (`15`, `50`, `150`), `alternates: 2` su ricerche penalizzate, `bicycle.avoid_bad_surfaces=1.0` (`hybrid`/`road`), `auto.exclude_unpaved=true`.
   - Benchmark completo `A0` (baseline Phase 4.43), `A1` (`bicycle.avoid_bad_surfaces=1.0`, `24` casi bici), `A2` (`alternates: 2` su `fetchValhallaCustomizedRoutes` + `maxSlices: 8` in pass 1) e ablazione separata **`A2-slices8`** vs **`A2-alt2`**.
2. **Esperimento B — GraphHopper 11.1 locale (`outputs/phase444-benchmark/experiment-b-graphhopper.json`):**
   - Istanza locale Temurin 21 (`-Xmx1536m`) su estratto PBF Milano Metro (`8.85..9.55, 45.20..45.75`, `26,92 MiB` / `28,23 MB`, `394.801` way, `1.958.622` nodi, `16.342` relazioni) con profili LM flessibili (`car`, `motorcycle`, `bike`), confrontando `GH-Base`, `GH-AntiPave` (penalità nativa su `COBBLESTONE`, `PAVING_STONES`, `smoothness`, non pavimentato) e `GH-AntiPave-ConservativeUnk` (`surface == MISSING` × `0.85`). Tutte le geometrie sono state valutate con `scoreRoadIntelligence` + `milan-metro.sqlite`.
3. **Esperimento C — Intelligenza fisica da sensori (`outputs/phase444-benchmark/experiment-c-physical-intelligence.json`):**
   - Benchmark deterministico a `50 Hz` (`scripts/phase444-sensor-bench.mjs`) combinando proiezione gravitazionale (`asphalt`) e filtro ISO 2631-1 $W_k$ (`rollmap`) su `7` regimi fisici × `3` orientamenti telefono (`flat`, `upright`, `tilted45`).
4. **Regressione offline su tutte le 10 tracce GPS reali (`outputs/phase444-benchmark/gps-trace-regression.json`):**
   - Verifica su `30` percorsi (`134.755 m`) senza invio di coordinate esterne né esportazione di dati privati.

---

## 4. Risultati quantitativi prima/dopo

### 4.1 Routing Milano (60 casi principali + 12 stabilità, D1 Phase 4.43 costante)

| Variante / Motore | Casi OK | Illegali (ZTL/divieti) | Pavé totale (m) | Pavé conf. (m) | Pavé pesato (m) | Unknown (m / %) | Distanza (m) | Tempo (s) | Efficienza (s/m pavé) | U-Turn | Richieste / Latenza p50 | Stabilità corridoio |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Valhalla A0 (Baseline 4.43)** | 59/60 | **0** | 29.768 | 18.912 | 25.971 | 6.445 (2,32%) | 277.838 | 55.565 | 0,243 | 3 | 247 (4,12/caso) · 5.692 ms* | 33,3% |
| **Valhalla A1 (`avoid_bad_surfaces=1.0`, bici)** | 19/20 | **0** | 9.825 (identico a A0) | 5.302 | 8.243 | 3.149 (4,03%) | 78.064 | 16.920 | 0,220 | 1 | 69 (identico a A0) | 0/4 bici |
| **Valhalla A2-slices8 (`maxSlices=8`)** | 59/60 | **0** | 29.606 | 18.276 | 25.644 | 6.481 (2,33%) | 278.250 | 55.760 | 0,250 | 3 | 247 (4,12/caso) | — |
| **Valhalla A2 (`alternates:2 + maxSlices=8`)** | 59/60 | **0** | 27.710 | 17.176 | 24.028 | 6.358 (2,30%) | **276.903** | 56.029 | 0,238 | 3 | **218** (3,63/caso, **-11,7%**) | 33,3% |
| **Valhalla A2-alt2 (solo `alternates:2`)** | 59/60 | **0** | **27.479 (-7,69%)** | **17.085 (-9,66%)** | **23.844 (-8,19%)** | **6.266 (-179 m)** | 278.158 | 55.920 | **0,231** | 3 | **218** (3,63/caso, **-11,7%**) | 33,3% |
| **GraphHopper 11.1 Base** | 60/60 | **6** (1.024 m ZTL) | 38.685 | 24.356 | 33.674 | 8.705 (3,72%) | 233.846 | 33.601 | — | 6 | 60 (1/caso) · 16 ms | 41,7% |
| **GraphHopper 11.1 AntiPave** | 60/60 | **9** (1.066 m ZTL) | 14.808 | 5.923 | 11.700 | 11.810 (4,26%) | 277.113 | 38.545 | 0,207 | 9 | 120 · 16 ms | **50,0%** |
| **GraphHopper 11.1 AntiPave + Unk×0.85** | 60/60 | **9** (1.066 m ZTL) | 14.922 | 5.957 | 11.786 | 8.863 (3,18%) | 278.539 | 38.320 | 0,199 | 9 | 120 · **14 ms** | 41,7% |

*\*La latenza `A0` include il pacing live `1,05 s` verso FOSSGIS; i test offline su cache impiegano `<120 ms`.*

Dettaglio per modalità **Valhalla `A0` → `A2-alt2`**:
- **Auto:** pavé `9.003 → 8.638 m` (`-365 m`), confermato `6.301 → 5.651 m`, richieste `88 → 79`, efficienza `0,298 → 0,261 s/m`.
- **Moto:** pavé `10.940 → 9.984 m` (`-956 m`), confermato `7.309 → 6.203 m`, richieste `90 → 78`.
- **Bici:** pavé `9.825 → 8.857 m` (`-968 m`), confermato `5.302 → 5.231 m`, `unknown` `3.149 → 2.852 m` (`-297 m`), richieste `69 → 61`, efficienza `0,220 → 0,214 s/m`.

### 4.2 Costi di calcolo, memoria e infrastruttura

- **LASTRICO + Valhalla FOSSGIS:** `$0/mese` su Cloudflare Workers Free + D1 Free (`52,93 MiB` su `500 MB`); Worker avviabile in `14 ms`, nessuna JVM esterna; picco RSS harness Node locale `350,9 MB`.
- **GraphHopper 11.1 (sola Milano Metro, `26,92 MiB` PBF):** import + LM 3 profili in `73,85 s` (`133,97 s` CPU), cache disco **`191,05 MB`**, RAM JVM **`1.631,4 MB` post-import / `1.658,4 MB` Peak RSS** (`156,66 s` CPU a fine test). Incompatibile con Workers Free (`128 MB`) e richiederebbe un server JVM dedicato (`>= 2–4 GB` RAM per nord Italia).

### 4.3 Intelligenza fisica (Experiment C, 50 Hz) & Regressione 10 tracce GPS

- **Sensori fisici (offline):** errore di orientamento tra telefono piatto, verticale e inclinato a 45° = **`0,00%`** (grazie a proiezione su $\hat{g}$); separazione liscio vs ruvido continuo = **`4/4` (`100%`)**; falsi positivi motore al minimo (`idle_engine`) = **`0`**; recall buche (`pothole_event_30kmh`) = **`3/3`** con `0` falsi allarmi sui dossi; costo CPU JS = **`8,95 ms` per minuto di guida a 50 Hz** (pienamente sostenibile in PWA foreground su iPhone). **Confusione materiale:** `degraded_asphalt_25kmh` (`Wk RMS = 1,19 m/s²`) e `pave_sett_18kmh` (`Wk RMS = 1,29 m/s²`) ricadono nella stessa fascia ISO 2631-1 ("Uncomfortable"), causando **`1/2` (`50%`) errori** se si mappa la vibrazione sul materiale anziché sulla rugosità.
- **10 tracce GPS reali (`134.755 m`):** confermata stabilità al 100% (`osmClassifiedMeters: 132.446 m / 98,29%`, `unknownMeters: 2.309 m / 1,71%`, `fieldVerifiedMeters: 0 m`, `aiPredictedMeters: 0 m`, `outsideSurfaceDataMeters: 0 m`, `timedClosureMeters: 313 m`).

---

## 5. Miglioramenti implementati e verifiche eseguite

Per non alterare le 18 fixture storiche SHA-256 di novembre (`tests/fixtures/phase437/provider/` e `tests/fixtures/region/provider/`) dentro il branch sperimentale, il miglioramento `A2-alt2` non è stato applicato direttamente a `app/api/routes/route.ts` in questo commit ed è pronto come patch mirata di ~10 righe in Fase 4.45.

Sono stati invece implementati e verificati:

1. **Contratto di governance per osservazioni fisiche in [lib/road-observations.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/lib/road-observations.ts):**
   - Aggiunti `OBSERVATION_LICENSES`, `OBSERVATION_VERIFICATION_STATUSES` (`pending | probable | unknown`, escludendo `"verified"`), `INFERRED_ROUGHNESS_TIERS` e `PhysicalRoughnessSignal` (`measuredVibrationWkRms`, `inferredRoughness`, `material: null`).
   - `validateObservation` rifiuta l'auto-promozione a `"verified"` (inclusi varianti maiuscole/spazi) con `"cannot-self-verify"`, rifiuta licenze non consentite (`"unknown-license"`), rifiuta `material !== null` su `physicalSignal` (`"sensor-cannot-claim-material"`) e impedisce al canale sensore `gps-roughness` di dichiarare tipi di materiale (`pave`, `rough_cobblestone`, `recently_asphalted`).
2. **Suite test dedicata ([tests/phase444-routing-intelligence.test.mjs](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/tests/phase444-routing-intelligence.test.mjs)):** verifica contratto osservazioni fisiche (incluso blocco su `gps-roughness` + `kind` di materiale, `material` omesso, `"Verified"` e stato sconosciuto) + contratto `fetchValhallaCustomizedRoutes(..., true)` (`alternates: 2`) e `buildLinearCostFactors(..., 15.0, 8)`.
3. **Verifiche eseguite dopo l'ultima modifica (nessun timeout scattato):**
   - `node --check` sui 4 script `scripts/phase444-*.mjs` (deadline `15 s`): exit `0`.
   - Test mirati (`node --test tests/phase444-routing-intelligence.test.mjs tests/road-observations.test.mjs`, deadline `30 s`): **`8/8` passati, `0` falliti** (`0,87 s`).
   - `npx.cmd tsc --noEmit` (deadline `60 s`): exit `0` (`16,86 s`).
   - ESLint mirato sui 6 file Phase 4.44 (deadline `60 s`): exit `0` (`13,96 s`, `0` errori, `0` warning).
   - `npm.cmd run lint` (deadline `90 s`): exit `0` (`38,63 s`, `0` errori, `55` warning preesistenti).
   - `npm.cmd run build` (deadline `90 s`): exit `0` (`27,22 s`).
   - Suite non-Chrome (`116` file su `124`; esclusi `8` file UI Chrome/headless nella sandbox Windows: `mobile-product-readiness`, `mobile-sheet-layout`, `phase4181-ui-verification`, `phase43-ux-feedback`, `phase44-roccella-ux-integration`, `phase45-field-toolkit`, `phase46-route-quality-pilot`, `phase48-roccella-coverage-mobile-ux`; deadline `120 s`): **`783` passati, `0` falliti, `8` saltati** (`83,80 s`).
   - `code-reviewer` ECC: eseguito sul diff Phase 4.44; risolti e riverificati tutti i `2` rilievi Medium e `2` Low segnalati.

---

## 6. Approcci scartati e motivazioni basate sui dati

1. **Sostituzione di Valhalla con GraphHopper 11.1:** **Scartato.** Nonostante la forte riduzione grezza di pavé (`14.808 m`), introduce `9/60` percorsi illegali su ZTL/divieti (`1.066 m`), quasi raddoppia i tratti `unknown` senza guardia (`11.810 m` vs `6.266 m`), triplica le inversioni a U (`9` vs `3`) e richiede `1,66 GB` di RAM JVM per la sola Milano Metro (incompatibile con l'architettura gratuita Workers/D1).
2. **Impostazione `bicycle.avoid_bad_surfaces=1.0` in Valhalla (`A1`):** **Scartato.** `0,00%` di variazione su 24 casi bici Milano; dimostrato nel sorgente `bicyclecost.cc` che `sett`/`cobblestone` (`kPavedRough`) resta sotto la soglia penalizzata (`kCompacted`/`kDirt`).
3. **Aumento fattore `linear_cost_factors` (`50` / `150` vs `15`) e `maxSlices: 4 -> 8`:** **Scartato.** `factor=15/50/150` producono percorsi identici al metro; `maxSlices=8` peggiora `A2-alt2` (`27.710 m` vs `27.479 m` pavé) senza risparmiare richieste.
4. **App iOS nativa dedicata:** **Scartata.** Non giustificata: i costi JS di analisi a `50 Hz` (`8,95 ms/min`) e `DeviceMotionEvent.requestPermission()` sono pienamente supportati in PWA foreground accanto a `lib/free-recording.ts`.
5. **Mappatura vibrazione → materiale stradale & inclusione `deep_pavements_labeler` (GPL-3.0):** **Scartati.** La vibrazione confonde asfalto degradato e pavé (`50%` errore nell'esperimento C); la licenza GPL-3.0 di `_labeler` è incompatibile con il repo MIT.

---

## 7. Limiti residui

- **Stabilità su piccoli spostamenti (Valhalla):** `33,3%` (`4/12` coppie stabili su stesso corridoio, `0/4` in bici) — cambiare partenza di ~22 m sposta l'ancora della ricerca penalizzata.
- **Copertura street-level gratuita a Milano:** Panoramax/KartaView coprono ancora una frazione minima delle vie `unknown` (verificato in Phase 4.43), rendendo la telemetria di rugosità da utenti in foreground molto più promettente sul territorio.
- **Esperimento C:** eseguito su tracce fisiche simulate a 50 Hz; manca ancora la validazione sul campo su iPhone reale in movimento su strade note di Milano.
- **Fixture SHA-256:** le 18 risposte FOSSGIS registrate a novembre nei test `phase437`/`region` vanno aggiornate prima di attivare `alternates: 2` su `fetchValhallaCustomizedRoutes` in `app/api/routes/route.ts`.

---

## 8. Raccomandazione finale

**RACCOMANDAZIONE: INTEGRARE (in modo mirato) + CONTINUARE A SPERIMENTARE SUL CAMPO.**

1. **Integrare subito (presente Phase 4.44):** il contratto formale delle osservazioni fisiche in [lib/road-observations.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/lib/road-observations.ts), gli script di benchmark riproducibili e i nuovi test.
2. **Integrare in un micro-step dedicato (Phase 4.45):** la sola modifica **`A2-alt2`** (`fetchValhallaCustomizedRoutes(..., !navigationRequest)` mantenendo `maxSlices = 4` in [app/api/routes/route.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/app/api/routes/route.ts)), che ha dimostrato **`-2.289 m` pavé (`-7,69%`)**, **`-1.827 m` confermato (`-9,66%`)**, **`-179 m` unknown** e **`-29` richieste provider (`-11,7%`)**, previa rigenerazione controllata delle fixture pubbliche `phase437`/`region`.
3. **Continuare a sperimentare:** raccogliere 2–3 tracce reali su iPhone PWA foreground (`DeviceMotionEvent` + GPS `lib/free-recording.ts`) per calibrare le soglie reali di rugosità ($W_k$ RMS) su auto, moto e bici a Milano senza introdurre app native né promuovere segnali fisici a materiale o `verified`.
