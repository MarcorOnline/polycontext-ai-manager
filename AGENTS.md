# PolyContext — istruzioni per agenti

App desktop (Electron + React/TS) che inventaria, profila e sincronizza skill, plugin, istruzioni e server MCP tra Claude Desktop, Codex Desktop e Orca. Architettura e roadmap: `docs/ARCHITECTURE.md`.

## Comandi

- `npm run dev` — avvia l'app in sviluppo (hot reload del renderer).
- `npm run typecheck` — controllo tipi di main/preload e renderer.
- `npm test` — test vitest (scanner, profiler MCP con server fixture, account e profili di Orca che non si caricano insieme, sincronizzazione di skill e MCP e interruttori per repo di skill, MCP e plugin, uso delle skill e dei server MCP da cronologie finte, regole e suggerimenti per progetto, default per l'utente e skill incluse con Codex, adozione spenta di default e protezione della home, skill locali da portare fuori con index di git e origine, server MCP copiati nei `.mcp.json` di più progetti, rimozione dei server MCP gestiti da tutte le app con backup e ripristino, installatori che riscrivono una skill già portata fuori, avviso per le skill con lo stesso nome di un plugin acceso nel repo, strumenti di lettura e di proposta e server MCP del copilota, disinstallazione dei plugin di Claude con un comando finto, backup e ripristino, piano di `rules.yaml` e segnale locale del copilota, modelli ammessi e domande e richieste dell'assistente AI costruite dall'inventario, frasi di Poly e fasi della scansione, chat del copilota con un Claude Code finto e i piani proposti nella chat, motore Codex con un `codex app-server` finto, su una home finta).
- `npm run scan` — esegue lo scanner da terminale e stampa un riepilogo, senza UI.
- `npm run sync:dry` — candidati all'adozione (skill, istruzioni, MCP) e anteprima di un piano sui percorsi reali, con archivio temporaneo. Non applica nulla. Con `POLYCONTEXT_ROOTS="C:/a;D:/b"` scansiona anche i progetti, per le skill locali copiate in più progetti.
- `npm run dist` — installer (NSIS su Windows).
- `node scripts/make-icon.mjs` — rigenera le icone in `resources/`.

Solo in sviluppo (ignorate nell'app installata):

- `POLYCONTEXT_USERDATA=<dir>` — cartella dati separata, per non toccare quella reale.
- `POLYCONTEXT_SNAPSHOT_DIR=<dir>` — l'app scansiona, salva uno screenshot per scheda ed esce. Con una cartella dati vuota cattura l'onboarding. Usalo per verificare modifiche alla UI: `npm run build && POLYCONTEXT_USERDATA=… POLYCONTEXT_SNAPSHOT_DIR=… npx electron .`
- `POLYCONTEXT_FAKE_COPILOT=1` — il copilota usa un Claude Code finto (`src/main/copilot/fake.ts`): niente processi, niente abbonamento. Con `POLYCONTEXT_SNAPSHOT_DIR` aggiunge gli screenshot del copilota. Gli screenshot di Poly (`22-poly-*`) ci sono sempre: la mascotte comandata a mano, senza scansione in background.
- `POLYCONTEXT_CLAUDE=<percorso>` — il Claude Code da usare, al posto della ricerca (`~/.local/bin`, PATH).
- `POLYCONTEXT_CODEX=<percorso>` — il Codex da usare, al posto della ricerca (app Codex, `~/.local/bin`, PATH). Con `POLYCONTEXT_FAKE_COPILOT=1` Codex risulta non installato.
- Se lanci da un terminale Orca, togli `CLAUDE_CONFIG_DIR` dall'ambiente: il resolver la ignora comunque, ma altri strumenti no.

## Branch e release

- Si sviluppa su `develop`; ogni push lì e ogni pull request passano da typecheck e test (`.github/workflows/ci.yml`).
- `main` riceve solo i merge da `develop` pronti per uscire. Ogni push su `main` pubblica su GitHub la release con l'installer Windows per la versione di `package.json` (`.github/workflows/release.yml`), se il tag `v<versione>` non esiste già: per una release nuova alza prima la versione.

## Regole

- Ogni percorso di sistema passa da `src/main/paths/resolver.ts`. Non scrivere `%APPDATA%` o `~/.claude` altrove: i percorsi reali variano (Claude Desktop MSIX usa `%LOCALAPPDATA%\Claude-Data\claude_*`, Orca usa `%APPDATA%\orca`).
- I file interni di Orca (`claude-profiles/*/home`, `codex-accounts/*/home`, `codex-runtime-home/home`) sono in sola lettura: l'app li legge e segnala il drift, non li scrive.
- La sincronizzazione scrive solo tramite piani approvati (`planX` → `apply` con gli id scelti) e sposta in backup ciò che sovrascrive. Non applicare piani sulle cartelle reali durante test o prove: usa `test/sync.test.ts` e `test/scope.test.ts` (home finta) o `npm run sync:dry`.
- Le cronologie delle chat (`~/.claude/projects`, `~/.codex/sessions`) si leggono in sola lettura e se ne salvano solo nomi di skill, cartelle e orari, mai il testo delle conversazioni.
- Le regole (`~/polycontext/rules.yaml`, `src/main/rules/`) propongono e non scrivono mai: un suggerimento si applica solo come piano di `planScope`. Il file lo scrive solo il piano `planRules`, proposto dal copilota con `proponi_regole`: valida le regole, mette il file di prima nel backup e lo riscrive intero; nessun editor nella UI.
- Lo scanner non avvia mai processi. Solo il profiler MCP avvia server, e solo su azione esplicita dell'utente, con timeout e chiusura dell'intero albero processi. Il copilota (nella UI «Poly · Assistente AI») è aperto all'avvio: con il pannello aperto cerca il motore scelto (Claude Code o Codex) e ne legge i modelli; una conversazione parte solo quando l'utente scrive, preme una domanda o Analizza, o preme Installa o Accedi.
- Il piano di disinstallazione dei plugin (`planUninstall`, solo plugin di Claude) è l'unico piano che avvia un processo: applicarlo esegue `claude plugin uninstall <id> --scope <scope> --keep-data`, sempre e solo su clic dell'utente su Applica, dopo aver copiato nel backup `settings.json` o `settings.local.json` dello scope e `installed_plugins.json`. Il comando arriva al motore come `runClaude` (stesso eseguibile e stesso ambiente del copilota, senza `CLAUDE_CONFIG_DIR` e `CODEX_HOME`); nei test è finto (`test/uninstall.test.ts`), e sul PC reale si prova solo l'anteprima.
- Il segnale locale del copilota (`src/main/copilot/signal.ts`) si calcola senza agente da suggerimenti, skill doppie e candidati all'adozione, e conta solo il nuovo rispetto all'ultima analisi (`userData/copilot/analysis.json`, solo identificativi). Il pulsante Analizza manda al copilota un messaggio preparato, sempre e solo su clic.
- Il copilota (`src/main/copilot/`) è il Claude Code o il Codex installato, scelto per ogni conversazione nuova (`settings.copilot.engine`), isolato. Claude: cartella di lavoro dedicata, `settingSources: []`, `skills: []`, `strictMcpConfig`, solo gli strumenti di PolyContext e la ricerca web, `permissionMode: 'dontAsk'`; modelli ammessi solo Opus e Fable (`bestModels`), Opus preselezionato. Codex (`codex.ts`, `codex app-server`): stessa cartella, `sandbox: read-only`, `approvalPolicy: never`, approvazioni sempre rifiutate, e il `config` della sola sessione di `codexIsolation` (server MCP dell'utente spenti uno per uno, shell, app, plugin, hook e skill spenti); mai scrivere in `config.toml` per isolarlo. Modelli ammessi solo dell'ultima generazione (`bestCodexModels`), il predefinito preselezionato. I pulsanti «Chiedi a Poly» e le domande iniziali (`src/renderer/src/copilot/prompts.ts`) scrivono nella casella della chat, non mandano mai. Non scrive mai da sé: gli strumenti `proponi_*` creano piani che compaiono nella chat, e li applica solo l'utente con un clic. Nei test usa un `runQuery` finto (`test/copilot-chat.test.ts`) e un app-server finto (`test/copilot-codex.test.ts`); la prova reale si fa solo con domande e piani in anteprima, senza applicare.
- Poly, la mascotte (`src/main/mascot/`), è solo una finestra: nessun processo, nessun preload, nessun accesso a Node. Compare solo se una scansione parte con PolyContext non in primo piano, e mostra solo nomi di fase, le ultime due parti delle cartelle root e un conteggio di novità, mai contenuti di file. Si spegne da Impostazioni (`mascot`).
- Valori di `env`, header e token non finiscono mai in log, cache o UI in chiaro: passano da `maskSecrets`. L'archivio di sincronizzazione contiene solo nomi di variabili d'ambiente, mai valori (`literalSecrets` in `src/main/sync/mcp.ts` blocca il resto).
- Niente chiavi API: il copilota usa il login e l'abbonamento del Claude Code installato; i token Claude sono stime.
- I tipi condivisi main↔renderer stanno in `src/shared/types.ts`; l'API IPC è dichiarata una sola volta in `src/preload/api.d.ts`.
- Testo della UI in italiano e in inglese, scritto nello stesso punto con `tr('italiano', 'English')` di `src/shared/i18n.ts`. Nel main `tr` va solo dentro funzioni, mai in costanti di modulo. I testi per il modello (prompt di sistema, descrizioni degli strumenti) restano in italiano, tranne le istruzioni sulla lingua della risposta. I test girano in italiano. Il README c'è in inglese (`README.md`) e in italiano (`README.it.md`): si aggiornano insieme.
