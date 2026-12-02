# LASTRICO — Phase 4.43: Autonomous Road Intelligence (Relazione Consolidata)

**Data:** 2026-12-02  
**Branch di sviluppo:** `feat/phase443-autonomous-road-intelligence` (pushato su GitHub senza merge: `https://github.com/campsh98-creator/Lastrico/tree/feat/phase443-autonomous-road-intelligence`; `main`, `feat/anti-pave-main-integration`, `lastrico-pilot`, `site-creator-d1`, `lastrico-preview-442`, `lastrico-preview-437`, `lastrico-free-test` e comportamento di Roma invariati)  
**Anteprima pubblica isolata (non rideployata):** https://lastrico-preview-443.campsh.workers.dev (`Version ID: 24baad73-2e5b-43a2-891d-6d9209dac8b9`)  
**Database D1 isolato:** `lastrico-preview-443-d1` (`d069e1f3-0565-42dd-90fe-8df902d565ea`, regione `WEUR`)

---

## 1. Repository, dataset e licenze effettivamente utilizzati

| Componente / Sorgente | Utilizzo in Phase 4.43 | Stato & Licenza |
| --- | --- | --- |
| **Geofabrik Nord-Ovest** (`nord-ovest-latest.osm.pbf`, 596.610.896 B, SHA-256 `cbc6b57b6ccf63fdc06177e1a92f795b2cdcf1a80ec6853131ce33c1551f4252`) + **PyOsmium 4.3.2** | Estrazione dell'intera area metropolitana di Milano (`8.95..9.45, 45.30..45.65`): **261.607 way** (`24.507,72 km`, di cui `14.347,06 km` / `58,54%` con tag `surface`, `10.160,66 km` senza tag e `1.060` way con restrizioni orarie `*:conditional`). | Integrato; attribuzione **ODbL 1.0** (`© OpenStreetMap contributors, Geofabrik`). Cache locale fuori Git. |
| **StreetSurfaceVis v1.0** (Zenodo DOI `10.5281/zenodo.11449977`: `streetSurfaceVis_v1_0.csv` + `s_256.zip`, 9.122 immagini) | Addestramento/calibrazione del classificatore `texture_hgb` (`surfvis-texture_hgb-s256-v1`, 156 feature GLCM/LBP/Sobel/FFT/Colore) tramite la pipeline locale `experiments/surface-vision/surfvis/`. | Integrato per valutazione offline; **CC BY-SA 4.0**. Nessuna immagine o peso copiato su D1/Git. |
| **Panoramax STAC** (`api.panoramax.xyz`) & **KartaView v2.0** (`api.kartaview.org`) | Interrogati via API gratuite senza token su 100 segmenti rappresentativi di Milano (60 ground truth OSM + 40 `unknown`). | **CC BY-SA 4.0**; salvati solo metadati compatti (zero immagini grezze e zero URL salvati su D1). |
| **Mapillary Graph API v4** | Verificata assenza di `MAPILLARY_ACCESS_TOKEN` nell'ambiente. Nessun bypass effettuato. | Escluso (richiede token sviluppatore). |
| **SurfaceAI/models-moved** | Verificata assenza di licenza esplicita sui pesi esterni. | Escluso per conformità licenze. |
| **Valhalla Meili** (`trace_attributes`) | Valutato su tracce sintetiche rumorose (±10 m) generate esclusivamente dai preset pubblici `PILOT_JOURNEYS` per confronto con il matcher geometrico locale. Nessun coordinato GPS privato inviato all'esterno. | Solo benchmark offline; non introdotto a runtime. |

---

## 2. Separazione rigorosa delle evidenze (Consolidamento)

In Phase 4.43 consolidata, la classificazione delle superfici distingue in modo rigoroso quattro livelli non sovrapponibili (`OSM-classified ≠ field-verified ≠ AI-predicted ≠ unknown`) in [lib/road-intelligence-scoring.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/lib/road-intelligence-scoring.ts), [app/api/routes/route.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/app/api/routes/route.ts) e [scripts/phase443-measure-traces.mjs](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/scripts/phase443-measure-traces.mjs):

- **`fieldVerifiedMeters`**: solo tratti supportati da osservazioni/segnalazioni verificate sul campo (`authority === "community_verified"` da `road_evidence` / `road_reports` con `status = 'verified'`).
- **`osmClassifiedMeters`**: tratti classificati da tag OpenStreetMap / fonti municipali (`osm_curated`, `osm_default`, `official_municipal`), **mai** etichettati come verificati sul campo.
- **`aiPredictedMeters`**: tratti inferiti da predizioni AI probabili non verificate (`authority === "inferred_heuristic"`, somma di `inferredProbableRoughMeters` e `probableSmoothMeters`). Non promossi a `confirmed_*` o `smoothMeters`.
- **`unknownMeters`**: tratti privi di evidenza sul campo, tag OSM `surface` o predizione AI accettata (conservazione esatta: la somma dei 4 campi è uguale a `totalMeters`).

### Bug e regressioni corrette nel consolidamento

1. **Classificazione evidenze in `roadIntelligence.evidenceSeparation`**: rimossi i vecchi campi ambigui `verifiedMeters` / `probableMeters` che includevano i tratti OSM sotto `verifiedMeters`; esposti i 4 campi distinti `fieldVerifiedMeters`, `osmClassifiedMeters`, `aiPredictedMeters`, `unknownMeters`.
2. **Invalidazione `EdgeMemo` in [lib/d1-road-tiles.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/lib/d1-road-tiles.ts)**: `ingestData` (`addD1Data`) restituiva `addedPredictions` anziché `changed`, impedendo a `edgeMemo.clear()` in `app/api/routes/route.ts` di invalidare la cache quando venivano caricati nuovi tile D1 su una deviazione senza predizioni AI. Corretto restituendo `changed`.

---

## 3. Confronto Phase 4.42 vs Phase 4.43 su 10 tracciati GPS reali (30 percorsi / 134.755 m)

Misurazione offline riproducibile in [outputs/phase443-vs-442-comparison.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/outputs/phase443-vs-442-comparison.json) tramite [scripts/phase443-compare-442-vs-443.mjs](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/scripts/phase443-compare-442-vs-443.mjs) (e dettagli in [outputs/phase443-baseline-traces.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/outputs/phase443-baseline-traces.json) vs [outputs/phase443-after-traces.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/outputs/phase443-after-traces.json)):

| Metrica (somma su 30 percorsi / 134.755 m) | Phase 4.42 (117 tile statici) | Phase 4.43 (D1 Metro + AI) | Variazione |
| --- | --- | --- | --- |
| Verificati sul campo (`fieldVerifiedMeters`) | `0 m` (`0,00%`) | `0 m` (`0,00%`) | `0 m` |
| **Classificati OSM (`osmClassifiedMeters`)** | **`86.075 m` (`63,88%`)** | **`132.446 m` (`98,29%`)** | **`+46.371 m` (`+34,41 pp`)** |
| Predetti AI (`aiPredictedMeters`) | `0 m` (`0,00%`) | `0 m` (`0,00%`) | `0 m` |
| **Sconosciuti (`unknownMeters`)** | **`48.680 m` (`36,12%`)** | **`2.309 m` (`1,71%`)** | **`-46.371 m` (`-95,26%`)** |
| Fuori zona dati (`outsideSurfaceDataMeters`) | `34.591 m` (`25,67%`) | `0 m` (`0,00%`) | `-34.591 m` (`-100%`) |
| Superficie liscia OSM (`smoothMeters`) | `82.504 m` | `128.875 m` | `+46.371 m` |
| Pavé totale (`paveMeters`: confermato + probabile) | `3.571 m` (`3.491` + `80`) | `3.571 m` (`3.491` + `80`) | `0 m` |
| Pavé pesato (`weightedPaveMeters`) | `3.543 m` | `3.543 m` | `0 m` |
| Chiusure orarie condizionali (`timedClosureMeters`) | `0 m` | `313 m` | `+313 m` |
| Restrizioni bloccanti (`blockingRestrictionMeters`) | `0 m` | `313 m` | `+313 m` |
| Way OSM abbinate (`matchedFeatures`) | `1.374` | `1.590` | `+216` |

- **Split percorsi iniziali vs ricalcoli:**
  - **10 percorsi iniziali (`72.115 m`):** `unknown` sceso da `25.939 m` (`35,97%`) a `1.090 m` (`1,51%`); `outsideSurfaceDataMeters` da `15.988 m` (`22,17%`) a `0 m`; `pavé` invariato (`777 m`).
  - **20 ricalcoli (`62.640 m`):** `unknown` sceso da `22.741 m` (`36,30%`) a `1.219 m` (`1,95%`); `outsideSurfaceDataMeters` da `18.603 m` (`29,70%`) a `0 m`; `pavé` invariato (`2.794 m`).
- **Analisi puntuale su deviazioni e ricalcoli:**
  - **Nessuna regressione sul pavé:** su tutti i 30 percorsi `paveMeters`, `confirmedPaveMeters`, `probablePaveMeters` e `weightedPaveMeters` sono identici tra 4.42 e 4.43.
  - **Replay GPS (`replayGpsTrace`):** `0` differenze decisionali su tutti e 10 i tracciati (`20` episodi di ricalcolo complessivi).
  - **Chiusura oraria rilevata su `trace-02 r2` (`+313 m`):** il tracciato parte venerdì alle 16:39 ora locale (`2026-11-20T15:39:59Z`) e attraversa 4 segmenti con tag `access:conditional = "no @ (Fr 06:00-17:00)"`, che i tile statici 4.42 scartavano. È un miglioramento effettivo della rilevazione legale a orario.
  - **Percorso `trace-08 r1` (`509 m`, `0` feature abbinate):** pur caricando `2` tile D1 (`917_4538`, `917_4539`), tutti i 40 segmenti del percorso distano oltre `12 m` dalla rete pubblica OSM (area di sosta/accesso interno privato a ~`1,75 m/s`), quindi restano correttamente `unknown`.
  - **Sensibilità della regola `shorterRouteInstead` (caso `trace-10 r1`, 21 km vs 10,3 km):** in Phase 4.43 il percorso lungo di 21 km scende da `19.183 m` a `10 m` di `unknownMeters`. Poiché `noWorseThan` in `lib/route-optimization.ts` richiede `candidate.unknownMeters <= reference.unknownMeters`, un percorso alternativo più corto di 10,3 km verrebbe accettato se ha `<= 10 m` di `unknown`, ma rifiutato se supera i `10 m` (verificato con test di sensibilità a `200 m`). La regola è mantenuta stretta per non scambiare fondo ignoto con distanza, ma resta un punto da monitorare sul campo quando saranno registrate tracce con la geometria completa del percorso alternativo.

---

## 4. Precisione AI e incertezza residua

Dettaglio completo in [outputs/phase443-ai-evaluation.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/outputs/phase443-ai-evaluation.json):

- **Benchmark tenuto fuori su StreetSurfaceVis v1.0** (`776` immagini di test dopo split spaziale senza leakage, `leakageZero: true`):
  - Accuracy complessiva non filtrata: **`80,28%`** (`macroF1: 0,6206`, `Brier: 0,3313`, `ECE: 0,1389`).
  - Precision/Recall su `sett` (pavé) senza soglia: precision **`48,94%`** (`IC 95%: 35,28%..62,76%`), recall **`71,88%`** (`32` esempi).
  - Con soglia di confidenza `>= 0,70`: copertura **`46,65%`** (`362/776` accettati), accuracy **`95,86%`** e precision `sett` **`88,24%`** (`15/17`).
- **Valutazione su segmenti reali di Milano (Panoramax + KartaView senza token):**
  - Su **60 segmenti ground-truth OSM** interrogati, solo **5 segmenti** avevano immagini street-level disponibili (`12` immagini totali): `0/5` classificazioni argmax corrette (confidenza `0,3584..0,6064`), nessuna sopra la soglia di accettazione (`>= 0,75`).
  - Su **40 segmenti `unknown`**, solo **1 segmento** (`osmWayId: 283660441`, `Panoramax`, `3` foto del 2010, confidenza `0,7548`) aveva immagini: il modello/gating si è astenuto e la riga è stata salvata con `verification_status = 'unknown'` e `material = null`.

---

## 5. Persistenza D1, storage e confronto matching GPS

- **Dataset D1 (`lastrico-preview-443-d1`):**
  - **`1.910` righe tile** (`1.793` tile esterni nell'area metropolitana + `117` delta sui tile statici centrali; `718.581` segmenti emessi, `2.433` segmenti con accesso condizionale, `11.787.831 m` classificati OSM / `3.962.898 m` sconosciuti nei tile compilati).
  - Dimensione payload JSON: **`53.359.636` byte (`50,89 MiB` / `53,36 MB`)**, dimensione massima singolo tile **`190.573` B** (`941_4550`), entro il limite riga e statement D1 tramite export suddiviso (`maxStmtBytes: 65.671`).
  - Database D1 remoto verificato (`file_size` da `wrangler d1 list`): **`55.496.704` B (`52,93 MiB`)** su `500 MB` gratuiti; integrità remota `tiles=1910`, `payloadBytes=53359636`, `allValidJson=1`, `preds=1 (unknown)`, `evidence=6 (pending)`, `reports=0`.
- **Miglioramento GPS matching** ([outputs/phase443-gps-matching.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/outputs/phase443-gps-matching.json)):
  - Sui **6.456 fix GPS in movimento** dei 10 tracciati reali (valutati offline): corrispondenza entro 15 m passata dal **`62,73%` (`4.050/6.456`)** al **`98,56%` (`6.363/6.456`)** (`p50=2,29 m`, `p90=5,21 m`, `p99=10 m`).
  - **Valhalla Meili benchmark** su 3 percorsi sintetici jitterati (±10 m): `34/34` (`89 ms`), `35/35` (`79 ms`), `40/40` (`79 ms`) punti agganciati. Mantenuto il matcher geometrico locale a latenza zero nel Worker.

---

## 6. Test, revisione e verifica preview HTTPS `lastrico-preview-443`

- **`npx.cmd tsc --noEmit`:** exit `0` (`0` errori, `19,92 s`).
- **ESLint (`npm.cmd run lint`):** exit `0` (`0` errori, `55` warning preesistenti, `39,01 s`; ulteriore lint mirato dopo la modifica finale di `scripts/phase443-measure-traces.mjs`: exit `0`).
- **Build (`npm.cmd run build`):** exit `0` (`20,6 s`, 724 file di bundle generati).
- **Test mirati (`node --test` su 6 file di routing/evidence/4.43):** **`54/54` pass** (`1,52 s`), inclusi i nuovi test di [tests/phase443-road-intelligence.test.mjs](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/tests/phase443-road-intelligence.test.mjs) sui 4 livelli di evidenza e sull'invalidazione `EdgeMemo` da `addD1Data`.
- **Suite di regressione non-Chrome (`node --test` su 116 file su 123):** **`784` pass, `0` fail, `8` skip** (`792` test totali, `55,84 s`).  
  *Esclusi i 7 file headless Chrome (`mobile-product-readiness.test.mjs`, `phase4181-ui-verification.test.mjs`, `phase43-ux-feedback.test.mjs`, `phase44-roccella-ux-integration.test.mjs`, `phase45-field-toolkit.test.mjs`, `phase46-route-quality-pilot.test.mjs`, `phase48-roccella-coverage-mobile-ux.test.mjs`) per vincoli headless-browser nella sandbox Windows.*
- **ECC `code-reviewer`:** `APPROVE` — **0 Critical, 0 High, 0 Medium** (risolta anche l'unica nota Low su `genuinelyUnknownPercent` per singolo percorso in `scripts/phase443-measure-traces.mjs`).
- **Verifica HTTPS read-only su `https://lastrico-preview-443.campsh.workers.dev` (preview NON rideployata):**
  - `GET /`: HTTP `200`, `13.227` B, nessuna opzione Roma.
  - `GET /api/routes` Milano centro (`car` / `motorcycle` / `bicycle`): HTTP `200`, `x-lastrico-route-engine: durable-object`, `persistenceStatus: "available"`, `d1TilesStatus: "available"`, `d1TilesLoaded: 12 / 7 / 10`.
  - `GET /api/routes` Milano Metro esterna (San Donato → Monza, `car`): HTTP `200`, `26,14 km`, `smoothSurfaceMeters: 25.506`, `unknownSurfaceMeters: 466`, `d1TilesLoaded: 42`, attribuzione OSM ODbL 1.0 presente.
  - `GET /api/routes` Roma: HTTP `400` (rifiutata correttamente).
  - *Nota:* la preview online `lastrico-preview-443` esegue ancora il build pre-consolidamento (`evidenceSeparation.verifiedMeters`) perché non è stata rideployata senza autorizzazione esplicita.
