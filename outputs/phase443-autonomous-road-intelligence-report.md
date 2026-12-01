# LASTRICO — Phase 4.43: Autonomous Road Intelligence (Relazione Finale)

**Data:** 2026-12-01  
**Branch di sviluppo:** `feat/phase443-autonomous-road-intelligence` (committato localmente, mai pushato; `main`, `feat/anti-pave-main-integration`, `lastrico-pilot`, `site-creator-d1`, `lastrico-preview-442`, `lastrico-preview-437`, `lastrico-free-test` e comportamento di Roma invariati)  
**Anteprima pubblica isolata:** https://lastrico-preview-443.campsh.workers.dev (`Version ID: 24baad73-2e5b-43a2-891d-6d9209dac8b9`)  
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

## 2. Codice e dati integrati nell'architettura esistente

- **Estrazione e compilazione tile:** [scripts/osm/extract_geofabrik_milan.py](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/scripts/osm/extract_geofabrik_milan.py), [scripts/osm/compile-d1-metro-tiles.mjs](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/scripts/osm/compile-d1-metro-tiles.mjs) (mantiene le strade `*:conditional`, estrae il delta esterno ai 117 tile statici + i segmenti mancanti nei 117 tile centrali, e suddivide gli statement SQL > 65 KB in `INSERT` + `UPDATE payload || ...` per rispettare il limite di 100 KB/statement di D1).
- **Valutazione AI & GPS matching offline:** [scripts/osm/evaluate_milan_surface_ai.py](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/scripts/osm/evaluate_milan_surface_ai.py), [scripts/osm/evaluate-gps-matching.mjs](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/scripts/osm/evaluate-gps-matching.mjs), [scripts/phase443-measure-traces.mjs](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/scripts/phase443-measure-traces.mjs).
- **Schema D1, persistenza & runtime (`/api/routes`):**
  - [db/schema.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/db/schema.ts), [drizzle/0002_road_intelligence_phase443.sql](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/drizzle/0002_road_intelligence_phase443.sql), [scripts/db-local-init.mjs](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/scripts/db-local-init.mjs): aggiunte `road_surface_tiles` (vincolo `length(payload) <= 950000`) e `road_surface_predictions` (`verification_status` limitato a `'probable' | 'unknown' | 'rejected'`).
  - [lib/d1-road-tiles.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/lib/d1-road-tiles.ts), [lib/road-evidence-store.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/lib/road-evidence-store.ts), [lib/road-intelligence-scoring.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/lib/road-intelligence-scoring.ts), [lib/surface-coverage.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/lib/surface-coverage.ts), [app/api/routes/route.ts](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/app/api/routes/route.ts): caricamento on-demand di `road_surface_tiles` + `road_surface_predictions`, separazione rigorosa `evidenceSeparation` (`verifiedMeters`, `probableMeters`, `unknownMeters`), mancata promozione automatica a `verified` / `confirmed_*`, e attribuzioni aggiornate in [NOTICE.md](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/NOTICE.md) e [docs/ROAD_INTELLIGENCE_LICENSING.md](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/docs/ROAD_INTELLIGENCE_LICENSING.md).
- **Guardrail preview:** [scripts/preview-isolated-config.mjs](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/scripts/preview-isolated-config.mjs) aggiornato per bloccare `lastrico-preview-442`, `lastrico-pilot` e `site-creator-d1` (`50683df2-b9fe-41f3-b542-638c7392f4f9`).
- **Dati/manifest versionati (zero binario/immagini):** [data/sources/milan-geofabrik-metro.manifest.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/data/sources/milan-geofabrik-metro.manifest.json), [data/sources/milan-d1-metro-tiles.manifest.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/data/sources/milan-d1-metro-tiles.manifest.json), [data/evidence/milan-ai-surface-predictions.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/data/evidence/milan-ai-surface-predictions.json).

---

## 3. Copertura strade sconosciute PRIMA / DOPO (10 tracciati GPS reali)

Misurazione effettuata offline su **10 tracciati GPS reali** (`trace-01`..`trace-10`, **30 percorsi**, **134.755 m** totali — file [outputs/phase443-baseline-traces.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/outputs/phase443-baseline-traces.json) vs [outputs/phase443-after-traces.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/outputs/phase443-after-traces.json)):

| Metrica (somma su 30 percorsi / 134.755 m) | PRIMA (solo 117 tile statici) | DOPO (Phase 4.43 D1 Metro + AI) | Variazione |
| --- | --- | --- | --- |
| Copertura nota verificata (`verifiedMeters`) | `86.075 m` (`63,88%`) | `132.446 m` (`98,29%`) | `+46.371 m` (`+34,41 pp`) |
| Superficie liscia verificata (`smoothMeters`) | `82.504 m` | `128.875 m` | `+46.371 m` |
| Pavé confermato (`confirmedPaveMeters`) | `3.491 m` | `3.491 m` | `0 m` |
| Pavé probabile statico (`probablePaveMeters`) | `80 m` | `80 m` | `0 m` |
| Predizioni AI (`probableMeters`) | `0 m` | `0 m` | `0 m` |
| **Superfici sconosciute (`unknownMeters`)** | **`48.680 m` (`36,12%`)** | **`2.309 m` (`1,71%`)** | **`-46.371 m` (`-95,26%`)** |
| Chiusure orarie condizionali (`*:conditional`) | `0 m` | `313 m` | `+313 m` |
| Feature abbinate / tile D1 caricati | `1.374` feature / `0` tile D1 | `1.590` feature / `64` tile D1 | `+216` feature |

I rimanenti `2.309 m` (`1,71%`) restano onestamente `unknown` perché effettivamente privi di tag `surface` in OSM e non vengono mai assunti come asfalto.

---

## 4. Precisione AI e incertezza residua

Dettaglio completo in [outputs/phase443-ai-evaluation.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/outputs/phase443-ai-evaluation.json):

- **Benchmark tenuto fuori su StreetSurfaceVis v1.0** (`776` immagini di test dopo split spaziale senza leakage, `leakageZero: true`):
  - Accuracy complessiva non filtrata: **`80,28%`** (`macroF1: 0,6206`, `Brier: 0,3313`, `ECE: 0,1389`).
  - Precision/Recall su `sett` (pavé) senza soglia: precision **`48,94%`** (`IC 95%: 35,28%..62,76%`), recall **`71,88%`** (`32` esempi).
  - Con soglia di confidenza `>= 0,70`: copertura **`46,65%`** (`362/776` accettati), accuracy **`95,86%`** e precision `sett` **`88,24%`** (`15/17`).
- **Valutazione su segmenti reali di Milano (Panoramax + KartaView senza token):**
  - Su **60 segmenti ground-truth OSM** interrogati, solo **5 segmenti** avevano immagini street-level disponibili (`12` immagini totali): `0/5` classificazioni argmax corrette (confidenza `0,3584..0,6064`, p.es. `sett` confuso con `paving_stones` o `asphalt`), nessuna sopra la soglia di accettazione (`>= 0,75`).
  - Su **40 segmenti `unknown`**, solo **1 segmento** (`osmWayId: 283660441`, `Panoramax`, `3` foto del 2010, confidenza `0,7548`) aveva immagini: il modello/gating si è astenuto e la riga è stata salvata con `verification_status = 'unknown'` e `material = null`.
  - **Limite principale:** la copertura gratuita senza token a Milano su Panoramax/KartaView è scarsa e talvolta datata, e il domain shift rispetto al dataset tedesco StreetSurfaceVis riduce l'affidabilità senza fine-tuning locale; la soglia conservativa impedisce falsi positivi sulle strade reali mantenendo separato ciò che è `unknown`.

---

## 5. Persistenza D1, storage e confronto matching GPS

- **Dataset D1 (`lastrico-preview-443-d1`):**
  - **`1.910` righe tile** (`1.793` tile esterni nell'area metropolitana + `117` delta sui tile statici centrali; `718.581` segmenti emessi, `2.433` segmenti con accesso condizionale, `11.787.831 m` noti / `3.962.898 m` sconosciuti nei tile compilati).
  - Dimensione payload JSON: **`53.359.636` byte (`50,89 MiB` / `53,36 MB`)**, dimensione massima singolo tile **`190.573` B** (`941_4550`), entro il limite riga e statement D1 tramite export suddiviso (`maxStmtBytes: 65.671`).
  - Database SQLite locale (`lastrico-cache/milan-metro.sqlite`): **`55.758.848` B (`53,18 MiB`)**.
  - Database D1 remoto verificato (`file_size` da `wrangler d1 list`): **`55.496.704` B (`52,93 MiB`)** su `500 MB` gratuiti; verifica integrità remota `tiles=1910`, `payloadBytes=53359636`, `allValidJson=1`, `preds=1 (unknown)`, `evidence=6 (pending)`, `reports=0`.
- **Miglioramento GPS matching** ([outputs/phase443-gps-matching.json](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/outputs/phase443-gps-matching.json)):
  - Sui **6.456 fix GPS in movimento** dei 10 tracciati reali (valutati offline): la corrispondenza entro 15 m è passata dal **`62,73%` (`4.050/6.456`)** al **`98,56%` (`6.363/6.456`)** (`p50=2,29 m`, `p90=5,21 m`, `p99=10 m`).
  - **Valhalla Meili benchmark** su 3 percorsi sintetici jitterati (±10 m): `34/34` (`89 ms`), `35/35` (`79 ms`), `40/40` (`79 ms`) punti agganciati. Raccomandazione architetturale: mantenere il matcher geometrico locale a latenza zero nel Worker e usare Valhalla Meili solo offline/diagnostica.

---

## 6. Test, verifiche e preview HTTPS

- **`tsc --noEmit`:** exit `0` (`0` errori, timeout 90s rispettato).
- **ESLint (`npm.cmd run lint`):** exit `0` (`0` errori, `55` warning preesistenti).
- **Build (`npm.cmd run build`):** exit `0` (`53,32 s` sul worktree; `15,37 s` sul pacchetto di rilascio isolato per Milano).
- **Test di regressione non-Chrome (`node --test` su 116 file su 123):** **`782` pass, `0` fail, `8` skip** (`790` test totali, `76,7 s`).  
  *Esclusi esplicitamente i **7 file headless Chrome** (`mobile-product-readiness.test.mjs`, `phase4181-ui-verification.test.mjs`, `phase43-ux-feedback.test.mjs`, `phase44-roccella-ux-integration.test.mjs`, `phase45-field-toolkit.test.mjs`, `phase46-route-quality-pilot.test.mjs`, `phase48-roccella-coverage-mobile-ux.test.mjs`) perché bloccati dalle restrizioni headless-browser nella sandbox Windows.*
- **Test specifici Phase 4.43 + isolamento rilascio:** [tests/phase443-road-intelligence.test.mjs](file:///C:/Users/domenico.campanella/.gemini/antigravity/worktrees/Lastrico/anti_pave_integration/tests/phase443-road-intelligence.test.mjs) **`5/5` pass**; `tests/experiments-isolation.test.mjs` su bundle di rilascio **`7/7` pass** (`344` file scansionati, `findRomeInBuild`: pulito).
- **Deploy Worker isolato & Smoke test HTTPS live su `https://lastrico-preview-443.campsh.workers.dev`:**
  - `GET /`: **HTTP `200`**, `text/html; charset=utf-8` (`13.242` B), nessuna opzione Roma presente.
  - `GET /api/routes` Milano centro (Ripamonti → Duomo): **HTTP `200`**, `x-lastrico-route-engine: durable-object`, `persistenceStatus: "available"`, `d1TilesStatus: "available"`, `d1TilesLoaded: 12`, `evidenceSeparation: { verifiedMeters: 4856, probableMeters: 0, unknownMeters: 88 }`.
  - `GET /api/routes` Milano Metro esterna (San Donato Milanese → Monza): **HTTP `200`**, `x-lastrico-route-engine: durable-object`, `persistenceStatus: "available"`, `d1TilesStatus: "available"`, **`d1TilesLoaded: 41`**, `smoothSurfaceMeters: 23647`, `unknownSurfaceMeters: 65`, `evidenceSeparation: { verifiedMeters: 23669, probableMeters: 0, unknownMeters: 65 }`, attribuzione OSM ODbL 1.0 esposta nel payload.
