import type {
  AdoptCandidate,
  AdoptRequest,
  AppInfo,
  ProbeProfile,
  UpdateStatus,
  BackupInfo,
  BridgeTarget,
  CopilotArchived,
  CopilotEffort,
  CopilotEngine,
  CopilotEvent,
  CopilotImageInput,
  CopilotItem,
  CopilotModel,
  CopilotSignal,
  CopilotState,
  ExtraResult,
  ExtraTool,
  Inventory,
  McpProfileResult,
  ProfileProgress,
  RepoScopeStatus,
  ScopeChange,
  ScanStatus,
  Settings,
  SkillUsage,
  SkillProbeResult,
  SuggestionsResult,
  SyncApplyResult,
  SyncLogEntry,
  SyncNotice,
  SyncPlan,
  ScoutTools,
  SyncStatus,
  TargetAppId,
  DeleteRequest
} from '../shared/types'
import type { ClaudeMcpReport } from '../shared/claudeMcp'
import type { ConsoleRun } from '../shared/console'
import type { CloudConnectRequest, CloudInstallRequest, CloudState } from '../shared/cloud'

/** API esposta al renderer come `window.api`. Unica dichiarazione: preload e renderer la condividono. */
export interface PolyApi {
  probeProfiles(): Promise<ProbeProfile[]>
  getAppInfo(): Promise<AppInfo>
  getUpdateStatus(): Promise<UpdateStatus>
  checkForUpdates(): Promise<void>
  /** Scarica l'installer della release nuova, senza avviarlo. */
  downloadUpdate(): Promise<void>
  /** Avvia l'installer scaricato e chiude l'app. */
  installUpdate(): Promise<void>
  onUpdateStatus(cb: (s: UpdateStatus) => void): () => void
  getSettings(): Promise<Settings>
  updateSettings(patch: Partial<Settings>): Promise<Settings>
  pickFolders(): Promise<string[]>
  getInventory(): Promise<Inventory | null>
  getScanStatus(): Promise<ScanStatus>
  scanNow(): Promise<void>
  getProfiles(): Promise<McpProfileResult[]>
  getSkillProbes(): Promise<SkillProbeResult[]>
  probeSkills(project: string, family: SkillProbeResult['family']): Promise<SkillProbeResult>
  cancelSkillProbe(): Promise<void>
  /** Avvia i server MCP indicati (hash di configurazione). Solo su azione esplicita dell'utente. */
  profileMcp(hashes: string[], force: boolean): Promise<void>
  /** Stati dei server MCP riferiti da Claude Code da quando l'app è aperta. */
  getClaudeMcp(): Promise<ClaudeMcpReport>
  /** Chiede a Claude Code lo stato di un server (istanza dell'inventario). Per un server locale il main chiede il consenso. */
  checkClaudeMcp(id: string): Promise<void>
  /** Chiede a Claude Code lo stato di tutti i server e dei connettori di claude.ai, con il consenso dell'utente. */
  listClaudeMcp(project?: string): Promise<void>
  /** Apre nel browser l'accesso a un server remoto e aspetta che l'utente lo completi. Solo su clic. */
  loginClaudeMcp(id: string): Promise<void>
  cancelClaudeMcpLogin(): Promise<void>
  /** Piano che approva in Claude un server del .mcp.json di un progetto (si applica con applyPlan). */
  planMcpApproval(id: string): Promise<SyncPlan>
  onClaudeMcp(cb: (r: ClaudeMcpReport) => void): () => void
  /** Uso delle skill negli ultimi USAGE_DAYS giorni, dalle cronologie delle chat (sola lettura: nomi, cartelle, orari e conteggi di token). */
  getSkillUsage(): Promise<SkillUsage>
  /** Suggerimenti per progetto da rules.yaml (o dalla regola predefinita sull'uso). Non scrivono nulla: si applicano con planScope. */
  getSuggestions(): Promise<SuggestionsResult>
  /** "Ignora" un suggerimento (id repo|chiave|azione): stato interno dell'app, nella cartella dati. */
  ignoreSuggestion(id: string, ignored: boolean): Promise<void>
  /** Ignora la segnalazione di stato (divergente, duplicato) di un elemento, con il motivo; null la ripristina. L'inventario aggiornato arriva con onInventory. */
  ignoreStatus(key: string, reason: string | null): Promise<void>
  /** Strumenti che agli agenti sono mancati in più sessioni e che si possono installare (nessun processo avviato). */
  getExtras(): Promise<ExtraTool[]>
  /** Installa con pip, winget o brew gli strumenti proposti. Solo su clic dell'utente. */
  installExtras(ids: string[]): Promise<ExtraResult>
  /** Il comando della chat in corso, se c'è. */
  consoleRunning(): Promise<ConsoleRun | null>
  /** Ferma il comando in corso, con tutti i suoi processi. */
  consoleStop(id?: string): Promise<void>
  onConsole(cb: (run: ConsoleRun) => void): () => void
  reveal(path: string): Promise<void>
  // Copilota (M4): il Claude Code installato, isolato, che legge tramite il server MCP di PolyContext e non scrive.
  // Gli errori attesi tornano come { error } (testo da mostrare).
  /** Stato e righe; al primo uso cerca il motore, Claude Code o Codex (l'esito arriva con onCopilot), salvo peek. */
  copilotState(peek?: boolean): Promise<CopilotState>
  /** Modelli ammessi e livelli di ragionamento del motore (avvia Claude Code o Codex per chiederli). */
  copilotModels(): Promise<CopilotModel[] | { error: string }>
  /** Modello e ragionamento per le conversazioni nuove; con engine diverso dall'attuale cambia motore e azzera la scelta. */
  copilotSetOptions(model: string | null, effort: CopilotEffort | null, engine?: CopilotEngine): Promise<CopilotState | { error: string }>
  /** context: cosa sta guardando l'utente (scheda, filtro, progetto o elemento aperto), passato al copilota con il messaggio. */
  copilotSay(text: string, context?: string, images?: CopilotImageInput[]): Promise<CopilotState | { error: string }>
  /** Uno screenshot salvato di un messaggio, come data URL; null se non c'è più. */
  copilotImage(name: string): Promise<string | null>
  /** La finestra di PolyContext com'è adesso, in PNG: la chat ne ritaglia la parte accanto al pannello. */
  copilotCapture(): Promise<Uint8Array<ArrayBuffer>>
  /** Analizza: un messaggio preparato al copilota, a partire dal segnale locale; il segnale riparte da zero. */
  copilotAnalyze(context?: string): Promise<CopilotState | { error: string }>
  /** Segnale locale, senza agente: quando vale la pena chiedere un'analisi. */
  copilotSignal(): Promise<CopilotSignal>
  copilotStop(): Promise<CopilotState | { error: string }>
  /** /compact: Claude riassume la conversazione per liberare contesto. */
  copilotCompact(): Promise<CopilotState | { error: string }>
  /** Archivia la conversazione e ne apre una nuova. */
  copilotReset(): Promise<CopilotState | { error: string }>
  copilotHistory(): Promise<CopilotArchived[] | { error: string }>
  copilotArchived(id: string): Promise<(CopilotArchived & { items: CopilotItem[] }) | { error: string }>
  /** Riprende un'archiviata: quella aperta va in archivio. */
  copilotResume(id: string): Promise<CopilotState | { error: string }>
  /** Installa Claude Code e/o apre l'accesso nel browser; cancel chiude l'accesso in attesa. */
  copilotSetup(cancel?: boolean): Promise<CopilotState | { error: string }>
  /** Applica un piano proposto da Claude (scheda della chat), con le operazioni spuntate. */
  copilotApplyPlan(itemId: string, actionIds: string[]): Promise<CopilotState | { error: string }>
  copilotDiscardPlan(itemId: string): Promise<CopilotState | { error: string }>
  /** Il tasto Esegui di un blocco di codice: il main controlla lo script, chiede conferma con una finestra di sistema e lo esegue. */
  copilotRunScript(itemId: string, lang: string, code: string, cwd?: string): Promise<(ConsoleRun & { sent: boolean }) | false | { error: string }>
  /** Rifà l'anteprima scaduta con la stessa richiesta. */
  copilotRefreshPlan(itemId: string): Promise<CopilotState | { error: string }>
  /** Annulla un piano applicato nella chat: ripristina il suo backup (solo se ogni operazione ne aveva uno). */
  copilotUndoPlan(itemId: string): Promise<CopilotState | { error: string }>
  /** Sceglie un'opzione di una scheda di scelta; null è «Altro…»: l'utente risponde scrivendo. */
  copilotChoose(itemId: string, optionId: string | null): Promise<CopilotState | { error: string }>
  /** Annulla l'esclusione scelta: la segnalazione torna e la scheda si riapre. */
  copilotUndoChoice(itemId: string): Promise<CopilotState | { error: string }>
  /** Richiesta di installare un programma del valutatore (SkillSpector): installa o rifiuta, su clic. */
  copilotToolSetup(itemId: string, choice: 'install' | 'skip'): Promise<CopilotState | { error: string }>
  /** Scheda di accesso a un server MCP nella chat: apre il browser, annulla l'attesa o rifiuta, su clic. */
  copilotMcpLogin(itemId: string, choice: 'login' | 'cancel' | 'skip'): Promise<CopilotState | { error: string }>
  /** La skill skill-evaluator per Claude e Codex: stato nell'archivio e piano per installarla o aggiornarla (si applica con applyPlan). */
  agentSkillState(): Promise<{ state: 'missing' | 'current' | 'outdated'; enabled: boolean }>
  planAgentSkill(): Promise<SyncPlan>
  planAgentGuide(remove: boolean): Promise<SyncPlan>
  /** Quali programmi del valutatore ci sono (yt-dlp, ffmpeg, Whisper, SkillSpector): solo ricerca di file. */
  scoutTools(): Promise<ScoutTools>
  onCopilot(cb: (e: CopilotEvent) => void): () => void
  // Sincronizzazione: ogni scrittura passa da un piano (anteprima) e da apply con gli id approvati.
  getSyncStatus(): Promise<SyncStatus>
  verifySync(): Promise<SyncStatus>
  getAdoptCandidates(): Promise<AdoptCandidate[]>
  planAdopt(reqs: AdoptRequest[]): Promise<SyncPlan>
  /** Porta in archivio: il motore sceglie se spostare i file o tenerli in mirroring. Più elementi solo per il mirroring. */
  planShare(app: string, instanceId: string | string[], repo?: string): Promise<SyncPlan>
  planTarget(key: string, app: TargetAppId, on: boolean): Promise<SyncPlan>
  planReferences(repo: string, remove?: boolean, target?: BridgeTarget, only?: string[], sourceIds?: string[]): Promise<SyncPlan>
  planRealign(): Promise<SyncPlan>
  /** Un plugin di Claude o di Codex (id del plugin) da installare anche nell'altro agente. */
  planPlugin(id: string): Promise<SyncPlan>
  planUnmanage(keys: string[]): Promise<SyncPlan>
  /** «Elimina»: una skill, un plugin o un server MCP, ovunque (key) o solo le copie scelte. Applicarlo può avviare `claude plugin uninstall` o `codex plugin remove`. */
  planDelete(req: DeleteRequest): Promise<SyncPlan>
  /** Il menu del tasto destro con la sola voce «Elimina». Vero se l'utente la sceglie. */
  deleteMenu(label: string, enabled: boolean): Promise<boolean>
  planRestore(backupId: string): Promise<SyncPlan>
  /** Interruttori (M3): default di un elemento o eccezione di un repo. Anteprima come gli altri piani. */
  planScope(changes: ScopeChange[]): Promise<SyncPlan>
  /** Stato degli interruttori di un progetto (elementi gestiti, per app). */
  getRepoScope(repo: string): Promise<RepoScopeStatus>
  applyPlan(planId: string, actionIds: string[]): Promise<SyncApplyResult>
  getSyncLog(): Promise<SyncLogEntry[]>
  getBackups(): Promise<BackupInfo[]>
  // «I tuoi PC» (docs/CLOUD.md). Le azioni tornano lo stato nuovo; gli errori attesi stanno in CloudState.error.
  cloudState(): Promise<CloudState>
  /** Collega il repo. Può aprire l'accesso di GitHub nel browser. Non manda nulla: poi c'è la revisione (phase review). */
  cloudConnect(req: CloudConnectRequest): Promise<CloudState>
  /** Apre github.com/new già compilato (repo privato), per chi non ha gh. */
  cloudCreatePage(name: string): Promise<void>
  /** Chiude la revisione: gli elementi indicati restano su questo PC, il resto si manda. */
  cloudConfirm(excluded: string[]): Promise<CloudState>
  /** Scollega: su GitHub e in archivio resta tutto com'è. */
  cloudDisconnect(): Promise<CloudState>
  /** Scarica, confronta e manda adesso. */
  cloudSync(): Promise<CloudState>
  /** Anteprima delle novità scelte (pull e conflict, eliminazioni comprese). Si applica con applyPlan. */
  planCloud(keys: string[]): Promise<SyncPlan>
  /** Tieni la versione di questo PC e mandala (conflitti ed eliminazioni altrove). */
  cloudKeepMine(keys: string[]): Promise<CloudState>
  /** «Non ora»: la versione su GitHub resta in sospeso finché non cambia; false la ripropone. */
  cloudHold(keys: string[], hold: boolean): Promise<CloudState>
  /** Tieni solo su questo PC, o torna a sincronizzare. */
  cloudExclude(keys: string[], excluded: boolean): Promise<CloudState>
  /** Manda lo stesso un elemento fermato (CloudSkipped.allow), solo per il contenuto di adesso. */
  cloudAllow(key: string, print: string): Promise<CloudState>
  /** Toglie da GitHub elementi che restano solo qui. La cronologia del repo li conserva. */
  cloudRemoveRemote(keys: string[]): Promise<CloudState>
  /** Installa i plugin di CloudState.plugins che l'utente ha scelto: avvia `claude` e `codex`, senza altre conferme. */
  cloudInstall(items: CloudInstallRequest): Promise<{ result: SyncApplyResult; state: CloudState }>
  /** La cartella di un progetto su questo PC; null toglie la scelta. */
  cloudMapRepo(id: string, path: string | null): Promise<CloudState>
  /** Impostazioni cambiate senza passare da questa finestra (arrivate da un altro PC). */
  onSettings(cb: (s: Settings) => void): () => void
  onCloud(cb: (s: CloudState) => void): () => void
  onSyncStatus(cb: (s: SyncStatus) => void): () => void
  onSyncNotice(cb: (n: SyncNotice) => void): () => void
  onScanStatus(cb: (s: ScanStatus) => void): () => void
  onInventory(cb: (i: Inventory) => void): () => void
  onProfileProgress(cb: (p: ProfileProgress) => void): () => void
  onSkillUsage(cb: (u: SkillUsage) => void): () => void
}

declare global {
  interface Window {
    api: PolyApi
  }
}
