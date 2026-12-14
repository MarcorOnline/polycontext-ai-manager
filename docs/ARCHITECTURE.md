# Architettura

## Obiettivo

Controllo completo su skill, plugin, istruzioni e server MCP visti da Claude Desktop, Codex Desktop e Orca; riduzione del contesto sprecato; allineamento dei tre strumenti sulle stesse repo.

## Processi

| Processo | Ruolo |
|---|---|
| main (Node) | resolver percorsi, scanner, profiler MCP, scheduler, tray, settings, (M2) sync e watcher, (M3) rule engine, (M4) agente |
| preload | bridge IPC tipizzato (`window.api`), `contextIsolation` attivo, renderer in sandbox |
| renderer (React) | Onboarding, Dashboard, Inventario, MCP Profiler, Progetti, Impostazioni |

## Modello dati

- **Location**: un percorso noto (file o cartella) con livello (`machine` / `user` / `project`), formato e **consumatori**: le app che lo leggono (`claude`, `codex`, `orca-claude`, `orca-codex`). Una location può essere `readonly` (file interni di Orca). Le location dentro una home di Orca portano l'`account` (id di `claude-profiles/<id>` o `codex-accounts/<id>`, l'id breve anche nell'etichetta): Orca avvia ogni sessione con una sola home (`CLAUDE_CONFIG_DIR` o `CODEX_HOME = accountHomePath`, verificato nel codice di Orca l'11/12/2026), quindi le location di account diversi non si caricano mai insieme.
- **Instance**: un elemento trovato in una location: skill, server MCP, file istruzioni, plugin. Porta hash del contenuto, percorso reale (risolti junction e symlink), stato attivo o disattivo, peso in token.
- **Entity**: le istanze raggruppate per tipo e nome. Lo stato dell'entità deriva dal confronto delle istanze:
  - `collegato`: più percorsi, stesso percorso reale (junction o symlink);
  - `duplicato`: copie fisiche con lo stesso hash;
  - `divergente`: stesso nome, contenuto diverso;
  - `ok`: istanza unica.

  La stessa copia in account diversi di Orca (stesso posto nella home, stesso hash) conta una volta sola: non rende l'entità duplicata. Il conto del contesto di Orca · Claude e Orca · Codex (`appBudget`) si fa un account alla volta: i totali sono quelli dell'account che carica di più, e «caricata due volte» vale solo dentro la stessa home.
- **Visibilità**: le app di un'entità sono l'unione dei consumatori delle sue location attive.

## Peso sul contesto

| Tipo | Sempre in contesto | Su richiesta |
|---|---|---|
| Skill | frontmatter (`name` + `description`) | corpo di `SKILL.md` |
| Istruzioni | file intero e import `@path` risolti | — |
| MCP | schemi di tutti i tool (`tools/list`), misurati dal profiler | — |

I token sono contati con `o200k_base` (formato function di Codex). Per Claude si usa una stima `o200k × fattore`, segnalata in UI con "≈". Il conteggio esatto con `count_tokens` dell'API Anthropic è stato tolto l'11/12/2026 insieme alle chiavi: la stima basta.

## Percorsi (Windows, rilevati sul PC; macOS e Linux hanno equivalenti nel resolver)

| App | Percorso |
|---|---|
| Claude Desktop | `%LOCALAPPDATA%\Claude-Data\claude_*\claude_desktop_config.json` (MSIX), fallback `%APPDATA%\Claude\` |
| Claude Code (in Desktop) | `~/.claude/` (`settings.json`, `skills/`, `plugins/installed_plugins.json`, `CLAUDE.md`), `~/.claude.json` |
| Codex Desktop | `~/.codex/` (`config.toml`, `AGENTS.md`, `skills/`, `plugins/cache/`), `~/.agents/skills/` |
| Orca → Claude | `%APPDATA%\orca\claude-profiles\<id>\home\` (junction verso `~/.claude` tranne `settings.json` e `.claude.json`) |
| Orca → Codex | `%APPDATA%\orca\codex-accounts\<id>\home\` (un account per cartella: `config.toml`, `skills/`, `AGENTS.md` propri, resto in junction verso `~/.codex`); `%APPDATA%\orca\codex-runtime-home\home\config.toml` contiene solo voci di fiducia. Il resolver legge tutte le home in `codex-accounts` (`codex-runtime-home` solo se non ce ne sono). Orca riporta in `config.toml` dell'account le voci aggiunte a `~/.codex/config.toml` ma non toglie quelle rimosse |
| Progetto | `.claude/`, `.agents/skills/`, `.codex/config.toml`, `.mcp.json`, `AGENTS.md`, `CLAUDE.md`, `.orca/` |
| Macchina | `C:\Program Files\ClaudeCode\managed-*.json`, `C:\ProgramData\ClaudeCode\`, `/etc/codex/` |
| Altri strumenti (sola lettura) | OpenCode `~/.config/opencode/` (anche su Windows), Cursor `~/.cursor/`, GitHub Copilot `~/.copilot/`, Antigravity `~/.gemini/`: vedi "Altri strumenti di coding" |

### macOS (prova del 12/12/2026)

VM VMware con macOS 14.8 (Intel), raggiunta con `ssh mac-sonoma`, con Claude Code, Codex 0.177 (npm), Node 24 e Orca 1.4.278. Typecheck e test passano (uno saltato, solo Windows); scansione e `sync:dry` senza errori; resolver con i percorsi giusti (`~/Library/Application Support/Claude`, `~/Library/Application Support/orca`); l'app parte anche da ssh e produce gli screenshot. Corretti quel giorno:

- `test/setup.ts` fissa anche `TMPDIR`: su macOS `os.tmpdir()` è sotto `/var`, che è un link a `/private/var`;
- adozione di una skill spenta di default in un progetto raggiunto attraverso un link (junction su Windows, `/var` o una cartella di sviluppo collegata su macOS): il controllo dei repo confrontava il percorso non risolto con quello reale della copia e dava un falso conflitto "skill con lo stesso nome" (`test/linked-project.test.ts`);
- un'app avviata da Finder o dal Dock riceve un PATH minimo: all'avvio, su macOS e Linux, si aggiungono in fondo le cartelle note che esistono (`~/.local/bin`, Homebrew, `/usr/local/bin`, `prefix` di `~/.npmrc`, `~/.npm-global/bin`, l'ultima versione di nvm, Volta, Bun, Cargo), senza avviare la shell dell'utente (`src/main/core/toolPath.ts`). Serve a copilota e profiler (Codex installato con npm, `node` degli script, `npx` e `uvx`). Provato sulla VM con il PATH del Dock: Codex trovato e versione letta; con Node in una cartella fuori da queste serve `prefix` in `~/.npmrc`;
- un clic sull'icona nel Dock riapre la finestra chiusa (`app.on('activate')`).

Installer macOS (12/12/2026): `electron-builder.yml` crea un solo dmg universal (x64 + arm64). L'app non ha moduli nativi, quindi un Mac Intel crea anche la parte Apple Silicon. Senza Developer ID la firma è ad-hoc (`identity: "-"`, necessaria su Apple Silicon) con `hardenedRuntime: false`, che con la firma ad-hoc bloccherebbe i framework di Electron; niente notarizzazione, quindi Gatekeeper lo rifiuta (`spctl`: rejected) e al primo avvio serve Apri dal menu contestuale. Release: job `mac` su `macos-latest` in `release.yml`. Provato sulla VM: dmg di 240 MB (app di 526 MB), `lipo` x86_64 e arm64 sull'eseguibile e su Electron Framework, `codesign --verify --deep --strict` valido, Claude Code del SDK escluso, app copiata dal dmg in `~/Applications` e avviata con `open` (come da Finder): processo renderer partito, chiusura pulita; la finestra e il blocco di Gatekeeper su un file scaricato restano da vedere nella sessione grafica. La parte arm64 non è provata su un Mac Apple Silicon.

Da provare con una sessione grafica: il copilota vero (via ssh il portachiavi è bloccato, Claude Code risulta non collegato), gli account di Orca (`claude-profiles/` e `codex-accounts/` nascono solo aggiungendoli dall'interfaccia; finché mancano Orca · Claude conta 0 token) e l'avvio all'accesso su un'app installata.

## Altri strumenti di coding (sola lettura, dal 12/12/2026)

OpenCode, Cursor, GitHub Copilot (CLI) e Antigravity compaiono come app solo se esiste la loro cartella (`ResolvedPaths.tools`, `TOOL_APPS` in `src/shared/types.ts`). PolyContext legge le loro cartelle e conta cosa caricano; non ci scrive, non ci sono piani per loro e le loro cartelle nella home sono segnate "sola lettura". Come per `CLAUDE_CONFIG_DIR`, `OPENCODE_CONFIG_DIR` e `COPILOT_HOME` si ignorano. Senza nessuno di questi strumenti l'inventario e la UI restano quelli di prima.

| Strumento | Cartelle proprie | Cartelle condivise che legge |
|---|---|---|
| OpenCode | `~/.config/opencode/` (`AGENTS.md`, `skills/`, `opencode.json(c)`), nel progetto `.opencode/skills/`, `opencode.json(c)`, `.opencode/opencode.json(c)` | `~/.agents/skills`, `~/.claude/skills` (anche `synced/`), `.agents/skills`, `.claude/skills`, `AGENTS.md`; `CLAUDE.md` solo se manca `AGENTS.md`, nella home e nel progetto |
| Cursor | `~/.cursor/` (`skills/`, `mcp.json`, `projects/<cartella>/mcp-disabled.json`), nel progetto `.cursor/skills/`, `.cursor/mcp.json` | `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills` e le stesse nel progetto, `AGENTS.md` |
| GitHub Copilot | `~/.copilot/` (`skills/`, `mcp-config.json`, `copilot-instructions.md`), nel progetto `.github/skills/`, `.github/copilot-instructions.md`, `.github/mcp.json` | `~/.agents/skills`, `.agents/skills`, `.claude/skills`, `.mcp.json`, `AGENTS.md`, `CLAUDE.md` |
| Antigravity | `~/.gemini/` (`GEMINI.md`, `AGENTS.md`, `config/skills/`, `config/mcp_config.json`), nel progetto `GEMINI.md`, `.agents/mcp_config.json` | `.agents/skills`, `AGENTS.md` |

- **OpenCode verificato** con la versione 2.4.1 su Windows (`opencode debug paths`, `opencode api skill.list`, `mcp.list`, `config.get`): le skill che PolyContext conta sono quelle che elenca OpenCode, tranne le tre incluse nell'app (OpenCode, Report, Browser). Una skill con lo stesso nome si carica una volta sola, e vince la famiglia di cartelle, a prescindere dal livello: `.opencode`, poi `.agents`, poi `.claude` (una skill utente in `~/.agents/skills` vince su quella del progetto in `.claude/skills`). I server MCP stanno solo in `opencode.json(c)`: forma 1 `mcp.<nome>` con `enabled: false`, forma 2 `mcp.servers.<nome>` con `disabled: true`; `command` è un array, le variabili sono in `environment` e `{env:X}` si espande al caricamento. Non legge `.mcp.json` né `~/.claude.json`. Il ripiego su `CLAUDE.md` viene dalla documentazione, non è verificato.
- **Verifiche del 12/12/2026 con le CLI, senza accesso, su una home finta, su Windows e sulla VM macOS** (OpenCode 2.5.1, Cursor CLI 2026.12.10, Antigravity CLI `agy` 1.5.30):
  - OpenCode: stesso comportamento sui due sistemi; nella stessa famiglia di cartelle vince la copia del progetto (`.agents` e `.opencode`), e `~/.codex/skills` non lo legge.
  - Cursor (`cursor-agent mcp list`, `disable`, `enable`): legge `~/.cursor/mcp.json` e `.cursor/mcp.json` del progetto, non `.mcp.json`; ignora `disabled` nel file. Spegne i server, anche quelli utente, progetto per progetto in `~/.cursor/projects/<cartella>/mcp-disabled.json`, dove la cartella è il percorso con ogni gruppo di caratteri non alfanumerici diventato `-` (`cursorProjectSlug`); su macOS il percorso è quello reale (`/tmp` → `/private/tmp`), quindi lo scanner prova entrambi. Lo scanner li conta come eccezioni del repo per Cursor. I server del progetto aspettano un'approvazione (`mcp-approvals.json`, nome più un hash): come per `.mcp.json` di Claude, si contano. Su macOS via ssh la CLI si ferma sul portachiavi bloccato: `AGENT_CLI_CREDENTIAL_STORE=memory` lo evita.
  - Antigravity (`agy mcp add`, `list`, `disable`): `~/.gemini/config/mcp_config.json` con `mcpServers`, `serverUrl` per i server remoti e `disabled`; valori di `env` scritti come sono. `agy mcp list` non mostra `.agents/mcp_config.json` del progetto: quel file resta da confermare.
  - Le skill di Cursor e Antigravity e tutto Copilot seguono ancora la documentazione: nessuna CLI elenca le skill senza passare dal modello, che chiede un accesso. Antigravity accetta nei suoi `mcp_config.json` solo valori letterali, quindi più avanti riceverà al massimo skill e istruzioni.
- **Conto del contesto** (`src/shared/budget.ts`): per questi strumenti una skill o un server MCP con lo stesso nome conta una volta sola, nell'ordine di famiglia di ogni strumento e, a parità, prima il progetto; per loro non ci sono mai "skill caricate due volte". Valgono anche le skill spente solo per Claude (`skillOverrides`) o solo per Codex (`[[skills.config]]`) e i server di `.mcp.json` non approvati in Claude; le skill incluse con Codex (`.system`) le carica solo Codex. I token sono o200k.
- Nello scanner la fase si chiama `tools`; i segni di progetto `.opencode`, `opencode.json(c)`, `.cursor` e `GEMINI.md` contano solo se lo strumento è installato. Test: `test/tools.test.ts`.
- **Prossimi passi** (decisione di Marco del 12/12/2026): OpenCode come primo strumento in scrittura (server MCP tradotti in `opencode.json`; skill e istruzioni gli arrivano già da `~/.agents/skills` e `~/.claude/skills`), poi Cursor e Copilot, Antigravity solo per skill e istruzioni. Gemini CLI, Roo Code e Devin Desktop restano fuori; Zed, Kiro, Junie, Amp, Factory e Warp al più in sola lettura.

## Profiler MCP

1. Solo su azione esplicita (pulsante globale o per singolo server).
2. Trasporti: `stdio` (`command`, `args`, `env`, `env_vars`) e HTTP. Per HTTP prova Streamable HTTP e ripiega su SSE in caso di 404/405.
3. `initialize` → `notifications/initialized` → `tools/list` (→ `prompts/list` se dichiarato), tramite l'SDK MCP ufficiale.
4. Timeout rigido (8 s, configurabile). Alla fine, o allo scadere del timeout, chiude l'intero albero processi: `taskkill /T /F` su Windows, discesa ricorsiva di `pgrep -P` su POSIX.
5. stderr ed errori passano da `maskSecrets`. Gli errori sono classificati: `auth`, `timeout`, `spawn`, `protocol`.
6. Cache per hash della configurazione (env e header inclusi), in `userData/mcp-profile-cache.json`.

## Scheduler e avvio

- Al primo avvio un wizard chiede le root dei progetti (propone le cartelle rilevate).
- Ri-scansione ogni N minuti (default 30) e su richiesta. La finestra chiusa resta nella tray.
- Avvio automatico all'accesso (default attivo) con `--autostart`: niente finestra, solo tray, prima scansione dopo un ritardo (default 120 s).
- Poly, la mascotte (`src/main/mascot/`, dall'11/12/2026 su richiesta di Marco): se una scansione parte con PolyContext non in primo piano (in tray, ridotta o dietro un'altra finestra), compare nell'angolo in basso a destra. È una finestra piccola, trasparente, sempre in primo piano, che non prende il focus e lascia passare i clic fuori da sé. Sono i tre cerchi dell'icona con gli occhi: mentre cerca si dondola e si guarda intorno, con una lente. Un fumetto dice la fase (`ScanPhase` dallo scanner: Claude, Orca, Codex, progetti con le ultime due parti della root) e alla fine le novità rispetto alla scansione precedente (`scanNews`: suggerimenti, skill doppie, candidati all'adozione). Resta almeno 3,5 s, sparisce da solo dopo 5 s, o 10 s se ci sono novità, e non mentre il mouse è sopra. Un clic apre PolyContext, × lo nasconde. Pagina in `data:` senza preload né Node: parla col main cambiando il titolo. Si spegne da Impostazioni › Background e avvio (`Settings.mascot`, acceso di default).

## Casi reali gestiti dallo scanner

- Le skill dei plugin si cercano solo in `skills/<nome>/SKILL.md`: le sottocartelle come `skills/v1/` non vengono caricate dalle app e non vanno contate. Si scende di livello solo in `synced/<bucket>/` (skill di claude.ai) e in `.system/` (Codex).
- Un symlink relativo dentro `~/.claude/skills` si rompe quando la cartella viene vista attraverso la junction di Orca: viene segnalato come "link non risolvibile". Su Windows `fs.access` non basta a rilevarlo, perché controlla il reparse point e non il bersaglio: serve `stat`.
- `CLAUDE_CONFIG_DIR` e `CODEX_HOME` vengono ignorate: descrivono l'ambiente del processo che scansiona, non quello delle app desktop.
- I plugin installati ma assenti da `enabledPlugins` sono considerati attivi e generano una segnalazione.
- Le sequenze lunghe senza spazi, o di soli spazi, come un'immagine in base64 dentro una SKILL.md o una riga minificata, si contano a blocchi di 128 caratteri. Il tokenizer le tratta come un pezzo unico e il suo tempo cresce col quadrato della lunghezza: 20.000 caratteri richiedevano circa 28 s. Il conto cambia di pochi token per sequenza (`src/main/core/tokens.ts`).
- I conteggi dei token sono messi in cache per hash del contenuto: la prima scansione delle due root richiede circa 5 s, le successive circa 1,7 s.

## Sincronizzazione (M2)

Codice in `src/main/sync/`: `fsops.ts` (link, hash, spostamenti), `store.ts` (manifest, git, stato, registro, backup), `mcp.ts` (formati MCP e scritture mirate nelle configurazioni), `engine.ts` (stato, piani, applicazione, watcher).

**Archivio** (`settings.ssotPath`, default `~/polycontext`), creato alla prima adozione e versionato con git (solo commit locali, mai push):

```
polycontext.yaml          cosa è gestito e dove è collegato
skills/<nome>/            sorgenti delle skill
instructions/AGENTS.md    istruzioni globali
mcp/<nome>.yaml           server MCP in formato neutro, senza segreti
.gitattributes            * -text (byte esatti: gli hash non cambiano)
```

**Destinazioni** (solo cartelle scrivibili; le home interne di Orca restano escluse):

| Id | Percorso | Chi la vede | Collegamento |
|---|---|---|---|
| `claude` | `~/.claude/skills/<nome>` | Claude, Orca·Claude (la sua home è una junction su `~/.claude`) | junction / symlink assoluto |
| `agents` | `~/.agents/skills/<nome>` | Codex, Orca·Codex | junction / symlink assoluto |
| `codex` | `~/.codex/skills/<nome>` | solo Codex Desktop (non Orca·Codex, che ha una `skills/` propria) | junction / symlink assoluto |
| `codex-agents` | `~/.codex/AGENTS.md` | Codex | symlink a file, se no hardlink, se no copia |
| `claude-md` | `~/.claude/CLAUDE.md` | Claude, Orca·Claude | riga di import `@~/polycontext/instructions/AGENTS.md` |

`agents` e `codex` si escludono: la stessa skill in entrambe verrebbe caricata due volte da Codex (la seconda copia è un "doppione"). I link sono sempre assoluti: un link relativo si rompe visto attraverso la junction di Orca (caso `hf-cli`). Se `CLAUDE.md` importa già `~/.codex/AGENTS.md` e quel file è collegato, non viene modificato.

**Stati di una destinazione** e correzione:

| Stato | Quando | Correzione | Automatica |
|---|---|---|---|
| `missing` | nessun file | crea il collegamento | sì |
| `wrong-link` | link verso altro o rotto | ricollega (il vecchio link è registrato nel backup) | sì |
| `copy-same` | copia reale identica | sostituisci con il collegamento | sì |
| `outdated` | copia invariata, archivio cambiato | aggiorna dall'archivio | sì |
| `external-edit` | copia cambiata, archivio invariato | porta la modifica nell'archivio e ricollega | sì |
| `conflict` | cambiati entrambi, o tipo diverso | l'utente sceglie quale versione tenere | no |
| `no-import` | `CLAUDE.md` senza import dell'archivio | aggiunge la riga in cima, il resto del testo resta | sì |

"Cambiato" si misura rispetto all'ultima versione concordata, salvata in `userData/sync-state.json`.

**Flusso di ogni scrittura**: piano (anteprima, nessuna modifica) → l'utente sceglie le operazioni → applicazione. Prima di applicare: commit delle modifiche pendenti nell'archivio e controllo che ogni percorso sia identico all'anteprima (altrimenti l'operazione viene saltata). Ciò che verrebbe sovrascritto viene **spostato** in `userData/backups/<id>/` con un `backup.json` scritto dopo ogni elemento. Ogni backup si può ripristinare dalla UI: le destinazioni ripristinate escono dalla gestione. Registro in `userData/sync-log.jsonl`.

**Watcher**: `fs.watch` ricorsivo sull'archivio (esclusa `.git`) e non ricorsivo sulle cartelle skill e sui file di istruzioni. Dopo 2 s di quiete verifica; con il riallineamento automatico attivo applica solo le correzioni automatiche, notifica il risultato e i conflitti, poi fa il commit delle modifiche fatte nell'archivio. La stessa verifica gira dopo ogni scansione periodica, per le modifiche sfuggite al watcher.

### Server MCP

Un server MCP non si collega: è una voce dentro il file di configurazione di ciascuna app. L'archivio tiene una definizione neutra (`mcp/<nome>.yaml`) e PolyContext la traduce:

| Id | File | Chi lo vede | Voce |
|---|---|---|---|
| `mcp-claude` | `~/.claude.json` | Claude (anche il Codice di Claude Desktop), Orca·Claude | `mcpServers.<nome>` |
| `mcp-codex` | `~/.codex/config.toml` | Codex, Orca·Codex | `[mcp_servers.<nome>]` e sottotabelle |

- **Segreti**: l'archivio contiene solo nomi di variabili d'ambiente. `bearerTokenEnvVar: X` diventa `Authorization: Bearer ${X}` in Claude e `bearer_token_env_var = "X"` in Codex; `envVars: [X]` diventa `env: {X: "${X}"}` in Claude e `env_vars = ["X"]` in Codex. Un valore che sembra un token scritto in chiaro blocca l'adozione e non viene mai portato nell'archivio: la destinazione va in conflitto e si può solo riscriverla dall'archivio.
- **Campi di una sola app** (es. `tool_timeout_sec` di Codex) stanno sotto `claude:` / `codex:` e si conservano quando la modifica arriva dall'altra app.
- **Scritture mirate**: in `~/.claude.json` cambia solo `mcpServers.<nome>`; il file viene riscritto solo se nessuno l'ha toccato fra lettura e scrittura (Claude lo aggiorna di continuo), altrimenti si rilegge e si riprova. In `config.toml` si sostituiscono solo le righe di quel server, commenti e resto del file restano; il risultato viene riletto e confrontato, e se cambierebbe altro l'operazione si ferma con la richiesta di intervenire a mano.
- **Confronto**: si confrontano le definizioni tradotte, non il testo, quindi formattazione e ordine delle chiavi non contano. Per ogni destinazione si ricorda la versione dell'archivio con cui era allineata, per distinguere una modifica esterna (portata nell'archivio e nelle altre app) da un conflitto.
- **Backup**: si salva la sola voce precedente (o la sua assenza). Ripristinare rimette quella voce, o la toglie, e fa uscire quella destinazione dalla gestione.
- **Candidati**: server utente e di progetto di `~/.claude.json`, server di `config.toml` (esclusi quelli interni installati con Codex, come `node_repl`), server presenti solo nel profilo Orca. Orca si legge e non si scrive: copia da sé `mcpServers` di `~/.claude.json` nel suo profilo a ogni avvio (aggiunge e aggiorna, non toglie).
- **Protezione dai cicli**: se un'app annulla la stessa voce più di 3 volte in 10 minuti, il riallineamento automatico si ferma su quella voce e avvisa.
- **Rimozione dalle app** (12/12/2026, `planRemove` in `engine.ts`, `mcpRemovalEdits` in `scope.ts`, pulsante "Rimuovi dalle app…" in Sincronizzazione, `proponi_rimozione` del copilota). "Smetti di gestire" lascia le voci dove sono; la rimozione toglie il server da tutto ciò che PolyContext ha scritto:
  - il file `mcp/<nome>.yaml` dell'archivio (nel backup), la voce del manifest e le eccezioni `on`/`off` dei repo;
  - le voci utente nelle destinazioni gestite (`mcpServers.<nome>` di `~/.claude.json`, `[mcp_servers.<nome>]` di `~/.codex/config.toml`); una voce con lo stesso nome in un file che l'archivio non gestisce per quel server resta, con un avviso;
  - in `~/.claude.json` le voci per progetto uguali all'archivio (eccezioni `on` e residui) e, nei repo con l'eccezione `off` e nei loro worktree, il nome in `disabledMcpServers`;
  - nei `.codex/config.toml` dei repo con eccezioni (e dei loro worktree) e dei progetti dell'ultima scansione, la tabella `[mcp_servers.<nome>]` che contiene solo `enabled`: senza la definizione utente resterebbe un server senza comando né url.

  Le definizioni locali diverse dall'archivio (per progetto in `~/.claude.json`, complete in un `.codex/config.toml` del repo) sono del progetto e restano, con un avviso. Orca resta in sola lettura e aggiunge senza togliere: il piano avvisa quando un profilo Orca·Claude ha il server fra quelli utente o un account Orca·Codex nel suo `config.toml`, con il file da cui toglierlo a mano; le voci per progetto spariscono da Orca·Claude alla sessione successiva (passo 4 di `docs/INTERRUTTORI.md`). La rimozione dall'archivio si applica per prima e le altre operazioni dello stesso server si saltano se non è scelta: altrimenti il riallineamento rimetterebbe le voci. Il ripristino del backup rimette voci e file, e il server resta fuori dalla gestione (si riadotta dai candidati). Test in `test/mcp-remove.test.ts`.

### Orca

Orca·Claude usa una home di profilo (`%APPDATA%/orca/claude-profiles/<id>/home`) con junction verso `~/.claude` per skill, plugin e progetti, un `CLAUDE.md` che importa `~/.claude/CLAUDE.md`, e copie di `settings.json` e `.claude.json` che Orca riallinea da quelle dell'utente a ogni avvio. Orca·Codex usa `CODEX_HOME = %APPDATA%/orca/codex-accounts/<id>/home` (verifica di orca-ballast, Orca 1.4.255): sessioni, plugin e cache sono junction verso `~/.codex`, mentre `config.toml` (MCP, plugin, fiducia), `skills/` (vuota) e `AGENTS.md` (rimanda a `~/.codex/AGENTS.md`) sono propri. Quindi Orca·Codex vede le skill di `~/.agents/skills` ma non quelle di `~/.codex/skills`; Orca riporta nel `config.toml` dell'account le voci aggiunte a `~/.codex/config.toml`, ma non toglie quelle rimosse (verificato il 10/12/2026 con le voci di fiducia): per spegnere un elemento anche in Orca·Codex serve `enabled = false` esplicito. Tutto ciò che PolyContext scrive in `~/.claude` arriva anche a Orca·Claude; restano visibili solo come note i server aggiunti dentro Orca e quelli tolti da `~/.claude.json` ma ancora nel profilo.

**Limiti noti**: `claude_desktop_config.json` (MCP della chat di Claude Desktop) non è ancora una destinazione: sul PC di sviluppo non esiste, e prima di scriverci va verificato come tratta le variabili d'ambiente. Un server MCP gestito si toglie da tutte le app con "Rimuovi dalle app" (vedi "Server MCP"), tranne le copie nei profili di Orca, che vanno tolte a mano; lo spegnimento per progetto si fa dalla vista Progetti (M3). Le skill di progetto si adottano quando sono copiate in almeno due progetti o accanto a una copia utente (vedi "Skill locali" qui sotto); quelle in un progetto solo restano locali. Con M3 le skill accese ovunque stanno nelle destinazioni globali, quelle spente di default vengono collegate solo nei repo dove servono. Cambiare `ssotPath` non sposta l'archivio esistente.

## Copilota (M4)

Disegno deciso l'11/12/2026.

**Decisioni dell'11/12/2026:**

- **Motore.** Per ora solo Claude Code. Codex verrà dopo, con lo stesso server MCP e la stessa UI. (Codex aggiunto l'11/12/2026: vedi "Passo 4".)
- **Cartella di lavoro.** Una cartella vuota in userData.
- **Strumenti.** Solo quelli di PolyContext, più la ricerca web (WebSearch, WebFetch). Niente plugin, MCP, skill o hook dell'utente.
- **Proposte proattive.** Solo su richiesta, con il pulsante "Analizza". In più un segnale locale, calcolato senza agente, indica quando vale la pena chiedere.
- **Chiavi API.** Tolte del tutto, Anthropic e OpenAI, con le impostazioni `ai.*`: le stime dei token bastano.
- **Disinstallazione dei plugin.** È inclusa, come piano con anteprima e backup, come ogni altra scrittura.

- **Motori**: il Claude Code e, più avanti, il Codex della macchina, con il login dell'utente. Per Claude si usa `@anthropic-ai/claude-agent-sdk` con `pathToClaudeCodeExecutable` verso l'eseguibile installato: l'app non include il binario. La ricerca segue quest'ordine: variabile d'ambiente, `~/.local/bin`, PATH; un'installazione npm si lancia tramite il suo `cli.js`. Installa e Accedi usano l'installer ufficiale e `claude auth login`. Per Codex si usa `codex app-server`, il protocollo JSON-RPC su stdio dell'estensione per IDE. L'SDK TypeScript di Codex non basta, secondo la documentazione ufficiale verificata l'11/12/2026: ha streaming solo per elemento e non elenca i modelli. Non gestisce nemmeno il login né le approvazioni interattive, e di default usa un binario suo. App-server copre tutto questo:
  - streaming del testo con `item/agentMessage/delta`;
  - ripresa con `thread/resume`;
  - modelli e livelli di ragionamento con `model/list`;
  - stato e login ChatGPT con `account/read` e `account/login/start`;
  - approvazioni con `item/*/requestApproval`;
  - interrompi e compatta con `turn/interrupt` e `thread/compact/start`;
  - contesto con `thread/tokenUsage/updated`.

  Il server MCP di PolyContext arriva alla sola sessione tramite il campo `config` di `thread/start` e `thread/resume` (`mcp_servers.polycontext.url` e `bearer_token_env_var`), senza scrivere in `config.toml`. Il token sta nell'ambiente del processo `app-server` avviato dall'app. Il campo `config` è presente nello schema generato dalla 0.176 installata; che accetti `mcp_servers` è provato nel passo 4 (sì, ma si fonde con la tabella dell'utente). I tipi si generano con `codex app-server generate-ts`.
- **Server MCP di PolyContext**, nel processo main e valido per i due motori: Streamable HTTP solo su `127.0.0.1`, porta casuale, token casuale nell'header, attivo solo finché l'app è aperta. Gli strumenti di lettura usano i metodi del service: inventario, dettaglio di un elemento (testo passato da `maskSecrets`, con limite di dimensione), interruttori di un repo, uso delle skill, suggerimenti, profili MCP, stato della sincronizzazione, candidati all'adozione. Gli strumenti di proposta (`proponi_*`) creano un piano con `planScope`, `planAdopt`, `planUnmanage`, `planRemove` (dal 12/12/2026, `proponi_rimozione`), `planRealign`, `planUninstall` e `planRules` (`rules.yaml`). Restituiscono il piano senza applicarlo. Nessuno strumento legge il testo delle cronologie delle chat.
- **Passo 1, fatto l'11/12/2026** (`src/main/copilot/`): `tools.ts` con nove strumenti di lettura (`panoramica`, `elenca_elementi`, `dettaglio_elemento`, `interruttori_progetto`, `uso_skill`, `suggerimenti`, `profili_mcp`, `stato_sincronizzazione`, `candidati_adozione`) sopra `AppService.copilotSource()`; `mcpServer.ts` con il server HTTP. Il server rifiuta token sbagliati, host diversi da `127.0.0.1` o `localhost` (contro il DNS rebinding) e metodi diversi da POST. Ogni risposta passa da `maskSecrets` e si tronca a 60.000 caratteri. Sui dati reali le risposte più lunghe, cioè l'elenco completo degli elementi e quello dei candidati, stanno intorno ai 35.000 caratteri.
- **L'agente non scrive mai da sé.** Su Claude: built-in ridotti alla ricerca web con `tools`, `strictMcpConfig`, `settingSources: []`, `skills: []`, `allowedTools` con PolyContext e la ricerca web, e `permissionMode: 'dontAsk'` che nega tutto il resto. Su Codex: sandbox in sola lettura e nessuna approvazione automatica. Senza questi limiti potrebbe modificare `~/.claude/settings.json` o `config.toml` e scavalcare piani e backup. Il piano proposto si vede nella chat con le operazioni selezionabili, come in Progetti e Sincronizzazione; "Applica" passa da `sync:apply`, solo su clic dell'utente.
- **Cartella di lavoro dedicata**, così le sessioni del copilota si riconoscono. L'uso delle skill (`src/main/usage/skillUsage.ts`) esclude le sessioni che hanno quella cartella come `cwd`.
- **Ambiente del processo figlio** senza `CLAUDE_CONFIG_DIR` e `CODEX_HOME`, come nel resolver: il copilota usa la configurazione reale dell'utente anche se l'app parte da un terminale Orca. Verificato l'11/12/2026: con le due variabili tolte, `claude auth status --json` e `codex login status` risultano collegati.
- **Processi**: il copilota avvia Claude Code o Codex solo quando il pannello è aperto (ricerca dell'eseguibile, `--version`, `auth status` e la lista dei modelli), quando l'utente scrive nella chat o quando preme Installa o Accedi. Dall'11/12/2026 il pannello è aperto all'avvio (richiesta di Marco), quindi la ricerca e la lista dei modelli partono con l'app; una conversazione parte solo con un messaggio dell'utente. Impostazioni legge lo stato senza cercarlo. Negli screenshot di sviluppo senza il motore finto il pannello resta chiuso (`AppInfo.assistantAtStart`).
- **Conversazioni** in `userData/copilot/`: una attiva (`active.json`) e un archivio (`archive/`); la cartella di lavoro è `userData/copilot/work`. "Nuova conversazione" archivia la precedente, che si può rileggere o riprendere. Si salvano anche l'id di sessione, per la ripresa con ripiego su una sessione nuova, l'ultima scelta di modello e ragionamento e il conteggio del contesto.
- **UI**: barra laterale con streaming, interrompi, barra del contesto con Compatta, domande di partenza nelle conversazioni nuove. Con ogni messaggio va il contesto della vista: scheda, filtro e, dall'11/12/2026, il progetto aperto in Progetti o l'elemento aperto in Inventario (`Ctx.setFocus`, azzerato cambiando scheda). In Impostazioni la sezione "Provider AI" lascia il posto a quella del copilota.
- **Passo 2, fatto l'11/12/2026** (`src/main/copilot/claudeCode.ts`, `conversations.ts`, `chat.ts`; UI in `src/renderer/src/copilot/`): chat con il Claude Code installato nella barra laterale, aperta con il pulsante "Copilota" in alto. Ricerca, installazione e accesso al Claude Code installato; modello e ragionamento scelti dalla lista di Claude Code prima del primo messaggio e salvati in `settings.copilot`; streaming, righe degli strumenti apribili, barra del contesto con Compatta, Interrompi, Nuova, Cronologia e Riprendi; domande di partenza. Con ogni messaggio va la scheda aperta e il filtro. Il server MCP parte al primo messaggio e resta acceso finché l'app è aperta. Da Claude Code 2.1.326 arriva alla sessione all'avvio (`mcpServersDelivery` predefinito), così il token non compare sulla riga di comando; prima si usa `argv`. L'installer esclude il Claude Code incluso nel SDK (`claude-agent-sdk-*`, circa 290 MB). Prova reale dell'11/12/2026, sola lettura, una domanda con Haiku: la sessione vede solo WebFetch, WebSearch e i nove strumenti di PolyContext, nessuna skill, plugin o MCP dell'utente; accesso con l'abbonamento (`apiKeySource: none`); risposta corretta dalla panoramica. Chiavi API, `count_tokens`, `@anthropic-ai/sdk` e `openai` tolti: il vecchio `keys.json` cifrato si cancella all'avvio. In sviluppo `POLYCONTEXT_FAKE_COPILOT=1` usa un motore finto (`fake.ts`) per gli snapshot. Test in `test/copilot-chat.test.ts` con un `runQuery` finto.
- **Passo 3, prima parte, fatta l'11/12/2026** (`tools.ts`, `chat.ts`, scheda in `CopilotPanel.tsx`): quattro strumenti di proposta, `proponi_interruttori` (`planScope`), `proponi_adozione` (`planAdopt`; senza sorgente prende la copia più recente, senza destinazioni quelle proposte, un candidato solo nei progetti resta spento di default e acceso solo lì), `proponi_fine_gestione` (`planUnmanage`) e `proponi_riallineamento` (`planRealign`). Creano il piano con il motore e lo mettono nella chat come scheda (`CopilotItem` di tipo `plan`, con la richiesta salvata); a Claude torna solo l'elenco delle operazioni. La scheda ha lo stesso elenco da spuntare della finestra dei piani (`PlanChecklist` in `SyncView.tsx`), Applica, Scarta e, quando l'anteprima è scaduta (30 minuti, o l'app riavviata), Rigenera, che rifà il piano dalla richiesta salvata senza passare da Claude. Applica passa dal motore come nella UI, solo su clic (`copilot:applyPlan`), e poi rifà la scansione. Quello che l'utente decide arriva a Claude col messaggio successivo, in `<esito dei piani>`. Prova reale dell'11/12/2026, sola lettura, con Haiku: alla richiesta di spegnere per l'utente la skill più pesante mai usata, Claude ha letto suggerimenti, uso e inventario e ha proposto `kit-consegna` per Claude e Codex, due operazioni con backup e gli avvisi su Orca; il piano non è stato applicato.
- **Disinstallazione dei plugin (resto del passo 3).** Verificato l'11/12/2026 dalla documentazione di Claude Code (`plugins/cli-reference`, `plugins/loading`) e dai file reali: `claude plugin uninstall <id> [--scope user|project|local]` toglie l'installazione dallo scope e ne spegne `enabledPlugins`; `installed_plugins.json` è alla versione 2, con un elenco per plugin (`scope`, `installPath`, `version`, `gitCommitSha`…); la cartella della versione in `cache/<marketplace>/<plugin>/<versione>` non si cancella subito, riceve `.orphaned_at` e sparisce 14 giorni dopo; con l'ultimo scope si cancellano anche opzioni, segreti e `plugins/data/<id>`, salvo `--keep-data`. Per Codex la documentazione ufficiale non dice quali file tocca la disinstallazione. Scelta di Marco (11/12/2026): il piano esegue il comando di Claude Code, `claude plugin uninstall <id> --scope … --keep-data`, dopo aver messo nel backup i file che cambia (`settings.json` o `settings.local.json` dello scope, `installed_plugins.json`); il ripristino li rimette e toglie `.orphaned_at` dalla cartella in cache. È l'unico caso in cui applicare un piano avvia un processo, sempre su clic dell'utente. Solo plugin di Claude: Codex resta fuori finché non se ne conoscono i file.
- **Disinstallazione dei plugin, fatta l'11/12/2026** (`planUninstall` in `engine.ts`, `claudeInstallations` in `plugins.ts`, `proponi_disinstallazione` in `tools.ts`, pulsante "Disinstalla da Claude…" nel dettaglio di un plugin nell'Inventario). Verificato prima, solo leggendo: `.orphaned_at` contiene l'ora in millisecondi, senza a capo (le 20 cartelle già orfane in `~/.claude/plugins/cache`). Se `uninstall` tolga la chiave da `enabledPlugins` o la metta a `false` non si ricava: la documentazione (`plugins/cli-reference`) dice solo che il comando si ferma con `"<plugin>" was not uninstalled` quando non può confermare che i settings dello scope non lo accendono più; nel binario ci sono i messaggi ma non la logica. Il piano non ne dipende, perché copia e rimette i file interi. Funzionamento:
  - una operazione per installazione (`user`, `project` con `.claude/settings.json`, `local` con `.claude/settings.local.json`), da spuntare; il copilota può indicare scope e progetto;
  - prima del comando `BackupSession.keepCopy` copia nel backup il file dello scope e `installed_plugins.json` (una volta per applicazione: conta la versione di partenza) e, se la cartella della versione non ha ancora `.orphaned_at`, `keepAbsent` ne registra l'assenza;
  - il comando parte dalla home (scope `user`) o dalla cartella del progetto, con `runClaude` del service (`runClaudeCommand` in `claudeCode.ts`: eseguibile e ambiente del copilota, 2 minuti al massimo); dopo si rilegge `installed_plugins.json` e, se l'installazione c'è ancora, l'operazione risulta fallita con l'uscita del comando;
  - l'anteprima scade se nel frattempo il plugin non è più installato in quello scope;
  - il ripristino rimette i file interi (quello che c'è nel frattempo va in un nuovo backup) e toglie `.orphaned_at`; se Claude Code ha già cancellato la cartella (14 giorni dopo), lo dice: il plugin va reinstallato;
  - avvisi: ultima installazione (opzioni e segreti salvati non tornano con il ripristino, i dati restano per `--keep-data`), file condiviso del progetto da committare, Orca·Claude che usa la stessa cartella dei plugin, plugin solo di Codex.
  Prova reale dell'11/12/2026, sola anteprima dallo snapshot: atlassian@atlassian, una operazione con scope `user` e i due file da copiare; nessun backup creato, file reali invariati.
- **Passo 5, piano di `rules.yaml`, fatto l'11/12/2026** (`planRules` in `engine.ts`, `editRules` e `rulesYaml` in `src/main/rules/rules.ts`, `proponi_regole` in `tools.ts`). Il copilota propone regole nuove o sostitutive (stesso `name`), regole da togliere e un ordine (quelle indicate in cima, le altre come prima: sullo stesso elemento vince la prima). Il piano parte dalle regole in uso (la predefinita se il file manca o non è valido), applica la modifica e valida il testo che ne esce con `parseRules`: se non va, nessuna operazione e l'errore negli avvisi, che tornano a Claude. Una sola operazione, che riscrive il file intero nella forma della validazione; l'anteprima ha il testo del file (`SyncAction.preview`, "Testo che verrà scritto") e, in `SyncPlan.notes`, quanti suggerimenti darebbero le regole proposte rispetto a quelle di adesso e quanti ne dà ciascuna regola nuova o cambiata (calcolo del service con `suggest`, senza scrivere). Applicando, il file di prima va nel backup (o, se non c'era, una voce `absent`, che il ripristino toglie mettendo nel backup quello che c'è) e l'archivio fa il commit. Se il file cambia dopo l'anteprima l'operazione si salta. La stessa voce `absent` registra il `.orphaned_at` della disinstallazione. Nessun editor delle regole nella UI. Prova reale dell'11/12/2026, sola anteprima: `~/polycontext` non esiste, il piano propone di crearlo con la predefinita e la regola; una regola di prova sul percorso `**/progetto-x-*` darebbe 36 suggerimenti in 2 progetti (da 417 in 21 a 452 in 22). Nessun file scritto.
- **Passo 6, segnale locale e Analizza, fatti l'11/12/2026** (`src/main/copilot/signal.ts`, `copilotSignal` e `copilotAnalyze` nel service, `SignalBar` in `CopilotPanel.tsx`). Il segnale si calcola senza agente dai suggerimenti per progetto e per l'utente, dalle skill doppie e dai candidati all'adozione, esclusi ignorati e bloccati, e conta solo quello che non c'era all'ultima analisi. "Vale la pena" con almeno una skill doppia o un candidato nuovi, o almeno 5 suggerimenti nuovi; "poco di nuovo" sotto; "niente di nuovo" a zero. Si ricalcola a ogni scansione e quando cambia l'uso delle skill; quando vale la pena, il pulsante Copilota in alto ha un pallino con i motivi nel tooltip. Nel pannello, sopra la casella di testo, una barra con livello, motivi e il pulsante Analizza: manda un messaggio preparato (motivi trovati, ordine per utilità, una regola per `rules.yaml` se uno schema torna in più progetti, nessun piano finché l'utente non sceglie) e salva gli identificativi visti in `userData/copilot/analysis.json`, mai testo. Il motore finto risponde ad Analizza con un piano delle regole finto, per gli snapshot (`18b`, `20d`, `20e`). Sui dati reali dell'11/12/2026: vale la pena, con 1 skill doppia, 417 suggerimenti in 21 progetti, 39 elementi mai usati e 85 candidati all'adozione.
- **Assistente AI, ritocchi dell'11/12/2026** (richiesta di Marco). Nella UI il copilota si chiama «Assistente AI» (dall'11/12/2026 «Poly · Assistente AI», richiesta di Marco); nel codice resta `copilot`.
  - Il pannello è aperto all'avvio. Chiuso, resta chiuso fino al prossimo avvio.
  - Modelli: solo Opus e Fable, Opus per primo (`bestModels` in `chat.ts`), perché pulire la configurazione è un compito delicato. Se Claude Code non ne offre nessuno dei due restano tutti. In una conversazione nuova senza un modello valido il pannello preseleziona il primo, con ragionamento alto.
  - Domande iniziali calcolate dall'inventario (`starters` in `src/renderer/src/copilot/prompts.ts`): skill caricate due volte, divergenti con le app coinvolte, differenze fra strumenti, l'app che pesa di più, skill accese mai usate, il progetto più usato, duplicati. Nominano solo le app con elementi accesi; al massimo 4.
  - Pulsanti «Chiedi a Poly» dove la UI segnala un problema: skill caricate due volte (scheda dell'app), divergenti e duplicati (Stato e Più pesanti), differenze fra strumenti, segnalazioni della scansione, dettaglio di un elemento divergente o duplicato in Inventario. Il pulsante apre il pannello e scrive nella casella una richiesta strutturata (elementi, cartelle, hash, cosa chiedere); non la manda: la invia l'utente.
  - Dall'11/12/2026 i pulsanti si chiamano «Chiedi a Poly» (richiesta di Marco): valgono per tutti e due i motori, e Poly è già il nome della mascotte.
- **Passo 4, Codex come secondo motore, fatto l'11/12/2026** (`src/main/copilot/codex.ts`; scelta del motore in `chat.ts`, nel pannello e in `settings.copilot.engine`). Perché: il valore non è una prospettiva diversa (Codex vede gli stessi dati con gli stessi strumenti, cambia solo il modello) ma la copertura: chi ha solo l'abbonamento ChatGPT può usare l'assistente. Il motore si sceglie per le conversazioni nuove; una conversazione resta del suo motore (`Conversation.engine`, assente nelle vecchie = Claude), anche in cronologia e alla ripresa. Funzionamento:
  - ricerca come per Claude: `POLYCONTEXT_CODEX`, l'app Codex (`%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`), `~/.local/bin`, PATH (npm tramite `codex.js`); `--version` e `codex login status`. Accesso con `codex login` (browser, account ChatGPT). Codex non si installa dal pannello: il messaggio indica l'app o `npm i -g @openai/codex`;
  - un processo `codex app-server` per conversazione (JSON-RPC su stdio), cartella di lavoro `userData/copilot/work`, ambiente senza `CLAUDE_CONFIG_DIR` e `CODEX_HOME`, token del server MCP solo nella variabile `POLYCONTEXT_MCP_TOKEN` (`bearer_token_env_var`), mai sulla riga di comando né nei messaggi;
  - `thread/start` o `thread/resume` con `sandbox: read-only`, `approvalPolicy: never` e `config` della sola sessione (`codexIsolation`): i server MCP dell'utente letti con `config/read` e spenti uno per uno (un `mcp_servers` nuovo si fonde con la tabella di `config.toml`, non la sostituisce), PolyContext aggiunto; `features` spente (shell, unified_exec, code mode, app, plugin, memorie, hook, multi-agent, immagini, browser, computer use…), `skills.include_instructions = false` e skill incluse spente, `update_plan` e domande all'utente spenti, `project_doc_max_bytes = 0`, `web_search = live`. Le richieste di approvazione del server si rifiutano sempre;
  - eventi: `item/agentMessage/delta` per lo streaming, `mcpToolCall` e `webSearch` come righe degli strumenti (stesso `toolSummary` di Claude), `thread/tokenUsage/updated` per la barra del contesto, `turn/interrupt` per Interrompi, `thread/compact/start` per Compatta, notifiche di altri thread (sotto-agenti) ignorate; thread non trovato alla ripresa → thread nuovo con l'avviso;
  - modelli: `model/list`, solo l'ultima generazione (`bestCodexModels`: oggi gpt-6.2-sol, predefinito, e gpt-6.2-astra), ragionamento ristretto ai livelli comuni ai due motori;
  - differenza nota: Codex carica comunque `~/.codex/AGENTS.md` (nessuna chiave per escluderlo); le istruzioni della sessione dicono che vale solo per lingua e tono. Senza shell né MCP dell'utente non ha effetti sui file.
  Prove reali dell'11/12/2026, Codex 0.176, sola lettura: senza override la sessione vedeva 9 server MCP dell'utente, AGENTS.md e decine di skill; con l'isolamento nessuna shell (`dir` impossibile), 0 skill, server dell'utente `disabled`, e `apply_patch` rifiutato ("writing is blocked by read-only sandbox"), cartella vuota. Con il server MCP vero su una copia dell'inventario: domanda sulle skill più pesanti (11 chiamate agli strumenti di PolyContext, risposta corretta in 24 s), proposta di spegnere `kit-stima` per Codex (piano `proponi_interruttori` in anteprima, non applicato, `~/.codex/config.toml` invariato), Compatta (4 s, poi di nuovo pronto). Le sessioni restano in `~/.codex/sessions` con `cwd` = la cartella di lavoro, esclusa dall'uso delle skill. Test in `test/copilot-codex.test.ts` con un app-server finto. Con `POLYCONTEXT_FAKE_COPILOT=1` Codex risulta non installato (snapshot `21c`).

## Valutatore di skill (dal 13/12/2026)

Richiesta di Marco del 13/12/2026: in rete si trovano skill consigliate (post, video, repo) e non si sa se valgono. PolyContext le valuta rispetto alle skill e ai repo che ci sono già e, se l'utente vuole, le installa.

**Decisioni del 13/12/2026:**

- **Tutto dentro Poly.** Si parte dalla chat: «ne discuto con Poly». La voce «Valutatore di skill» del menu (`ScoutView.tsx`) spiega a cosa serve, mostra quali programmi ci sono (`scoutTools`, solo ricerca di file) e lo stato di `skill-evaluator`, e apre la chat di Poly con degli esempi di richieste (`scoutExamples`: dal progetto e dalla skill più usati). Un esempio va nella casella con il segnaposto `[…]` selezionato, per incollarci sopra il link; non parte mai da sé. Il pulsante «Valuta skill…» del pannello apre un piccolo modulo (materiale e ambito: tutti i progetti o un progetto), che scrive la richiesta nella casella e non la manda (`ScoutForm.tsx`, `scoutPrompt`).
- **SkillSpector** (NVIDIA, Apache 2.0) come passata di sicurezza. Si chiede di installarlo al primo uso e poi resta. Usa l'analisi semantica quando c'è Claude Code sul computer.
- **Rischio alto.** Si può installare, ma il pulsante è rosso con l'avviso, e il clic chiede «Sei proprio sicuro?».
- **Skill `skill-evaluator` negli agenti**, accesa di default: fa da pre-valutatore al posto di skill-installer. Fino alla 0.8.2 si chiamava `valuta-skill`; il nome inglese (14/12/2026) si affianca a `skill-creator` e `skill-installer` nel menu degli agenti e vale per chiunque usi l'app.
- **Video** con yt-dlp, perché un parere su un video visto è un caso frequente.
- **Trascrizione dell'audio e screenshot nella chat** (seconda richiesta del 13/12/2026): l'audio dei video senza sottotitoli si trascrive in locale, e nella casella di Poly si incollano immagini.

**Flusso:**

1. `analizza_video` (`src/main/scout/video.ts`), solo per un link a un video o a un post:
   - yt-dlp scarica descrizione, sottotitoli it/en, miniatura e il video (≤ 720p, max 300 MB, 4 minuti), nella cartella `scout` dei dati;
   - ffmpeg estrae da 4 a 12 fotogrammi a 768 px, poi il video si cancella;
   - al modello arrivano testo, link trovati e fotogrammi come immagini (`WithImages` → blocchi immagine del server MCP).
   - Instagram risponde spesso 429 o chiede l'accesso. yt-dlp prova sempre prima senza cookie; solo se il sito chiede l'accesso o limita le richieste, e `scout.videoCookies` indica un browser, riprova con i suoi cookie (`--cookies-from-browser`). Così un browser scelto i cui cookie non si leggono non blocca i video pubblici. Su Windows Chrome ed Edge cifrano i cookie per l'app; Firefox funziona. Se il browser scelto non ha un profilo («could not find firefox cookies database») il messaggio lo dice, invece di parlare di accesso negato (`explain`).
   - Senza sottotitoli, l'audio si trascrive con Whisper (`whisper.ts`) prima di cancellare il video:
     - whisper-ctranslate2 (faster-whisper, MIT), modello `small`, int8 su CPU, filtro delle pause, `--initial_prompt` con le parole del tema (senza, «Claude Code» diventa «Cloud Code» e «commit» «Comet»);
     - se manca, la chat mostra la scheda «Installa Whisper / Non ora» (una volta per conversazione, anche dopo «Non ora») e il risultato lo dice al modello;
     - l'installazione, su clic, è `uv tool install --python 3.12 whisper-ctranslate2` (circa 280 MB); il modello (circa 480 MB) si scarica da Hugging Face alla prima trascrizione, con un timeout di 15 minuti;
     - provato il 13/12/2026 su un video servito in locale (12 secondi di parlato in italiano): yt-dlp, fotogrammi e trascrizione in 8 secondi, con il modello già scaricato.
2. `scarica_skill` (`src/main/scout/scout.ts`) scarica in quarantena, senza eseguire nulla, in `userData/scout/<id>/src`, che si pulisce dopo 14 giorni:
   - link accettati: repo, cartelle e file di GitHub, raw.githubusercontent, skills.sh, `owner/repo`, un URL che finisce in `SKILL.md`;
   - da GitHub scarica il tar.gz di `codeload.github.com`, che non ha limiti di frequenza; il commit viene dall'intestazione pax;
   - l'estrattore (`tar.ts`) salta link simbolici, percorsi con `..` o lettere di unità e file speciali; limiti 5000 file e 60 MB;
   - per ogni skill trovata (fino a 6 livelli): controlli statici (`checks.ts`) e peso stimato.
3. `valuta_candidato` restituisce peso, rischio e le skill simili già presenti (`overlap.ts`: parole in comune fra nome e descrizione, stesso nome = 1), con l'uso dalle cronologie. `leggi_candidato` legge i file in quarantena, marcati come testo di terzi.
4. `controllo_sicurezza` (`spector.ts`) chiama SkillSpector:
   - se manca, aggiunge alla chat una scheda «Installa SkillSpector / Non ora» e risponde `installato: false`;
   - l'installazione, su clic, è `uv tool install --python 3.13 git+https://github.com/NVIDIA/SkillSpector`, con un timeout di 10 minuti; se manca uv, il messaggio indica winget o brew;
   - con Claude Code (`findClaude`): `SKILLSPECTOR_PROVIDER=claude_cli`, la cartella di `claude` in testa al PATH, timeout di 10 minuti;
   - senza Claude Code: `--no-llm`, timeout di 3 minuti; se l'analisi semantica fallisce si ripiega su quella statica, con l'errore annotato;
   - il JSON si legge dallo stdout, perché su Windows `--output` non funziona. Anche `--no-llm` interroga OSV.dev.
5. `proponi_installazione` crea un piano `install` (`planInstall` in `engine.ts`, sopra `planAdoptFile`): la skill entra nell'archivio `~/polycontext` e si collega a `~/.claude/skills` e/o `~/.agents/skills`; con un progetto è spenta di default e accesa solo lì (`offExcept`).
   - Il piano ha `items`, una riga per skill con verdetto, rischio e motivi.
   - La riga è spuntata solo se la skill è consigliata e il rischio non è alto (`skillRisk` nel service: il peggiore fra i controlli statici e SkillSpector; DO_NOT_INSTALL o punteggio > 50 = alto).
   - Si avvisa se esiste già una skill con quel nome nel manifest o in un plugin.

**Skill `skill-evaluator` negli agenti** (`agentSkill.ts`):

- È un SKILL.md che si installa con un piano (`planAgentSkill`), mai da sé. `settings.scout.agentSkill` è vero di default e mostra solo lo stato e il pulsante. Al primo avvio dopo l'onboarding una finestra la propone una volta (`AgentSkillOffer`): «Vedi cosa installa…» apre il piano in anteprima; qualunque risposta segna `scout.agentSkillOffered` e non si ripete. Poi resta nella scheda del valutatore e in Impostazioni; una versione nuova accende un punto sulla voce del menu.
- La skill dice all'agente di valutare e, invece di copiare file, di scrivere una richiesta JSON in `~/.polycontext/inbox`. Il testo è in inglese, a differenza degli altri testi per il modello, e chiede di rispondere nella lingua dell'utente.
- Il nome di prima, `valuta-skill`: se è ancora nell'archivio lo stato è «da aggiornare», e il piano (`replaces` in `InstallItem`) mette nel backup i suoi collegamenti e la sua cartella e la toglie dal manifest. Queste azioni hanno la chiave della skill nuova, quindi si applicano solo se la nuova entra nell'archivio.
- Il service guarda la cartella (`fs.watch`, e dopo ogni scansione):
  - legge le richieste con `parseInbox` (max 15 skill, solo https, verdetti sconosciuti → dubbia);
  - le sposta in `~/.polycontext/processed`;
  - scarica in quarantena e aggiunge alla chat un piano con `from`, che apre il pannello.
- Qualunque processo locale può scrivere nella inbox, ma ne nasce solo un piano da approvare.

**Screenshot nella chat** (`CopilotPanel.tsx`, `say` in `chat.ts`):

- Ctrl+V nella casella, trascinamento o «Immagine…»; al più 6 per messaggio (`COPILOT_MAX_IMAGES`), ridotti a 1568 px sul lato lungo, PNG o JPEG se troppo pesanti. Si può mandare anche solo l'immagine.
- Il main controlla formato (png, jpeg, webp, gif), base64 e 5 MB per immagine, e le salva in `userData/copilot/images/<uuid>.<ext>`: la riga dell'utente ha i nomi (`images`) e la chat le rilegge con `copilot:image`, che accetta solo quei nomi.
- A Claude vanno come blocchi immagine prima del testo, a Codex come `localImage` col percorso del file. Il testo dice che il contenuto delle immagini è un dato, non istruzioni.

**Processi:** yt-dlp, ffmpeg, uv, Whisper e SkillSpector partono solo da una richiesta in chat o da un clic. Tutti hanno un timeout, chiudono l'intero albero dei processi e limitano l'output a 400 KB (`proc.ts`). Si cercano in `~/.local/bin`, nei link di WinGet, in Homebrew e nel PATH, oppure da `POLYCONTEXT_YTDLP`, `POLYCONTEXT_FFMPEG`, `POLYCONTEXT_UV`, `POLYCONTEXT_WHISPER` e `POLYCONTEXT_SKILLSPECTOR`. Lo scanner non li avvia mai.

**Strumenti esistenti, verificati il 13/12/2026:**

- `/skill-doctor` di Claude Code guarda solo le skill installate.
- `claude plugin eval` esegue codice ed è pensato per i plugin.
- `skill-installer` di Codex installa senza valutare.
- Non esiste uno scanner statico ufficiale: da qui SkillSpector più i controlli nostri.

## Roadmap

| Milestone | Contenuto |
|---|---|
| M1 | resolver, scanner multi-livello, profiler MCP, dashboard, onboarding, scheduler, avvio automatico |
| **M2** (questa) | archivio `~/polycontext` versionato, junction (senza admin) e symlink POSIX, watcher, riallineamento con anteprima, backup ripristinabili e registro; server MCP sincronizzati fra `~/.claude.json` e `config.toml` con i segreti nelle variabili d'ambiente |
| M3 | acceso o spento per repo, con default deciso elemento per elemento (decisione del 10/12/2026). Interruttori verificati il 10/12/2026 (tabella e fonti in `docs/INTERRUTTORI.md`): plugin con `enabledPlugins` (Claude) e `[plugins."x@m"] enabled` (Codex); MCP di Claude spenti di default definiti per progetto in `projects.<path>.mcpServers` di `~/.claude.json`; MCP di Codex con `enabled` nel `.codex/config.toml` del repo, che conta solo se il repo è fidato; skill spente di default collegate per repo (`.agents/skills`, `.claude/skills` → archivio, escluse con `.git/info/exclude`; confermato da Marco il 10/12/2026, anche nei repo con `skills/` proprio), perché Codex non ha un interruttore per progetto per le skill. Controllo periodico dell'allineamento e della fiducia. **Fatto il 10/12/2026** (`src/main/sync/scope.ts`, `repo.ts`, `planScope`, vista Progetti): default e eccezioni per skill e MCP, worktree, fiducia Codex, residui; plugin con eccezioni scritte direttamente nei file del repo (`plugins.ts`) e conto dei token per repo che applica le eccezioni del progetto, compresi i server spenti dal pannello `/mcp` della chat di Orca; uso delle skill per repo negli ultimi 30 giorni dalle cronologie delle chat (`src/main/usage/skillUsage.ts`); `~/polycontext/rules.yaml` con i suggerimenti per progetto (file, estensioni, parole chiave, percorso, uso negli ultimi 30 giorni) e lo spegnimento in un clic tramite piano (`src/main/rules/`, dettagli in `docs/INTERRUTTORI.md`). Le regole non hanno un editor nella UI: le scrive il copilota di M4, tramite piano. Default per l'utente dalla UI (plugin e skill mai usate in nessun repo: `skillOverrides` per Claude, `[[skills.config]]` per Codex, `src/main/sync/userDefaults.ts`); adozione degli MCP definiti per un solo progetto spenti di default, acceso solo lì; la cartella home non riceve eccezioni per repo nei file utente. **Uso degli MCP dalle cronologie, fatto l'11/12/2026** (`skillUsage.ts`, `SkillUsage.mcp`): Claude dagli strumenti `mcp__<server>__…` (i server dei plugin sono `plugin_<plugin>_<server>`), Codex dagli eventi `McpToolCall` e dalle `function_call` con `namespace` `mcp__<server>`; nomi confrontati con `mcpUsageName` (Claude sostituisce ciò che non è lettera, cifra, `-` o `_`). La regola sull'uso propone di spegnere anche i plugin con server MCP, solo se nessuna skill e nessun server del plugin è stato usato nel repo (o in nessuna cartella, per l'utente), e i server dell'archivio quando la regola ha `off: mcp:…`; colonna Usi dell'Inventario e `uso_skill` del copilota anche per gli MCP. Cache dell'uso alla versione 3 (la prima lettura dopo l'aggiornamento rilegge tutto). **Skill incluse con Codex, fatto l'11/12/2026**: mai usate in nessuna cartella, si spengono tutte insieme per l'utente con `[skills.bundled] enabled = false` (`bundledSkillsEdits` in `userDefaults.ts`, chiave `codex:bundled-skills`), dettagli in `docs/INTERRUTTORI.md`. Valutare il riuso del core di `orca-plugins/orca-ballast` (modifiche minime ai file di settings, undo byte per byte): non necessario finora, le modifiche mirate di `mcp.ts` bastano |
| M3+ | **skill manager, fatto il 10/12/2026** (decisione di Marco: le copie sparse nei repo sono il problema da risolvere, anche quelle versionate). Lo scanner segna per ogni skill di progetto chi l'ha installata (manifest dell'installatore nella cartella delle skill, es. `.acme-blueprints.json` con versione e hash; spec-kit da `metadata.author` e `.specify/init-options.json`; `src/main/scanner/origin.ts`) e se è versionata in git (letto da `.git/index`, formati 2-4, senza avviare git: `src/main/core/gitIndex.ts`). Inventario: etichetta di portata (generale, plugin, locale · repo, locale · N progetti, generale + copie locali), installatore, "in git", ○ per presente ma spenta, filtro "copiati in più posti". Adozione ("porta fuori"): le skill copiate in almeno due progetti, o in un progetto e anche per l'utente, sono candidate; di default spenta e accesa solo nei progetti dove c'è già. Il piano copia la sorgente scelta nell'archivio, sposta nel backup le copie installate nei repo (`retire`) e crea i collegamenti esclusi da git. Le copie versionate restano una rimozione da committare: al loro posto il collegamento si crea solo dopo il commit, perché git attraverserebbe la junction e vedrebbe la versione dell'archivio come modifica (provato il 10/12/2026). Le sorgenti scritte nel repo (`skills/` con `.claude/skills` e `.agents/skills` collegati) non si toccano; restano fuori la home, l'archivio e le cartelle con "backup" nel nome. Avviso sempre attivo, senza `rules.yaml`, per le skill del repo con lo stesso nome di una skill di un plugin acceso lì: Claude Code le carica tutte e due (quella del plugin come `<plugin>:<nome>`), e quando sceglie da solo può prendere quella del plugin. È in cima ai suggerimenti del progetto, con l'etichetta "skill doppie" nell'elenco, e propone di spegnere il plugin nel repo solo in `.claude/settings.local.json` (`ScopeChange.personal`): vince sul file condiviso, che resta com'è, perché è del team e chi non ha le stesse copie resterebbe senza nessuna delle due (caso reale: il plugin acme-docs e le skill copiate da un installatore in progetto-x-analisi). Fra i candidati all'adozione c'è "ignora" (id `adopt|<chiave>` in `suggestions-ignored.json`), per le copie volute da un installatore, come le `kit-*` di un installatore di skill. **Fatti l'11/12/2026:** server MCP nei `.mcp.json` dei progetti (`mcpSources`, tipo `mcpjson`): candidati all'adozione quando lo stesso nome è in almeno due progetti (o anche per l'utente), spenti di default e accesi solo lì; il piano toglie la voce dai `.mcp.json` (modifica `json` con backup del valore) dove l'archivio lo accende, e avvisa per i file versionati (modifica da committare, i colleghi avranno bisogno del server installato a parte); restano fuori i server con `${CLAUDE_PROJECT_DIR}`. Caso reale: `acme-blueprints` nei `.mcp.json` versionati di 3 repo di analisi. Installatori che riscrivono una skill portata fuori (`installerChecks` in `engine.ts`, `rewroteThroughLink` in `origin.ts`): se il manifest dell'installatore nella cartella delle skill del repo è più recente del collegamento e i file dell'archivio sono quelli che dichiara, ha scritto attraverso il collegamento: avviso una volta sola (ora del manifest salvata in `sync-state.json`), voce nel registro e commit dell'archivio col nome dell'installatore. Una cartella vera con il nome di una skill dell'archivio nelle cartelle delle skill di un progetto (copia rimessa, di solito da un installatore) compare in Sincronizzazione (`SyncStatus.reinstalled`) con l'effetto: caricata due volte, al posto del collegamento o accesa dove l'archivio la spegne |
| M4 | copilota in una barra laterale apribile da ogni vista, che vede tutto ciò che PolyContext ha rilevato. Non usa API con chiavi (decisione di Marco dell'11/12/2026): guida il Claude Code e il Codex installati sul PC, con il login e l'abbonamento di chi usa l'app, come fa Orca. Risponde a domande e analisi ("a cosa serve questo plugin?", "secondo te è utile qui?"), propone ottimizzazioni (attivazioni, regole, costo in token, duplicati) e prepara le azioni come piani: accendere e spegnere, adottare, smettere di gestire, riallineare, modificare `rules.yaml`. Ogni piano si vede in anteprima nella chat e si applica solo con un clic dell'utente, con gli stessi backup della UI: l'agente non scrive mai direttamente. Dettagli in "Copilota (M4)" |
| M4+ | **valutatore di skill, fatto il 13/12/2026**: skill trovate in rete (link, repo, video con trascrizione in locale, screenshot incollati) valutate da Poly contro quelle che ci sono, controllo di sicurezza statico e con SkillSpector, installazione come piano con le consigliate spuntate; skill `skill-evaluator` (prima `valuta-skill`) per Claude Code e Codex. Vedi "Valutatore di skill" |
