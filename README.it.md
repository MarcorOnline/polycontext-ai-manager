<div align="center">

<img src="resources/icon.png" alt="Logo di PolyContext" width="160" />

# PolyContext

**Un solo pannello per le skill, i plugin, le istruzioni e i server MCP di Claude, Codex e Orca.**

Vedi cosa carica ogni assistente AI, quanto contesto costa e dove ci sono copie doppie.
Poi allinea tutto con un clic, con l'anteprima e il backup.

> «Praticamente è il CCleaner dell'AI.»
>
> *— Un collega che è riuscito a spiegare PolyContext meglio di me.*

[![Release](https://img.shields.io/github/v/release/MarcorOnline/polycontext-ai-manager?include_prereleases&label=release)](https://github.com/MarcorOnline/polycontext-ai-manager/releases)
![Piattaforma](https://img.shields.io/badge/piattaforma-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-4f6ef7)
![Electron](https://img.shields.io/badge/Electron-45-47848f?logo=electron&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)
[![Licenza MIT](https://img.shields.io/badge/licenza-MIT-22b38a)](LICENSE)

[English](README.md) · **Italiano**

[Funzioni](#funzioni) · [Installazione](#installazione) · [Come si usa](#come-si-usa) · [Sicurezza](#sicurezza) · [Sviluppo](#sviluppo) · [Licenza](#licenza)

</div>

---

## Perché

Se usi più di un assistente di programmazione, la configurazione si sparpaglia:

- la stessa skill è copiata in `~/.claude/skills`, `~/.agents/skills` e in metà dei tuoi repo, e le copie divergono;
- un server MCP va configurato a mano in `~/.claude.json` e in `config.toml`, con formati diversi;
- ogni sessione paga in token descrizioni e schemi di strumenti che in quel repo non servono;
- non è chiaro cosa vede davvero ciascuna app, né da quale file arriva.

PolyContext legge tutto questo, te lo mostra in un unico posto e ti propone le correzioni. **Non scrive mai nulla senza il tuo ok.**

## Funzioni

| | |
|---|---|
| 🔍 **Inventario** | Skill, plugin, istruzioni e server MCP a livello di macchina, utente e progetto. Ogni elemento è segnato come *collegato*, *duplicato* o *divergente*, con le app che potrebbero caricarlo. |
| 📊 **Peso sul contesto** | Stima dei token per app e per repo, divisi tra contesto iniziale e contenuti caricati su richiesta. |
| 🧪 **Verifiche → Server MCP** | Avvia un server MCP solo quando lo chiedi, legge i suoi strumenti e misura quanto pesano gli schemi. Usa un timeout e chiude tutti i processi del server alla fine. |
| 🔎 **Verifiche → Skill** | Confronta per progetto e motore le skill **installate** nell’inventario, incluse quelle spente, le **disponibili** nel catalogo della CLI standard e le **iniettate** nell’ultimo elenco di contesto registrato nella stessa cartella negli ultimi 30 giorni. |
| 🔗 **Sincronizzazione** | Un archivio unico (`~/polycontext`, versionato con git) da cui skill, istruzioni e server MCP vengono collegati o tradotti per ogni app. I segreti restano nelle variabili d'ambiente. Un server MCP che non serve più esce da tutte le app con un piano solo. |
| 🎚️ **Interruttori per progetto** | Ogni elemento si accende o si spegne repo per repo. I suggerimenti arrivano da regole (`rules.yaml`) e dall'uso reale letto dalle cronologie. |
| 🤖 **Poly · Assistente AI** | Un assistente dentro l'app, che usa il Claude Code o il Codex già installato, con il tuo abbonamento e **senza chiavi API**. Risponde a domande sulla tua configurazione, legge i tuoi file di configurazione (con i segreti mascherati) e propone piani, anche qualsiasi modifica a quei file, con il diff: li applichi tu. |
| 🛡️ **Valutatore di skill** | Hai trovato una skill in rete, in un repo o in un video? Poly la scarica in quarantena senza eseguirla, la confronta con le skill che hai già e ne controlla la sicurezza, anche con [SkillSpector](https://github.com/NVIDIA/SkillSpector) di NVIDIA. Ascolta anche i video, trascrivendoli sul tuo computer, e legge gli screenshot che incolli. Poi ti propone l'installazione, con quelle consigliate già spuntate. |

### App supportate

| App | Cosa legge PolyContext |
|---|---|
| **Claude** (Desktop e Claude Code) | `~/.claude/`, `~/.claude.json`, `claude_desktop_config.json`, impostazioni gestite |
| **Codex** (Desktop e CLI) | `~/.codex/`, `~/.agents/skills/` |
| **Orca** | profili Claude e account Codex di ogni utente, in sola lettura |
| **OpenCode, Cursor, GitHub Copilot, Antigravity** | le loro cartelle e quelle condivise che caricano anche loro, con il peso per agente se installato. Poly Bridge può collegare skill di progetto a OpenCode |
| **I tuoi progetti** | `.claude/`, `.agents/skills/`, `.codex/config.toml`, `.mcp.json`, `AGENTS.md`, `CLAUDE.md` |

## Installazione

Scarica l'installer dalla pagina delle [**Release**](https://github.com/MarcorOnline/polycontext-ai-manager/releases) e avvialo.

Dopo la configurazione iniziale, PolyContext controlla su GitHub se è disponibile una nuova versione stabile all'avvio, ogni ora anche quando resta nella tray, e quando torni sulla finestra. Il controllo usa l'API pubblica di GitHub senza inviare l'inventario o le impostazioni. Se trova un aggiornamento, sopra il numero di versione in basso a sinistra compare un riquadro. Premi **Scarica**: PolyContext scarica l'installer senza aprire il browser e ne controlla l'impronta SHA-256 pubblicata da GitHub. Poi premi **Riavvia e aggiorna**: su Windows l'app si chiude, si aggiorna nella stessa cartella e riparte. Su macOS si apre il dmg e trascini tu l'app in Applicazioni. Su Linux resta il link alla release. Niente si scarica o si installa senza un clic. In **Impostazioni → Aggiornamenti** puoi disattivare il controllo automatico o premere **Verifica ora**.

L'app è sviluppata e provata su **Windows**. Le build per macOS (`.dmg`) e Linux (`AppImage`, `.deb`) si generano dallo stesso codice, ma sono provate meno.

Su **macOS** scarica `PolyContext-<versione>-universal.dmg` (Intel e Apple Silicon) e trascina l'app in Applicazioni. L'app non è firmata con un Developer ID di Apple, quindi il primo avvio viene bloccato: tasto destro sull'app › **Apri**, oppure in Impostazioni di Sistema › Privacy e sicurezza scegli **Apri comunque**. Se macOS dice che l'app è danneggiata, esegui `xattr -dr com.apple.quarantine /Applications/PolyContext.app`.

Per l'assistente AI serve [Claude Code](https://docs.claude.com/en/docs/claude-code) oppure [Codex](https://github.com/openai/codex), installato e collegato al tuo account. Il resto dell'app funziona anche senza.

## Come si usa

1. **Primo avvio.** Scegli le cartelle che contengono i tuoi progetti. PolyContext propone quelle che trova.
2. **Dashboard.** Se ci sono skill o server MCP da controllare, premi **Avvia la guida**. Poly ti mostra le skill da confrontare, le misure MCP disponibili e i consigli da cui partire. Puoi aprire un dettaglio e tornare allo stesso passaggio. La guida usa i dati locali e non avvia server, CLI o conversazioni. La campanella accanto alla guida riunisce le segnalazioni della scansione e le differenze tra app. **Avanzate** raccoglie le viste di dettaglio. **Impostazioni** è in fondo al menu.

   Sotto la guida trovi l’archivio di Poly e una colonna per agente. Premi il totale dei token per vedere la stima di inizio sessione suddivisa tra istruzioni, skill e server MCP. I server senza una misura valida sono segnalati a parte. Seleziona un file di istruzioni per vederne il percorso e gli import. Premi **Da Poly** per vedere quali elementi dell’archivio sono attivi per quell’agente. I non attivi appaiono per primi.

   **Nuovo progetto** mostra la configurazione generale. Cerca un repository per nome o percorso per includere nella stima le sue istruzioni e le eccezioni locali. I filtri per nome e tipo cambiano gli elementi visibili e lasciano invariato il totale dei token. Trascina una skill o un server MCP compatibile da Claude o Codex nell’archivio, oppure selezionalo e premi **Sposta in Poly…** per verificare il piano prima di applicarlo. Le skill locali restano attive solo nel progetto scelto e nei suoi worktree. Per centralizzare le istruzioni globali usa **Sincronizzazione**.

3. **Inventario e Verifiche.** L’inventario mostra lo stato e gli elementi più pesanti sopra la lista. Premi un conteggio di stato per filtrare la lista. La colonna **Origine** distingue le copie con lo stesso nome. In **Verifiche → Skill** scegli il profilo Desktop o Orca per l’inventario e la previsione dai file. Espandi Claude o Codex per confrontare nomi, date e differenze. Un trattino indica un dato ignoto. Le liste parziali danno solo un minimo. Il nome iniettato nel contesto non dimostra che l’agente abbia letto o usato la skill. L’account della sessione può essere sconosciuto. **Verifica** aggiorna il catalogo della CLI standard senza inviare prompt e può aggiornare cache o contattare servizi remoti. In **Server MCP** puoi misurare gli strumenti.
4. **Progetti.** Per ogni repo: cosa è acceso, cosa conviene spegnere e quanti token risparmi.
5. **Sincronizzazione.** Porta nell'archivio le skill e i server MCP sparsi. Ogni modifica arriva come **piano**: guardi l'anteprima, scegli le operazioni e applichi.
6. **Poly.** Le domande iniziali si possono modificare prima di inviarle. Chiedi per esempio *«quali skill non uso mai?»* o premi **Analizza**. Poly spiega cosa consiglia e perché, poi prepara subito le anteprime che puoi approvare o scartare. I piani ancora da decidere sono riepilogati in fondo alla chat, dove puoi applicarne diversi, o tutti, insieme. Poly può anche cambiare un'impostazione per te (*«tieni le conversazioni di Claude Code per 90 giorni»*): legge il file e ti mostra la modifica come diff. Se chiedi di eseguire una modifica a basso rischio, Poly la applica subito, ognuno con il pulsante **Annulla** nella chat; si spegne in Impostazioni.
7. **Valuta skill.** Apri **Valutatore di skill** nel menu: incolla un link (un repo GitHub, skills.sh, un post o un video), scegli se vale per tutti i progetti o per uno solo e premi **Prepara la richiesta**. Il testo va nella chat di Poly accanto, dove lo controlli e lo mandi tu; se hai già una conversazione aperta scegli se iniziarne una nuova o continuare quella. In una chat nuova trovi anche degli esempi da completare. Poly ti dice se ogni skill vale la pena e prepara l'installazione: scegli tu quali. Puoi anche incollare uno screenshot nella chat (Ctrl+V). Per i video serve [yt-dlp](https://github.com/yt-dlp/yt-dlp) (e ffmpeg per i fotogrammi); la prima volta Poly propone di installare Whisper, per trascrivere l'audio sul tuo computer, e SkillSpector per la passata di sicurezza. I video si scaricano sempre prima senza cookie; il browser scelto in Impostazioni si usa solo se il sito chiede l'accesso. Al primo avvio PolyContext propone anche la skill `skill-evaluator` per Claude Code e Codex: vedi cosa installa prima di applicare.

L'interfaccia è in italiano e in inglese: segue la lingua del sistema e si cambia in Impostazioni.

L'app resta nella tray e ripete la scansione ogni 30 minuti. Se la scansione parte mentre lavori altrove, Poly, la mascotte, compare in un angolo dello schermo e ti dice cosa ha trovato.

### Poly Bridge per Claude, Codex e OpenCode

In **Dashboard** scegli una repo Git, seleziona la direzione e apri **Poly Bridge…**. Puoi anche chiedere a Poly «Adatta le skill di Codex a Claude per questa repo». Il piano riguarda una sola destinazione.

| Direzione | Collegamenti nella repo |
| --- | --- |
| Claude → Codex | `.agents/skills` |
| Codex → Claude | `.claude/skills` |
| Claude / Codex → OpenCode | `.opencode/skills`, solo per le skill mancanti |

Poly considera le skill attive su disco, anche di plugin, e confronta le sonde disponibili di Claude e Codex per la stessa cartella. Una variante locale, comprese quelle di Blueprints, ha la precedenza. Se due sorgenti restano ambigue Poly le segnala. Salta i nomi già presenti o riservati, le skill di sistema e quelle a invocazione solo esplicita. OpenCode legge anche `.agents/skills` e `.claude/skills`. Se aggiungi uno di questi collegamenti dopo quello dedicato a OpenCode, ripeti l’anteprima verso OpenCode per togliere quello superfluo.

Filtra per skill, plugin o dipendenza e controlla le spunte anche sulle righe nascoste. Le skill dell’organizzazione e di Blueprints sono preselezionate se non richiedono verifiche. Conferma con **Applica**. I collegamenti restano locali tramite `.git/info/exclude`. **Scollega…** agisce solo sulla destinazione selezionata. **Sincronizzazione** permette di ripristinare il backup.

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

Dashboard e Inventario raggruppano le skill di sistema di Codex, quelle sincronizzate da claude.ai e quelle dei marketplace ufficiali. Il gruppo Nativi si apre con un clic. Il peso resta nei totali. Le versioni native possono differire tra agenti. Una copia personale omonima resta segnalata.

In Impostazioni → Elementi nativi modifica la lista `native` di `settings.json`, una regola per riga. Sono ammessi origini (`source:system`), marketplace (`marketplace:claude-plugins-official`), chiavi (`skill:esempio`) e percorsi con glob (`~/.agents/skills/team-*`). Vince l’ultima corrispondenza. Il prefisso `!` esclude. Il pulsante nella scheda dell’elemento agisce su tutte le copie della chiave. Le regole non modificano i file degli agenti.

## Diagnostica locale

In **Impostazioni → Dati dell’app → Mostra cartella diagnostica** trovi i registri JSON Lines di PolyContext. Su Windows sono in `%APPDATA%\PolyContext\diagnostics`. Ogni riga riporta l’ora UTC, la versione dell’app, la sessione e l’esito di un’operazione. Per ricostruire un problema cerca `error` o `partial` e segui lo stesso turno (`turn`), strumento (`call`) o piano (`plan`).

I registri restano sul dispositivo. Includono durate, categorie di errore, modello e nomi degli strumenti, senza messaggi, parametri, risultati testuali o contenuti dei file. Al primo evento della giornata PolyContext elimina i registri più vecchi degli ultimi 30 giorni UTC. Conserva fino a due file da 2 MiB per giorno, con le righe precedenti in `AAAA-MM-GG.1.jsonl`. Il registro di sincronizzazione e le conversazioni salvate restano separati.

## Sicurezza

PolyContext tocca file che usi tutti i giorni, quindi segue regole rigide:

- **Niente scritture senza un piano approvato.** Ogni modifica si vede prima in anteprima. Quello che verrebbe sovrascritto finisce in un backup, che si ripristina dalla UI.
- **La scansione non avvia processi.** Il profiler MCP e la sonda attiva partono solo su tua richiesta.
- **L'assistente propone, PolyContext applica.** Poly gira isolato: non vede i tuoi plugin, le tue skill o i tuoi server MCP e non scrive file. Può leggere le cartelle di configurazione che PolyContext scansiona (`~/.claude`, `~/.claude.json`, `~/.codex`, `~/.agents`, i profili di Orca e, nei progetti, `.claude`, `.codex`, `.agents`, `.mcp.json`, `opencode.json`, `AGENTS.md`, `CLAUDE.md`), con i segreti mascherati; mai chat, log o credenziali. Può solo proporre un piano, che compare nella chat in anteprima, con il diff per le modifiche ai file, che lasciano com'erano le altre chiavi e la formattazione. Quando premi Applica, è PolyContext a eseguirlo, con il backup di ciò che cambia.
- **Accesso a un progetto.** Se chiedi a Poly di intervenire, per esempio, su `skills/` o `scripts/sync_skills.py`, una finestra mostra il progetto scansionato e il percorso richiesto. Con **Consenti per questa chat**, Poly può leggere i file di testo supportati di quel progetto e passarli al modello. Il permesso scade quando cambi conversazione o chiudi l’app. Per questi file scegli sempre cosa applicare dal diff, anche con l’applicazione automatica attiva. Restano esclusi `.git`, credenziali, cronologie e log. Poly non esegue gli script del progetto e non fa commit nella repo.
- **Le proposte di Poly aspettano il tuo clic. Per le modifiche richieste esplicitamente, l’applicazione automatica a basso rischio è attiva di default.** Si spegne in Impostazioni. Poly applica da sé solo i piani a basso rischio: ogni operazione ha il backup, nessun file è versionato in git, non si installa né si disinstalla nulla e non cambiano comandi, permessi, hook o server. Un piano nato in una conversazione in cui Poly ha letto contenuti da fuori (pagine web, skill scaricate, video, screenshot) aspetta sempre il tuo clic. La chat dice cosa ha applicato e offre **Annulla**.
- **I segreti non vengono salvati.** Valori di `env`, header e token sono mascherati nei log e nella UI. L'archivio contiene solo i nomi delle variabili d'ambiente.
- **Il testo delle chat resta fuori dalla cache.** PolyContext estrae dalle cronologie locali i nomi delle skill elencate o usate, i nomi dei server MCP chiamati, le cartelle e gli orari. Segnala gli elenchi parziali e, quando riconoscibile, l’origine Curated o Orca delle skill di Codex.
- **Gli script partono solo dopo la tua conferma.** I blocchi di codice nella chat hanno il tasto Copia. Quelli PowerShell, Bash e cmd hanno anche Esegui, che prima mostra lo script in una finestra di conferma. Esegui non c'è nelle conversazioni in cui Poly ha letto contenuti da fuori (pagine web, skill scaricate, video, screenshot incollati): lì copi lo script e lo controlli tu.
- **Le skill prese in rete restano in quarantena.** Si scaricano senza eseguire nulla. Una skill a rischio alto non è mai spuntata di default, e installarla lo stesso chiede una seconda conferma.
- **I file di Orca sono in sola lettura**, come quelli di OpenCode, Cursor, GitHub Copilot e Antigravity, tranne i piani approvati per OpenCode nei progetti: `opencode.json(c)`, i riferimenti in `.opencode/skills` e gli hook di Poly in `.opencode/plugins/poly-bridge.js`.

## Sviluppo

Requisiti: Node.js 22 o più recente e npm.

```bash
git clone https://github.com/MarcorOnline/polycontext-ai-manager.git
cd polycontext-ai-manager
npm install
npm run dev
```

| Comando | Cosa fa |
|---|---|
| `npm run dev` | Avvia l'app in sviluppo, con hot reload |
| `npm test` | Test con vitest, su una home finta |
| `npm run typecheck` | Controllo dei tipi di main, preload e renderer |
| `npm run scan` | Scansione da terminale, senza UI |
| `npm run sync:dry` | Anteprima della sincronizzazione sui percorsi reali, senza applicare nulla |
| `npm run dist` | Crea l'installer |

Stack: Electron, React 19, TypeScript, Vite, vitest, Claude Agent SDK, MCP SDK.

Architettura e scelte di progetto sono in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), gli interruttori per progetto in [`docs/INTERRUTTORI.md`](docs/INTERRUTTORI.md). Le regole per chi contribuisce, persone e agenti AI, sono in [`AGENTS.md`](AGENTS.md).

## Licenza

[MIT](LICENSE) © 2026 Marco Rinaldi

---

<div align="center">
<sub>PolyContext è un progetto indipendente, non affiliato ad Anthropic, OpenAI o Orca.</sub>
<br />
<sub>CCleaner è un marchio di Gen Digital Inc. o delle sue affiliate. PolyContext non è affiliato ai titolari del marchio CCleaner né da loro sponsorizzato.</sub>
</div>
