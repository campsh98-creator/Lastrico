# Fase 4.42: tracce del 27-29 novembre, correzioni e preview

Data: 1 dicembre 2026. Ramo `feat/anti-pave-main-integration`, commit di build `bea1c8c` (più `b33a800`, solo script di
rilascio). Nessun push, merge, deploy di produzione o modifica a preview esistenti.

## Preview

- https://lastrico-preview-442.campsh.workers.dev (Worker nuovo, versione `63e9a3ce-9311-4f7a-a0da-704f4766ae92`)
- Solo Durable Object `RouteEngine` e file statici. Niente D1, route, variabili o chiavi. Piano gratuito. Roma esclusa.
- Conseguenze: l'archivio osservazioni D1 risulta "non disponibile" e il traffico live non è configurato.
- Rimozione: `npx wrangler delete lastrico-preview-442`

## Risultati

| Problema | Esito |
| --- | --- |
| Ricalcolo da 21 km | Corretto nella selezione: con quei numeri sceglie i 10,3 km (+208 s). Provato offline e con provider simulato, non in strada. |
| Fondo sconosciuto | Non ridotto. Ora è indicato quando è fuori dalla zona con dati. |
| Ricalcoli ripetuti | Nessuna modifica: in entrambi i casi il veicolo aveva lasciato il primo percorso ricalcolato. |
| Diagnostica GPS | Corretta: un evento per occorrenza, anche leggendo le tracce vecchie. |
| Linea del percorso in anti-pavé senza alternativa | Corretta: era disegnata in grigio sbiadito (introdotto in `f8245a9`). |

Regola del percorso più corto (solo ricalcoli senza alternativa anti-pavé): almeno 3 km e 35% in meno, al massimo 240 s e
30% in più, almeno 2 km risparmiati per minuto, mai peggiore per pavé, fondo ignoto, rischio, inversioni o accessi, entro
il limite di tempo scelto. Le soglie sono valutazioni basate su un solo caso reale. Sui 12 insiemi di candidati senza
alternativa anti-pavé registrati nelle sei tracce cambia solo quello dei 21 km.

Fondo: nella ricostruzione offline il 98% dei metri sconosciuti del 29 novembre cade fuori dagli estratti OSM caricati
(centro di Milano); circa 808 m in un percorso mancano perché la compilazione scarta le vie con accesso a orario.

## Validazione

- Copia di rilascio senza Roma: 813 test, 804 superati, 8 saltati, 1 fallito (legge dati di Roma rimossi dalla copia;
  passa nel worktree completo).
- Controllo dei tipi superato; lint senza errori (55 avvisi); build riuscita.
- Smoke test HTTPS sulla preview: 18 superati su 18.
- Revisione del diff: nessun problema critico o alto; corretti i tre medi.
- Non eseguiti: browser mobile automatico e suite end-to-end (scelta per l'EDR aziendale), prova su iPhone, prova su
  strada.

## Da fare

1. Prova su iPhone fisico e in auto.
2. Estendere i dati sul fondo (richiede scaricare nuovi estratti OSM; da autorizzare e misurare sulle risorse).
3. Ricompilare le vie con accesso a orario: cambia anche i blocchi notturni, serve una decisione di prodotto.
4. `scripts/prepare-milan-release.mjs` su Windows richiede `core.autocrlf=false` e una junction per `node_modules`.
5. Offline, gli eventi "fuori percorso" e "ricalcolo fallito" si ripetono ancora (comportamento precedente).
