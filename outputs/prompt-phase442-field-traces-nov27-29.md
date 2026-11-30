# Fase 4.42: problemi emersi dalle tracce del 27-29 novembre

## Ambito
1. Fondo "sconosciuto" su gran parte dei percorsi del 29 novembre.
2. Ricalcolo da 21 km dopo un'uscita mancata, con un'alternativa di 10 km disponibile.
3. Ricalcoli ripetuti a breve distanza.
4. Diagnostica GPS: eventi registrati due volte e contatori gonfiati.

## Limiti
- Si parte da `331b74e`, nello stesso worktree. Nessun nuovo worktree, merge o modifica di produzione.
- Nessuna modifica alle preview esistenti né al database D1 pilota. Solo piano gratuito.
- Le tracce restano in Download: mai nel repository, in un report con coordinate o in servizi esterni.
- Restano invariati i miglioramenti anti-pavé e D1 già validati.
- Mai dichiarare asfalto un fondo senza dati: "sconosciuto" non significa liscio.

## Criteri di accettazione
- Ogni correzione ha un test che fallisce prima e passa dopo.
- Le sei tracce si rileggono senza differenze nelle decisioni GPS, salvo cambi intenzionali e spiegati.
- Un ricalcolo non baratta mai riduzione di pavé noto o regole di accesso con un percorso più corto.
- La diagnostica conta un evento per ogni occorrenza, anche leggendo le tracce vecchie.

## Verifiche
- `node --test` sui file di test, in primo piano. Controllo dei tipi e lint.
- Build completa, suite end-to-end e browser: in CI Linux, oppure in locale solo dopo conferma (nota EDR).
- Confronto dei fallimenti della suite con `331b74e`, per non attribuire regressioni preesistenti.

## Condizioni di rilascio
- Preview solo su un Worker nuovo con nome non ancora usato, senza D1 e senza segreti di produzione.
- Controllo a secco dei binding prima della pubblicazione; poi smoke test dell'URL HTTPS.
- Da verificare su iPhone fisico dall'utente; nessuna affermazione su comportamento in strada senza prova.
