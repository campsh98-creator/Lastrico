# Osservazioni stradali persistenti

I dati OSM restano la base di geometria, accessi e sensi di marcia. I percorsi leggono anche le segnalazioni già verificate nel database D1 esistente e le nuove osservazioni attribuite della tabella `road_evidence`. Ogni osservazione conserva fonte, stato, materiale, confidenza, date e un eventuale allegato GPS. Il GPS documenta un passaggio: da solo non prova il materiale stradale. Nessun invio automatico della posizione.

Solo osservazioni verificate con confidenza almeno 0,7, compatibili con tutta la geometria del segmento OSM, modificano il calcolo. Il nome della strada non viene usato per applicare correzioni. In caso di conflitto tra asfalto e pietra si conserva prudenzialmente la pietra e si registrano entrambe le fonti. Una nuova asfaltatura in conflitto richiede una revisione esplicita dei dati OSM/osservazioni; non cancella automaticamente il rischio. Le segnalazioni in attesa e le sole tracce GPS non cambiano il fondo.

Ogni calcolo legge lo stesso insieme di osservazioni per tutte le alternative, anche fuori dal corridoio iniziale. La lettura è limitata a 1.000 osservazioni verificate e 1.000 segnalazioni verificate: oltre il limite la fonte interessata è dichiarata indisponibile, senza usare un sottoinsieme arbitrario come completo. I record sono indicizzati in memoria per segmento e celle, senza modificare le cache OSM condivise. Se il database o la migrazione non è disponibile, il percorso usa OSM e lo dichiara in `dataNotice` e `roadIntelligence.persistenceStatus`; una migrazione mancante lascia comunque utilizzabili le segnalazioni verificate esistenti.

## Importazione locale esplicita

Da questa cartella, usando Node già installato:

```powershell
node scripts/road-evidence.mjs import data/evidence/milan-ripamonti-pending.json outputs/road-intelligence.sqlite
node scripts/road-evidence.mjs trace percorso.json outputs/road-intelligence.sqlite
node scripts/road-evidence.mjs review osservazione-rivista.json outputs/road-intelligence.sqlite
node scripts/road-evidence.mjs export-sql osservazioni-verificate.json outputs/osservazioni.sql
```

`import` accetta un oggetto o una lista conforme a `RoadEvidence` (`lib/road-evidence.ts`); gli ID esistenti non vengono sovrascritti. `review` richiede lo stesso ID di un record in attesa e un record completo con stato `verified` o `rejected`, fonte e confidenza riviste dall'operatore. Conserva l'allegato GPS precedente se non sostituito esplicitamente. I record già verificati non vengono sovrascritti: una rettifica usa un nuovo ID con fonte che riferisce il record originale. Le osservazioni discordanti rimangono prudentemente conflittuali.

Il file SQLite locale è una raccolta preparatoria gratuita e non alimenta automaticamente il servizio D1. `export-sql` prepara dati da revisionare, senza inviarli. Per un futuro rilascio serve applicare `drizzle/0001_road_evidence.sql` al database D1 configurato e importare solo il SQL autorizzato. Questo intervento non applica migrazioni o scritture in produzione.

La raccolta corrente di Ripamonti è in attesa: non certifica il tratto e non trasforma il racconto dell'utente in un rilievo verificato. La traccia completa contiene posizioni personali e resta locale.
