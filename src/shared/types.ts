// Contratto condiviso main <-> renderer. Nessun import da Node o DOM qui.
import type { CloudSettings } from './cloud'
import type { ClaudeConnector } from './claudeMcp'
import type { Lang, LangSetting } from './i18n'

export const BRIDGE_ROUTES = {
  codex: 'Claude → Codex',
  claude: 'Codex → Claude',
  opencode: 'Claude / Codex → OpenCode'
} as const
export type BridgeTarget = keyof typeof BRIDGE_ROUTES
export type AppId = 'claude' | 'codex' | 'orca-claude' | 'orca-codex' | ToolAppId
/**
 * Strumenti aggiuntivi con home in sola lettura, tranne i server MCP dell'archivio (TOOL_TARGETS).
 * Poly Bridge può collegare skill OpenCode di progetto.
 * Compaiono solo se installati (cartella di configurazione presente).
 */
export type ToolAppId = 'opencode' | 'cursor' | 'copilot' | 'antigravity'
export const APP_LABELS: Record<AppId, string> = {
  claude: 'Claude Desktop',
  codex: 'Codex Desktop',
  'orca-claude': 'Orca · Claude',
  'orca-codex': 'Orca · Codex',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  copilot: 'GitHub Copilot',
  antigravity: 'Antigravity'
}
export const TOOL_APPS: ToolAppId[] = ['opencode', 'cursor', 'copilot', 'antigravity']
export type ToolChoice = 'claude' | 'codex' | 'orca' | ToolAppId
export const TOOL_CHOICES: ToolChoice[] = ['claude', 'codex', 'orca', ...TOOL_APPS]
export const toolChoice = (a: AppId): ToolChoice => a === 'orca-claude' || a === 'orca-codex' ? 'orca' : a
export function bridgeAvailable(target: BridgeTarget, hidden: ToolChoice[]) {
  return !hidden.includes(target) && (['claude', 'codex'] as const).some(a => a !== target && !hidden.includes(a))
}
export const ALL_APPS: AppId[] = ['claude', 'codex', 'orca-claude', 'orca-codex', ...TOOL_APPS]
export const isToolApp = (a: AppId): a is ToolAppId => (TOOL_APPS as AppId[]).includes(a)
/** Le app da mostrare: quelle selezionate, con rilevamento delle integrazioni aggiuntive. */
export const presentApps = (inv: { hiddenTools?: ToolChoice[]; locations: { consumers: AppId[] }[] }): AppId[] =>
  ALL_APPS.filter((a) => !inv.hiddenTools?.includes(toolChoice(a)) && (!isToolApp(a) || inv.locations.some((l) => l.consumers.includes(a))))

export type Level = 'machine' | 'user' | 'project'
export type ItemKind = 'skill' | 'mcp' | 'instructions' | 'plugin'

export interface Location {
  id: string
  label: string
  level: Level
  path: string
  consumers: AppId[]
  readonly: boolean
  /** Progetto di appartenenza (solo level=project). */
  project?: string
  /**
   * Home di Orca (claude-profiles/<id>/home, codex-accounts/<id>/home): id del profilo o dell'account.
   * Una sessione di Orca usa una sola home (CLAUDE_CONFIG_DIR o CODEX_HOME): le location di account diversi non si caricano mai insieme.
   */
  account?: string
}

export interface TokenWeight {
  /** Token o200k_base (Codex / OpenAI). */
  openai: number
  /** Token Claude: stima o200k × fattore. Esatti (claudeExact) solo nei profili MCP misurati con count_tokens prima dell'11/12/2026. */
  claude: number
  claudeExact: boolean
}

export interface McpServerDef {
  name: string
  transport: 'stdio' | 'http' | 'sse'
  command?: string
  args?: string[]
  /** Valori reali: restano nel main process, il renderer riceve envMasked. */
  env?: Record<string, string>
  /** Codex `env_vars`: nomi ereditati dall'ambiente. */
  envPassthrough?: string[]
  cwd?: string
  url?: string
  headers?: Record<string, string>
  bearerTokenEnvVar?: string
}

/** Cosa carica un agente da un plugin. */
export interface PluginContents {
  skills: string[]
  commands: string[]
  /** Solo Claude: Codex non li legge dai plugin. */
  agents: string[]
  /** Eventi degli hook che questo agente esegue, senza ripetizioni. */
  hooks: string[]
  servers: string[]
  /** Nomi e descrizioni delle skill che il modello vede a ogni sessione. */
  weight?: TokenWeight
}

/**
 * Lo stesso plugin nell'altro agente (Claude per un plugin di Codex, e viceversa), letto dai file.
 * declared: manifest o marketplace fatti per lui; compatible: solo il formato dell'altro agente, che sa leggere.
 * absent: non si può installare (reason dice perché), e le sue skill vanno in mirroring.
 */
export interface PluginSupport {
  status: 'installed' | 'declared' | 'compatible' | 'absent'
  reason?: string
  /** Solo sul plugin, non sui suoi elementi: cosa caricherebbe l'altro agente. */
  loads?: PluginContents
}

export interface Instance {
  /** Plugin di Claude e Codex e i loro elementi: si può avere lo stesso plugin nell'altro agente? */
  support?: PluginSupport
  /** Skill distribuita via claude.ai, esclusi gli esempi di Anthropic. */
  synced?: boolean
  organization?: boolean
  requiredPlugin?: boolean
  /** Plugin di Claude e i suoi elementi: `name` del manifest (o dell'id, se manca). Claude confronta questo, non l'id. */
  pluginName?: string
  /** Solo plugin di Claude senza un'installazione utente: i progetti (scope project o local) in cui è installato. Altrove non si carica. */
  installedIn?: string[]
  /**
   * Plugin @synced e i suoi elementi: id del plugin marketplace omonimo che a livello utente si carica al suo posto.
   * Non è uno spegnimento (`enabled` resta vero). In un progetto l'esito può cambiare: lo dice `claudePluginStates`.
   */
  shadowedBy?: string
  referenceTo?: string
  referenceStale?: boolean
  /** Riferimento generato in archivio (mirroring), non quello di Poly Bridge in un solo progetto. */
  mirror?: boolean
  native?: boolean
  id: string
  kind: ItemKind
  name: string
  locationId: string
  /** File o cartella dell'elemento. */
  path: string
  /** Percorso reale dopo junction/symlink. */
  realPath: string
  linked: boolean
  contentHash: string
  enabled: boolean
  disabledReason?: string
  /** Peso sempre in contesto. MCP: valorizzato dal profiler. */
  weight?: TokenWeight
  /** Peso caricato su richiesta (corpo della skill). */
  onDemandWeight?: TokenWeight
  description?: string
  /** Origine: 'plugin:<nome>' per elementi forniti da un plugin. */
  source?: string
  /** Solo MCP: definizione con env e header mascherati. */
  mcp?: McpServerDef
  /**
   * Solo MCP, config.toml di progetto di Codex: voce senza url né command, che accende o spegne il server ereditato
   * ('partial' se non lo dice). Non è una copia: non entra nello stato dell'entità né nel numero di contenuti diversi.
   */
  override?: 'on' | 'off' | 'partial'
  /** Solo MCP: hash della config per la cache del profiler. */
  mcpConfigHash?: string
  /** Solo MCP di Claude: `alwaysLoad` nella config. true carica gli schemi all'avvio, false li tiene su richiesta anche se il server chiede il contrario. */
  alwaysLoad?: boolean
  /** Solo istruzioni: catena degli import risolti. */
  imports?: string[]
  /** Solo skill di progetto: chi l'ha installata (es. "acme-blueprints 0.4.0-beta.4, modificata", "spec-kit 1.1.0"). */
  origin?: string
  /** Solo skill di progetto: versionata in git (toglierla è una modifica da committare, che arriva ai colleghi). */
  tracked?: boolean
}

/** Il nome dell'installatore da Instance.origin, senza versione né «modificata». */
export const installerName = (origin: string): string => origin.replace(/, (modificata|modified)$/, '').replace(/ v?\d\S*$/, '')

export type EntityStatus = 'ok' | 'linked' | 'duplicate' | 'divergent'

export interface Entity {
  native?: boolean
  nativeVariants?: boolean
  key: string
  kind: ItemKind
  name: string
  status: EntityStatus
  /**
   * Divergente o duplicato che l'utente ha scelto di ignorare: resta nell'elenco, fuori da contatori, filtri e domande.
   * C'è solo finché stato, posizioni e contenuti sono quelli di quando l'ha deciso.
   */
  ignored?: { reason: string; at: string }
  apps: AppId[]
  instanceIds: string[]
  /** Peso massimo fra le istanze attive (MCP: dal profiler, se disponibile). */
  weight?: TokenWeight
}

export interface ProjectInfo {
  staleReferences?: string[]
  staleByTarget?: Partial<Record<BridgeTarget, number>>
  path: string
  name: string
  root: string
  isGit: boolean
  markers: string[]
  locationIds: string[]
  /** Eccezioni scritte nei file del progetto (plugin, skill, MCP accesi o spenti qui): servono al conto dei token per repo. */
  overrides?: ProjectOverride[]
}

export interface ProjectOverride {
  apps: AppId[]
  kind: 'skill' | 'mcp' | 'plugin'
  name: string
  /** name-only: skill di Claude con solo il nome in contesto, senza descrizione. */
  value: 'on' | 'off' | 'name-only'
  file: string
}

/**
 * Uso di una skill ricavato dalle cronologie delle chat: una voce per sessione, skill e cartella.
 * Claude comprende Claude Code e la chat di Orca (stessa cartella di cronologie), Codex anche Orca · Codex.
 */
export interface SkillUse {
  /** Nome come invocato, es. "kit-init" o "team-kit:kit-init". */
  skill: string
  family: 'claude' | 'codex'
  cwd: string
  /** Ultimo uso nella sessione (ISO). */
  t: string
}

/** Chiamata a un server MCP ricavata dalle cronologie: una voce per sessione, server e cartella. */
export interface McpUse {
  /** Nome come nella cronologia: Claude normalizza (es. "plugin_acme-azure_azure", "claude_ai_Gmail"), Codex no. Confronto con mcpUsageName. */
  server: string
  family: SkillUse['family']
  cwd: string
  t: string
}

/** Una lista di nomi per motore e cartella. Una voce non implica l'invocazione della skill. */
interface SkillList {
  cwd: string
  t: string
  names: string[]
}

/** Elenco registrato nel contesto della sessione, senza testo o percorsi delle skill. */
export interface SkillObservation extends SkillList {
  family: SkillUse['family']
  origins?: Partial<Record<string, 'curated' | 'orca'>>
  partial?: boolean
}

export const PROBE_ENGINES = ['claude', 'codex', 'opencode', 'copilot', 'antigravity', 'cursor'] as const
export const isProbeEngine = (value: unknown): value is SkillProbeResult['family'] => PROBE_ENGINES.some(f => f === value)

/** Catalogo CLI, rilevato senza un turno del modello. */
export interface SkillProbeResult extends SkillList {
  family: typeof PROBE_ENGINES[number]
  error?: 'untrusted' | 'missing' | 'timeout' | 'failed' | 'cancelled' | 'partial'
}

/** Token contati dal fornitore del modello, letti dalle cronologie. */
export interface MeasuredContext {
  app: Extract<AppId, 'claude' | 'codex' | 'orca-claude' | 'orca-codex'>
  cwd: string
  t: string
  /** Token in ingresso della prima richiesta: tutto il contesto iniziale più il primo messaggio. */
  first: number
  /** Token in ingresso di tutta la sessione, e quanti riletti dalla cache. */
  input: number
  cached: number
  /** Di cosa è fatta la prima richiesta, in token o200k (src/main/usage/startParts.ts): instructions, skills, memory, hooks, message, mcp:<server>. */
  parts?: Record<string, number>
}

/** Giorni di cronologie letti: una skill può servire di rado. È anche il massimo di `unused` nelle regole. */
export const USAGE_DAYS = 90
/** Gli elenchi iniettati nel contesto descrivono la configurazione di quel giorno: oltre questi giorni non si usano. */
export const LISTING_DAYS = 30

export interface SkillUsage {
  observations?: SkillObservation[]
  days: number
  computedAt: string
  durationMs: number
  files: number
  uses: SkillUse[]
  /** Server MCP chiamati (dal 12/2026; assente nei dati salvati prima). */
  mcp?: McpUse[]
  /** Contesto misurato negli ultimi LISTING_DAYS giorni, una voce per sessione interattiva: solo numeri. */
  contexts?: MeasuredContext[]
  /** Token di Claude per ogni token o200k al momento del calcolo: serve a leggere `contexts[].parts`. */
  claudeFactor?: number
  /** Strumenti del catalogo (src/main/extras) che un comando non ha trovato: una voce per sessione. */
  missing?: { id: string; session: string; t: string }[]
  /** Una voce per cronologia nella finestra: cartella della sessione e ultimo messaggio. Serve a dire "mai usata" solo con abbastanza sessioni. */
  sessions: { family: SkillUse['family']; cwd: string; t: string }[]
}

/** Uno strumento che gli agenti hanno cercato più volte senza trovarlo, e che PolyContext sa installare. */
export interface ExtraTool {
  id: string
  name: string
  about: string
  /** Sessioni in cui mancava negli ultimi LISTING_DAYS giorni. */
  sessions: number
  last: string
  /** Il comando che parte con Installa, com'è scritto qui. */
  command: string
}

export interface ExtraResult {
  installed: string[]
  failed: { id: string; error: string }[]
}

// ---------------- Regole e suggerimenti per progetto (M3) ----------------

/** Condizioni sul repo: chiavi diverse valgono tutte insieme, i valori di una lista sono alternative. */
export interface RuleWhen {
  /** Glob relativi alla radice del repo (es. "artisan", "**\/*.csproj"). */
  files?: string[]
  /** Estensioni senza punto (es. "php"): almeno un file, fino a 4 livelli. */
  extensions?: string[]
  /** Testo cercato (senza maiuscole) in README, AGENTS.md, CLAUDE.md e nei manifest dei pacchetti. */
  keywords?: string[]
  /** Glob sul percorso del repo (es. "D:/server/www/*", "**\/shop-*"). */
  path?: string[]
}

export interface Rule {
  name: string
  when?: RuleWhen
  unless?: RuleWhen
  /** Elementi da accendere o spegnere: skill:<nome>, mcp:<nome>, plugin:<id>, anche con *. */
  on?: string[]
  off?: string[]
  /** Solo con off, per le skill: non usata nel repo negli ultimi N giorni (al massimo la finestra dell'uso). */
  unused?: number
  /** Con unused: sessioni minime nel repo per giudicare. */
  minSessions?: number
  except?: string[]
}

/** Modifica di rules.yaml proposta dal copilota: si applica come piano (planRules). */
export interface RulesChange {
  /** Regole nuove, o che sostituiscono quella con lo stesso name. */
  set?: Rule[]
  /** name delle regole da togliere. */
  remove?: string[]
  /** name nell'ordine voluto: vanno in cima così, le altre seguono nell'ordine di prima. Sullo stesso elemento vince la prima regola. */
  order?: string[]
}

export interface RulesInfo {
  file: string
  exists: boolean
  /** Regole in uso: quelle del file, o la predefinita se il file manca o non è valido. */
  rules: Rule[]
  builtin: boolean
  error?: string
}

export interface SuggestionEffect {
  app: TargetAppId
  /** false: in questa app l'elemento resta com'è (nessun interruttore per repo). */
  ok: boolean
  detail: string
}

export interface RepoSuggestion {
  /** repo|chiave|azione (user|chiave|azione per l'utente): stabile fra un calcolo e l'altro (serve a "Ignora"). */
  id: string
  /** Vuoto: suggerimento per l'utente (default dell'elemento), non per un repo. */
  repo: string
  key: string
  kind: 'skill' | 'mcp' | 'plugin'
  name: string
  action: 'on' | 'off'
  rule: string
  reason: string
  /** Modifiche da passare a planScope. */
  changes: ScopeChange[]
  /** Eccezioni da simulare nel conto dei token (appBudget extra). */
  simulate: ProjectOverride[]
  effects: SuggestionEffect[]
  /** Skill mai usata in nessuna cartella nella finestra: conviene spegnerla per l'utente. */
  unusedEverywhere?: boolean
  /** Avviso, non risparmio: skill del repo con lo stesso nome di una del plugin acceso qui. La UI lo mette in cima. */
  duplicate?: boolean
  ignored?: boolean
}

/** Un plugin acceso in un agente e installabile anche nell'altro: si propone di averlo in tutti e due. */
export interface PluginAlignment {
  /** align|<id del plugin>, per lasciarlo così. */
  id: string
  plugin: string
  name: string
  from: ScopeAppId
  to: ScopeAppId
  /** Non ha una versione fatta per `to`, che però ne legge il formato. */
  compatible: boolean
  /** Cosa caricherebbe `to`. */
  loads: Omit<PluginContents, 'weight'>
  /** Token in più a ogni sessione di `to`. */
  tokens: number
  /** Le sue skill che oggi arrivano a `to` in mirroring: installandolo il mirroring finisce. */
  mirrored: string[]
  ignored?: boolean
}

export interface SuggestionsResult {
  computedAt: string
  rules: RulesInfo
  byRepo: Record<string, RepoSuggestion[]>
  /** Elementi mai usati in nessun repo: da spegnere per l'utente (default), non repo per repo. */
  user: RepoSuggestion[]
  /** Plugin che un agente ha e l'altro potrebbe installare. */
  align: PluginAlignment[]
  /** Skill mai usate nel repo che nessun interruttore per repo può spegnere (Codex fuori dall'archivio). */
  stuck: Record<string, { app: 'codex'; names: string[] }>
}

export interface ScanIssue {
  path: string
  message: string
}

export interface Inventory {
  hiddenTools?: ToolChoice[]
  scannedAt: string
  durationMs: number
  platform: string
  locations: Location[]
  instances: Instance[]
  entities: Entity[]
  projects: ProjectInfo[]
  issues: ScanIssue[]
  /** Divergenze di configurazione rilevate fra Claude e Orca·Claude, ecc. */
  drift: DriftNote[]
  /** Connettori dell'account claude.ai che Claude Code ha già incontrato. */
  connectors?: ClaudeConnector[]
  /** Impostazioni di Claude che cambiano quando si caricano gli schemi MCP. Senza, si caricano su richiesta (tool search). */
  toolSearch?: ToolSearchSetting[]
}

/** ENABLE_TOOL_SEARCH, ToolSearch negato o beta spente, in un settings.json. */
export interface ToolSearchSetting {
  apps: AppId[]
  /** Home di Orca, come Location.account. */
  account?: string
  /** Assente: impostazione dell'utente. */
  project?: string
  /** on: su richiesta; off: tutto all'avvio; numero: all'avvio finché gli schemi restano sotto quella percentuale del contesto. */
  mode: 'on' | 'off' | number
  file: string
}

export interface DriftNote {
  title: string
  detail: string
  paths: string[]
}

export interface McpToolCost {
  name: string
  description?: string
  weight: TokenWeight
  /** Il server chiede a Claude di caricarlo sempre (`_meta["anthropic/alwaysLoad"]`). */
  alwaysLoad?: boolean
}

/** login: server remoto con OAuth, che la sonda non può misurare. Non è un guasto. */
export type ProfileErrorKind = 'auth' | 'login' | 'timeout' | 'spawn' | 'protocol' | 'unsupported'

export interface McpProfileResult {
  configHash: string
  serverName: string
  ok: boolean
  errorKind?: ProfileErrorKind
  error?: string
  stderrTail?: string
  durationMs: number
  profiledAt: string
  serverInfo?: { name?: string; version?: string }
  tools: McpToolCost[]
  promptsCount?: number
  /** Schemi di tutti gli strumenti. Claude e Codex li caricano su richiesta: all'avvio contano listed e instructions. */
  total: TokenWeight
  /** Elenco che entra comunque all'avvio: per Claude i nomi degli strumenti, per Codex la riga del server. */
  listed?: McpStartWeight
  /** Istruzioni del server, tagliate come fa ogni client. Assenti nelle misure fatte prima del 25/12/2026. */
  instructions?: McpStartWeight
}

/** Claude e Codex mettono all'avvio testi diversi per lo stesso server. */
export type McpStartWeight = Record<'claude' | 'codex', TokenWeight>

export interface Settings {
  native?: string[]
  /** Elementi che PolyContext non propone mai di spegnere: solo le righe dell'utente, dopo BUILTIN_KEEP (src/shared/keep.ts). */
  keep: string[]
  onboarded: boolean
  agentGuide: boolean
  agentGuideStatus: 'pending' | 'ready' | 'partial'
  projectRoots: string[]
  excludeDirs: string[]
  /** Strumenti installati ma nascosti: la scansione li tratta come non installati. Le loro cartelle restano protette dalle scritture. */
  hiddenTools: ToolChoice[]
  maxDepth: number
  scanIntervalMin: number
  autostart: boolean
  autostartDelaySec: number
  mcpTimeoutSec: number
  /** Fattore stima token Claude rispetto a o200k. */
  claudeEstimateFactor: number
  ssotPath: string
  sync: SyncSettings
  /** Modello e ragionamento scelti per le conversazioni nuove del copilota (M4). */
  copilot: CopilotOptions
  /** Poly, la mascotte: compare nell'angolo dello schermo durante le scansioni in background. */
  mascot: boolean
  autoCheckUpdates: boolean
  /** Lingua della UI: automatica (quella del sistema, se italiano, altrimenti inglese), italiano o inglese. */
  language: LangSetting
  /** Valutatore di skill. */
  scout: ScoutSettings
  /** «I tuoi PC»: l'archivio su GitHub. */
  cloud: CloudSettings
  openCodeProbe: boolean
  copilotProbe: boolean
  cursorProbe: boolean
  antigravityProbe: boolean
  /** Le tendine di Sonda → Skill, come le ha lasciate l'utente. */
  skillProbe: SkillProbeView
}

export interface ProbeProfile {
  family: SkillProbeResult['family']
  id: string
  label?: string
  /** Solo per gli strumenti con una cartella di skill specifica del profilo. */
  catalog?: Pick<Inventory, 'locations' | 'instances'>
}

export interface SkillProbeView extends Partial<Record<ToolAppId, string[]>> {
  engine: 'all' | SkillProbeResult['family']
  /** Lista vuota per tutti i profili, stringa vuota per Desktop. */
  claude: string[]
  codex: string[]
}

/** Browser da cui yt-dlp legge i cookie, per i video che chiedono l'accesso (Instagram): vuoto, nessuno. */
export const VIDEO_COOKIE_BROWSERS = ['', 'firefox', 'chrome', 'edge', 'brave', 'chromium', 'opera', 'vivaldi', 'safari'] as const
export type VideoCookieBrowser = (typeof VIDEO_COOKIE_BROWSERS)[number]

export interface ScoutSettings {
  videoCookies: VideoCookieBrowser
  /** La skill skill-evaluator negli agenti (Claude e Codex), proposta con un piano. */
  agentSkill: boolean
  /** La proposta di installarla, all'avvio, ha già avuto una risposta (installata, rifiutata o annullata): non si ripete. */
  agentSkillOffered: boolean
}

/** I programmi del valutatore di skill trovati su questo computer: solo una ricerca di file, nessun processo. */
export interface ScoutTools {
  ytdlp: boolean
  ffmpeg: boolean
  whisper: boolean
  skillspector: boolean
}

export interface SyncSettings {
  /** Osserva archivio e destinazioni e verifica a ogni modifica. */
  watch: boolean
  /** Applica da solo le correzioni sicure (link mancanti, modifiche esterne senza conflitto). */
  autoRealign: boolean
  /** Notifiche di sistema per riallineamenti e conflitti. */
  notify: boolean
}

// ---------------- Sincronizzazione (M2) ----------------

/** Destinazioni scrivibili gestite dall'archivio. Le home interne di Orca restano escluse. */
export type SkillTargetId = 'claude' | 'agents' | 'codex'
export type InstructionsTargetId = 'codex-agents' | 'claude-md'
/** Server MCP: una voce dentro il file di configurazione dell'app, non un collegamento. */
export type McpTargetId = 'mcp-claude' | 'mcp-codex' | McpToolTargetId
/**
 * Server MCP negli strumenti aggiuntivi: la destinazione esiste solo se lo strumento è installato e non nascosto,
 * segue solo il valore generale (niente eccezioni per progetto) e riguarda solo il file utente.
 */
export const TOOL_TARGETS = { 'mcp-opencode': 'opencode', 'mcp-cursor': 'cursor', 'mcp-copilot': 'copilot' } as const satisfies Record<string, ToolAppId>
export type McpToolTargetId = keyof typeof TOOL_TARGETS
/** Gli strumenti aggiuntivi in cui l'archivio può scrivere i server MCP. */
export type McpToolAppId = (typeof TOOL_TARGETS)[McpToolTargetId]
export const isToolTarget = (t: string): t is McpToolTargetId => Object.hasOwn(TOOL_TARGETS, t)
export const isMcpToolApp = (a: string): a is McpToolAppId => (Object.values(TOOL_TARGETS) as string[]).includes(a)
export type SyncTargetId = SkillTargetId | InstructionsTargetId | McpTargetId

export const SYNC_TARGET_LABELS: Record<SyncTargetId, string> = {
  claude: 'Claude · ~/.claude/skills',
  agents: 'Codex + Orca·Codex · ~/.agents/skills',
  codex: 'Solo Codex · ~/.codex/skills',
  'codex-agents': 'Codex · ~/.codex/AGENTS.md',
  'claude-md': 'Claude · ~/.claude/CLAUDE.md (import)',
  'mcp-claude': 'Claude · ~/.claude.json',
  'mcp-codex': 'Codex · ~/.codex/config.toml',
  'mcp-opencode': 'OpenCode · ~/.config/opencode',
  'mcp-cursor': 'Cursor · ~/.cursor/mcp.json',
  'mcp-copilot': 'GitHub Copilot · ~/.copilot/mcp-config.json'
}

export type LinkMode = 'junction' | 'symlink' | 'hardlink' | 'copy' | 'import'

export type TargetState =
  | 'ok'
  /** Niente nel percorso: va creato il collegamento. */
  | 'missing'
  /** Link verso altro o rotto. */
  | 'wrong-link'
  /** Copia reale identica all'archivio: si può sostituire con il link. */
  | 'copy-same'
  /** Modificata fuori da PolyContext, archivio invariato: si adotta la modifica. */
  | 'external-edit'
  /** Copia (modalità copy) rimasta indietro rispetto all'archivio. */
  | 'outdated'
  /** Archivio e destinazione modificati entrambi: decide l'utente. */
  | 'conflict'
  /** CLAUDE.md senza import dell'archivio. */
  | 'no-import'
  /** Elemento spento di default ma ancora attivo qui (collegamento o voce globale da togliere). */
  | 'off-default'
  /** Mirroring fermo: la skill originale non c'è più, o l'agente ne ha una sua. Riparte da solo. */
  | 'suspended'

export interface TargetStatus {
  target: SyncTargetId
  path: string
  state: TargetState
  mode?: LinkMode
  detail?: string
}

export type SyncItemKind = 'skill' | 'instructions' | 'mcp'

/**
 * Skill in mirroring: resta dove la tiene l'agente che la distribuisce (claude.ai, un plugin). In archivio c'è un riferimento
 * generato da PolyContext, che la porta agli altri agenti e si aggiorna quando cambia l'originale.
 */
export interface MirrorSource {
  from: 'claude' | 'codex'
  /** Come `Instance.source` della skill originale: claude.ai o plugin:<id>. */
  source: string
}

export interface MirrorStatus extends MirrorSource {
  /** Chi la distribuisce: claude.ai o il nome del plugin. */
  label: string
  /** Cartella della skill originale, se c'è. */
  path?: string
  /** Cosa è stato adattato e cosa va verificato nell'altro agente. */
  note?: string
  /** Il riferimento in archivio va rigenerato. */
  stale?: boolean
  /** Perché il mirroring è fermo. */
  problem?: string
  /** Al posto del riferimento c'è una skill scritta da altri (un installatore, attraverso il collegamento): si sceglie quale tenere. */
  rewritten?: boolean
}

export interface ManagedItemStatus {
  key: string
  kind: SyncItemKind
  name: string
  ssotPath: string
  ssotMissing: boolean
  targets: TargetStatus[]
  /** Anche quando il default spento elimina il collegamento globale. */
  destinations?: SyncTargetId[]
  /** Copie omonime in destinazioni non scelte (es. ~/.codex/skills quando si usa ~/.agents/skills). */
  duplicates: string[]
  /** Informazioni che non richiedono azioni (es. Orca che riceve la modifica al prossimo avvio). */
  notes?: string[]
  /** Skill e MCP: acceso ovunque (on) o solo nei repo che lo accendono (off). */
  default?: ItemDefault
  /** In archivio c'è solo un riferimento: la skill è di un altro agente. */
  mirror?: MirrorStatus
}

/**
 * Plugin voluto su più agenti (tecnica nativa): ogni agente installa il suo dal marketplace, in archivio c'è solo la voce.
 * missing: manca su un agente; off: spento su un agente; versions: versioni diverse, che non è un errore.
 * Le impostazioni che un agente ha per conto suo non contano come differenza e non si propagano.
 */
export interface ManagedPluginStatus {
  /** plugin:<id> */
  key: string
  id: string
  name: string
  state: 'ok' | 'missing' | 'off' | 'versions'
  agents: { app: ScopeAppId; installed: boolean; enabled?: boolean; version?: string }[]
  /** Hook da approvare in Codex, account di Orca non ancora allineati. */
  notes: string[]
}

export interface SyncStatus {
  /** Plugin voluti su più agenti. Assente se in archivio non ce ne sono. */
  plugins?: ManagedPluginStatus[]
  ssotPath: string
  ssotExists: boolean
  git: boolean
  watching: boolean
  checkedAt?: string
  items: ManagedItemStatus[]
  /** Collegamenti a file disponibili senza privilegi (symlink su Windows richiede Modalità sviluppatore). */
  fileLinkMode: LinkMode
  busy: boolean
  error?: string
  /** Repo con eccezioni registrate nell'archivio (M3). */
  repos: RepoScopeStatus[]
  /** Copie di skill dell'archivio rimesse nei repo (di solito da un installatore): caricate due volte o al posto del collegamento. */
  reinstalled?: string[]
  /** Server MCP dell'archivio nei profili di Orca, che l'app legge e non scrive. Assente senza Orca. */
  orcaMcp?: OrcaMcpProfile[]
}

/** Un server MCP dell'archivio in un profilo di Orca: valore generale, o eccezione per il progetto dir. */
export interface OrcaMcpRow {
  name: string
  dir?: string
  want: ItemDefault
  now: ItemDefault
  /** waiting: ci pensa Orca; plan: c'è prima da applicare il riallineamento; manual: serve un'azione dell'utente. */
  state: 'ok' | 'waiting' | 'plan' | 'manual'
  detail?: string
  /** Comando da eseguire a mano in un terminale: PolyContext non lo avvia. */
  command?: string
}

export interface OrcaMcpProfile {
  app: 'orca-claude' | 'orca-codex'
  /** Inizio dell'id del profilo o dell'account, senza dati personali. */
  account: string
  file: string
  error?: string
  rows: OrcaMcpRow[]
  /** Tutti i comandi del profilo insieme, quando sono più di uno. */
  command?: string
}

export type SyncOp = 'install' | 'adopt' | 'link' | 'replace' | 'pull' | 'push' | 'stub' | 'retire' | 'unmanage' | 'restore' | 'scope' | 'unlink' | 'repo' | 'trust' | 'user' | 'uninstall' | 'rules' | 'remove' | 'delete' | 'edit' | 'mirror' | 'cloud'

export interface SyncAction {
  id: string
  op: SyncOp
  itemKey: string
  target?: SyncTargetId
  path: string
  /** Descrizione leggibile (italiano). */
  detail: string
  /** Eseguibile dal riallineamento automatico. */
  auto: boolean
  /** Sposta qualcosa nel backup prima di scrivere. */
  backup: boolean
  /** Parte senza spunta: serve una scelta esplicita (es. una copia versionata in un repo). */
  optional?: boolean
  /** Testo che verrà scritto (es. il nuovo rules.yaml), da mostrare in anteprima. */
  preview?: string
  /** Diff unificato del file (righe -, + e @@), con i segreti mascherati: le modifiche ai file di configurazione. */
  diff?: string
}

export interface SyncPlan {
  targetChange?: boolean
  /** Avvia o toglie solo un mirroring: tocca i file di Poly e i suoi collegamenti, quindi senza avvisi si applica senza anteprima. */
  mirror?: boolean
  referenceRepo?: string
  referenceTarget?: BridgeTarget
  id: string
  /** install: skill valutate dalla quarantena. plugin: un plugin che ogni agente installa dal suo marketplace. cloud: novità dall'archivio su GitHub (docs/CLOUD.md). */
  kind: 'adopt' | 'realign' | 'unmanage' | 'restore' | 'scope' | 'uninstall' | 'rules' | 'remove' | 'delete' | 'install' | 'plugin' | 'edit' | 'cloud'
  createdAt: string
  actions: SyncAction[]
  warnings: string[]
  /** Informazioni sull'effetto, non avvisi (es. quanti suggerimenti darebbero le regole nuove). */
  notes?: string[]
  /**
   * Piani che riguardano più elementi da scegliere uno per uno (installazione di skill valutate):
   * la scheda mostra un elemento per riga, con verdetto e rischio, e una spunta che vale per tutte le sue operazioni.
   */
  items?: PlanItemInfo[]
}

/** Un elemento di un piano a elementi (itemKey delle sue operazioni). */
export interface PlanItemInfo {
  key: string
  title: string
  /** Cosa succede a questo elemento se lo si spunta (es. «Installa»); assente se il titolo lo dice già. */
  verb?: string
  /** Consiglio del copilota: decide solo la spunta di partenza. */
  verdict?: ScoutVerdict
  reason?: string
  /** Rischio calcolato dall'app (controlli statici e SkillSpector), mai dal copilota. */
  risk?: ScoutRisk
  riskReasons?: string[]
  /** Poly Bridge: c'è una strada migliore del collegamento, cioè il plugin esiste anche per la destinazione o la skill può andare in archivio. */
  group?: 'plugin' | 'library'
  /** Spuntato all'apertura della scheda. */
  checked: boolean
}

// ---------------- Valutatore di skill ----------------

export type ScoutVerdict = 'recommended' | 'doubtful' | 'discouraged'
export type ScoutRisk = 'low' | 'medium' | 'high'

/** Un segnale dei controlli di sicurezza statici su una skill scaricata. */
export interface ScoutFinding {
  severity: 'high' | 'medium' | 'low'
  rule: string
  file: string
  line?: number
  text: string
  /** Il pezzo di testo che ha fatto scattare la regola. */
  excerpt?: string
}

/** Il risultato di SkillSpector su una skill: punteggio 0-100, fascia e problemi principali. */
export interface SpectorResult {
  at: string
  score?: number
  /** LOW, MEDIUM, HIGH, CRITICAL. */
  band?: string
  /** SAFE, CAUTION, DO_NOT_INSTALL. */
  verdict?: string
  /** Con l'analisi semantica (Claude Code installato). */
  llm: boolean
  issues: { severity: string; title: string; file?: string }[]
  error?: string
}

/** Una skill scaricata in quarantena (userData/scout/<id>/), da valutare prima di installarla. */
export interface ScoutSkill {
  /** <id dello scaricamento>:<nome>. */
  id: string
  name: string
  description?: string
  /** Cartella della skill in quarantena. */
  dir: string
  /** Percorso nel repo d'origine. */
  rel: string
  files: number
  bytes: number
  scripts: string[]
  /** Peso sempre in contesto (nome e descrizione) e su richiesta (corpo di SKILL.md). */
  weight: TokenWeight
  onDemandWeight: TokenWeight
  findings: ScoutFinding[]
  risk: ScoutRisk
  spector?: SpectorResult
}

export interface ScoutFetch {
  id: string
  url: string
  /** Es. "github.com/owner/repo". */
  source: string
  ref?: string
  commit?: string
  at: string
  skills: ScoutSkill[]
  /** Voci dell'archivio scartate (link, percorsi non validi). */
  skipped?: number
}

/** Installazione di una skill valutata: dalla quarantena all'archivio, come un'adozione. */
export interface InstallRequest {
  /** Id della skill in quarantena (ScoutSkill.id). */
  candidate: string
  verdict: ScoutVerdict
  reason: string
  targets: SkillTargetId[]
  /** Spenta di default, accesa solo in questi progetti. */
  offExcept?: string[]
}

export interface SyncApplyResult {
  applied: number
  skipped: { id: string; reason: string }[]
  failed: { id: string; error: string }[]
  backupId?: string
  committed: boolean
}

export interface SyncLogEntry {
  at: string
  source: 'utente' | 'watcher' | 'scansione' | 'cloud'
  op: SyncOp | 'commit' | 'conflict'
  itemKey: string
  path: string
  ok: boolean
  detail: string
  backupId?: string
}

export interface BackupInfo {
  id: string
  createdAt: string
  label: string
  /** whole: kind value con il file intero (scritto o eliminato da una modifica del copilota). */
  entries: { originalPath: string; kind: 'dir' | 'file' | 'link' | 'mcp' | 'value' | 'absent'; linkTarget?: string; mcpName?: string; keyPath?: string[]; whole?: boolean }[]
}

export interface AdoptCopy {
  path: string
  realPath: string
  target?: SyncTargetId
  /** Dove si trova, se non basta il percorso (es. "Orca·Claude", "progetto C:\\…"). */
  label?: string
  hash: string
  mtime: string
  linked: boolean
  /** Copia dentro un progetto (skill locale da portare fuori). */
  project?: string
  /** Versionata in git: toglierla dal repo è una modifica da committare. */
  tracked?: boolean
  /** Sorgente scritta nel repo (es. skills/ con .claude/skills e .agents/skills collegati): si legge, non si toglie. */
  authored?: boolean
}

export interface AdoptCandidate {
  key: string
  kind: SyncItemKind
  name: string
  copies: AdoptCopy[]
  identical: boolean
  /** Destinazioni proposte, ricavate da dove l'elemento esiste oggi. */
  defaultTargets: SyncTargetId[]
  /** Motivo per cui non si può adottare così com'è (es. token in chiaro). */
  blocked?: string
  notes?: string[]
  /**
   * Elemento definito solo in alcuni progetti (voci MCP di ~/.claude.json, skill nelle cartelle dei repo):
   * si propone spento di default, acceso solo lì.
   */
  projects?: string[]
  /** Ignorato dall'utente (id adopt|<key> in suggestions-ignored.json): resta nell'elenco, nascosto. */
  ignored?: boolean
}

export interface AdoptRequest {
  key: string
  /** realPath della copia da usare come sorgente. */
  sourcePath: string
  targets: SyncTargetId[]
  /** Spento di default, acceso solo in questi progetti (eccezioni nel manifest). */
  offExcept?: string[]
}

export interface SyncNotice {
  level: 'info' | 'warn'
  title: string
  detail: string
}

// ---------------- Interruttori per progetto (M3) ----------------

export type ItemDefault = 'on' | 'off'
/** inherit: togli l'eccezione del repo e torna al default dell'elemento. */
export type ScopeValue = 'on' | 'off' | 'inherit'

export interface ScopeChange {
  /**
   * skill:<nome>, mcp:<nome>, plugin:<id> o codex:bundled-skills (le skill incluse con Codex, solo per l'utente).
   * Plugin e skill fuori dall'archivio non passano dal manifest: si scrive nei file delle app.
   */
  key: string
  /**
   * Assente: cambia il default dell'elemento. Per l'archivio nel manifest; per plugin e skill fuori dall'archivio
   * a livello utente (~/.claude/settings.json, ~/.codex/config.toml).
   */
  repo?: string
  value: ScopeValue
  /** Solo default di plugin e skill fuori dall'archivio: l'app a cui si applica (assente: tutte). */
  app?: ScopeAppId
  /**
   * Solo plugin in un repo: per Claude scrive in .claude/settings.local.json anche se la chiave sta nel file condiviso,
   * che resta com'è (il personale vince). Per una scelta che riguarda solo questa macchina.
   */
  personal?: boolean
}

/** Scope di un'installazione di un plugin di Claude Code (installed_plugins.json). */
export type PluginScope = 'user' | 'project' | 'local'

/**
 * Disinstallazione di un plugin di Claude Code (solo Claude: per Codex non si sa quali file tocca).
 * Senza scope e progetto: una operazione per ogni installazione del plugin, da spuntare.
 */
export interface UninstallRequest {
  /** <nome>@<marketplace>, come in installed_plugins.json. */
  id: string
  scope?: PluginScope
  /** Scope project e local: la cartella del progetto. */
  project?: string
}

/**
 * «Elimina» su una skill, un plugin o un server MCP. key: l'elemento ovunque si trovi, archivio compreso.
 * instances: solo queste copie dell'ultima scansione. Il renderer non indica mai percorsi o comandi.
 */
export type DeleteRequest = { key: string } | { instances: string[] }

/** Motivi di "spenta" delle skill a livello utente, scritti dallo scanner. */
export const USER_SKILL_OFF = 'skillOverrides "off" in settings.json'
export const CODEX_SKILL_OFF = 'disattivata in [[skills.config]]'
export const CODEX_BUNDLED_OFF = 'skill incluse spente ([skills.bundled])'
/** Chiave di ScopeChange per le skill incluse con Codex (.system): [skills.bundled] enabled in ~/.codex/config.toml, solo per l'utente. */
export const CODEX_BUNDLED_KEY = 'codex:bundled-skills'

export type ScopeAppId = 'claude' | 'codex'

/** App con un server dell'archivio: gli strumenti aggiuntivi seguono solo il valore generale, senza eccezioni per progetto. */
export type TargetAppId = ScopeAppId | McpToolAppId
export const TARGET_APP_NAMES: Record<TargetAppId, string> = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', cursor: 'Cursor', copilot: 'GitHub Copilot' }
/** L'app a cui porta una destinazione dell'archivio. */
export const targetApp = (t: SyncTargetId): TargetAppId => isToolTarget(t) ? TOOL_TARGETS[t] : t === 'claude' || t === 'claude-md' || t === 'mcp-claude' ? 'claude' : 'codex'

export interface RepoScopeApp {
  app: TargetAppId
  /** ok: lo stato reale corrisponde; align: c'è da scrivere; unsupported: l'app non ha un interruttore; conflict: c'è qualcosa di non gestito. */
  state: 'ok' | 'align' | 'unsupported' | 'conflict'
  detail?: string
}

export interface RepoScopeItem {
  key: string
  kind: 'skill' | 'mcp' | 'plugin'
  name: string
  default: ItemDefault
  /** Per i plugin il default viene da ogni app e può differire (es. "Claude spento · Codex acceso"). */
  defaultLabel?: string
  /** Eccezione di questo repo: dal manifest per skill e MCP, dai file del progetto per i plugin. */
  override?: 'on' | 'off'
  active: boolean
  apps: RepoScopeApp[]
  /** Skill fuori dall'archivio con un'eccezione scritta nei file del repo (skillOverrides di Claude). */
  outside?: boolean
  /** Plugin @synced che Claude non carica in questo repo: id del plugin marketplace omonimo che prevale. */
  shadowedBy?: string
}

export interface RepoScopeStatus {
  repo: string
  isGit: boolean
  /** Worktree collegati (oltre al repo principale): ricevono gli stessi interruttori. */
  worktrees: string[]
  /** undefined: nessun interruttore Codex in uso qui, la fiducia non serve. */
  codexTrusted?: boolean
  items: RepoScopeItem[]
  notes: string[]
}

export const DEFAULT_EXCLUDES = [
  'node_modules', '.git', 'bin', 'obj', '.venv', 'venv', 'target', '.next', '.nuxt', 'dist', 'build', 'out',
  'vendor', '__pycache__', '.gradle', '.idea', '.vs', 'coverage', '.turbo', '.cache', 'Pods', 'DerivedData'
]

export interface ScanStatus {
  running: boolean
  lastScanAt?: string
  nextScanAt?: string
  error?: string
}

/** Fase della scansione, per Poly: root solo per i progetti. */
export interface ScanPhase {
  /** tools: OpenCode, Cursor, Copilot e Antigravity, solo se almeno uno è installato. */
  step: 'claude' | 'orca' | 'codex' | 'tools' | 'projects'
  root?: string
}

export interface ProfileProgress {
  configHash: string
  serverName: string
  state: 'running' | 'done'
  result?: McpProfileResult
}

export interface UpdateStatus {
  state: 'idle' | 'checking' | 'current' | 'available' | 'error'
  /** Conserva l'ultima release più recente anche se la verifica successiva fallisce. */
  release?: {
    tag: string
    url: string
    /** C'è un installer per questo sistema, con l'impronta pubblicata da GitHub: si scarica dall'app. */
    installer?: true
  }
  /** Scaricamento dell'installer di `release`: parte solo su clic. */
  download?: { state: 'running' | 'ready' | 'installing' | 'error'; percent?: number }
}

export interface AppInfo {
  version: string
  platform: string
  isPackaged: boolean
  userDataPath: string
  suggestedRoots: string[]
  /** Strumenti aggiuntivi trovati sul computer, anche se nascosti (`settings.hiddenTools`). */
  installedTools: ToolAppId[]
  /** L'assistente AI si apre all'avvio. Falso solo negli screenshot di sviluppo senza il Claude Code finto: aprirlo avvierebbe quello vero. */
  assistantAtStart: boolean
  /** Lingua in uso, risolta da `settings.language` e dalle lingue del sistema. */
  lang: Lang
}

// ---------------- Copilota (M4) ----------------
// Il Claude Code (Claude Agent SDK) o il Codex (codex app-server) installato sul PC, con il login dell'utente.
// Legge tramite il server MCP di PolyContext; non scrive mai da sé.

export const COPILOT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type CopilotEffort = (typeof COPILOT_EFFORTS)[number]

/** Il motore dell'assistente: si sceglie per le conversazioni nuove, poi resta quello della conversazione. */
export const COPILOT_ENGINES = ['claude', 'codex'] as const
/** Screenshot per messaggio, al massimo. */
export const COPILOT_MAX_IMAGES = 6
export type CopilotEngine = (typeof COPILOT_ENGINES)[number]

export interface CopilotOptions {
  engine: CopilotEngine
  /** null finché non si sceglie: la prima conversazione chiede modello e ragionamento. */
  model: string | null
  effort: CopilotEffort | null
  /**
   * Applica senza chiedere i piani a basso rischio: ogni operazione con il backup, nessun file versionato in git,
   * niente da installare, e una conversazione che non ha letto contenuti di terzi. Spenta di default.
   */
  autoApply: boolean
}

export interface CopilotModel {
  value: string
  displayName: string
  efforts: CopilotEffort[]
}

/** Una riga della conversazione. Un evento con lo stesso id sostituisce la riga. */
export type CopilotItem =
  /** images: nomi dei file in userData/copilot/images (screenshot incollati), letti con copilotImage. */
  | { id: string; kind: 'user'; text: string; at: string; images?: string[]; consoleOutput?: boolean }
  /** Testo di Claude in markdown; cresce mentre arriva (done: false). */
  | { id: string; kind: 'assistant'; text: string; done: boolean; at: string }
  /** Uno strumento usato da Claude: summary è una riga leggibile. */
  | { id: string; kind: 'tool'; name: string; summary: string; result: string | null; error: boolean; at: string }
  | { id: string; kind: 'error'; text: string; at: string }
  /** Nota dell'app: interrotto, conversazione riassunta, sessione ripartita. */
  | { id: string; kind: 'info'; text: string; at: string }
  /** Un piano proposto da Claude: l'utente lo vede in anteprima e lo applica, lo scarta o lo rigenera. */
  | ({ id: string; kind: 'plan'; at: string } & CopilotPlan)
  /**
   * Un programma che serve al copilota e manca (SkillSpector, la trascrizione dei video): l'utente decide se installarlo.
   * ask: da decidere; running: in installazione; done: installato; error: non riuscito (text dice perché); skipped: rifiutato.
   */
  | { id: string; kind: 'setup'; tool: CopilotSetupTool; status: 'ask' | 'running' | 'done' | 'error' | 'skipped'; text?: string; at: string; reported?: boolean }
  /** Accesso nel browser a un server MCP di Claude: parte solo con il clic dell'utente. where: host del server. */
  | { id: string; kind: 'mcp-login'; instance: string; server: string; project?: string; where: string; status: 'ask' | 'running' | 'done' | 'error' | 'skipped'; text?: string; at: string; reported?: boolean }
  /** Più interventi possibili: l'utente ne sceglie uno con un clic (proponi_scelta, proponi_esclusione). */
  | ({ id: string; kind: 'choice'; at: string } & CopilotChoice)

/**
 * Cosa fa un'opzione al clic. plan apre le anteprime nella chat, senza applicarle; ignore ignora le segnalazioni di stato
 * (print: impronta della situazione vista da Poly); none lascia tutto com'è; reply manda a Poly il testo.
 */
export type CopilotChoiceAction =
  | { type: 'plan'; plans: { title: string; request: CopilotPlanRequest }[] }
  | { type: 'ignore'; items: { key: string; print: string }[]; reason: string }
  | { type: 'none' }
  | { type: 'reply'; text: string }

export interface CopilotChoiceOption {
  id: string
  title: string
  /** Una frase: cosa cambia scegliendola. */
  effect: string
  risk?: string
  /** Al massimo una per scheda, sempre la prima. */
  recommended?: boolean
  action: CopilotChoiceAction
}

export interface CopilotChoice {
  question: string
  options: CopilotChoiceOption[]
  /** ask: da decidere; done: scelta (chosen); skipped: l'utente risponde scrivendo, ma può ancora scegliere. */
  status: 'ask' | 'done' | 'skipped'
  chosen?: string
  /** Perché l'ultimo clic non è riuscito: la scheda resta aperta. */
  error?: string
  /** L'esclusione scelta è stata annullata dopo che Poly l'aveva saputo. */
  undone?: boolean
  reported?: boolean
}

/** I programmi che il copilota chiede di installare: SkillSpector e la trascrizione dei video (whisper-ctranslate2). */
export type CopilotSetupTool = 'skillspector' | 'whisper'

/** Uno screenshot incollato nella chat: base64 senza prefisso data:. */
export interface CopilotImageInput {
  mime: string
  data: string
}

/** Le richieste di piano che il copilota può fare: le stesse della UI, rifatte dall'app quando l'anteprima scade. */
export type CopilotPlanRequest =
  | { kind: 'references'; repo: string; target?: BridgeTarget; only?: string[]; remove?: boolean }
  | { kind: 'scope'; changes: ScopeChange[] }
  | { kind: 'adopt'; requests: AdoptRequest[] }
  /** Skill di claude.ai o di un plugin da tenere in archivio in mirroring (istanze dell'inventario). */
  | { kind: 'share'; app: 'claude' | 'codex'; instances: string[]; repo?: string }
  /** Un plugin di Claude o di Codex da avere in tutti e due: ognuno installa il suo dal marketplace. */
  | { kind: 'plugin'; id: string }
  | { kind: 'unmanage'; keys: string[] }
  | { kind: 'remove'; keys: string[] }
  | { kind: 'realign' }
  /** Aggiunge o toglie un'app a un elemento già in archivio (il cerchio in Elementi). */
  | { kind: 'target'; key: string; app: TargetAppId; on: boolean }
  | { kind: 'uninstall'; requests: UninstallRequest[] }
  | { kind: 'rules'; change: RulesChange }
  | { kind: 'install'; requests: InstallRequest[] }
  | { kind: 'edit'; ops: EditOp[] }
  /** Approva in Claude un server del .mcp.json di un progetto (istanza dell'inventario). */
  | { kind: 'approve-mcp'; instance: string }

/**
 * Una modifica a un file di configurazione (proponi_modifica): file è il percorso come l'ha scritto il copilota
 * (anche con ~), key il percorso della chiave dentro il file. set, unset, push e pull lasciano intatto il resto
 * del file; write e delete valgono per il file intero.
 */
export type EditOp =
  | { op: 'set'; file: string; key: string[]; value: unknown }
  | { op: 'unset'; file: string; key: string[] }
  | { op: 'push'; file: string; key: string[]; value: unknown }
  | { op: 'pull'; file: string; key: string[]; value: unknown }
  | { op: 'write'; file: string; text: string }
  | { op: 'delete'; file: string }

/**
 * Segnale locale del copilota, calcolato senza agente: quando vale la pena chiedere un'analisi.
 * worth: skill doppie o candidati all'adozione nuovi, o almeno 5 suggerimenti nuovi dall'ultima analisi;
 * low: qualcosa di nuovo, poco; none: niente di nuovo.
 */
export type GuideSuggestion = Pick<RepoSuggestion, 'id' | 'name' | 'repo' | 'action' | 'duplicate'>

export interface CopilotSignal {
  /** Un esempio per tipo, già filtrato dal segnale locale. Non entra nel prompt. */
  guide?: Partial<Record<'skill' | 'mcp', GuideSuggestion>>
  level: 'none' | 'low' | 'worth'
  /** Elementi considerati (suggerimenti, skill doppie, candidati all'adozione). */
  items: number
  /** Di questi, quanti non c'erano all'ultima analisi. */
  fresh: number
  reasons: string[]
  lastAnalysis?: string
  computedAt: string
}

/**
 * ready: da decidere; expired: l'anteprima non c'è più (30 minuti, o l'app è stata riavviata), si rigenera;
 * applied, discarded: decisi dall'utente. reported: l'esito è già arrivato a Claude.
 */
export interface CopilotPlan {
  title: string
  /** Piano arrivato da fuori (una richiesta di skill-evaluator da Claude Code o Codex), non da questa conversazione. */
  from?: string
  request: CopilotPlanRequest
  plan: SyncPlan
  status: 'ready' | 'expired' | 'applied' | 'discarded'
  result?: SyncApplyResult
  error?: string
  reported?: boolean
  /** Applicato senza chiedere (piano a basso rischio, con l'impostazione accesa). */
  auto?: boolean
  /** Con l'applicazione automatica accesa: perché questo piano aspetta comunque l'utente. */
  notAuto?: string
  /** Le operazioni scelte quando è stato applicato. */
  appliedIds?: string[]
  /** Annullato dall'utente: il ripristino del backup del piano (o l'errore). reported: l'esito è arrivato al motore. */
  undo?: { at: string; result?: SyncApplyResult; error?: string; reported?: boolean }
}

/** Contesto occupato: tokens su max (oltre cui Claude Code compatta da solo). */
export interface CopilotContext {
  tokens: number
  max: number
  percent: number
}

/** Installazione o accesso partiti dal pulsante: running finché lavora; url è il link di accesso se il browser non si apre. */
export interface CopilotSetup {
  running: boolean
  step: 'install' | 'login'
  url: string | null
  error: string | null
}

export interface CopilotState {
  /** idle: aspetta un messaggio; running: il motore lavora; checking: cerca il motore; unavailable: manca il motore o l'accesso. */
  status: 'checking' | 'idle' | 'running' | 'unavailable'
  /** Perché non è disponibile, o l'ultimo errore grave. */
  problem: string | null
  /** Con status unavailable: cosa fa il pulsante. install scarica Claude Code e poi apre l'accesso; login solo l'accesso. */
  fix: 'install' | 'login' | null
  setup: CopilotSetup | null
  /** Il motore della conversazione aperta (se è nuova, quello scelto per le nuove) e il suo eseguibile. */
  engine: CopilotEngine
  bin: { path: string; version: string | null } | null
  /** Scelta per le conversazioni nuove (Impostazioni). */
  options: CopilotOptions
  /** Modello e ragionamento della conversazione aperta: fissati al primo messaggio. */
  model: string | null
  effort: CopilotEffort | null
  sessionId: string | null
  context: CopilotContext | null
  items: CopilotItem[]
}

export interface CopilotArchived {
  id: string
  title: string
  started: string | null
  updated: string | null
  messages: number
  model: string | null
  engine: CopilotEngine
}

/** Eventi dal main: lo stato senza righe, una riga nuova o cambiata, o la conversazione intera (nuova, ripresa). */
export type CopilotEvent = { state: Omit<CopilotState, 'items'> } | { item: CopilotItem } | { reset: true; state: CopilotState }
