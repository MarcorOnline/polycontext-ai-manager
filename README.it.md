<div align="center">

<img src="resources/icon.png" alt="Logo di PolyContext" width="160" />

# PolyContext

**Un solo pannello per le skill, i plugin, le istruzioni e i server MCP dei tuoi assistenti AI.**

Sincronizza Claude Code e Codex, confronta i profili di Orca e porta skill e hook in OpenCode con Poly Bridge.
Confronta le stime del contesto anche per Cursor, GitHub Copilot CLI e Antigravity.

> «Praticamente è il CCleaner dell'AI.»
>
> *— Un collega che è riuscito a spiegare PolyContext meglio di me.*

[![Release](https://img.shields.io/github/v/release/MarcorOnline/polycontext-ai-manager?include_prereleases&label=release)](https://github.com/MarcorOnline/polycontext-ai-manager/releases)
![Piattaforma](https://img.shields.io/badge/piattaforma-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-4f6ef7)
![Electron](https://img.shields.io/badge/Electron-45-47848f?logo=electron&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)
[![Licenza MIT](https://img.shields.io/badge/licenza-MIT-22b38a)](LICENSE)

[English](README.md) · **Italiano**

[Funzioni](#funzioni) · [App e copertura dei test](#app-supportate) · [Installazione](#installazione) · [Come si usa](#come-si-usa) · [Sicurezza](#sicurezza) · [Sviluppo](#sviluppo) · [Licenza](#licenza)

</div>

---

![Vista Agenti: cosa carica ciascuno tra Claude e Codex, con i token stimati, e la chat di Poly con le domande proposte](docs/images/dashboard-it.png)

## Perché

Se usi più di un assistente di programmazione, la configurazione si sparpaglia:

- la stessa skill è copiata in `~/.claude/skills`, `~/.agents/skills` e in metà dei tuoi repo, e le copie divergono;
- un server MCP va configurato a mano in `~/.claude.json` e in `config.toml`, con formati diversi;
- ogni sessione paga in token descrizioni e schemi di strumenti che in quel repo non servono;
- non è chiaro cosa vede davvero ciascuna app, né da quale file arriva.

PolyContext riunisce questi file in una sola vista e ti propone le correzioni. In [Sicurezza](#sicurezza) trovi le modifiche che può applicare in automatico.

## Funzioni

| | |
|---|---|
| 🔍 **Agenti ed Elementi** | Vedi quali app possono caricare ciascun elemento a livello di macchina, utente e progetto. Confronta copie collegate, doppioni e versioni divergenti. |
| 📊 **Peso sul contesto** | Stima dei token per app e per repo, divisi tra contesto iniziale e contenuti caricati su richiesta. Per Claude e Codex gli schemi degli strumenti MCP contano come su richiesta, perché entrambi li caricano solo quando servono. Accanto alla stima vedi il contesto **misurato** nelle tue sessioni recenti, diviso fra ciò che configuri, connettori dell'account, memoria e parte fissa dell'app. |
| 🧪 **Sonda → Server MCP** | Avvia un server MCP solo quando lo chiedi, legge i suoi strumenti e misura quanto aggiunge a ogni sessione e quanto pesano gli schemi su richiesta. Usa un timeout e chiude tutti i processi del server alla fine. Nel menu, il numero accanto a **Sonda** dice quanti progetti e server mancano: un clic li legge tutti, senza altre conferme. Se un server dà errore, **Chiedi a Poly** prepara nella chat la richiesta con l’errore e la configurazione. Se manca solo l’accesso o l’approvazione in Claude Code, la sonda lo dice: approvi il server con un piano, premi **Accedi** e completi la pagina nel browser. |
| 🔎 **Sonda → Skill** | Per Claude Code e Codex confronta le skill **installate** nell’inventario, incluse quelle spente, le **disponibili** nel catalogo della CLI standard e le **iniettate** nell’ultimo elenco di contesto registrato nella stessa cartella negli ultimi 30 giorni. Per OpenCode puoi confrontare inventario e catalogo CLI attivando **Impostazioni → Strumenti da mostrare → Abilita la sonda delle skill di OpenCode**. È spenta di default. Anche dal contatore rapido, OpenCode può eseguire i plugin globali e del progetto con i tuoi permessi. |
| 🔗 **Elementi → Archivio e backup** | Gestisci skill, istruzioni e server MCP di Claude Code e Codex in un unico archivio (`~/polycontext`, con commit locali se Git è disponibile). I server MCP possono andare anche in OpenCode, Cursor e GitHub Copilot CLI. Puoi rimuovere un server gestito dalle destinazioni modificabili con un solo piano. |
| 🎚️ **Interruttori per progetto** | Accendi o spegni skill, plugin e server MCP dove il client lo consente. I suggerimenti usano le regole (`rules.yaml`) e l’uso registrato nelle cronologie locali degli ultimi 90 giorni. Quelli dovuti solo al poco uso partono deselezionati: **Fai valutare a Poly** ne controlla scopo, qualità, richiami e sovrapposizioni. |
| ☁️ **I tuoi PC** | Conserva skill, server MCP, istruzioni, regole e interruttori in un **repo GitHub privato, tuo**. Se formatti il PC ritrovi tutto, e più PC restano allineati. PolyContext non ha server e non conserva il tuo accesso a GitHub. |
| 🤖 **Poly · Assistente AI** | Fai domande sulla tua configurazione con il tuo abbonamento a Claude Code o Codex, **senza chiavi API**. Poly legge i file di configurazione supportati con i segreti mascherati e prepara piani con il diff delle modifiche ai file. Se per una diagnosi serve un comando, premi **Esegui** sotto il blocco e confermi: Poly riceve il risultato e prosegue. |
| 🛡️ **Valutatore di skill** | Hai trovato una skill in rete, in un repo o in un video? Poly la scarica in quarantena senza eseguirla, la confronta con le skill che hai già e ne controlla la sicurezza, anche con [SkillSpector](https://github.com/NVIDIA/SkillSpector) di NVIDIA. Ascolta anche i video, trascrivendoli sul tuo computer, e legge gli screenshot che incolli. Poi ti propone l'installazione, con quelle consigliate già spuntate. |

### App supportate

OpenCode, Cursor, GitHub Copilot CLI e Antigravity compaiono quando PolyContext rileva le rispettive cartelle di configurazione. In **Impostazioni → Strumenti da mostrare** puoi nascondere anche Claude, Codex e Orca. Orca raggruppa entrambi i profili.

- **File condivisi.** Le modifiche a file condivisi come quelli in `.agents/skills` possono influire anche sulle app in sola lettura.
- **Cosa si conta.** PolyContext conta un server MCP e una skill per nome. Per Cursor conta sia la skill utente sia quella di progetto quando hanno lo stesso nome ma puntano a cartelle diverse.
- **Plugin di Cursor.** Per Cursor la stima include anche le skill dei plugin locali e dei plugin di Claude Code attivati esplicitamente. La stima presuppone che Cursor importi le configurazioni di terze parti. Ogni plugin può aggiungere una skill con lo stesso nome. I collegamenti alla stessa cartella di skill contano una volta sola. PolyContext esclude le cache del marketplace senza conferma di attivazione e considera approvati i server MCP di progetto.

La sonda skill usa Claude e Codex se visibili. OpenCode, Cursor, GitHub Copilot CLI e Antigravity hanno interruttori separati, spenti di default:

- **Cursor e Antigravity** aprono sessioni ACP senza prompt, anche dal contatore rapido. La lista è parziale perché confronta le skill installate con i nomi dei comandi. Sono possibili omonimie e un nome mancante resta un dato ignoto. Cursor richiede la CLI autenticata e un progetto già autorizzato. PolyContext lascia a te la scelta dei progetti da autorizzare in Cursor.
- **GitHub Copilot CLI.** Se lo abiliti, anche il contatore rapido può eseguire `copilot skill list --json` nei progetti. La CLI può usare la rete. PolyContext confronta i nomi abilitati, incluse le skill integrate, senza leggere le conversazioni.

La sonda MCP rimane disponibile per gli altri strumenti. I file e il motore della chat di Poly restano invariati.

#### Copertura dei test per app

| App | Cosa può fare PolyContext | Test automatici con dati temporanei | Verifiche con client reali |
|---|---|---|---|
| **Claude Code / Desktop** | Sincronizzazione di skill, istruzioni e MCP per Claude Code, Poly e Bridge. Sola lettura di `claude_desktop_config.json`. | [Sincronizzazione e ripristino](test/sync.test.ts), interruttori, [catalogo skill](test/skill-probe.test.ts) | Chat e anteprime con Claude Code. Hook da Codex. Interfaccia Desktop fuori dalla prova. |
| **Codex CLI / Desktop** | Sincronizzazione tramite `~/.codex/` e `~/.agents/skills/`. Poly e Bridge con la CLI. | [Interruttori per progetto](test/scope.test.ts), catalogo skill, [app-server simulato](test/copilot-codex.test.ts) | Chat e anteprime con la CLI. Hook da Claude Code. Interfaccia Desktop fuori dalla prova. |
| **Orca** | Confronta profili Claude e account Codex in sola lettura, compresi i server MCP dell’archivio davvero accesi in ognuno. | [Separazione degli account e confronto con la chat](test/orca-accounts.test.ts), [server MCP per profilo](test/orca-mcp.test.ts), doppioni e token | Orca 1.4.314 su Windows; come copia i server MCP, letto nel sorgente della 1.4.324. Verificati i server MCP dei profili Claude e Codex e la lista delle skill di una chat Codex attiva. |
| **OpenCode** | I server MCP dell’archivio vanno in `opencode.json(c)` dell’utente, con anteprima. Il resto della configurazione utente è in sola lettura. Nel progetto, modifica di `opencode.json(c)` nella radice e [Bridge](#poly-bridge-solo-in-un-progetto) per skill e hook. | [Formati MCP e precedenza delle skill](test/tools.test.ts), [server MCP dell’archivio](test/mcp-opencode.test.ts), Bridge da entrambe le sorgenti: [skill](test/bridge-skills.test.ts), [hook](test/bridge-hooks.test.ts) | Elenchi e precedenza delle skill, configurazione MCP tramite CLI, [server dell’archivio caricati dalla 2.5.1](test/mcp-opencode-e2e.test.ts). Hook Bridge solo da Claude Code. |
| **Cursor** | I server MCP dell’archivio vanno in `mcp.json` dell’utente, con anteprima. Sola lettura di skill (incluse quelle dei plugin), istruzioni di progetto e delle altre impostazioni MCP. | [Selezione dei plugin, precedenza delle skill, istruzioni e interruttori MCP](test/tools.test.ts), [server MCP dell’archivio](test/mcp-cursor-copilot.test.ts) | [Server dell’archivio caricati dalla CLI 2026.12.23](test/mcp-tools-e2e.test.ts). CLI 2026.12.15. Confermate 55 voci di skill (37 nomi) e quattro file di istruzioni. Verificate disattivazione, riattivazione e precedenza dei server MCP di progetto approvati. Sul piano gratuito dell’editor desktop classico (Grok Build 3.35.11), la chat ha mostrato le 12 skill di progetto e i quattro file di istruzioni attesi. Verificata anche una terza copia di una skill fornita da un plugin. |
| **GitHub Copilot CLI** | I server MCP dell’archivio vanno in `mcp-config.json` dell’utente, con anteprima. Sola lettura delle altre configurazioni in `~/.copilot/`, `.github/` e dei file condivisi. | [Skill, istruzioni, precedenza e interruttori dei server MCP](test/tools.test.ts), [server MCP dell’archivio](test/mcp-cursor-copilot.test.ts) | CLI 1.0.129. Verificati i cataloghi di skill e server MCP, la precedenza del progetto sulle copie utente e i [server dell’archivio caricati in una sessione](test/mcp-tools-e2e.test.ts). |
| **Antigravity** | Sola lettura di skill, istruzioni e impostazioni MCP dell’utente e del progetto. | [Precedenza di skill e server, server disattivati](test/tools.test.ts) | `agy` 1.6.2. In una sessione autenticata abbiamo verificato 16 skill in cinque cartelle, sei file di istruzioni e tre server MCP locali, anche da `.agents/mcp_config.json` nel progetto. |

Nelle prove con accesso all’account, Cursor CLI, Cursor Desktop e Antigravity CLI hanno letto la copia attesa di una skill di prova e chiamato uno strumento MCP locale del progetto. Su Cursor Desktop il server si è avviato dopo l’attivazione manuale.

Il 22 dicembre 2026 abbiamo [verificato le CLI](docs/ARCHITECTURE.md#altri-strumenti-di-coding-sola-lettura-dal-12122026) su Windows con configurazioni temporanee. La tabella indica le prove eseguite con una sessione autenticata. Abbiamo ripetuto i [test di Bridge](test/bridge-e2e.test.ts) il 30 dicembre 2026 con Claude Code 2.1.358, Codex 0.180.0 e OpenCode 2.5.1 e un modello locale simulato. La prova esclude la richiesta di autorizzazione degli hook di Codex.

Per [Orca](docs/ARCHITECTURE.md#orca) abbiamo confrontato i file con una sessione reale. La chat può aggiungere o omettere skill rispetto alla stima. In **Sonda → Skill** puoi confrontare le due liste. La sessione Claude e il cambio account dall’interfaccia restano da verificare.

## Installazione

Su Windows e macOS scarica l'installer dalla pagina delle [**Release**](https://github.com/MarcorOnline/polycontext-ai-manager/releases) e avvialo.

Dopo la configurazione iniziale, PolyContext controlla su GitHub se è disponibile una nuova versione stabile all'avvio, ogni ora anche quando resta nella tray, e quando torni sulla finestra. Il controllo usa l'API pubblica di GitHub senza inviare l'inventario o le impostazioni. Se trova un aggiornamento, sopra il numero di versione in basso a sinistra compare un riquadro. Premi **Scarica**: PolyContext scarica l'installer senza aprire il browser e ne controlla l'impronta SHA-256 pubblicata da GitHub. Poi premi **Riavvia e aggiorna**: su Windows l'app si chiude, si aggiorna nella stessa cartella e riparte. Su macOS si apre il dmg e trascini tu l'app in Applicazioni. Su Linux resta il link alla release. Niente si scarica o si installa senza un clic. In **Impostazioni → Aggiornamenti** puoi disattivare il controllo automatico o premere **Verifica ora**.

Le [release](.github/workflows/release.yml) includono un installer per Windows e un’immagine disco universale per macOS. Windows è la piattaforma di test principale. Su Linux puoi generare un’AppImage e un pacchetto `.deb` dai sorgenti con `npm run dist` dopo aver installato le dipendenze di sviluppo.

Su **macOS** scarica `PolyContext-<versione>-universal.dmg` (Intel e Apple Silicon) e trascina l'app in Applicazioni. L'app non è firmata con un Developer ID di Apple, quindi il primo avvio viene bloccato: tasto destro sull'app › **Apri**, oppure in Impostazioni di Sistema › Privacy e sicurezza scegli **Apri comunque**. Se macOS dice che l'app è danneggiata, esegui `xattr -dr com.apple.quarantine /Applications/PolyContext.app`.

Per chattare con Poly accedi a [Claude Code](https://docs.claude.com/en/docs/claude-code) o [Codex](https://github.com/openai/codex). **Sonda → Skill** usa la CLI corrispondente per aggiornare il catalogo. L’inventario e le stime del contesto funzionano anche senza le CLI.

## Come si usa

1. **Primo avvio.** Scegli le cartelle che contengono i tuoi progetti. PolyContext propone quelle che trova.
2. **Guida di Poly e Agenti.** La guida è in testa al menu. Se ci sono skill o server MCP da controllare, premi **Avvia la guida**. Poly ti mostra le skill da confrontare, le misure MCP disponibili e i consigli da cui partire. Apri una voce: la guida resta accanto, allo stesso passaggio. La guida usa i dati locali e non avvia server, CLI o conversazioni. La campanella della guida riunisce le segnalazioni della scansione, le differenze tra app e gli strumenti che gli agenti cercano spesso senza trovarli, come i pacchetti Python: **Installa** li aggiunge, **Non proporre più** li nasconde. **Agenti** ed **Elementi** mostrano le stesse cose da due lati: cosa ha ogni agente, e dove è acceso ogni elemento. **Impostazioni** è in fondo al menu.

   In **Agenti** trovi l’archivio di Poly e una colonna per agente. Premi il totale dei token per vedere la stima di inizio sessione suddivisa tra istruzioni, skill e server MCP. I server senza una misura valida sono segnalati a parte. Seleziona un file di istruzioni per vederne il percorso e gli import. Premi **Da Poly** per vedere quali elementi dell’archivio sono attivi per quell’agente. I non attivi appaiono per primi.

   **Nuovo progetto** mostra la configurazione generale. Cerca un repository per nome o percorso per includere nella stima le sue istruzioni e le eccezioni locali. I filtri per nome e tipo cambiano gli elementi visibili e lasciano invariato il totale dei token. Trascina una skill o un server MCP da Claude o Codex nell’archivio: la tecnica la sceglie Poly. Gli elementi **Locali** sono i tuoi file e si spostano in archivio dopo l’anteprima. Gli elementi **Installati** arrivano da plugin e claude.ai e restano dove sono. Se anche l’altro agente può avere lo stesso plugin, Poly propone di [installarlo lì](#plugin-su-ogni-agente), dopo l’anteprima. Altrimenti le sue skill vanno subito in [mirroring](#mirroring). Ogni elemento dell’archivio dice come arriva agli agenti: **Installato su ogni agente**, **In mirroring da Claude** o **Custodito da Poly**. Le skill presenti solo in un progetto restano attive solo lì e nei suoi worktree. Per centralizzare le istruzioni globali usa **Elementi → Archivio e backup**.

3. **Elementi e Sonda.** Cerca il nome della skill o del plugin, qui come in **Agenti**. In **Elementi → Elenco**, **Nei progetti** dice dove un elemento è acceso: **Tutti**, **Tutti tranne 2**, **Solo 2** o **Nessuno**. L’interruttore vale per tutti i progetti, anche quelli nuovi, tranne quelli che scelgono diversamente. Passa sopra o apri la riga per vedere quali sono. Per skill e server MCP in archivio, i cerchi blu indicano le destinazioni scelte, anche a interruttore spento. Premi un cerchio per vedere il piano. I server MCP hanno un cerchio anche per OpenCode, Cursor e GitHub Copilot CLI, se installati. Questi seguono solo il valore generale: lì le eccezioni per progetto non valgono. I punti verdi indicano dove un agente rileva l’elemento. Il lucchetto protegge la sorgente di claude.ai. Per le skill di claude.ai e dei plugin il cerchio dell’altro agente installa il plugin anche lì, dopo l’anteprima, oppure porta le skill in archivio in mirroring, per tutti. Scegli prima un progetto per collegarle solo lì. Gli hook si scelgono separatamente in **Agenti**.

   Sopra la lista trovi sempre lo stato e i tre elementi più pesanti; **Mostra altri** apre i primi dieci. Premi un conteggio di stato per filtrare la lista, di nuovo per togliere il filtro. Se un divergente o un duplicato è voluto, apri la riga e premi **ignora…** con il motivo: esce da conteggi e domande e torna se cambiano stato, cartelle o contenuti. **Mostra ignorati** li elenca, **ripristina** li riporta. La colonna **Origine** distingue le copie con lo stesso nome. In **Sonda → Skill** puoi selezionare insieme l’inventario locale e i profili Orca rilevati per ciascun motore abilitato. Una nuova scansione aggiorna i profili. La dicitura **skill condivise** indica che viene usato l’inventario locale. Espandi il motore per confrontare le skill installate e previste per ciascun profilo. Le email disponibili restano nella schermata. Il catalogo CLI e l’ultima sessione sono dati per motore. Un trattino indica un dato ignoto. Le liste parziali danno solo un minimo. Il nome iniettato nel contesto non dimostra che l’agente abbia letto o usato la skill. L’account della sessione può essere sconosciuto. **Verifica** aggiorna il catalogo della CLI standard senza inviare prompt e può aggiornare cache o contattare servizi remoti. In **Server MCP** puoi misurare gli strumenti.

   Per eliminare una skill, un server MCP o un plugin premi il **cestino**, oppure tasto destro → **Elimina…**. Funziona in **Agenti**, **Elementi**, **Progetti**, **Sonda → Server MCP** e **Archivio e backup**. Poly sceglie il modo: sposta la cartella nel backup, toglie la voce dalla configurazione, o avvia la disinstallazione di Claude Code o Codex per i plugin. Vedi sempre l’anteprima prima, e da **Archivio e backup** puoi ripristinare. Dove Poly non può eliminare, per esempio nei profili di Orca o per le skill di claude.ai, il tasto destro dice perché.

   ![Vista Elementi: conteggio di divergenti e duplicati, gli elementi che pesano più token e l’elenco con le app che vedono ciascuno](docs/images/items-it.png)

4. **Progetti.** Per ogni repo: cosa è acceso, cosa conviene spegnere e quanti token risparmi.

   ![Vista Progetti: quattro repo di esempio con i suggerimenti su cosa spegnere e il contesto stimato e misurato](docs/images/projects-it.png)

5. **Elementi → Archivio e backup.** Porta nell’archivio le skill e i server MCP sparsi. Controlla il piano, scegli le operazioni e applica. Da quel momento **Riallinea in automatico** mantiene sincronizzati gli elementi gestiti. Puoi disattivarlo nella stessa scheda.
6. **Poly.** Per le nuove chat Poly preferisce Opus 5.6 con Claude e GPT-6.3-Astra con Codex, se disponibili nel catalogo del motore. Le domande iniziali si possono modificare prima di inviarle. Chiedi per esempio *«quali skill non uso mai?»* o premi **Analizza**. Poly spiega cosa consiglia e perché, poi prepara subito le anteprime che puoi approvare o scartare. Se gli interventi possibili sono più di uno trovi una scheda con le opzioni: un clic apre l’anteprima, ignora la segnalazione o lascia tutto com’è, e **Altro…** ti fa rispondere a parole. I piani ancora da decidere sono riepilogati in fondo alla chat, dove puoi applicarne diversi, o tutti, insieme. Poly può anche cambiare un'impostazione per te (*«tieni le conversazioni di Claude Code per 90 giorni»*): legge il file e ti mostra la modifica come diff. Se chiedi di eseguire una modifica a basso rischio, per impostazione predefinita Poly la applica subito. Puoi annullarla con **Annulla** nella chat e disattivare l’applicazione automatica in Impostazioni. Con **Allega → Schermata** aggiungi al messaggio quello che stai vedendo nell’app, per spiegare a Poly cosa non ti torna.
7. **Valuta skill.** Apri **Valutatore di skill** nel menu: incolla un link (un repo GitHub, skills.sh, un post o un video), scegli se vale per tutti i progetti o per uno solo e premi **Prepara la richiesta**. Il testo va nella chat di Poly accanto, dove lo controlli e lo mandi tu; se hai già una conversazione aperta scegli se iniziarne una nuova o continuare quella. In una chat nuova trovi anche degli esempi da completare. Poly ti dice se ogni skill vale la pena e prepara l'installazione: scegli tu quali. Puoi anche incollare uno screenshot nella chat (Ctrl+V). Per i video serve [yt-dlp](https://github.com/yt-dlp/yt-dlp) (e ffmpeg per i fotogrammi); la prima volta Poly propone di installare Whisper, per trascrivere l'audio sul tuo computer, e SkillSpector per la passata di sicurezza. I video si scaricano sempre prima senza cookie; il browser scelto in Impostazioni si usa solo se il sito chiede l'accesso. Al primo avvio PolyContext propone anche la skill `skill-evaluator` per Claude Code e Codex: vedi cosa installa prima di applicare.

L'interfaccia è in italiano e in inglese: segue la lingua del sistema e si cambia in Impostazioni.

Per impostazione predefinita l’app resta nella tray e ripete la scansione ogni 30 minuti. Se la scansione parte mentre lavori altrove, Poly, la mascotte, compare in un angolo dello schermo e ti dice cosa ha trovato.

### Plugin su ogni agente

Molti plugin funzionano sia in Claude sia in Codex. Trascina in archivio una qualsiasi loro parte: Poly propone di installare il plugin intero nell’agente che non lo ha, dallo stesso marketplace. Da lì ogni agente usa e aggiorna il suo. L’archivio segna solo che lo vuoi su tutti e due.

- **Prima vedi tutto.** L’anteprima elenca origine, skill, hook, server MCP, token in più a sessione e comandi esatti. Dice anche se il plugin non ha una versione fatta per l’altro agente, e cosa si perde.
- **Poly controlla il risultato.** Se hook, server o comandi scaricati sono diversi dall’anteprima, Poly disinstalla il plugin e si ferma. Un plugin che ne porta con sé altri, o un server in un pacchetto che Poly non sa leggere, non viene proprio proposto. Solo un’installazione verificata termina il mirroring o sposta nel backup le copie con lo stesso nome. Le copie nei tuoi progetti non hanno mai la spunta di partenza.
- **Gli hook di Codex aspettano te.** Codex li esegue solo dopo che li approvi scrivendo `/hooks`. Poly non lo fa al posto tuo.
- **In Orca** gli account Codex ricevono il plugin quando Orca li riallinea. Poly mostra quali non lo hanno ancora.

Se il plugin è già su tutti e due gli agenti non si installa niente. In **Agenti**, **Plugin presenti in un agente solo** elenca quelli accesi in un agente e disponibili per l’altro, con il peso in token. **Va bene così** mette via la proposta. **Smetti di gestire** toglie la voce e lascia i plugin installati.

### I tuoi PC

Apri **I tuoi PC** e collega un repo GitHub privato. Se hai fatto l’accesso con GitHub CLI lo crea PolyContext, altrimenti si apre la pagina di GitHub già compilata. L’accesso è quello che Git ha già sul tuo PC.

- **Prima della conferma non parte nulla.** Vedi l’elenco completo e togli la spunta a ciò che deve restare su questo PC. Sale una copia pulita: niente percorsi locali, niente cronologia dell’archivio, niente valori delle variabili d’ambiente. Un elemento che sembra contenere un segreto si ferma lì, e decidi tu.
- **Su un PC nuovo** collega lo stesso repo, scegli cosa portare e controlla l’anteprima. PolyContext elenca poi le variabili d’ambiente e i plugin che mancano. **Installa** aggiunge un plugin con un clic, **Installa tutti** li aggiunge tutti. L’origine di ognuno è sempre in vista: installa solo quelli che riconosci.
- **Le cose piccole arrivano da sole**: interruttori, esclusioni, regole, impostazioni condivise e modifiche di testo alle skill che hai già. Ricevi un avviso e c’è un backup per annullare. Skill nuove, script, server MCP, istruzioni ed eliminazioni aspettano il tuo clic. Puoi spegnere questa opzione.
- **Modificato su due PC?** Poly non tocca nulla e chiede quale versione tenere.
- **I progetti si riconoscono dal remoto Git**, quindi le cartelle possono essere diverse su ogni PC. Se Poly non ne trova una, te la chiede.

Il repo deve restare privato: PolyContext lo controlla prima di ogni invio e si ferma se è pubblico o se non riesce a verificarlo.

### Mirroring

Le skill di claude.ai, e quelle dei plugin che l’altro agente non può installare, sono di chi le distribuisce, quindi Poly non le sposta. Rilasciane una sull’archivio: Poly ci scrive un breve riferimento e lo collega agli altri agenti. Il riferimento porta all’originale e adatta percorsi, domande e strumenti.

| Da | Arriva anche a |
| --- | --- |
| Claude | Codex, Orca · Codex, OpenCode, Cursor, GitHub Copilot, Antigravity |
| Codex | Claude, Orca · Claude, OpenCode, Cursor |

Non c’è anteprima, perché il mirroring aggiunge solo file e collegamenti di Poly. La vedi quando c’è qualcosa da decidere. Hook e server MCP di un plugin restano fuori dal mirroring. Se più avanti il plugin diventa disponibile anche per l’altro agente, Poly propone di installarlo lì. Con **Riallinea in automatico** acceso Poly rigenera il riferimento quando l’originale cambia. Se l’originale sparisce, o l’altro agente riceve una skill con lo stesso nome, il mirroring si ferma e Poly dice perché. **Togli dall’archivio** lo termina e lascia stare l’originale.

### Poly Bridge: solo in un progetto

Il Bridge serve per gli hook dei plugin e per le skill che vuoi in una sola repo. In **Agenti** scegli una repo Git, apri **Solo in questo progetto** e premi **Collega…** accanto alla direzione. Puoi anche chiedere a Poly «Adatta le skill di Codex a Claude per questa repo». Il piano riguarda una sola destinazione.

| Direzione | Collegamenti nella repo |
| --- | --- |
| Claude → Codex | `.agents/skills` |
| Codex → Claude | `.claude/skills` |
| Claude / Codex → OpenCode | `.opencode/skills`, solo per le skill mancanti |

Poly considera le skill attive su disco, anche di plugin, e confronta le sonde disponibili di Claude e Codex per la stessa cartella. Una variante locale, comprese quelle di Blueprints, ha la precedenza. Se due sorgenti restano ambigue Poly le segnala. Salta i nomi già presenti o riservati, le skill di sistema e quelle a invocazione solo esplicita. OpenCode legge anche `.agents/skills` e `.claude/skills`. Se aggiungi uno di questi collegamenti dopo quello dedicato a OpenCode, ripeti l’anteprima verso OpenCode per togliere quello superfluo.

Le skill con una strada migliore stanno in gruppi chiusi, senza spunta: un plugin disponibile anche per la destinazione conviene installarlo lì, le tue skill utente conviene portarle nell’archivio. Se un plugin già attivo nella destinazione contiene una skill ma non la attiva, Poly lo dice e non la propone. Per collegarla lo stesso, chiedila a Poly per nome.

Filtra per skill, plugin o dipendenza e controlla le spunte anche sulle righe nascoste. Le skill dell’organizzazione e di Blueprints sono preselezionate se non richiedono verifiche. Conferma con **Applica**. I collegamenti restano locali tramite `.git/info/exclude`. **Scollega…** agisce solo sulla destinazione selezionata. **Elementi → Archivio e backup** permette di ripristinare il backup.

Un breve file di ingresso indirizza l’agente al testo originale e adatta percorsi, domande interattive e strumenti di modifica. Servono accesso alla sorgente e strumenti compatibili. Poly segnala gli interpreti, i vincoli specifici e le dipendenze MCP, comprese quelle in `agents/openai.yaml`. Confronta le operazioni MCP con i profili disponibili. Verifica account e permessi nella sessione. Ripeti l’anteprima dopo un aggiornamento della sorgente.

**Hook facoltativi per tutta la repo.** Nell’anteprima completa Poly converte gli hook di plugin compatibili tra Claude e Codex in entrambi i sensi e da entrambi verso OpenCode 2. Seleziona a parte il gruppo di hook, esamina gli script e le dipendenze e conferma due volte. In Claude e Codex verifica anche `/hooks`. OpenCode carica automaticamente `.opencode/plugins/poly-bridge.js`. Per disattivarli usa Scollega nella stessa direzione o ripristina il backup.

Servono Python 3.9+ e, per gli script Bash su Windows, Git Bash. Poly riconosce comandi diretti Python e Bash nei plugin delle skill attive.

- `SessionStart` può fornire contesto al modello. Controlla che l’output sia privo di segreti e verifica gli effetti dello script prima di abilitarlo. Claude e Codex conservano i filtri semplici per `startup`, `resume`, `clear`, `compact` e `fork`. OpenCode esegue lo script una volta al primo contesto di una nuova sessione principale o di un fork osservato dal plugin. Ripresa, pulizia e compattazione restano escluse.
- `UserPromptSubmit` riceve il testo del prompt, anche quando contiene informazioni riservate. Può bloccarne l’invio o fornire contesto. Poly omette allegati e cronologia. In OpenCode si applica ai prompt ordinari, con contesto temporaneo in memoria.
- `PreToolUse` controlla i comandi shell. Tra Claude e Codex può anche controllare gli argomenti MCP quando nome e filtro sono compatibili. Poly conserva la portata del filtro originale e tiene conto dei nomi diversi (`-` o `_`, prefisso del plugin in Claude). Verifica che i server abbiano lo stesso nome nei due client. Per OpenCode 2 è supportato solo lo strumento `shell`. I filtri sulle modifiche ai file, le condizioni aggiuntive e le riscritture richiedono un adattamento manuale.
- `PostToolUse` verifica i file risultanti dopo una modifica. Le modifiche via shell, gli hook di autorizzazione e gli script che richiedono il diff completo restano da verificare a mano.

Gli hook `PreToolUse` e `UserPromptSubmit` rispettano i rifiuti. Una richiesta di conferma si traduce in un blocco. Poly non concede permessi. Se lo script fallisce o produce un risultato incompatibile, il launcher risponde con un blocco. Tra Claude e Codex blocca anche un launcher che non parte o supera il tempo massimo (da Claude Code 2.1.295). Un agente che salta l’hook può procedere comunque. Mantieni i controlli di sicurezza nativi.

Un avviso di migrazione riconosciuto viene letto come testo solo se la cache di origine corrisponde. Poly conserva gli hook di terzi e i plugin originali. Se un plugin già installato nella destinazione fallisce all’avvio, controlla `/hooks` e aggiorna il plugin alla fonte.

### Elementi nativi

Agenti ed Elementi raggruppano le skill di sistema di Codex, quelle sincronizzate da claude.ai e quelle dei marketplace ufficiali. Il gruppo Nativi si apre con un clic. Il peso resta nei totali. Le versioni native possono differire tra agenti. Una copia personale omonima resta segnalata.

In Impostazioni → Elementi nativi modifica le regole nella casella di testo, una regola per riga. Sono ammessi origini (`source:system`), marketplace (`marketplace:claude-plugins-official`), chiavi (`skill:esempio`) e percorsi con glob (`~/.agents/skills/team-*`). Vince l’ultima corrispondenza. Il prefisso `!` esclude. Il pulsante nella scheda dell’elemento agisce su tutte le copie della chiave. Le regole non modificano i file degli agenti.

### Elementi protetti

PolyContext non propone mai di spegnere gli elementi protetti, anche se non risultano usati. L’elenco di base (`skill-evaluator`, `skill-creator`) si aggiorna con l’app. Aggiungi i tuoi con **proteggi** accanto a un suggerimento o in Impostazioni → Elementi protetti, una chiave per riga, anche con `*`. Il prefisso `!` toglie la protezione.

### Fai conoscere PolyContext agli agenti

La guida è attiva di default alla prima configurazione e al primo avvio dopo l’aggiornamento. Puoi deselezionarla durante la configurazione iniziale. Per spegnerla globalmente usa **Impostazioni → Fai conoscere PolyContext agli agenti**. Per un solo repository apri gli interruttori in **Progetti** e spegni **polycontext**. Claude applica l’eccezione locale. Negli altri client la skill resta visibile e chiede all’agente di rispettare la stessa eccezione.

Claude Code ha una copia della skill e un promemoria globale. Codex riceve il promemoria e condivide la skill in `~/.agents/skills` con OpenCode, Cursor, GitHub Copilot e Antigravity quando leggono quella cartella. Orca riceve i file ereditati dal profilo. Apri una nuova sessione dopo le modifiche.

L’anteprima di rimozione conserva le istruzioni personali e segnala i contenuti modificati. I backup sono in **Elementi → Archivio e backup**.

## Diagnostica locale

In **Impostazioni → Dati dell’app → Mostra cartella diagnostica** trovi i registri JSON Lines di PolyContext. Su Windows sono in `%APPDATA%\PolyContext\diagnostics`. Ogni riga riporta l’ora UTC, la versione dell’app, la sessione e l’esito di un’operazione. Per ricostruire un problema cerca `error` o `partial` e segui lo stesso turno (`turn`), strumento (`call`) o piano (`plan`).

I registri restano sul dispositivo. Includono durate, categorie di errore, modello e nomi degli strumenti, senza messaggi, parametri, risultati testuali o contenuti dei file. Al primo evento della giornata PolyContext elimina i registri più vecchi degli ultimi 30 giorni UTC. Conserva fino a due file da 2 MiB per giorno, con le righe precedenti in `AAAA-MM-GG.1.jsonl`. Il registro di sincronizzazione e le conversazioni salvate restano separati.

## Sicurezza

PolyContext tocca file che usi tutti i giorni, quindi segue regole rigide:

![Anteprima interruttori: l’elenco delle modifiche a un progetto, da controllare prima di premere Applica](docs/images/plan-it.png)

- **Sincronizzazione e backup.** Controlla il piano prima di aggiungere elementi all’archivio. **Elementi → Archivio e backup → Riallinea in automatico** è attivo di default. Può ricreare i collegamenti mancanti e importare le modifiche fatte da un’app se la copia in archivio è rimasta invariata. I conflitti li risolvi tu. Puoi ripristinare i backup da **Elementi → Archivio e backup**.
- **«I tuoi PC» usa solo un tuo repo privato.** Il controllo si ripete prima di ogni invio, insieme alla ricerca di segreti. L’archivio non viene mai pubblicato. Ciò che arriva da GitHub viene controllato e passa da un piano con backup; quello che potrebbe eseguire codice aspetta il tuo clic.
- **La scansione non avvia processi.** Il profiler MCP e la sonda attiva partono solo su tua richiesta. Se verificare lo stato in Claude Code può avviare server locali, PolyContext te li elenca e chiede conferma.
- **Gli strumenti mancanti si installano solo con un tuo clic.** PolyContext propone elementi di un elenco fisso quando sono mancati in almeno tre sessioni negli ultimi 30 giorni. Prima ti mostra il comando: `pip` con soli pacchetti già compilati, `winget` o `brew`.
- **I plugin si installano solo dopo un tuo clic**, mai in automatico, e con l’anteprima di ciò che contengono. Fanno eccezione quelli che hai su un altro PC: qui non c’è una copia da mostrare, quindi **I tuoi PC** mostra origine e comandi e installa con un clic. I comandi si costruiscono solo dai marketplace che hai già registrato, nell’altro agente o sull’altro PC, mai da un README. Le voci di configurazione che cambiano vanno prima nel backup.
- **Poly lavora in una sessione isolata.** Usa gli strumenti di PolyContext per consultare l’inventario e proporre modifiche. Può leggere i file di configurazione supportati in `~/.claude`, `~/.claude.json`, `~/.codex`, `~/.agents`, nei profili di Orca e nei progetti (`.claude`, `.codex`, `.agents`, `.mcp.json`, `opencode.json(c)`, `AGENTS.md`, `CLAUDE.md`). PolyContext maschera i segreti, esclude chat, log e credenziali e applica le modifiche ai file tramite piani con diff e backup.
- **Accesso a un progetto.** Se chiedi a Poly di intervenire, per esempio, su `skills/` o `scripts/sync_skills.py`, una finestra mostra il progetto scansionato e il percorso richiesto. Con **Consenti per questa chat**, Poly può leggere i file di testo supportati di quel progetto e passarli al modello. Il permesso scade quando cambi conversazione o chiudi l’app. Per questi file scegli sempre cosa applicare dal diff, anche con l’applicazione automatica attiva. Restano esclusi `.git`, credenziali, cronologie e log. Poly non esegue gli script del progetto e non fa commit nella repo.
- **Le proposte di Poly aspettano il tuo clic. Per le modifiche richieste esplicitamente, l’applicazione automatica a basso rischio è attiva di default.** Si spegne in Impostazioni. Poly applica da sé solo i piani a basso rischio: ogni operazione ha il backup, nessun file è versionato in git, non si installa né si disinstalla nulla e non cambiano comandi, permessi, hook o server. Un piano nato in una conversazione in cui Poly ha letto contenuti da fuori (pagine web, skill scaricate, video, screenshot) aspetta sempre il tuo clic. La chat dice cosa ha applicato e offre **Annulla**.
- **Impostazioni sensibili.** PolyContext maschera valori di `env`, header e token nei log e nell’interfaccia. Per questi segreti l’archivio conserva i riferimenti alle variabili d’ambiente.
- **Il testo delle chat resta fuori dalla cache.** PolyContext estrae dalle cronologie locali i nomi delle skill elencate o usate, i nomi dei server MCP chiamati, gli strumenti mancanti del suo elenco fisso, i conteggi di token, le cartelle e gli orari. Segnala gli elenchi parziali e, quando riconoscibile, l’origine Curated o Orca delle skill di Codex.
- **Esegui nella chat** usa la cartella proposta da Poly o la home se manca. Confermando **Esegui e invia a Poly** condividi e salvi nella chat il comando, la cartella, l’esito e fino agli ultimi 8.000 caratteri di uscita, con i segreti riconosciuti mascherati. Un segreto senza un nome o un formato riconoscibile può restare visibile: se preferisci controllare prima il risultato, copia il comando e lancialo nel tuo terminale.
- **Ogni comando chiede conferma.** Una finestra mostra shell, cartella e comando, e avvisa se Poly ha letto testi di terzi in quella chat. Poly non può avviarlo da sé. Il comando parte con i tuoi permessi per al massimo 5 minuti, quindi può modificare file senza backup. **Ferma** chiude tutti i suoi processi e non invia nulla a Poly.
- **Le skill prese in rete restano in quarantena.** Si scaricano senza eseguire nulla. Una skill a rischio alto non è mai spuntata di default, e installarla lo stesso chiede una seconda conferma.
- **I file di Orca sono in sola lettura**, come quelli di OpenCode, Cursor, GitHub Copilot e Antigravity, tranne i piani approvati. I server MCP dell’archivio vanno nei file utente di OpenCode (`opencode.json(c)`), Cursor (`mcp.json`) e GitHub Copilot CLI (`mcp-config.json`), una voce per server. Nei progetti, solo per OpenCode, un piano può cambiare `opencode.json(c)` nella radice, i riferimenti in `.opencode/skills` e gli hook di Poly in `.opencode/plugins/poly-bridge.js`. Se un profilo di Orca tiene un server MCP che hai spento, o lo copia senza le credenziali, **Elementi → Archivio e backup** lo mostra con il comando da eseguire tu.

## Sviluppo

Requisiti: Node.js 22.12 o più recente e npm.

```bash
git clone https://github.com/MarcorOnline/polycontext-ai-manager.git
cd polycontext-ai-manager
npm install
npm run dev
```

| Comando | Cosa fa |
|---|---|
| `npm run dev` | Avvia l'app in sviluppo, con hot reload |
| `npm test` | Esegue la suite standard di Vitest con dati temporanei. La CI salta i test con i client reali. |
| `npx vitest run test/bridge-e2e.test.ts` | Imposta prima `POLYCONTEXT_E2E=1`. Verifica gli hook di Bridge con le CLI installate, home temporanee e un modello locale simulato. Salta i client mancanti. |
| `npx vitest run test/mcp-login-e2e.test.ts` | Imposta prima `POLYCONTEXT_E2E=1`. Prova l’accesso a un server MCP con il Claude Code installato, una home temporanea e un server OAuth simulato. |
| `npx vitest run test/mcp-opencode-e2e.test.ts` | Imposta prima `POLYCONTEXT_E2E=1`. Controlla che l’OpenCode installato carichi i server MCP scritti dall’archivio, con una home temporanea e server simulati. |
| `npx vitest run test/mcp-tools-e2e.test.ts` | Imposta prima `POLYCONTEXT_E2E=1`. Stesso controllo per Cursor CLI e GitHub Copilot CLI installati, senza account. |
| `npx vitest run test/orca-mcp-e2e.test.ts` | Imposta prima `POLYCONTEXT_E2E=1`. Esegue con il Claude Code installato, su un profilo temporaneo, i comandi mostrati nella scheda «Server MCP in Orca». Orca non serve. |
| `npx vitest run test/tool-loading-e2e.test.ts` | Imposta prima `POLYCONTEXT_E2E=1`. Controlla quali strumenti MCP mettono nella prima richiesta Claude Code e Codex installati, con un modello locale simulato. |
| `npm run upstream` | Controlla se le repo che hanno ispirato alcune funzioni sono cambiate dall'ultima revisione |
| `npm run typecheck` | Controllo dei tipi di main, preload e renderer |
| `npm run scan` | Scansione da terminale, senza UI |
| `npm run sync:dry` | Anteprima della sincronizzazione sui percorsi reali, senza applicare nulla |
| `npm run dist` | Crea l'installer |

Stack: Electron, React 19, TypeScript, Vite, vitest, Claude Agent SDK, MCP SDK.

Lo sviluppo avviene su `develop`. Un push su `main` pubblica la versione di `package.json` se il tag corrispondente non esiste già. I testi dell’interfaccia sono nel codice in entrambe le lingue con `tr('italiano', 'English')`.

Architettura e scelte di progetto sono in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), gli interruttori per progetto in [`docs/INTERRUTTORI.md`](docs/INTERRUTTORI.md). Le regole per chi contribuisce, persone e agenti AI, sono in [`AGENTS.md`](AGENTS.md).

## Licenza

[MIT](LICENSE) © 2026 Marco Rinaldi

---

<div align="center">
<sub>PolyContext è un progetto indipendente, non affiliato ad Anthropic, OpenAI o Orca.</sub>
<br />
<sub>CCleaner è un marchio di Gen Digital Inc. o delle sue affiliate. PolyContext non è affiliato ai titolari del marchio CCleaner né da loro sponsorizzato.</sub>
</div>
