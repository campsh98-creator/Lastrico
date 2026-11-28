# LASTRICO — anti-pavé e memoria stradale

Lavoro isolato sul ramo `fix/persistent-anti-pave-intelligence`, nella copia `outputs/anti-pave-work`. Nessun merge, push, deploy o modifica al database di produzione. Nessuna dipendenza a pagamento aggiunta.

La copia iniziale non esponeva un HEAD Git valido e la scrittura di `.git/HEAD.lock` era vietata. È stata quindi creata una copia completa del codice e degli artefatti già tracciati, con un commit di base autonomo. Il repository originale non è stato riconfigurato. Le modifiche possono essere trasferite mediante la patch fornita; il commit di base non è un antenato della repository remota.

## Cosa cambia

- La modalità desiderata rimane separata dall'esistenza di due geometrie diverse. Un ricalcolo senza alternativa conserva anti-pavé; anche una scelta esplicita del rapido viene conservata. Una risposta arrivata dopo un cambio di preferenza rispetta la scelta più recente.
- Il messaggio dopo il ricalcolo espone pavé residuo, fondo sconosciuto, ricerca incompleta e limiti di tempo/accesso. Non promette che siano stati esplorati tutti i percorsi possibili.
- Con un tempo extra esplicitamente autorizzato, un candidato con riduzione effettiva del disagio non viene scartato soltanto perché il vecchio punteggio attribuiva troppo peso ai minuti. Restano limiti di accesso, tempo e fondo sconosciuto. Test controllato: da 500 a 200 metri di esposizione con 3 minuti autorizzati; con 2,99 minuti il candidato resta escluso. È un risultato sintetico, non una misura su strada.
- Nuovo archivio SQLite/D1 di evidenze per segmento: materiale, fonte, confidenza, stato, data di osservazione quando disponibile e riferimenti GPS. Importazione esplicita, revisione e persistenza verificata attraverso processi separati. Il GPS da solo non verifica il materiale.
- Il calcolo legge le segnalazioni verificate esistenti e le evidenze persistenti, applicandole alla geometria OSM senza modificare direzioni o accessi. Lo stesso indice alimenta valutazione e ricerca delle alternative. I conflitti mantengono la provenienza e una scelta prudente; un'affermazione di asfalto non cancella silenziosamente pavé in conflitto.
- Nessuna promozione automatica delle segnalazioni a verificate. Nessun caricamento automatico dei tragitti. Archivio indisponibile o parziale dichiarato nella risposta.

## Test reale di Milano

Riproduzione di 681 rilevazioni, due ricalcoli, zero differenze nelle decisioni GPS e arrivo riprodotto. Conteggi delle tre versioni: 25/0, 25/0 e 128/365 metri di pavé noto/fondo sconosciuto.

Nella traccia l'obiettivo era già `safe` in tutti i passaggi: a cambiare era la modalità mostrata. Il nuovo comportamento corregge questa incoerenza; non sarebbe corretto attribuire tutta la regressione alla perdita della preferenza.

Ripamonti: circa 148 metri su quattro vie OSM risultano asfalto anche nelle fonti archiviate. La segnalazione di sanpietrini contraddice quei dati ma non contiene il punto esatto dell'osservazione. Sei possibili segmenti sono conservati come segnalazioni **pending**, insieme alla traccia nell'archivio locale privato. Non sono correzioni verificate.

Corso Lodi: il percorso registrato usa una carreggiata laterale classificata asfalto/cemento. Non sono stati introdotti divieti o penalità basati sul nome della strada. Nell'ultimo insieme di candidati nessuno riduce i 128 metri di pavé noto: l'alternativa con 301 metri in meno di fondo sconosciuto aggiunge 5 metri di pavé noto e 78 secondi. **Nessun miglioramento geometrico dimostrato per quel ricalcolo reale.** Servono una verifica localizzata della superficie e una nuova prova sul campo.

## Validazione e limiti

Esiti definitivi e comandi sono riportati nel riepilogo di validazione allegato. I test mirati verificano conservazione della modalità, generazione di una deviazione causata da un'evidenza verificata, selezione, conflitti, persistenza dopo riavvio e protezione delle carreggiate parallele.

La compilazione e il controllo TypeScript sono riusciti. La suite generale non è interamente verde: sono presenti problemi di ricostruzione degli archivi, impronte e percorsi Windows; una selezione ripetuta sul codice originale riproduce 9 fallimenti su 19 test (9 passati, 1 saltato). Non tutti i fallimenti generali sono stati attribuiti individualmente.

Verifica mobile end-to-end non completata: l'ambiente del browser non si avvia (`CODEX_CLI_PATH` non utilizzabile). Avvio locale Cloudflare per smoke bloccato da `EACCES 127.0.0.1:9229`; nessuna prova con provider live né su iPhone fisico. La migrazione D1 è preparata e testata localmente, non applicata in produzione. Le evidenze importate nel database SQLite locale non sono sincronizzate automaticamente con D1.

Il lavoro è pronto per revisione del codice, non per dichiarare risolti i test stradali o autorizzare un rilascio.
