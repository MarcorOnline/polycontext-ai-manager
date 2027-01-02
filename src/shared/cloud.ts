// «I tuoi PC»: tipi condivisi dell'archivio su GitHub. Progetto e regole in docs/CLOUD.md.
import type { ItemDefault, Settings } from './types'

/** Formato di polycontext.json su GitHub: uno più nuovo ferma la sincronizzazione. */
export const CLOUD_FORMAT = 1
export const CLOUD_REPO_NAME = 'polycontext-library'
/** owner/nome di un repo GitHub. */
export const CLOUD_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/

/** Impostazioni uguali su tutti i PC. Mai percorsi, permessi o ciò che decide cosa si applica da solo. */
export const SHARED_SETTINGS = ['native', 'keep', 'excludeDirs', 'language', 'mascot', 'maxDepth', 'scanIntervalMin'] as const satisfies readonly (keyof Settings)[]
export type SharedSetting = (typeof SHARED_SETTINGS)[number]

export type CloudKind = 'skill' | 'mcp' | 'instructions' | 'rules' | 'scope' | 'ignored' | 'setting' | 'plugin'

/**
 * Chiave di un elemento: skill:<nome>, mcp:<nome>, instructions:<nome>, rules, scope:<id progetto>|<elemento>,
 * ignored:<id portabile>, setting:<nome>, plugin:<nome>@<marketplace>.
 */
export type CloudKey = string
export const cloudKind = (key: CloudKey): CloudKind => (key === 'rules' ? 'rules' : (key.slice(0, key.indexOf(':')) as CloudKind))

export interface CloudSettings {
  /** owner/nome del repo collegato; null: funzione spenta. */
  repo: string | null
  /** Applica da solo ciò che autoApplies ammette. */
  auto: boolean
  /** Nome di questo PC nell'elenco; vuoto: quello del sistema. */
  pcName: string
  /** Elementi che restano su questo PC. */
  excluded: CloudKey[]
  /** Elementi con percorsi del PC o falsi positivi del controllo segreti, che l'utente manda lo stesso (chiave → impronta accettata). */
  allowed: Record<CloudKey, string>
}

/** push: da mandare. pull: novità da GitHub. conflict: cambiato da entrambe le parti. */
export type CloudDirection = 'push' | 'pull' | 'conflict'
export type CloudChangeType = 'added' | 'changed' | 'removed'

export interface CloudChange {
  key: CloudKey
  kind: CloudKind
  /** Nome leggibile (della skill, del server, del progetto e dell'elemento…). */
  title: string
  direction: CloudDirection
  change: CloudChangeType
  detail?: string
  /** Versione su GitHub, assente se lì non c'è. */
  remoteHash?: string
  /** File cambiati dentro l'elemento, al più 20. */
  files?: string[]
  /** L'utente ha scelto «Non ora» (o ha annullato) per questa versione. */
  held?: boolean
  /** Si applica da solo con l'opzione accesa. */
  auto?: boolean
}

/** Un elemento che non si manda, con il motivo. */
export interface CloudSkipped {
  key: CloudKey
  title: string
  reason: 'excluded' | 'mirror' | 'paths' | 'secret' | 'size' | 'links' | 'unreadable'
  /** Dove, mai il valore: «SKILL.md, riga 12: token GitHub». */
  details: string[]
  /** Presente se l'utente può mandarlo lo stesso: impronta da passare a cloudAllow. */
  allow?: string
  /** C'è una versione su GitHub: si può togliere. */
  onGithub?: boolean
}

/** Un progetto con eccezioni che su questo PC non ha una cartella certa. */
export interface CloudRepoChoice {
  id: string
  /** Cartelle possibili, se più di una. */
  candidates: string[]
  keys: CloudKey[]
  /** «Non ora»: cloudHold(['repo:<id>'], true). Non conta fra le cose da decidere. */
  held?: boolean
}

/** Un progetto con eccezioni già abbinato a una cartella di questo PC. */
export interface CloudRepoMatch {
  id: string
  dir: string
  /** Scelta dall'utente: cloudMapRepo(id, null) la toglie. */
  chosen?: boolean
}

/** Un elemento uguale qui e su GitHub. */
export interface CloudSynced {
  key: CloudKey
  title: string
}

/** Un plugin di un altro PC che qui manca. */
export interface CloudPlugin {
  id: string
  apps: {
    app: 'claude' | 'codex'
    enabled: boolean
    /** Il marketplace, se vale anche qui: senza, il plugin non si può installare da PolyContext. */
    source?: string
    ref?: string
    /** Gli stessi comandi che esegue «Installa», da mostrare e copiare. Vuoto senza sorgente. */
    commands: string[]
  }[]
  /** «Non su questo PC»: cloudHold(['plugin:<id>'], true). */
  held?: boolean
}

/** «Installa»: i plugin scelti con i comandi che l'utente aveva davanti. Se intanto sono cambiati non si installa niente. */
export type CloudInstallRequest = { id: string; commands: string[] }[]

export interface CloudPc {
  id: string
  name: string
  platform: string
  lastPushAt: string
  /** È questo PC. */
  current?: boolean
}

export type CloudErrorCode = 'no-git' | 'offline' | 'auth' | 'missing' | 'public' | 'unverified' | 'format' | 'invalid' | 'busy' | 'git' | 'local'

export interface CloudState {
  /** off: non collegato. review: collegato, aspetta la prima conferma (non manda e non riceve nulla). */
  phase: 'off' | 'review' | 'ready'
  /** Un'operazione in corso. */
  busy?: 'connect' | 'fetch' | 'push'
  git: boolean
  /** gh installato e accesso fatto: Poly può creare il repo. */
  ghLogin?: string
  repo?: string
  url?: string
  pcName: string
  pcs: CloudPc[]
  checkedAt?: string
  pushedAt?: string
  error?: { code: CloudErrorCode; message: string }
  /** Dall'avvio non si è ancora confrontato con GitHub: l'elenco vuoto non vuol dire che è tutto in ordine. */
  stale?: boolean
  /** Elementi spariti tutti insieme da questo archivio: non si tolgono da GitHub senza chiedere. */
  gone?: CloudKey[]
  /** Il repo collegato è vuoto. */
  empty?: boolean
  changes: CloudChange[]
  skipped: CloudSkipped[]
  repos: CloudRepoChoice[]
  matched: CloudRepoMatch[]
  synced: CloudSynced[]
  plugins: CloudPlugin[]
  /** Variabili d'ambiente citate dai server MCP dell'archivio che su questo PC mancano: solo i nomi. */
  missingEnv: { name: string; servers: string[] }[]
}

export interface CloudConnectRequest {
  /** owner/nome, o il link del repo. */
  repo: string
  /** Crealo con gh se non esiste. */
  create?: boolean
  pcName?: string
}

// ---------------- Elementi (main) ----------------

export interface CloudItemMeta {
  targets?: string[]
  default?: ItemDefault
  sharedCodex?: boolean
  /** scope, setting, ignored, plugin: il valore intero. */
  value?: unknown
}

export interface CloudFile {
  /** Relativo all'elemento, con le barre in avanti. Per mcp, instructions e rules è un file solo. */
  path: string
  /** Id del blob git (sha1 di "blob <n>\0" + contenuto). */
  sha: string
  size: number
  exec?: boolean
}

export interface CloudItem {
  key: CloudKey
  /** Versione: metadati canonici e percorsi con id dei blob. Il permesso di esecuzione non conta. */
  hash: string
  meta: CloudItemMeta
  files: CloudFile[]
}

/** Un elemento in arrivo, pronto per planCloud: contenuti letti e progetto già risolto. */
export interface CloudIncoming {
  key: CloudKey
  title: string
  removed?: boolean
  meta: CloudItemMeta
  files: { path: string; content: Uint8Array; exec?: boolean }[]
  /** scope: la cartella su questo PC. */
  repo?: string
}
