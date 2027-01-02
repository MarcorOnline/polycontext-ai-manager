# I tuoi PC: archivio su GitHub

Progetto approvato da Marco il 01/01/2027. Un repo GitHub **privato dell'utente** conserva ciò che PolyContext gestisce: formattando il PC si ritrova tutto, e più PC restano allineati. PolyContext non ha server, non gestisce account e non conserva token.

## Principi

1. **L'archivio non si pubblica.** `~/polycontext` resta con soli commit locali, mai push. Su GitHub va una copia portabile, costruita elemento per elemento. La cronologia locale, i percorsi del PC e gli elementi esclusi non escono.
2. **Ciò che arriva non è attivo.** Claude e Codex leggono l'archivio tramite collegamenti: scriverci significa attivare. Si scarica in un repo git separato e *bare* (`userData/cloud/repo.git`), si confronta e si crea un piano. Solo il piano scrive.
3. **Confronto a tre vie per elemento**: ultima versione concordata, questo PC, GitHub. Nessun merge di testo e nessuna AI nel meccanismo.
4. **Chi entra nell'account GitHub non deve poter eseguire codice sui PC da solo.** Skill nuove, script, server MCP, istruzioni globali ed eliminazioni di skill, server e istruzioni chiedono sempre un clic.
5. **I segreti non escono.** Un controllo prima di ogni invio ferma il singolo elemento, non tutta la sincronizzazione. I valori delle variabili non si sincronizzano: sul PC nuovo si elencano i nomi che mancano.
6. **Mai verso un repo pubblico.** Si controlla prima di ogni invio; nel dubbio non si invia.

## Elementi

| Chiave | Contenuto | Su GitHub |
|---|---|---|
| `skill:<nome>` | file della skill, destinazioni, default | `skills/<nome>/` |
| `mcp:<nome>` | definizione neutra, destinazioni, default | `mcp/<nome>.yaml` |
| `instructions:<nome>` | istruzioni globali e destinazioni | `instructions/<nome>.md` |
| `rules` | `rules.yaml` | `rules.yaml` |
| `scope:<repo>\|<elemento>` | eccezione `on` o `off` di un progetto | `polycontext.json` |
| `ignored:<id>` | esclusione con il suo motivo | `polycontext.json` |
| `setting:<nome>` | `SHARED_SETTINGS` (`src/shared/cloud.ts`) | `polycontext.json` |
| `plugin:<id>` | plugin installati per l'utente, per agente, con il marketplace | `polycontext.json` |

`polycontext.json` ha `format` (1): un formato più nuovo ferma la sincronizzazione e chiede di aggiornare. Le destinazioni, i default e i metadati stanno lì, sotto `items`. In `pcs` c'è il nome di ogni PC con l'ultimo invio.

La versione di un elemento è l'hash dei suoi metadati canonici e degli id dei blob git dei suoi file. Si confronta senza scaricare i contenuti. Il permesso di esecuzione non conta: su Windows non esiste, e chi invia da Windows conserva quello che c'è già.

**Non si sincronizza, e la UI dice perché**:

- skill in mirroring (un riferimento a una skill di un altro agente di quel PC);
- server MCP con percorsi assoluti del PC, salvo scelta dell'utente;
- elementi che l'utente tiene su questo PC (`settings.cloud.excluded`);
- elementi fermati dal controllo dei segreti o troppo grandi;
- `node_modules`, `.git`, `__pycache__`, `.DS_Store` dentro una skill. Una skill con collegamenti simbolici al suo interno resta fuori.

## Identità dei progetti

Dentro il PC tutto continua a usare i percorsi. La traduzione avviene solo al confine (`src/main/cloud/identity.ts`), quindi il formato dell'archivio non cambia.

- Repo con remoto: `github.com/owner/nome`, più `#sotto/cartella`. Host e percorso in minuscolo, senza credenziali, protocollo e `.git`. Il remoto si legge da `.git/config`, senza avviare git.
- Home: `~`. Cartella senza remoto: `local:<percorso>`, con `~/` se sta nella home.

Sull'altro PC l'id si risolve, nell'ordine, con la mappa scelta dall'utente (`userData/cloud/state.json`), con i progetti che hanno già eccezioni, con quelli dell'ultima scansione e, per `local:`, con lo stesso percorso se esiste. Più cartelle possibili o nessuna: l'eccezione aspetta e la UI chiede la cartella. Un'eccezione che qui non ha una cartella non si perde e non si considera eliminata.

## Flusso

1. **Collegamento.** Nome del repo (proposto `polycontext-library`). Con `gh` e l'accesso fatto lo crea Poly (`gh repo create --private`), altrimenti si apre `github.com/new` già compilato. L'accesso è quello di git (Git Credential Manager) o di `gh`, usato solo per quel comando. La finestra di accesso si apre solo su un clic; in background git non può chiedere nulla.
2. **Revisione.** Prima del primo invio si vede l'elenco di tutto ciò che salirebbe, con le spunte. Se il repo ha già contenuti si vede anche ciò che arriva: è il ripristino su un PC nuovo.
3. **Invio.** Dopo ogni modifica dell'archivio, con un'attesa di 30 secondi. Se intanto un altro PC ha inviato, si riscarica e si rifà il confronto, al più tre volte. Mai push forzato.
4. **Ricezione.** All'avvio, dopo le scansioni e ogni 15 minuti. Offline si riprova in silenzio.
5. **Applicazione.** Piano `cloud`, con backup e Annulla. Dopo, il riallineamento degli elementi del piano scrive nelle app come sempre.

### Applicazione automatica

`settings.cloud.auto`, accesa di default. Vale solo dopo la prima revisione e solo con il riallineamento automatico acceso. `autoApplies` (`src/main/cloud/merge.ts`) ammette:

- interruttori per progetto e default di elementi già presenti;
- esclusioni, anche tolte; regole e impostazioni condivise;
- skill già presenti in cui cambiano solo file `.md` (un `.txt` può essere `requirements.txt`), senza nuove chiavi nel frontmatter che danno permessi o avviano comandi (`allowed-tools`, `hooks` e simili) e senza comandi `` !`…` ``.

Tutto il resto aspetta un clic. Ogni applicazione automatica ha una notifica e un backup.

### Conflitti, rinvii ed eliminazioni

- **Conflitto**: cambiato qui e su GitHub. Si sceglie «Usa quella di GitHub» (piano) o «Tieni la mia» (diventa un invio).
- **Non ora**: la versione resta in sospeso finché non cambia da una delle due parti. Annullare un piano fa lo stesso: la versione vecchia non torna su GitHub da sola.
- **Eliminato altrove**: si propone, non si applica mai da solo. «Tieni qui» lo rimanda su GitHub.
- **Togliere da GitHub** un elemento già inviato: la versione attuale sparisce, la cronologia del repo la conserva, e la UI lo dice.

### Plugin

Un plugin installato su un altro PC si elenca con origine e comandi. **Installa** (o **Installa tutti**) li esegue con un clic, senza anteprima: `cloud.install` → `installPlugins` → `planMissingPlugins`. Prima dell'installazione nessuna copia locale permette di mostrare cosa contiene, quindi le garanzie sul contenuto di `planPlugin` qui non valgono, e chi entra nell'account GitHub può proporre un plugin: per questo l'origine è sempre in vista e non si installa mai da solo. I limiti sono in `docs/REGOLE.md` › Installazione e disinstallazione dei plugin. Installato in un agente, per l'altro c'è già `planPlugin`. Acceso o spento è una scelta di ogni PC: si conserva su GitHub ma non si propone. Id e marketplace passano da `PLUGIN_ID` e `marketSource`, altrimenti il comando non si mostra.

Gli interruttori personali dei plugin nei progetti (`.claude/settings.local.json`) viaggiano come `scope:`. Quelli nei file versionati arrivano già con il repo.

## Codice

| File | Compito |
|---|---|
| `src/shared/cloud.ts` | tipi condivisi |
| `src/main/cloud/gitStore.ts` | repo bare: scarica, legge, scrive, invia. Solo comandi git a basso livello: niente checkout, filtri o hook |
| `src/main/cloud/github.ts` | git e `gh`, creazione, controllo che il repo non sia pubblico |
| `src/main/cloud/identity.ts` | percorso ↔ id di un progetto |
| `src/main/cloud/secrets.ts` | controllo prima dell'invio |
| `src/main/cloud/snapshot.ts` | elementi di questo PC e loro lettura da GitHub |
| `src/main/cloud/merge.ts` | confronto a tre vie e `autoApplies` |
| `src/main/sync/planCloud.ts` | piano, applicazione e annullamento |
| `src/main/cloud/cloud.ts` | stato, collegamento, invio, ricezione, tempi |
| `src/renderer/src/views/CloudView.tsx` | vista «I tuoi PC» |

`userData/cloud/state.json` contiene le versioni concordate, i rinvii e la mappa dei progetti. Cancellarlo non perde nulla: il confronto riparte senza versione concordata e le differenze diventano conflitti. Succede lo stesso, di proposito, quando il repo è stato svuotato, quando l'archivio è in un'altra cartella o è stato rifatto da zero (`.polycontext-id` cambia). Se da un archivio sparisce insieme almeno metà degli elementi, e più di due, su GitHub restano, il confronto riparte da capo e la UI chiede. Sotto questa soglia una copia vecchia dell'archivio, rimessa al suo posto, vale come modifiche ed eliminazioni fatte dall'utente.

## Prove

Home finte, repo bare locali al posto di GitHub, git vero (`test/cloud-*.test.ts`), con due PC simulati: backup, ripristino, percorsi diversi, conflitti, eliminazioni, segreti, rinvii, annullamento e invii contemporanei. Sul PC reale solo letture e anteprime: non collegare un repo vero durante lo sviluppo.

## Fasi

Le tre fasi proposte (backup e ripristino, sincronizzazione, plugin e impostazioni) escono insieme nella 0.34.0. Fuori: condivisione con altre persone, host diversi da GitHub, login integrato con una GitHub App.
