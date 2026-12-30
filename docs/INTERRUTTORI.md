# Interruttori per progetto (M3)

Decisioni e verifiche del 10/12/2026 su come accendere e spegnere plugin, skill, server MCP e istruzioni repo per repo in Claude e Codex. Riferimento per l'implementazione di M3 (roadmap in `docs/ARCHITECTURE.md`).

## Default acceso o spento, elemento per elemento (10/12/2026)

Marco ha approvato ("concordo al 100%"). Nessuna regola unica: lista bianca e lista nera sono due preset dello stesso meccanismo.

- **Acceso ovunque:** il nucleo generico ed economico (strumenti di lavoro trasversali, pochi token).
- **Spento di default, acceso per repo:**
  - gli MCP con dati o scritture su sistemi reali (shop-oms, brevo, crm);
  - le skill legate a un cliente o brand;
  - gli elementi pesanti in token.
- **Motivi:** con tutto acceso ogni sessione paga descrizioni e schemi di tutto; aumenta il rischio di usare strumenti di un brand nel repo di un altro; uno strumento che scrive su ordini reali non deve esserci in un repo che non c'entra.
- **Discovery:** la risolve PolyContext, non lo stato acceso: nella vista per repo gli elementi "disponibili ma spenti qui" accendibili con un clic, i suggerimenti delle regole (M3) e dell'agente (M4), il costo in token accanto a ogni elemento.
- **Modello dati:** nell'archivio ogni elemento ha `default: on|off`, e ogni repo ha le sue eccezioni.

## Come si applica, per tipo (10/12/2026, dopo la verifica)

- **Plugin** (Claude e Codex): installati a livello globale, interruttore nei file di progetto (tabella sotto).
- **Server MCP di Claude spenti di default:** non stanno in `mcpServers` utente di `~/.claude.json`, ma vengono definiti per progetto in `projects.<path>.mcpServers` dello stesso file. Condizione di Marco: PolyContext controlla periodicamente che tutto sia allineato (definizioni per progetto uguali all'archivio, nessun residuo nei repo dove l'elemento è spento).
- **Server MCP di Codex spenti di default:** `enabled = false` nel `config.toml` utente, `enabled = true` nel `.codex/config.toml` del repo, che deve essere fidato.
- **Skill spente di default** (confermato da Marco il 10/12/2026): **collegamento per repo** verso l'archivio, al posto di una copia nel repo. Marco ha proposto questa strada per Codex, che non ha un interruttore per le skill; conviene usarla anche per Claude, così il meccanismo è uno solo.
  - `<repo>/.agents/skills/<nome>` (Codex) e `<repo>/.claude/skills/<nome>` (Claude) → junction assoluta su `~/polycontext/skills/<nome>`. La skill non viene collegata nelle destinazioni globali (altrimenti Codex la carica due volte).
  - Il collegamento non entra nel repo: si esclude con `.git/info/exclude` (locale, non versionato, condiviso fra i worktree). Così i repo dei clienti e di team restano puliti.
  - Da gestire:
    - **worktree** (Orca ne crea molti): il collegamento non è versionato, quindi non arriva in un worktree nuovo. PolyContext deve riconoscere i worktree dello stesso repo (`git worktree list`) e ricreare lì i collegamenti;
    - **repo con la convenzione di Marco**, dove `.agents/skills` e `.claude/skills` puntano a `../skills`: il collegamento va in `skills/<nome>`, accanto ai sorgenti del repo, escluso con `info/exclude` (scelta di Marco del 10/12/2026);
    - le junction di Windows vengono seguite da Codex e da Claude (verificato, passo 3).
  - Le skill accese ovunque restano nelle destinazioni globali di M2.

## Verifica degli interruttori per progetto (10/12/2026)

Fonti: documentazione corrente di Claude Code (code.claude.com: settings, plugins, mcp, skills, permissions, memory), sorgente di Codex su `openai/codex` main (le pagine developers.openai.com ora rimandano a learn.chatgpt.com, i `docs/` del repo sono vuoti), 104 file di configurazione nelle root dei progetti, la mappa di `orca-plugins/orca-ballast/docs/how-it-works.md`.

| Elemento | App | Interruttore per progetto | Dove | Toglie dal contesto | Default spento possibile |
|---|---|---|---|---|---|
| Plugin | Claude | `enabledPlugins["x@m"]: true/false` | `.claude/settings.json` o `.local.json` (local > project > user, chiave per chiave) | sì | sì: già usato (acme-* `false` per l'utente, `true` in 50 repo) |
| Skill utente o di progetto | Claude | `skillOverrides["nome"]: "on" / "name-only" / "user-invocable-only" / "off"` | qualsiasi settings | `off` sì; `name-only` lascia solo il nome | sì: la mappa si unisce chiave per chiave fra `settings.json` e `settings.local.json`, sulla stessa chiave vince il file locale; vale anche per le skill di claude.ai, col nome semplice o con il prefisso `anthropic-skills:` (verificato il 10/12/2026) |
| Skill di un plugin | Claude | nessuno (`skillOverrides` non si applica, né col nome semplice né con `plugin:nome`, verificato il 10/12/2026) | — | — | solo spegnendo il plugin |
| MCP utente | Claude | `deniedMcpServers += {serverName}` | settings di progetto | sì: il server non si connette | no: un divieto utente non si annulla nel progetto. Si usa `projects.<path>.mcpServers` |
| MCP utente (dal menu `/mcp`) | Claude | `disabledMcpServers` | `~/.claude.json`, voce del progetto | sì | solo lista nera; mai usato sul PC |
| MCP di `.mcp.json` | Claude | `enabledMcpjsonServers` / `disabledMcpjsonServers` / `enableAllProjectMcpServers` | qualsiasi settings | sì | sì |
| MCP di un plugin | Claude | `permissions.deny: "mcp__plugin_<p>_<s>__*"` | settings di progetto | i tool sì, il processo parte lo stesso | parziale |
| Istruzioni | Claude | `claudeMdExcludes` (glob su percorsi assoluti) | qualsiasi settings | sì | — |
| MCP | Codex | `[mcp_servers.x] enabled = false/true` | `.codex/config.toml` del repo | sì: il server non parte | sì, con repo fidato |
| Plugin e loro MCP | Codex | `[plugins."x@m"] enabled`, `[plugins."x@m".mcp_servers.s] enabled` | `.codex/config.toml` del repo | sì | sì, con repo fidato (c'è un test nel sorgente) |
| Skill | Codex | **nessuno** | — | — | no: `[[skills.config]]` è letto solo dal file utente e da `-c` |
| Skill incluse con Codex | Codex | `[skills.bundled] enabled = false` | `.codex/config.toml` del repo | sì | sì |
| Istruzioni | Codex | `AGENTS.override.md`; `project_doc_max_bytes = 0` (dedotto dal sorgente) | repo | sì | — |

Regole di Codex verificate nel sorgente:

- `.codex/config.toml` si legge in ogni cartella dalla root del progetto (`.git`, o `project_root_markers`) fino alla cartella di lavoro; vince il più vicino.
- Conta solo se il progetto è fidato: `[projects.'<path>'] trust_level = "trusted"` nel file utente (confronto senza maiuscole su Windows, prima la cartella di lavoro poi la root del repo). Altrimenti viene ignorato senza errori visibili nella sessione.
- Le tabelle si uniscono in profondità: un progetto può cambiare solo `mcp_servers.x.enabled`. Gli array (`enabled_tools`, `disabled_tools`) sostituiscono quelli utente, non si sommano.
- Un progetto non può impostare `model_provider`, `notify`, `profile`, `profiles`, `otel` e poche altre chiavi.
- `[projects.'<path>']` nel file utente accetta solo `trust_level`.
- `[[skills.config]]` nel progetto viene ignorato: `skill_config_rules_from_stack` (`codex-rs/config/src/skills_config.rs`) legge solo i livelli User e SessionFlags.
- Le skill in `.agents/skills` del repo non dipendono dalla fiducia.

Prove sui file reali:

- In orca-ballast le sessioni Claude prima della modifica di `.claude/settings.json` (12/11) caricavano 10 connettori claude.ai, quelle dopo nessuno: `deniedMcpServers` nel progetto funziona.
- `deniedMcpServers` confronta i nomi in modo esatto. In `~/.claude/settings.json` c'è `{"serverName":"claude.ai Atlassian"}`, ma il nome reale è `claude.ai Atlassian MCP`: il divieto non ha effetto (Marco lo corregge a mano).
- Nessuna voce di fiducia Codex per `D:\server\www\*`: i `.codex/config.toml` dei siti (es. brevo e shop-oms spenti in `sito-c`) non venivano letti, perché le voci esistenti puntavano a `C:\laragon` e `D:\laragon`. Corretto il 10/12/2026: in `~/.codex/config.toml` ora ci sono le voci per i quattro siti di `D:\server\www`, e da `~/.claude.json` sono state tolte le voci di progetto laragon, tutte vuote. Le home Codex di Orca (`codex-accounts`, `codex-runtime-home`) e il profilo Claude di Orca hanno ancora le voci laragon: Orca non toglie le voci tolte a monte (passo 4).
- Orca·Codex usa `%APPDATA%\orca\codex-accounts\<id>\home` (due account), con `config.toml` proprio, quasi uguale a `~/.codex/config.toml`, una cartella `skills` vuota (non vede `~/.codex/skills`) e un `AGENTS.md` che rimanda a `~/.codex/AGENTS.md`. Vede invece `~/.agents/skills`, che sta nella home utente.
- Le skill di brand (`demo-*`, `shop-oms`) oggi stanno in `~/.codex/skills`: accese in ogni repo per Codex Desktop, invisibili per Orca·Codex.
- orca-ballast scrive `[[skills.config]]` nel `.codex/config.toml` del progetto, dove Codex lo ignora: è un bug di Ballast, da correggere se se ne riusa il core.

## Passi aperti prima del codice di M3

1. Marco:
   - prova l'installer 0.2.2: sincronizzazione MCP (es. adottare brevo), icona della tray, interruttori per repo (skill, MCP, plugin), ricerca nel profiler MCP, uso delle skill per repo;
   - ~~corregge il nome Atlassian in `~/.claude/settings.json`~~ fatto il 10/12/2026 (`claude.ai Atlassian MCP`). Orca ha copiato la voce nuova nel suo profilo in circa 25 secondi, tenendo anche quella vecchia in fondo: altra conferma che Orca aggiunge e non toglie. La voce vecchia è stata tolta a mano dal profilo.
2. ~~Marco conferma la proposta delle skill collegate per repo~~ confermata il 10/12/2026, anche per i repo con `skills/` proprio (collegamento dentro `skills/`, escluso da git).
3. ~~Verifica pratica delle junction~~ fatta il 10/12/2026: in un repo di prova con una skill copiata e una collegata tramite junction assoluta verso una cartella fuori dal repo, sia `codex exec` (codex-cli 0.175.0) sia `claude -p` (Claude Code 2.1.341) elencano entrambe le skill. Le junction in `.agents/skills` e `.claude/skills` funzionano.
4. ~~Verificare se Orca copia nel suo profilo anche `projects.<path>.mcpServers` di `~/.claude.json`~~ (comportamento aggiornato alla 1.4.324 in «Orca e i server MCP», più sotto) verificato il 10/12/2026 (Orca 1.4.301, Claude Code 2.1.341) con una voce di progetto fittizia per un percorso che non esiste, cambiata a passi, aprendo ogni volta una nuova sessione con `orca agent launch`:
   - Orca copia la voce del progetto nel suo profilo all'avvio di ogni nuova sessione Orca·Claude, non mentre una sessione è aperta: in 3 minuti senza sessioni nuove non è arrivata, con una sessione nuova è arrivata subito.
   - `mcpServers` viene sostituito per intero: un server tolto in `~/.claude.json` sparisce anche dal profilo alla sessione successiva, e viene copiato anche `mcpServers: {}`.
   - `disabledMcpServers` non viene copiato. Orca·Claude ha il suo `disabledMcpServers` per progetto, quello del pannello `/mcp` di Orca.
   - Una voce di progetto tolta del tutto da `~/.claude.json` resta nel profilo (come le 13 voci laragon). Fra i server utente, `crm` resta nel profilo Orca dopo essere stato spostato nel progetto: lì Orca aggiunge e non toglie.

   Conseguenze per M3: l'eccezione `on` di un MCP spento di default arriva a Orca·Claude dalla sessione successiva, e lo stato per repo lo dice. Lo spento nel repo (`disabledMcpServers`) non arriva: lo stato per repo avvisa di ripeterlo dal pannello `/mcp` di Orca. PolyContext toglie solo il server dalla voce di progetto, mai la voce intera, quindi Orca segue anche le rimozioni. Nel profilo Orca resta la voce vuota della prova (`C:/Users/utente/polycontext-probe-orca`), innocua.

   Per Codex è verificato il 10/12/2026: le 4 voci di fiducia di `D:\server\www` aggiunte a `~/.codex/config.toml` sono arrivate in pochi minuti nel `config.toml` dell'account Orca in uso, ma le 7 voci laragon tolte sono rimaste. Orca aggiunge e non toglie; l'altro account si aggiorna solo quando viene usato. Conseguenza per M3: spegnere qualcosa togliendolo da `~/.codex/config.toml` non basta per Orca·Codex, serve `enabled = false` esplicito.
5. ~~Resolver: aggiungere `codex-accounts/<id>/home` di Orca~~ fatto il 10/12/2026.
6. M3, primo blocco fatto il 10/12/2026 (vedi sotto), plugin, pannello `/mcp` di Orca, uso delle skill e `rules.yaml` con i suggerimenti per progetto lo stesso giorno. Fatti lo stesso giorno: il default dei plugin dalla UI con lo spegnimento a livello utente delle skill mai usate in nessun repo, e nell'adozione lo spento di default per gli MCP definiti per un solo progetto (caso `crm`), vedi sotto. Fatta lo stesso giorno la prova del passo 4 su Orca·Claude. Resta la verifica del pannello `/mcp` di Orca con un server spento davvero. Fatto l'11/12/2026: l'uso degli MCP dalle cronologie (strumenti `mcp__<server>__…` di Claude, `McpToolCall` di Codex), che propone anche i plugin con server MCP mai chiamati e, con `off: mcp:…` in una regola sull'uso, i server dell'archivio. Fatto l'11/12/2026: `[skills.bundled] enabled = false` per le skill incluse con Codex (vedi "Default per l'utente").

## Implementazione (10/12/2026)

Codice in `src/main/sync/scope.ts` (stato voluto e modifiche), `src/main/sync/repo.ts` (git, worktree, `info/exclude`), `SyncEngine.planScope`; test in `test/scope.test.ts`. Il core di orca-ballast non è stato riusato: le modifiche mirate a JSON e TOML c'erano già in `mcp.ts` e sono state generalizzate.

- **Manifest** (`polycontext.yaml`): `default: off` su skill e MCP (se manca vale `on`), `repos.<percorso>.on/off` con le chiavi `skill:<nome>` e `mcp:<nome>`. Un worktree scelto nella UI viene registrato sul repo principale.
- **Cosa scrive**, solo tramite piano con anteprima e backup:
  - skill spenta di default: toglie i collegamenti globali; nel repo e nei suoi worktree crea `.claude/skills/<nome>` e `.agents/skills/<nome>` (o `skills/<nome>` con la convenzione) e la riga in `.git/info/exclude`, dentro un blocco di PolyContext;
  - skill accesa di default, spenta nel repo: `skillOverrides` in `.claude/settings.local.json` (escluso da git se lo crea PolyContext). Per Codex il piano avvisa che resta accesa;
  - MCP spento di default: toglie la voce utente di Claude e scrive `enabled = false` in `~/.codex/config.toml`; nel repo scrive `projects.<percorso>.mcpServers` in `~/.claude.json` (una voce per worktree) e `enabled = true` in `.codex/config.toml`; propone la fiducia Codex del repo principale se manca. In OpenCode scrive `disabled: true` e le eccezioni dei repo non valgono (dal 30/12/2026);
  - MCP acceso di default, spento nel repo: `disabledMcpServers` della voce di progetto e `enabled = false` per Codex. Se ci sono profili Claude di Orca, anche `deniedMcpServers` in `.claude/settings.local.json` del repo e dei worktree (dal 30/12/2026, vedi «Orca e i server MCP»).
- **Solo gli elementi richiesti** (dal 30/12/2026): il piano di un interruttore contiene le modifiche e gli avvisi degli elementi cambiati, non quelle in sospeso di altri elementi o repo. Quelle stanno in Riallinea.
- Spegnendo di default un MCP, i progetti che in `~/.claude.json` lo definiscono già diventano eccezioni `on`: nessuno perde un server che usa.
- **Controllo periodico**: dopo ogni scansione e a ogni modifica osservata il riallineamento ricrea i collegamenti nei worktree nuovi (automatico), segnala i valori cambiati a mano e propone di togliere le voci MCP per progetto rimaste dove il server è spento (non automatico).
- **Orca**: i suoi file restano in sola lettura. Lo stato voluto e quello effettivo di ogni profilo sono in Elementi → Archivio e backup, «Server MCP in Orca» (sezione qui sotto).
- **Backup e ripristino**: ogni valore cambiato in un file JSON o TOML viene salvato da solo (chiave o tabella), e il ripristino rimette solo quello, senza riportare indietro il resto del file.

### Orca e i server MCP (30/12/2026)

Letto nel sorgente di Orca 1.4.324 (licenza MIT, tag del repo `stablyai/orca`) ed eseguito con le sue funzioni di copia su dati finti; fino alla 1.4.327 gli stessi file cambiano solo negli import. Claude Code 2.1.358 provato con home temporanee. Codice in `src/main/sync/orcaMcp.ts`, test in `test/orca-mcp.test.ts` con una Orca simulata (`test/orcaSim.ts`).

**Come copia Orca**

| Da | A | Aggiunge e aggiorna | Toglie |
|---|---|---|---|
| `mcpServers` di `~/.claude.json` | ogni profilo Claude, all'avvio di una sua sessione | sì, tranne le voci del profilo con credenziali proprie | **mai** |
| `projects.<percorso>.mcpServers` di `~/.claude.json` | come sopra | sì, come sopra | sì, se la copia nel profilo non è stata cambiata (impronte in `claude-state-sync.json`) |
| `disabledMcpServers` dei progetti | non viene copiato | no | no |
| header diversi da `Accept`, `Content-Type`, `User-Agent` e simili, variabili di accesso (`AWS_*`, `AZURE_*`, `ANTHROPIC_*`…) | non vengono copiati: il server arriva senza | no | no |
| `[mcp_servers]` di `~/.codex/config.toml` | tutti gli account Codex quando Orca parte o si sceglie un account; l'account in uso prima di una sua sessione | sì, `enabled = false` compreso | sì, se il server risulta copiato da Orca (`.orca-config-settings-baseline.json`) |
| `[projects]` (fiducia) di `~/.codex/config.toml` | come sopra | sì, ma un `untrusted` dell'account resta | no |

Con «System default» Orca usa direttamente `~/.codex`. `codex-runtime-home` è un ripiego per quando quella home manca: non è un account e non entra nel confronto.

**Come decide Claude Code**

- La voce del progetto vince per intero su quella utente con lo stesso nome: una copia senza `Authorization` nel progetto copre quella utente che ce l'ha.
- In un worktree git valgono `mcpServers` e `disabledMcpServers` della voce del **repo principale**, non quelli della voce del worktree. `deniedMcpServers` nei settings, invece, serve in ogni cartella.
- `deniedMcpServers: [{ "serverName": "…" }]` in `.claude/settings.local.json` spegne il server con qualunque profilo, quindi anche nelle sessioni Orca. Il server sparisce anche dal pannello `/mcp`: si riaccende da PolyContext, non da lì.

**Cosa può fare PolyContext**

Orca non offre un comando per attivare, spegnere o togliere un server dai suoi profili: `orca mcp list` legge soltanto, e i metodi interni riguardano la lista di server di Orca. Quindi:

- *acceso di default, spento nel repo*: si risolve con un piano, scrivendo `deniedMcpServers` nel repo (backup, ripristino, esclusione da git se il file è nuovo; le altre regole della lista restano). La prima volta si applica da Riallinea; nei worktree nuovi la regola già approvata arriva dal riallineamento automatico. Una regola scritta a mano non si toglie: compare come conflitto;
- *spento di default*: in Codex arriva da sé. In Claude resta il server utente, che si toglie a mano;
- *credenziali non copiate*: si rimettono a mano, come riferimento `${VARIABILE}`; da lì in poi Orca non tocca più quella voce, quindi non riceve nemmeno le modifiche successive dell'archivio.

**Procedura manuale.** La scheda «Server MCP in Orca» dà il comando pronto, per riga o per tutto il profilo. PolyContext non lo esegue. In PowerShell:

```powershell
$old = $env:CLAUDE_CONFIG_DIR
$env:CLAUDE_CONFIG_DIR = '<%APPDATA%>\orca\claude-profiles\<id>\home'
claude mcp remove --scope user 'redesign'
Push-Location -LiteralPath '<repo>'; claude mcp remove --scope local 'brevo'; claude mcp add --scope local --transport http 'brevo' '<url>' --header 'Authorization: Bearer ${BREVO_API_KEY}'; Pop-Location
$env:CLAUDE_CONFIG_DIR = $old
```

Su macOS e Linux è lo stesso, in una sottoshell con `export`. Va lanciato fuori da una sessione di Claude; le sessioni già aperte cambiano al riavvio. `claude mcp remove` tocca solo quella voce: credenziali OAuth e altri server restano (provato in PowerShell 7, Windows PowerShell 5.1 e bash). Il comando manca quando la voce nel profilo è diversa dall'archivio, perché potrebbe essere una scelta dell'utente, o quando la definizione ha campi che `claude mcp add` non sa scrivere.

**Alternative che chiedono una modifica architetturale**, non realizzate:

1. *Lista MCP di Orca* (Impostazioni → MCP servers), che ha già la scelta per workspace e per agente. «Move to Orca» toglie anche le copie dai profili, ma toglie il server da `~/.claude.json` e `~/.codex/config.toml`: fuori da Orca sparirebbe. Diventa una destinazione possibile se Orca pubblica un comando per scriverla, o con un plugin di Orca che porta i suoi `mcpServers`.
2. *Eccezioni in un `.mcp.json` locale* escluso da git, con `enabledMcpjsonServers`: tutti i profili leggono lo stesso file e i riferimenti `${VARIABILE}` restano. Chiede di riconoscere i `.mcp.json` versionati dei repo e di scriverlo in ogni worktree.
3. *Scrivere nei profili di Orca* con un piano: scartata, sono file interni che Orca riscrive mentre li usa e contengono lo stato dell'account.

### Plugin (10/12/2026)

Codice in `src/main/sync/plugins.ts`. Nei repo di Marco i plugin sono già accesi e spenti per progetto, a mano o da `/kit-init`: più di 60 file `.claude/settings.json` con `enabledPlugins`, alcuni `skillOverrides` (`off`, `name-only`) e diversi `[plugins."<id>"]` nei `.codex/config.toml` dei repo. Per questo i plugin non passano dall'archivio: i file restano la fonte.

- **Default**: quello di ogni app a livello utente (`enabledPlugins` in `~/.claude/settings.json`, `[plugins]` in `~/.codex/config.toml`). Si cambia dall'app (`/plugin`, impostazioni di Codex) o da "Default per l'utente" in Progetti (sezione sotto).
- **Eccezione nel repo**, solo tramite piano:
  - Claude: si scrive dove la chiave è già dichiarata. Se manca, va in `.claude/settings.local.json` (personale, escluso da git se lo crea PolyContext). Se è in `.claude/settings.json`, l'anteprima avvisa che vale per tutto il team. Vale anche per Orca·Claude, che legge gli stessi file;
  - Codex: `enabled` in `[plugins."<id>"]` del `.codex/config.toml` del repo, conservando le sottotabelle (es. `mcp_servers`); propone la fiducia se manca;
  - "come il default" toglie la chiave dai file del repo e dei worktree.
- **Niente riallineamento automatico** per i plugin: non c'è uno stato voluto nell'archivio da ripristinare.
- **Conto dei token per repo**: lo scanner legge le eccezioni del progetto (`enabledPlugins`, `skillOverrides`, `disabledMcpServers` di `~/.claude.json`, plugin e voci MCP parziali del `.codex/config.toml` fidato) e la colonna per app in Progetti le applica agli elementi utente. Prima contava solo lo stato utente: in `notes-repo` Claude passa da circa 9,7k a 7,8k token (MCP esclusi).

### Pannello `/mcp` di Orca e uso delle skill (10/12/2026)

- **Pannello `/mcp` della chat di Orca**: è il menu `/mcp` di Claude Code. Gli interruttori scrivono `disabledMcpServers` nella voce del progetto del `.claude.json` del profilo Orca (`claude-profiles/<id>/home/.claude.json`), che PolyContext legge in sola lettura e applica a Orca · Claude. I server dei plugin vi compaiono come `plugin:<plugin>:<server>`. Da verificare con un server spento davvero: sul PC, al 10/12/2026, nessun progetto ha server spenti (né in `~/.claude.json` né in Orca).
- **Uso delle skill** (ispirato a `/skill-doctor` di Claude Code, che indica le skill caricate ma inutilizzate): `src/main/usage/skillUsage.ts` legge le cronologie in sola lettura e ne tiene solo nomi, cartelle, orari, conteggi di token e id del catalogo degli strumenti mancanti.
  - Claude Code e chat di Orca (`~/.claude/projects`, collegata da Orca): strumento `Skill` e comandi `/nome` scritti dall'utente;
  - Codex (`~/.codex/sessions`, collegata dagli account di Orca): blocchi `<skill>` inseriti da `$nome` e letture di `skills/<nome>/SKILL.md` dagli strumenti (le modifiche con `apply_patch` non contano);
  - si conta una sessione per skill e cartella; una sessione conta per il repo se la sua cartella è il repo o una sua sottocartella (i worktree in altre cartelle restano fuori). La data è quella dell'ultimo messaggio, non del file: una copia o una sincronizzazione aggiorna anche i file di chat ferme da mesi;
  - prima lettura circa 4 s per 1.238 cronologie (2,3 GB), poi solo le righe nuove (cache in `skill-usage-cache.json` nella cartella dati), dopo ogni scansione.
  - In Progetti, sotto gli interruttori: skill caricate per app, quante usate nel repo e quanto pesano le altre. In Inventario, colonna Usi.

### Regole e suggerimenti per progetto (10/12/2026)

Decisioni di Marco del 10/12/2026: una skill è "mai usata" solo se nessuna app che la carica l'ha usata; finestra di 30 giorni e almeno 5 sessioni nel repo per giudicare; `rules.yaml` non si scrive a mano né con un editor della UI, ma con il copilota (M4), sempre tramite piano.

Verifica di `skillOverrides` con `claude -p` (Claude Code 2.1.341) in un repo di prova, leggendo l'elenco `skills` del messaggio iniziale di `--output-format stream-json`: tabella sopra. Lo schema "si scrive dove la chiave c'è già, altrimenti in `settings.local.json`" è quindi sicuro anche per le skill.

- **File**: `~/polycontext/rules.yaml`, accanto a `polycontext.yaml` (versionato). Lo scrive solo il piano `planRules`, che il copilota propone con `proponi_regole` (M4, passo 5): anteprima con il testo del file e l'effetto sui suggerimenti, backup del file di prima. Se manca o non è valido vale la regola predefinita, "Skill mai usate" (`off: [skill:*]`, `unused: 90`, `minSessions: 5`); l'errore compare in Progetti. Validazione rigida: una chiave sconosciuta rende il file non valido. Codice in `src/main/rules/` (`rules.ts` caricamento e validazione, `facts.ts` condizioni sul repo, `suggest.ts` suggerimenti); test in `test/rules.test.ts`.
- **Cosa dice una regola**: `when` e `unless` con `files` (glob dalla radice del repo), `extensions` (fino a 4 livelli, cartelle escluse come lo scanner, senza seguire link), `keywords` (in README, AGENTS.md, CLAUDE.md e nei manifest dei pacchetti), `path` (glob sul percorso); `on` e `off` con `skill:`, `mcp:`, `plugin:` anche con `*`; `unused` (giorni, al massimo 90) e `minSessions` solo con `off`; `except`. Chiavi diverse valgono insieme, i valori di una lista sono alternative. Sullo stesso elemento vince la prima regola.
- **Scelte già fatte**: un'eccezione già scritta nel repo (manifest, `enabledPlugins`, `skillOverrides`) vince sulle regole su file, estensioni, parole chiave e percorso. La regola sull'uso può invece proporre di togliere un'eccezione `on` di una skill che lì non si usa.
- **Leve**, per tipo: skill fuori dall'archivio, Claude `skillOverrides "off"` con lo schema dei plugin (`src/main/sync/claudeSettings.ts`, ora comune a `enabledPlugins` e `skillOverrides`, anche per le skill dell'archivio accese di default); Codex nessuna, la riga lo dice e le skill caricate solo da Codex finiscono in una nota. Skill dell'archivio spenta di default e collegata nel repo: si toglie l'eccezione, quindi il collegamento, per entrambe le app. Skill dei plugin: si propone il plugin intero, solo se nessuna delle sue skill è usata nel repo e il plugin non ha server MCP (il loro uso non è ancora misurato).
- **Uso**: `skillUsage.ts` tiene anche cartella e orario di ogni sessione (cache versione 2: dopo l'aggiornamento la prima lettura rilegge tutto).
- **Progetti**: badge con il numero di suggerimenti e il risparmio nella tabella; blocco Suggerimenti in cima al repo aperto, con motivo, regola, effetto per app, risparmio, "ignora" (salvato in `suggestions-ignored.json` nella cartella dati, lo stesso file delle segnalazioni di stato ignorate in Elementi) e un'unica anteprima per i suggerimenti scelti (`planScope`). Dopo l'applicazione parte una scansione, così conti e suggerimenti si aggiornano. Fra gli interruttori compaiono anche le skill fuori dall'archivio con un'eccezione nel repo, per riportarle al default.
- **Conto dei token**: `appBudget` (spostato in `src/shared/budget.ts`, usato anche dal main) accetta eccezioni simulate; il risparmio è la differenza, ricalcolata per l'insieme scelto, così una skill e il suo plugin non contano due volte. `skillOverrides` ora vale anche per le skill del progetto, e non più per quelle dei plugin, come verificato.
- **Skill con lo stesso nome di un plugin** (sempre attivo, senza `rules.yaml`, prima delle regole: `shadowRule` in `suggest.ts`): una skill del repo con lo stesso nome di una skill di un plugin acceso lì. Dalla documentazione di Claude Code (skills, settings, plugins, letta il 10/12/2026): le carica tutte e due, quella del plugin come `<plugin>:<nome>`; `/<nome>` lancia quella del repo, ma quando il modello sceglie dalla descrizione può prendere quella del plugin. `skillOverrides` non vale per le skill dei plugin, quindi la leva è il plugin intero. Il suggerimento spegne il plugin nel repo solo in `.claude/settings.local.json` (`ScopeChange.personal`), che vince su `settings.json`: quello è del team, e dove le copie non sono versionate un collega resterebbe senza nessuna delle due. La riga dice quali altre skill e quali server MCP del plugin si perdono; in Progetti sta in cima, con l'etichetta "skill doppie" anche nell'elenco. Prova sui dati reali (sola lettura): un solo caso, `progetto-x-analisi`, con le 14 `kit-*` copiate da un installatore e `acme-docs` acceso dal `settings.json` del repo; nessuna skill persa, circa 4k token in meno a sessione.
- **Prova sui dati reali** (10/12/2026, sola lettura): 21 repo con suggerimenti, circa 20 ciascuno, per Claude da 3k a 12k token a sessione in meno (in `notes-repo` da 9,8k a 6,2k). Metà delle skill proposte non è mai usata in nessun repo (skill di claude.ai, hf-cli, openfilm): il loro posto giusto è lo spegnimento a livello utente (sezione sotto). Calcolo su tutti i progetti in circa 150 ms.

### Valutare prima di spegnere (25/12/2026)

Decisione di Marco: poco uso non vuol dire inutile, quindi un suggerimento dovuto solo all'uso è un indizio da valutare.

- **Finestra**: 90 giorni (`USAGE_DAYS`), prima 30. Un `rules.yaml` che dice ancora `unused: 30` resta com'è: Progetti propone di chiedere a Poly il piano per portarlo a 90. Gli elenchi iniettati della Sonda restano a 30 giorni (`LISTING_DAYS`).
- **Cronologie sparite**: Claude Code cancella le chat vecchie, quindi la cache dell'uso (versione 7) conserva nomi, cartelle e orari già letti fino a fine finestra. Un file archiviato si riconosce dal nome e non conta due volte. Il pannello dice da quando esistono le cronologie (`historySince`): sul PC di Marco quelle di Codex partivano dal 18/12/2026.
- **Uso di Claude**: contano anche i `SKILL.md` letti con Read o dalla shell, come già per Codex. Anche leggere una skill per correggerla conta: meglio un uso di troppo che un falso "mai usata".
- **Selezione**: i suggerimenti delle regole sull'uso partono deselezionati, gli altri selezionati; la casella in testa li sceglie tutti o nessuno.
- **Fai valutare a Poly** (`askEvaluate`) prepara la richiesta per gli elementi scelti, o per tutti quelli dovuti all'uso. Poly usa `esamina_skill`: uso, chi nomina la skill, cosa nomina, simili, data di modifica. Caso reale: `cc-ganci` e `cc-ricerca-reel` mai invocate, ma nominate da `cc-reel` e `cc-metriche-social`.
- **Elementi protetti** (`src/shared/keep.ts`): mai proposti da spegnere, nemmeno da una regola fissa o con il plugin che li contiene per la regola sull'uso. `BUILTIN_KEEP` sta nel codice e si aggiorna con l'app; `settings.keep` ha solo le righe dell'utente, che vincono.

### Default per l'utente, MCP di un solo progetto e cartella home (10/12/2026)

Codice in `src/main/sync/userDefaults.ts`, `planScope` (op `utente`), `planAdoptMcp` e `scope.ts`; test in `test/userDefaults.test.ts` e `test/adoptOff.test.ts` (home finta).

- **Card "Default per l'utente"** in cima a Progetti: i suggerimenti "Mai usati in nessun repo", i plugin con acceso/spento per Claude e Codex, le skill già spente per l'utente con "Riaccendi". Un'unica anteprima (`planScope` senza repo), con il backup della singola chiave; dopo l'applicazione parte una scansione.
- **Plugin**: `enabledPlugins` in `~/.claude/settings.json`, `enabled` in `[plugins."<id>"]` di `~/.codex/config.toml`. Un repo che lo accende lo tiene acceso.
- **Skill mai usate in nessuna cartella** (regole sull'uso senza condizioni: nessuna app che la carica l'ha usata, nella finestra e con abbastanza sessioni in totale):
  - Claude: `skillOverrides "off"` in `~/.claude/settings.json`; un repo la riaccende con `"on"` nei suoi settings, che hanno la precedenza;
  - Codex: `[[skills.config]] name = "<nome>" enabled = false` in `~/.codex/config.toml`. Verificato nel sorgente di Codex (`codex-rs/config/src/skills_config.rs`): ogni voce ha `path` oppure `name` (con entrambi viene ignorata), si legge solo a livello utente e da riga di comando, le voci si applicano in ordine e l'ultima vince, e il nome vale per ogni skill caricata con quel nome, anche nei repo. Un repo quindi non può riaccenderla, e piano e interruttori lo dicono. PolyContext riscrive solo i propri blocchi (con `name`, senza `path`), lascia com'è il resto del file e lo ricontrolla dopo la scrittura; se il file ha una forma diversa si ferma e chiede di farlo a mano;
  - skill dell'archivio: default `off` nel manifest; plugin senza server MCP: spento per l'utente se nessuna sua skill è usata.
  - skill incluse con Codex (`~/.codex/skills/.system`: skill-creator, imagegen, openai-docs…), dall'11/12/2026: se nessuna è usata in nessuna cartella, una proposta sola (chiave `codex:bundled-skills`) che scrive `[skills.bundled] enabled = false` in `~/.codex/config.toml`; se una si usa, le altre restano proposte una per una con `[[skills.config]]`. Verificato nel sorgente di Codex (`bundled_skills_enabled_from_stack` in `codex-rs/config/src/skills_config.rs`, `codex-rs/ext/skills/src/host_service.rs`): le esclude al caricamento, non cancella la cartella, e `[[skills.config]]` non le riaccende. Una skill di Claude con lo stesso nome (es. `skill-creator`) resta proposta a parte, solo per Claude. Lo scanner le mostra spente con il motivo, la Dashboard segnala se Orca·Codex ha un valore diverso, "Riaccendi" sta fra le skill spente per l'utente;
- **Scanner e Dashboard**: le skill spente per l'utente compaiono con il motivo; un `"on"` nel repo le riaccende nel conto dei token di quel repo. La Dashboard segnala le differenze di `skillOverrides`, `[[skills.config]]` e `[skills.bundled]` con le copie di Orca.
- **Orca** copia `~/.claude/settings.json` nel profilo e `~/.codex/config.toml` negli account. I suoi file restano in sola lettura: l'anteprima dà un avviso per ogni copia che non ha ancora il nuovo valore. Prova sui dati reali, sola lettura: 40 elementi mai usati, circa 1,8k token in meno a sessione per Claude e 2,0k per Codex.
- **MCP definiti solo per un progetto** (caso `crm`, presente solo in `projects["C:/Users/utente"]` di `~/.claude.json` e nel profilo Orca): l'adozione propone "spento di default, acceso solo lì" con una casella nella riga. Il piano registra nel manifest `default: off` e l'eccezione `on`, toglie l'eventuale voce utente di Claude e scrive la voce Codex con `enabled = false`. Le scritture nel progetto vengono calcolate sul manifest come sarà dopo l'adozione e si applicano solo insieme all'adozione. Verificato in sola lettura che la voce reale di `crm` torna da archivio a `~/.claude.json` identica, quindi il progetto risulta allineato.
- **La cartella home come progetto**: in `C:\Users\utente` i file "del progetto" (`.claude/settings.json`, `.claude/skills`, `.codex/config.toml`, `.agents/skills`) sono quelli utente, quindi un'eccezione per repo scritta lì cambierebbe il default ovunque. Il rischio c'era già: spegnendo di default un MCP definito per la home, il piano registrava la home come eccezione e avrebbe scritto `enabled = true` in `~/.codex/config.toml`. Ora:
  - nella home valgono solo le eccezioni MCP di Claude (la voce del progetto in `~/.claude.json`); il resto è "non supportato", con una nota;
  - niente fiducia Codex per la home, e gli interruttori non mostrano plugin e skill fuori dall'archivio, perché lì sono i default;
  - c'è anche una rete di sicurezza in `pushEdit`: nessun piano scrive un'eccezione per repo dentro `~/.claude`, `~/.codex` o `~/.agents/skills`.
  - Per `crm` con Codex fra le destinazioni, quindi, Codex resta spento anche nella home: la voce serve solo se un altro repo lo accende.
- **Correzione**: il manifest veniva salvato anche senza archivio, e il ripristino dei piani di soli plugin o default per l'utente falliva (`polycontext.yaml` non trovato).
