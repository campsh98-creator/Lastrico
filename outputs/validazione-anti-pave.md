# Validazione — 28 novembre 2026

| Controllo | Risultato |
| --- | --- |
| Suite generale, `node --test tests/*.test.mjs` | 559 test: 526 passati, 25 falliti, 8 saltati |
| Controlli mirati su navigazione, selezione, evidenze, schede e Milano | 68 test: 67 passati, nessun fallimento, 1 controllo browser mobile saltato |
| TypeScript, `tsc --noEmit --incremental false` | Passato |
| Build vinext | Passata; avvisi sulle dimensioni dei bundle e classificazione statica delle rotte |
| Metadati migrazione, `drizzle-kit generate` | Snapshot 0001 completo; nessuna ulteriore modifica allo schema proposta |
| Replay traccia reale | 681 punti, 2 ricalcoli, 0 differenze nelle decisioni, arrivo riprodotto |
| Persistenza SQLite | Importati 6 record Ripamonti pending e 1 traccia GPS; test di riapertura da processi distinti passato |
| Generazione percorso da evidenza persistente | Test API con base iniziale unica: l'evidenza verificata causa una richiesta al provider con penalità e una deviazione con minore esposizione |
| Browser mobile / iPhone fisico | Non verificati |
| Smoke Cloudflare locale | Bloccato da EACCES su 127.0.0.1:9229 |
| Provider live / produzione | Non verificati; nessun deploy richiesto o eseguito |

La suite generale non è verde. I 25 fallimenti riguardano replay/diagnostica eseguiti come subprocessi con percorsi Windows, ricostruzione e integrità degli archivi OSM, test di artefatti di rilascio e dashboard. Non vengono dichiarati tutti preesistenti senza prova: una selezione di 19 test ripetuta sulla copia originale ha restituito 9 passati, 9 falliti, 1 saltato, riproducendo gli errori di fonti/ricostruzione.

I log completi restano nel workspace (`regression-final.log`, `targeted-final.log`, `typecheck.log`, `build.log`, `baseline-source-tests.log`). La traccia personale, il database che la contiene e la diagnostica dettagliata sono esclusi dal commit.

Il benchmark reale non dimostra una riduzione ulteriore del pavé nell'ultimo pool registrato: il minimo resta 128 metri. Le migliorie dimostrate sono conservazione della preferenza, rispetto del tempo extra autorizzato e riuso delle osservazioni verificate nel motore. La correzione fisica di Ripamonti/Corso Lodi resta da verificare sul posto.
