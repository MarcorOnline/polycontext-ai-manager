# Changelog

What changes for people using PolyContext, newest first. Cosa cambia per chi usa PolyContext, dalla versione più recente.

## 0.36.0

### English

- **Delete skills, plugins and MCP servers from wherever you see them.** Press the trash button, or right-click and choose **Delete…**, in **Agents**, **Items**, **Projects**, **Probe → MCP servers** and **Library and backups**.
- PolyContext picks the right way: it moves a skill’s folder to the backup, removes a server from the configuration file, takes a library item out of every app, or runs the plugin uninstaller. **Codex plugins can now be uninstalled too**, not only Claude’s.
- You always see a preview first, and nothing changes until you press Apply. Copies in your projects are not ticked for you when you also have the item at user level. To undo, restore the backup from **Library and backups**.
- Where PolyContext can’t delete something, such as items in Orca profiles or from claude.ai, the right-click menu tells you why.
- The trash replaces **Remove from the apps…** and **Uninstall from Claude…**.

### Italiano

- **Elimini skill, plugin e server MCP da dove li vedi.** Premi il cestino, oppure tasto destro → **Elimina…**, in **Agenti**, **Elementi**, **Progetti**, **Sonda → Server MCP** e **Archivio e backup**.
- PolyContext sceglie il modo giusto: sposta nel backup la cartella di una skill, toglie un server dal file di configurazione, toglie un elemento dell’archivio da tutte le app, o avvia la disinstallazione del plugin. **Ora si disinstallano anche i plugin di Codex**, non solo quelli di Claude.
- Vedi sempre prima l’anteprima, e non cambia niente finché non premi Applica. Se hai l’elemento anche a livello utente, le copie nei progetti partono senza spunta. Per tornare indietro ripristina il backup da **Archivio e backup**.
- Dove PolyContext non può eliminare, per esempio nei profili di Orca o per gli elementi di claude.ai, il menu del tasto destro dice perché.
- Il cestino sostituisce **Rimuovi dalle app…** e **Disinstalla da Claude…**.

## 0.35.0

### English

- **Plugins from your other computers install with one click.** In **Your computers**, every plugin missing on this PC has an **Install** button, and **Install all** adds them together. No more copying commands into a terminal, though they are still there under **Commands**.
- Each plugin shows the source it comes from: install only what you recognize. Nothing installs by itself, every installation has a backup, and a command that fails halfway is undone. If a marketplace with the same name but another source is already registered, PolyContext stops and tells you.
- **Your computers** is now in the second part of the sidebar, with Probe and Skill evaluator.

### Italiano

- **I plugin degli altri tuoi PC si installano con un clic.** In **I tuoi PC** ogni plugin che qui manca ha il pulsante **Installa**, e **Installa tutti** li aggiunge insieme. Non serve più copiare i comandi in un terminale: se li vuoi, sono sotto **Comandi**.
- Ogni plugin mostra l’origine da cui arriva: installa solo quelli che riconosci. Niente si installa da solo, ogni installazione ha un backup e un comando fallito a metà viene annullato. Se c’è già un marketplace con lo stesso nome ma un’altra origine, PolyContext si ferma e te lo dice.
- **I tuoi PC** ora sta nella seconda parte della barra laterale, con Sonda e Valutatore di skill.

## 0.34.0

### English

- **Your computers: everything back after formatting, and every PC aligned.** Connect a private GitHub repo of yours from the new **Your computers** section. Skills, MCP servers, instructions, rules, project switches, exclusions and shared settings are kept there. On another PC, connect the same repo and choose what to bring. PolyContext has no server, needs no extra account and never stores your GitHub sign-in: it uses the one Git or GitHub CLI already has.
- Before the first upload you see the whole list and untick what should stay on this PC. Local paths, values of environment variables and your library’s history are never uploaded. Items that look like they contain a secret stop and wait for you. Uploads stop if the repo is public.
- Switches, exclusions, rules, shared settings and text changes to skills you already have arrive by themselves, with a notice and a backup to undo them. New skills, scripts, MCP servers, instructions and removals wait for your click. If an item changed on two computers, you choose which version to keep. You can turn automatic changes off.
- Projects are recognized by their Git remote, even in different folders. If one can’t be found, PolyContext asks where it is.
- Plugins and environment variables missing on this PC are listed, with the commands to install the plugins.
- Fix: a copy of a skill or an MCP server that PolyContext had never linked is no longer imported over the library by automatic realign. It now shows up as a conflict, and you choose.

### Italiano

- **I tuoi PC: ritrovi tutto dopo una formattazione, e ogni PC resta allineato.** Dalla nuova sezione **I tuoi PC** colleghi un tuo repo GitHub privato. Lì si conservano skill, server MCP, istruzioni, regole, interruttori dei progetti, esclusioni e impostazioni condivise. Su un altro PC colleghi lo stesso repo e scegli cosa portare. PolyContext non ha server, non chiede un altro account e non conserva il tuo accesso a GitHub: usa quello di Git o di GitHub CLI.
- Prima del primo invio vedi tutto l’elenco e togli la spunta a ciò che deve restare su questo PC. I percorsi locali, i valori delle variabili d’ambiente e la cronologia dell’archivio non salgono mai. Gli elementi che sembrano contenere un segreto si fermano e aspettano te. Se il repo è pubblico non parte nulla.
- Interruttori, esclusioni, regole, impostazioni condivise e modifiche di testo alle skill che hai già arrivano da soli, con un avviso e un backup per annullare. Skill nuove, script, server MCP, istruzioni ed eliminazioni aspettano il tuo clic. Se un elemento è cambiato su due PC scegli tu quale versione tenere. Puoi spegnere le modifiche automatiche.
- I progetti si riconoscono dal remoto Git, anche in cartelle diverse. Se uno non si trova, PolyContext chiede dov’è.
- I plugin e le variabili d’ambiente che mancano su questo PC sono elencati, con i comandi per installare i plugin.
- Correzione: una copia di una skill o di un server MCP che PolyContext non aveva mai collegato non viene più importata sopra l’archivio dal riallineamento automatico. Ora compare come conflitto e scegli tu.

## 0.33.0

### English

- **PolyContext is introduced to agents by default.** On first setup or the first launch after upgrading, the desktop app adds the polycontext skill for questions about skills, plugins and MCP servers, plus short global reminders for Claude Code and Codex. Existing instructions are backed up. Custom skills with the same name are left alone.
- Turn the guide off in **Settings → Introduce agents to PolyContext** or disable **polycontext** in a repository’s switches under **Projects**. Claude disables the skill locally. Other clients can still list it and are instructed to skip it in that repository. Start a new session to pick up changes.

### Italiano

- **Gli agenti conoscono PolyContext per impostazione predefinita.** Alla prima configurazione o al primo avvio dopo l’aggiornamento, l’app aggiunge la skill polycontext per le domande su skill, plugin e server MCP e un breve promemoria globale per Claude Code e Codex. Le istruzioni esistenti vanno in backup. Le skill personali con lo stesso nome restano intatte.
- Puoi spegnere la guida in **Impostazioni → Fai conoscere PolyContext agli agenti** oppure disattivare **polycontext** negli interruttori del repository in **Progetti**. Claude disabilita la skill localmente. Gli altri client possono ancora elencarla e ricevono istruzioni di ignorarla in quel repository. Apri una nuova sessione per usare le modifiche.

## 0.32.0

### English

- **Plugins on every agent.** The library now records what you want on each agent, and Poly picks how to get it there. If a plugin works in both Claude and Codex, drag any part of it to the library: Poly installs the whole plugin in the agent that lacks it, from the same marketplace. The preview shows the source, skills, hooks, MCP servers, extra tokens and exact commands. If what gets downloaded differs from the preview, Poly uninstalls it right away.
- Skills from claude.ai, and from plugins the other agent can’t install, still go to mirroring. Poly now says why a plugin can’t be installed there. If it becomes available later, Poly suggests the switch and ends mirroring only once the installation is verified.
- **Agents → Plugins on one agent only** lists plugins that are on in one agent and available for the other, with their token cost. **Fine as it is** puts a suggestion away.
- Every item in the library says how it reaches the agents: “Installed on every agent”, “Mirrored from Claude” or “Kept by Poly”. A plugin is a single entry, with its state and version on each agent.
- Skills an installer such as spec-kit copies into your projects are no longer offered for the library. They show up as managed by that installer.
- Plugins are read with the same rules Claude and Codex use, so skills in subfolders and commands that Codex turns into skills are now counted.
- **Library MCP servers also reach Cursor and GitHub Copilot CLI**, if installed. In **Items**, managed MCP servers have a circle for each of them. New servers you bring into the library have these destinations already selected when nothing is lost in translation. Each change goes through a preview and a backup, and touches only that server’s entry.
- Like OpenCode, Cursor and Copilot only follow the general setting. Turning a server off for everyone removes its entry, and turning it on again puts it back.
- A server that only exists in Cursor or Copilot can now be brought into the library.
- PolyContext now reads the MCP servers turned off in the GitHub Copilot settings, for all projects or a single one.
- Settings: hiding several tools in a row no longer loses a choice. Number fields show the value actually saved, and leaving one empty no longer saves zero.
- **Probe → Skills**: the “Choice not saved” warning goes away once a choice is saved.
- **Mirroring, safer with your files.** Removing a mirrored skill from the library shows a preview first when it would change a project’s Claude settings. Realign no longer offers to move a Codex skill of yours that has the same name. If an installer writes its own skill over Poly’s reference, Poly keeps it and asks which one you want.
- In **Items**, the dot of a plugin no longer ends the mirroring of a skill with the same name from another plugin.
- Restoring a backup brings mirroring back as it was, including for a single project. It no longer drops other skills from the library.
- Poly no longer recreates the folder of a project you deleted or renamed, and leaves alone the worktrees Orca is still preparing.
- “Stop managing” a skill that is on in some projects only now leaves a normal copy there, instead of a link to the library.
- One skill with an unsupported name no longer stops a whole plugin from being mirrored, and you can untick any skill in the preview. Poly also leaves out skills when Claude and Codex share the same skills folder.

### Italiano

- **Plugin su ogni agente.** L’archivio ora registra cosa vuoi su ogni agente, e Poly sceglie come portarcelo. Se un plugin funziona sia in Claude sia in Codex, trascinane in archivio una qualsiasi parte: Poly installa il plugin intero nell’agente che non lo ha, dallo stesso marketplace. L’anteprima mostra origine, skill, hook, server MCP, token in più e comandi esatti. Se quello che si scarica è diverso dall’anteprima, Poly lo disinstalla subito.
- Le skill di claude.ai, e dei plugin che l’altro agente non può installare, vanno ancora in mirroring. Poly ora dice perché un plugin lì non si può installare. Se più avanti diventa disponibile, Poly propone il passaggio e termina il mirroring solo a installazione verificata.
- **Agenti → Plugin presenti in un agente solo** elenca i plugin accesi in un agente e disponibili per l’altro, con il peso in token. **Va bene così** mette via la proposta.
- Ogni elemento dell’archivio dice come arriva agli agenti: «Installato su ogni agente», «In mirroring da Claude» o «Custodito da Poly». Un plugin è una voce sola, con stato e versione in ogni agente.
- Le skill che un installatore come spec-kit copia nei progetti non sono più proposte per l’archivio. Compaiono come gestite da quell’installatore.
- I plugin si leggono con le stesse regole di Claude e Codex: ora contano anche le skill nelle sottocartelle e i comandi che Codex trasforma in skill.
- **I server MCP dell’archivio arrivano anche a Cursor e GitHub Copilot CLI**, se installati. In **Elementi** i server MCP in archivio hanno un cerchio per ognuno. Per i server nuovi che porti in archivio queste destinazioni sono già spuntate, quando la traduzione non perde niente. Ogni modifica passa da anteprima e backup e tocca solo la voce di quel server.
- Come OpenCode, Cursor e Copilot seguono solo il valore generale. Spegnere un server per tutti toglie la sua voce, riaccenderlo la rimette.
- Un server che c’è solo in Cursor o in Copilot ora si può portare in archivio.
- PolyContext legge i server MCP spenti nelle impostazioni di GitHub Copilot, per tutti i progetti o per uno solo.
- Impostazioni: nascondere più strumenti di seguito non perde più una scelta. I campi numerici mostrano il valore salvato davvero, e lasciarne uno vuoto non salva più zero.
- **Sonda → Skill**: l’avviso «Scelta non salvata» sparisce quando una scelta viene salvata.
- **Mirroring più attento ai tuoi file.** Togliere dall’archivio una skill in mirroring passa dall’anteprima se cambia le impostazioni di Claude di un progetto. Riallinea non propone più di spostare una tua skill di Codex con lo stesso nome. Se un installatore scrive una sua skill al posto del riferimento di Poly, Poly la tiene e ti chiede quale vuoi.
- In **Elementi** il pallino di un plugin non termina più il mirroring di una skill omonima di un altro plugin.
- Ripristinare un backup rimette il mirroring com’era, anche per un solo progetto. Non fa più uscire altre skill dall’archivio.
- Poly non ricrea più la cartella di un progetto cancellato o rinominato, e non tocca i worktree che Orca sta ancora preparando.
- «Smetti di gestire» una skill accesa solo in alcuni progetti ora lascia lì una copia normale, non un collegamento all’archivio.
- Una skill con un nome non supportato non blocca più il mirroring di tutto il plugin, e nell’anteprima puoi togliere la spunta a qualsiasi skill. Poly lascia fuori le skill anche quando Claude e Codex usano la stessa cartella.

## 0.31.0

### English

- **Drag any skill to Poly’s library and every agent gets it.** Poly picks the technique. Your own files move to the library, after a preview. Skills from claude.ai or a plugin stay where they are and are **mirrored**: the library holds a reference that points the other agents to the original. Mirroring starts as soon as you drop the skill, without a preview, because it only adds Poly’s own files and links.
- From Claude a mirrored skill reaches Codex, Orca · Codex, OpenCode, Cursor, GitHub Copilot and Antigravity. From Codex it reaches Claude, Orca · Claude, OpenCode and Cursor. When the original changes, Poly updates the reference on its own. If the original disappears or the other agent gets a skill with the same name, mirroring pauses and Poly says why.
- **Agents** now tells apart **Local** items, **Installed** ones (from plugins and claude.ai, with the name of who distributes them) and mirrored ones, with a dashed outline. Select an installed skill to add all the skills from the same plugin at once.
- **Remove from library** ends mirroring and leaves the original alone.
- In **Items**, the circle of the other agent mirrors claude.ai and plugin skills for everyone. Choose a project first to link them only there.
- The **Poly Bridge** controls moved to **Only in this project**, in **Agents**: use them for plugin hooks and for skills you want in one repository only. Mirroring does not include a plugin’s hooks and MCP servers.
- You can also ask Poly: “make the claude.ai skills available in Codex”.

### Italiano

- **Trascina una skill nell’archivio di Poly e la ricevono tutti gli agenti.** La tecnica la sceglie Poly. I tuoi file si spostano nell’archivio, dopo l’anteprima. Le skill di claude.ai o di un plugin restano dove sono e vanno in **mirroring**: in archivio c’è un riferimento che porta gli altri agenti all’originale. Il mirroring parte appena rilasci la skill, senza anteprima, perché aggiunge solo file e collegamenti di Poly.
- Da Claude una skill in mirroring arriva a Codex, Orca · Codex, OpenCode, Cursor, GitHub Copilot e Antigravity. Da Codex arriva a Claude, Orca · Claude, OpenCode e Cursor. Quando l’originale cambia Poly aggiorna il riferimento da solo. Se l’originale sparisce, o l’altro agente riceve una skill con lo stesso nome, il mirroring si ferma e Poly dice perché.
- **Agenti** ora distingue gli elementi **Locali**, quelli **Installati** (da plugin e claude.ai, con il nome di chi li distribuisce) e quelli in mirroring, con il bordo tratteggiato. Seleziona una skill installata per portare in archivio tutte quelle dello stesso plugin.
- **Togli dall’archivio** termina il mirroring e lascia stare l’originale.
- In **Elementi** il cerchio dell’altro agente porta in mirroring le skill di claude.ai e dei plugin, per tutti. Scegli prima un progetto per collegarle solo lì.
- I comandi di **Poly Bridge** sono passati in **Solo in questo progetto**, in **Agenti**: servono per gli hook dei plugin e per le skill che vuoi in una sola repo. Il mirroring non comprende gli hook e i server MCP di un plugin.
- Puoi anche chiederlo a Poly: «porta su Codex le skill di claude.ai».

## 0.30.1

### English

- MCP servers that an Orca · Claude profile defines for a single project now show up in **Agents**, in the item details and in the token estimate. Before, only the profile-wide ones did, so the estimate for those projects was too low.
- A project MCP server turned off with `/mcp` or `deniedMcpServers` now shows as off and no longer counts towards the estimate, in both Claude and Orca · Claude.
- Servers in a project's `.mcp.json` now follow the choices of each Orca profile, not just those of Claude. Servers rejected in Claude's settings files count as off too.
- In **Agents**, the Orca columns now tell apart the library items linked by Poly from those active via Orca, for example “0 of 1 linked · 1 active via Orca”. Before, a server that was on could look off.
- When you ask Poly for the items of a project, the list now includes the MCP servers that Claude keeps for that project in `.claude.json`.
- When you check the status of MCP servers in Claude, those turned off with `/mcp` now show as “disabled in the project”.
- **Poly Bridge** now suggests first the skills that really need it: those synced from claude.ai or Codex, those of plugins made for one agent only and those written in the repo. Plugins also available for the other agent and your own skills outside the library sit in two closed groups, with advice on the better route.
- If a plugin already active in the destination contains a skill but leaves it off, for example because your organization distributes a reduced version of a package, Poly Bridge says so and no longer suggests it. You can still ask Poly to link it by name.
- When a plugin is turned off in a repo, **Poly Bridge** can now link skills with the same names from the other agent: choose them in **Items** or ask Poly by name. Before, the plugin blocked them even when off.

### Italiano

- I server MCP che un profilo di Orca · Claude definisce per un solo progetto ora compaiono in **Agenti**, nel dettaglio dell'elemento e nella stima dei token. Prima comparivano solo quelli validi per tutto il profilo, quindi la stima di quei progetti era troppo bassa.
- Un server MCP di progetto spento con `/mcp` o con `deniedMcpServers` ora risulta spento e non entra più nella stima, sia in Claude sia in Orca · Claude.
- I server del `.mcp.json` di un progetto ora seguono le scelte di ogni profilo di Orca, non solo quelle di Claude. Risultano spenti anche quelli rifiutati nei file di impostazioni di Claude.
- In **Agenti** le colonne di Orca ora distinguono gli elementi dell'archivio collegati da Poly da quelli attivi tramite Orca, per esempio «0 collegati su 1 · 1 attivo tramite Orca». Prima un server acceso poteva sembrare spento.
- Quando chiedi a Poly gli elementi di un progetto, l'elenco ora comprende i server MCP che Claude tiene per quel progetto in `.claude.json`.
- Quando verifichi lo stato dei server MCP in Claude, quelli spenti con `/mcp` ora risultano «spento nel progetto».
- **Poly Bridge** ora propone per prime le skill che ne hanno davvero bisogno: quelle sincronizzate da claude.ai o da Codex, quelle dei plugin fatti per un solo agente e quelle scritte nella repo. I plugin disponibili anche per l'altro agente e le tue skill fuori dall'archivio stanno in due gruppi chiusi, con il consiglio sulla strada migliore.
- Se un plugin già attivo nella destinazione contiene una skill ma non la attiva, per esempio perché la tua organizzazione distribuisce una versione ridotta di un pacchetto, Poly Bridge lo dice e non la propone più. Puoi comunque chiedere a Poly di collegarla per nome.
- Quando un plugin è spento in una repo, **Poly Bridge** ora può collegare le skill con gli stessi nomi dall'altro agente: sceglile in **Elementi** o chiedile a Poly per nome. Prima il plugin le bloccava anche da spento.

## 0.30.0

### English

- New **MCP servers in Orca** card in **Items → Library and backups**: for each Orca profile and account, which library servers should be on or off, which really are, and who fixes the difference. Orca aligns most of them itself. It never removes Claude user servers from its profiles and copies servers without their credentials: for those you get the exact command to run. PolyContext still never writes in Orca's files.
- Turning off an MCP server in one project now works in Orca sessions too: the plan also adds it to `deniedMcpServers` in the project's `.claude/settings.local.json`, worktrees included. For servers you had already turned off, open **Realign** once to add it. Such a server no longer shows in the `/mcp` panel of that project: turn it back on from PolyContext.
- A switch plan now contains only the items you changed. Pending changes to other items or projects stay in **Realign**, which now counts them too.
- MCP servers in Poly's library can now go to **OpenCode** too. Use the OpenCode circle in **Items**, or the checkbox when you add a server to the library. You see a preview first, and only that server's entry in your `opencode.json` or `opencode.jsonc` changes: comments and everything else stay.
- OpenCode follows the general on/off setting only: per-project exceptions do not apply there, and the preview says so. Servers already in your library are not added to OpenCode on their own.
- Automatic application never adds or changes an MCP server in your apps: those plans always wait for **Apply**. This includes turning a server on or off for every project in Codex and OpenCode.
- When Poly edits a JSON settings file, comments next to an added or removed entry stay where they belong.
- PolyContext no longer reads OpenCode's old `config.json`, which OpenCode 2.5.1 ignores: servers listed only there no longer look active.
- The name of the default suggestion rule is now translated in the English interface.

### Italiano

- Nuova scheda **Server MCP in Orca** in **Elementi → Archivio e backup**: per ogni profilo e account di Orca dice quali server dell'archivio dovrebbero essere accesi o spenti, quali lo sono davvero e chi sistema la differenza. Quasi tutto lo allinea Orca da sé. Non toglie mai i server utente di Claude dai suoi profili e copia i server senza le credenziali: per quei casi trovi il comando esatto da eseguire. PolyContext continua a non scrivere nei file di Orca.
- Spegnere un server MCP in un progetto ora vale anche nelle sessioni di Orca: il piano lo aggiunge anche a `deniedMcpServers` in `.claude/settings.local.json` del progetto, worktree compresi. Per i server già spenti prima, apri una volta **Riallinea**. Un server spento così non compare più nel pannello `/mcp` di quel progetto: si riaccende da PolyContext.
- Il piano di un interruttore contiene solo gli elementi che hai cambiato. Le modifiche in sospeso di altri elementi o progetti restano in **Riallinea**, che ora le conta.
- I server MCP dell'archivio di Poly ora possono andare anche in **OpenCode**. Usa il cerchio di OpenCode in **Elementi**, o la casella quando porti un server nell'archivio. Prima vedi l'anteprima, e cambia solo la voce di quel server in `opencode.json` o `opencode.jsonc`: commenti e tutto il resto rimangono.
- OpenCode segue solo il valore generale, acceso o spento: lì le eccezioni per progetto non valgono, e l'anteprima lo dice. I server già in archivio non vengono aggiunti a OpenCode da soli.
- L'applicazione automatica non aggiunge né cambia mai un server MCP nelle app: quei piani aspettano sempre **Applica**. Vale anche quando accendi o spegni un server per tutti i progetti in Codex e OpenCode.
- Quando Poly modifica un file di impostazioni JSON, i commenti accanto a una voce aggiunta o tolta restano al loro posto.
- PolyContext non legge più il vecchio `config.json` di OpenCode, che OpenCode 2.5.1 ignora: i server scritti solo lì non sembrano più attivi.
- Il nome della regola predefinita dei suggerimenti ora è tradotto nell'interfaccia in inglese.

## 0.29.0

### English

- **Run** under a command block in Poly's chat now runs it right after you confirm, shows the output with recognized secrets masked and sends it to Poly. It uses the folder Poly suggests, and **Stop** is available while it runs.
- The separate **Console** tab is gone: the chat does the same job.
- When there is more than one possible fix, Poly shows a card with the options. A chosen plan opens as a preview and still waits for **Apply**.
- You can ignore a "diverged" or "duplicate" report, giving a reason. It comes back if the item changes, and **Show ignored** lets you restore it.
- MCP servers with the same name in several files are no longer treated as loaded twice: context weight counts only the definition that wins.

### Italiano

- **Esegui** sotto un blocco di comandi nella chat di Poly lo lancia subito dopo la conferma, mostra l'uscita con i segreti riconosciuti mascherati e la manda a Poly. Usa la cartella proposta da Poly, e durante l'esecuzione c'è **Ferma**.
- La scheda **Console** non c'è più: fa tutto la chat.
- Quando gli interventi possibili sono più di uno, Poly mostra una scheda con le opzioni. Un piano scelto si apre in anteprima e aspetta comunque **Applica**.
- Le segnalazioni «divergente» e «duplicato» si possono ignorare indicando un motivo. Tornano se l'elemento cambia, e da **Mostra ignorati** si ripristinano.
- I server MCP con lo stesso nome in più file non risultano più caricati due volte: nel peso del contesto conta solo la definizione che prevale.

## 0.28.0

### English

- New **Console** tab: run a PowerShell, cmd, Git Bash, zsh or Bash command, with a confirmation every time, recognized secrets masked, a time limit and a **Stop** button.
- A `@synced` plugin with the same name as an active marketplace plugin is no longer shown as active or duplicate: it is marked as not loaded, because Claude Code loads the marketplace one.
- **Run** in the chat now reports the right error code when the last PowerShell command fails, and keeps accented letters in cmd.

### Italiano

- Nuova scheda **Console**: esegue un comando PowerShell, cmd, Git Bash, zsh o Bash, con conferma ogni volta, segreti riconosciuti mascherati, tempo massimo e **Ferma**.
- Un plugin `@synced` con lo stesso nome di un plugin marketplace attivo non risulta più attivo né duplicato: è segnato come non caricato, perché Claude Code carica quello del marketplace.
- **Esegui** nella chat ora riporta il codice d'errore giusto quando fallisce l'ultimo comando PowerShell, e in cmd conserva le lettere accentate.

## 0.27.0

### English

- **Probe → MCP servers** shows each server's real state in Claude Code (connected, to approve, to sign in, failing). If checking may start local servers, you are asked first.
- **Sign in** opens the browser for a server that needs it, without using a terminal.
- **Approve…** prepares a plan, with diff and backup, for the servers in a project's `.mcp.json`. It is never applied on its own.
- A server that asks for an OAuth sign-in is reported as "needs sign-in, not measurable" instead of failing.
- Searching your items also finds claude.ai connectors.

### Italiano

- **Sonda → Server MCP** mostra lo stato vero di ogni server in Claude Code (collegato, da approvare, da autenticare, in errore). Se la verifica può avviare server locali, prima te lo chiede.
- **Accedi** apre il browser per il server che lo richiede, senza terminale.
- **Approva…** prepara un piano, con diff e backup, per i server del `.mcp.json` di un progetto. Non si applica mai da solo.
- Un server che chiede l'accesso OAuth risulta «richiede login, non misurabile» e non più in errore.
- La ricerca fra gli elementi trova anche i connettori di claude.ai.

## 0.26.0

### English

- MCP server weight is more accurate: what every session loads (names and instructions) is counted apart from the tool schemas, which Claude and Codex load only when needed.
- Claude token estimates use a factor of 1.6 instead of 1.25.
- Next to the estimate you see the context **measured** in your recent sessions, split by source.
- When your agents keep looking for a command or Python package that is missing, the guide's bell offers to install it, from a fixed list and only when you click.

### Italiano

- Il peso dei server MCP è più preciso: ciò che ogni sessione carica (nomi e istruzioni) è contato a parte dagli schemi degli strumenti, che Claude e Codex caricano solo quando servono.
- La stima dei token di Claude usa un fattore 1,6 al posto di 1,25.
- Accanto alla stima vedi il contesto **misurato** nelle sessioni recenti, diviso per origine.
- Se i tuoi agenti cercano spesso un comando o un pacchetto Python che manca, la campanella della guida propone di installarlo, da un elenco chiuso e solo su clic.

## 0.25.0 and earlier

See the [releases page](https://github.com/MarcorOnline/polycontext-ai-manager/releases). Vedi la [pagina delle release](https://github.com/MarcorOnline/polycontext-ai-manager/releases).
