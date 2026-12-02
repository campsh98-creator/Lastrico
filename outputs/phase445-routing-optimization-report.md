# LASTRICO — Phase 4.45: Ottimizzazione Routing (`A2-alt2`)

**Data:** 2 dicembre 2026  
**Branch di sviluppo:** `feat/phase445-routing-optimization` (diramato da `feat/phase444-routing-intelligence-benchmark` @ `17c3180`; base Phase 4.43 `c037676`)  
**Classificazione:** DEVELOPMENT / PERSONAL BETA (solo strumenti e sorgenti gratuite; nessuna nuova architettura o dipendenza; nessuna modifica a `main`, `lastrico-pilot`, preview `442`/`443` o database D1 remoti; nessun merge o deploy)

---

## 1. Modifiche effettivamente implementate

1. **Integrazione `A2-alt2` in [app/api/routes/route.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/app/api/routes/route.ts):**
   - Importato `fetchValhallaCustomizedRoutes` da `@/lib/routing-providers`.
   - Nella ricerca penalizzata pass-1 (righe 881–907), sostituito `fetchValhallaCustomizedRoute` con `fetchValhallaCustomizedRoutes([start, end], mode, [...factors, ...trafficFactors], !navigationRequest, ..., meter)`:
     - In modalità pianificatore (`!navigationRequest`) invia **`alternates: 2`**, preservando **`maxSlices = 4`** (`buildLinearCostFactors(roughSlices, 15.0, 4)` alla riga 872).
     - In modalità ricalcolo navigazione (`navigation=1`) mantiene **`alternates: 0`** e invariato il budget di latenza (`5.500 ms` / max `4` richieste provider).
   - Tutti i candidati restituiti in `firstBatch` vengono coperti da `ensureRouteCovered` (tile statici + D1 Milano Metro), aggiornati con il traffico live (`adoptTraffic`) e filtrati dalla guardia `keepsPenalisedRoute` (`!addsConfirmedPave(candidate, preliminaryFast)` per Milano).
   - Invariati `firstScored`, il raffinamento pass-2 (`pendingRefinement`), le esclusioni poligonali ZTL/accesso (`exclude_polygons`), l'esclusione pietra residua (`avoid=maximum`), la selezione multi-obiettivo su frontiera di Pareto (`lib/route-optimization.ts`), la separazione delle evidenze su 4 livelli (`fieldVerifiedMeters`, `osmClassifiedMeters`, `aiPredictedMeters`, `unknownMeters`) e la regola `shorterRouteInstead`.

2. **Indagine sull'anomalia 21 km vs 10,3 km (`trace-10 r1`, analisi offline senza eccezioni arbitrarie):**
   - Analisi salvata in [outputs/phase445-benchmark/trace10-anomaly-analysis.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/outputs/phase445-benchmark/trace10-anomaly-analysis.json) (zero coordinate, nomi di vie, nomi file o timestamp esportati).
   - **Causa tecnica accertata:** dopo un'uscita autostradale mancata, `base-1` di Valhalla (ottimizzato sul tempo con `use_highways: 0.7`) resta sull'anello autostradale/tangenziale a **`85,5 km/h` medi** (`21.016 m`, `885 s`), mentre `base-3` su viabilità ordinaria (`10.324 m`, `1.093 s`, **`34,0 km/h` medi**) risparmia `10.692 m` (`50,9%`, `3.084 m/min` extra) costando `+208 s` (`+23,5%`).
   - Con i tile statici Phase 4.42 (solo centro Milano), `base-1` risultava avere `19.183 m` `unknown` contro `4.151 m` di `base-3`, quindi `shorterRouteInstead` selezionava `base-3`. Con i tile D1 Milano Metro (`31` tile D1 caricati, `64` feature abbinate), `base-1` scende a **`10 m` `unknown`** (`20.936 m` asfalto su `20.946 m`, copertura **`99,95%`**). Poiché `noWorseThan` in `lib/route-optimization.ts` richiede `candidate.unknownMeters <= reference.unknownMeters`, qualsiasi alternativa urbana più corta con `>= 11 m` `unknown` viene respinta (mentre `<= 10 m` viene accettata).
   - Sul corpus di `60` viaggi pubblici di Milano (`valhalla-A0` e `valhalla-P445`), **nessun** percorso presenta anomalie di distanza (`safe > 10 km` o `safe/fast > 1,7x` = `0` casi). Non sono state introdotte eccezioni arbitrarie né indebolita la guardia `noWorseThan`.

3. **Aggiornamento fixture provider con risposte FOSSGIS reali e riproducibili:**
   - Registrate **15** nuove risposte reali seriali da `valhalla1.openstreetmap.de` (`>= 1,2 s` tra le chiamate, coordinate pubbliche OSM):
     - `tests/fixtures/phase437/provider/`: `3` file (su `6` richieste `linear_cost_factors` presenti nella directory).
     - `tests/fixtures/region/provider/`: `9` file (su `12` richieste `linear_cost_factors` presenti nella directory).
     - `tests/fixtures/phase431-anti-pave/provider/`: `3` file per i 3 casi pianificatore (`porta-vittoria-car`, `regina-margherita-car`, `promessi-sposi-vetra-car`).
   - Le fixture precedenti (`alternates: 0` per ricalcoli `navigation=1`, `p0-road-test`, hash fissi `ZERO_STONE_KEY` / `STUCK_KEY`) sono state mantenute intatte.
   - In [tests/traffic-route.test.mjs](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/tests/traffic-route.test.mjs) (righe 108–114), poiché con `A2-alt2` la chiamata `avoid=strong` su `milan-inside` scende da `6` a `3` richieste (evitando le 3 deviazioni geometriche grazie ai candidati di `firstBatch`), l'asserzione del test di memoization su `avoid=balanced` è stata aggiornata per verificare direttamente che nessuna richiesta già inviata venga ripetuta (`extraRequests.every((r) => !seenBodies.has(r.body))` e `extraRequests.length <= 5`).

4. **Nuova suite unit test Phase 4.45 e harness benchmark:**
   - [tests/phase445-routing-optimization.test.mjs](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/tests/phase445-routing-optimization.test.mjs): verifica `alternates=2` + `maxSlices=4` in pianificazione, scarto di `firstBatch[0]` che aggiunge pietra confermata a favore di `firstBatch[1]` pulito, mantenimento di `alternates=0` in `navigation=1`, rifiuto di candidati illegali (`access:conditional`) e integrità della separazione evidenze su 4 livelli.
   - [scripts/phase445-benchmark.mjs](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/scripts/phase445-benchmark.mjs): benchmark controllato sul vero handler `app/api/routes/route.ts` contro la baseline Phase 4.43 (`valhalla-A0.json`).

---

## 2. Risultati quantitativi prima/dopo (Phase 4.43 vs Phase 4.45)

### 2.1 Corpus Milano (60 casi principali + 12 coppie di stabilità, identico `milan-metro.sqlite` D1)

Fonte: [outputs/phase445-benchmark/phase443-vs-445-milan.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/outputs/phase445-benchmark/phase443-vs-445-milan.json) (`liveRequestsUsed: 0`, 100% riproducibile su cache FOSSGIS).

| Metrica (60 casi, partenza `2026-11-09T12:00`) | Phase 4.43 (`A0`) | Phase 4.45 (`A2-alt2`, `maxSlices=4`) | Variazione |
| --- | ---: | ---: | ---: |
| Casi riusciti / Illegali (ZTL o divieti) | `59/60` / **`0`** | `59/60` / **`0`** | `0` / `0` |
| Alternative distinte offerte | `36` | **`37`** | `+1` |
| **Pavé totale (`paveMeters`)** | `29.768 m` | **`27.479 m`** | **`-2.289 m (-7,69%)`** |
| **Pavé confermato (`confirmedPaveMeters`)** | `18.912 m` | **`17.085 m`** | **`-1.827 m (-9,66%)`** |
| **Pavé pesato (`weightedPaveMeters`)** | `25.971 m` | **`23.844 m`** | **`-2.127 m (-8,19%)`** |
| **Fondo sconosciuto (`unknownMeters`)** | `6.445 m` (`2,32%`) | **`6.266 m` (`2,25%`)** | **`-179 m (-0,07 pp)`** |
| Classificati OSM (`osmClassifiedMeters`) | `270.540 m` | **`271.040 m`** | `+500 m` |
| Verificati campo / Predetti AI | `0 m` / `0 m` | `0 m` / `0 m` | `0` / `0` |
| Distanza totale (`meters`) | `277.838 m` | `278.158 m` | `+320 m (+0,12%)` |
| Tempo di viaggio totale (`seconds`) | `55.565 s` | `55.920 s` | `+355 s (+0,64%)` |
| Efficienza deviazione (`s / m pavé risparmiato`) | `0,243` | **`0,231`** | **`-0,012 (-4,9%)`** |
| Inversioni a U (`uTurns`) | `3` | `3` | `0` |
| **Richieste provider totali** | `247` (`4,12`/caso) | **`218` (`3,63`/caso)** | **`-29 (-11,74%)`** |
| Stabilità corridoio (`12` coppie spostate) | `33,3%` (`4/12`) | `33,3%` (`4/12`) | `0 pp` |
| Scarto max pavé su coppie di stabilità | `559 m` | **`526 m`** | **`-33 m`** |

**Dettaglio per modalità (Phase 4.43 -> Phase 4.45):**
- **Auto (`20/20` ok):** pavé `9.003 -> 8.638 m` (**`-365 m`**), confermato `6.301 -> 5.651 m` (**`-650 m`**), distanza `100.062 -> 99.784 m` (**`-278 m`**), tempo `19.686 -> 19.629 s` (**`-57 s`**), `unknown` `1.768 -> 1.771 m` (`+3 m`), richieste `88 -> 79` (**`-9`**), efficienza `0,298 -> 0,261 s/m`.
- **Moto (`20/20` ok):** pavé `10.940 -> 9.984 m` (**`-956 m`**), confermato `7.309 -> 6.203 m` (**`-1.106 m`**), distanza `99.712 -> 99.427 m` (**`-285 m`**), tempo `18.959 -> 19.227 s` (`+268 s`), `unknown` `1.528 -> 1.643 m` (`+115 m`), richieste `90 -> 78` (**`-12`**).
- **Bici (`19/20` ok; `arco-pace-duomo` HTTP 422 in entrambe):** pavé `9.825 -> 8.857 m` (**`-968 m`**), confermato `5.302 -> 5.231 m` (**`-71 m`**), distanza `78.064 -> 78.947 m` (`+883 m`), tempo `16.920 -> 17.064 s` (`+144 s`), `unknown` `3.149 -> 2.852 m` (**`-297 m`**), richieste `69 -> 61` (**`-8`**), efficienza `0,220 -> 0,214 s/m`.

### 2.2 Regressione offline su 10 tracciati GPS reali (`30` percorsi, `134.755 m`)

Fonte: [outputs/phase445-benchmark/gps-trace-regression.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/outputs/phase445-benchmark/gps-trace-regression.json).

- **Parità 100% confermata:** `osmClassifiedMeters = 132.446 m (98,29%)`, `unknownMeters = 2.309 m (1,71%)`, `outsideSurfaceDataMeters = 0 m`, `fieldVerifiedMeters = 0 m`, `aiPredictedMeters = 0 m`, `paveMeters = 3.571 m` (`3.491` confermati + `80` probabili), `timedClosureMeters = 313 m`, **`0` differenze decisionali** nel replay GPS su tutti i `10` tracciati (`20` ricalcoli).

---

## 3. Miglioramenti di routing e regressioni

- **Miglioramenti misurati:** su `13` casi variati tra Phase 4.43 e 4.45 (`outputs/phase445-benchmark/phase443-vs-445-milan.json`), **tutti i 13 casi** mostrano o riduzione netta del pavé totale (fino a **`-604 m`** su `brera-santa-sofia` moto e **`-388 m`** su `cordusio-porta-romana` bici) oppure identica qualità del percorso con **`-3` / `-4` chiamate provider** (`brera-darsena` moto, `cordusio-porta-romana` auto, `porta-garibaldi-missori` moto). L'efficienza complessiva migliora da `0,243` a `0,231 s/m` di pavé risparmiato e il traffico API verso FOSSGIS scende dell'**`11,74%`** (`-29` richieste).
- **Nessuna regressione materiale rilevata:** `0` percorsi illegali (ZTL/divieti rispettati al 100%), `0` casi con aumento di pavé totale (`deltaPave <= 0` su 60/60 casi), `0` aumenti di inversioni a U (`3 -> 3`), stabilità di corridoio non degradata (`33,3%`) e deviazione massima di pavé ridotta (`559 -> 526 m`). I modesti scarti locali di tempo (`+355 s` complessivi su `55.565 s`, `+0,64%`) e distanza (`+320 m` su `277.838 m`, `+0,12%`) derivano esclusivamente da nuove alternative valide con molto meno pavé accettate nei limiti di preferenza dell'utente.

---

## 4. Risultati dei test e verifiche (eseguiti dopo l'ultima modifica)

Tutti i comandi sono stati eseguiti con timeout esplicito esterno (`NotificationTimeoutSeconds` / `WaitMsBeforeAsync`); nessuno ha superato la scadenza.

| Verifica | Comando sintetico | Deadline | Elapsed | Exit | Esito |
| --- | --- | ---: | ---: | ---: | --- |
| Test mirati Phase 4.45 / 4.44 / 4.42 | `node --test tests/phase445-routing-optimization.test.mjs tests/phase444-routing-intelligence.test.mjs tests/shorter-route-reroute.test.mjs` | `60 s` | `4,70 s` | `0` | **`12/12` passati** (`0` falliti) |
| Suite fixture-backed (9 file offline) | `node --test` su `phase431-anti-pave-gate`, `phase437-*`, `residual-stone-exclusion`, `p0-road-test-regressions`, `region-navigation`, `traffic-*`, `tram-preference` | `60 s` | `39,97 s` | `0` | **`54/54` passati** (`0` falliti) |
| Suite completa non-Chrome (`117` file) | `node --test` su tutti i `tests/*.test.mjs` tranne gli `8` file UI Chrome/headless nella sandbox Windows | `150 s` | `71,71 s` | `0` | **`785` passati, `0` falliti, `8` saltati** |
| TypeScript | `npx.cmd tsc --noEmit` | `60 s` | `24,98 s` | `0` | **`0` errori** |
| ESLint | `npm.cmd run lint` | `90 s` | `55,58 s` | `0` | **`0` errori**, `55` warning preesistenti (`0` nuovi) |
| Build di produzione | `npm.cmd run build` | `90 s` | `24,99 s` | `0` | **`Build complete`** (`vinext`, `5/5` fasi) |
| Benchmark Milano Phase 4.43 vs 4.45 | `node --use-system-ca scripts/phase445-benchmark.mjs` | `90 s` | `13,26 s` | `0` | **59/60 ok, `-2.289 m` pavé, `-29` chiamate** |
| Regressione offline 10 tracce GPS | `node scripts/phase443-compare-442-vs-443.mjs` | `90 s` | `2,33 s` | `0` | **Parità 100% su `30` percorsi / `134.755 m`** |
| ECC `code-reviewer` | Subagent specialistico su diff Phase 4.45 | — | — | — | **`APPROVE`** (`0` Critical/High/Medium, `2` Low opzionali) |

*(Nota trasparenza: gli `8` file UI Playwright/Chrome non sono stati rieseguiti nella sandbox Windows — `mobile-product-readiness`, `mobile-sheet-layout`, `phase4181-ui-verification`, `phase43-ux-feedback`, `phase44-roccella-ux-integration`, `phase45-field-toolkit`, `phase46-route-quality-pilot`, `phase48-roccella-coverage-mobile-ux`.)*

---

## 5. Branch e commit GitHub

- **Phase 4.44:** `feat/phase444-routing-intelligence-benchmark` (`baa4795`, `17c3180`, da `c037676`).
- **Phase 4.45:** `feat/phase445-routing-optimization` (commit finale Phase 4.45 su `17c3180`).
- **Invariati:** `main`, `feat/anti-pave-main-integration`, `feat/phase443-autonomous-road-intelligence`, `lastrico-pilot`, `lastrico-preview-442`, `lastrico-preview-443` e D1 remoti non toccati; nessun merge o deploy eseguito.

---

## 6. Limiti residui

1. **Stabilità su piccoli spostamenti (`33,3%`, `4/12` coppie; `0/4` bici):** cambiare il punto di partenza di ~22 m sposta le fette penalizzate nella ricerca Valhalla (lo scarto massimo migliora da `559 m` a `526 m`, ma il problema di fondo resta aperto).
2. **Regola `noWorseThan` su `trace-10 r1` (21 km vs 10,3 km):** con la copertura D1 quasi totale delle tangenziali (`10 m` `unknown` su `20.946 m`), un percorso alternativo urbano molto più corto verrebbe rifiutato se supera `10 m` `unknown`. Manca la geometria salvata dell'alternativa da 10,3 km nella traccia registrata per verificare la sua copertura esatta con D1.
3. **Test browser headless Windows & rilievo stradale:** gli `8` test Chrome UI restano esclusi in sandbox Windows; la modifica riguarda la sola API di routing server (`app/api/routes/route.ts`), quindi la verifica finale reale su strada in pianificazione su iPhone non è ancora stata eseguita.
4. **Note Low opzionali da `code-reviewer`:** `firstBatch` non applica pre-filtraggio per evitare chiamate su eventuali detour orbitali e `ensureRouteCovered` appiattisce `firstBatch` in un unico array (nessun impatto funzionale o sui risultati).

---

## 7. Raccomandazione finale per test sul campo

**RACCOMANDAZIONE: GO per test sul campo controllato (su preview/branch di sviluppo dedicato, quando autorizzato il deploy).**

L'integrazione di `A2-alt2` con `maxSlices = 4` produce miglioramenti misurabili e coerenti rispetto a Phase 4.43 (**`-7,69%` pavé totale, `-9,66%` pavé confermato, `-11,74%` chiamate provider, `0` percorsi illegali, `0` regressioni materiali**), supera tutti i test mirati, la suite di regressione non-Chrome (`785/785`), `tsc`, `lint`, `build` e la review specialistica (`APPROVE`), preservando integralmente preferenze anti-pavé, ZTL, dati D1, ricalcoli in navigazione e separazione su 4 livelli delle evidenze.
