// I server MCP come li conosce Claude Code: nome, cartella e stato riferito da `claude mcp`.
import { tr } from './i18n'
import type { AppId, Instance, Inventory } from './types'

/** missing: Claude non lo trova in quella cartella; unchecked: cartella non ancora fidata; unknown: dicitura non riconosciuta. */
export type ClaudeMcpState = 'connected' | 'needs-auth' | 'pending' | 'rejected' | 'disabled' | 'failed' | 'unchecked' | 'missing' | 'unknown'

export function claudeMcpText(s: ClaudeMcpState): string {
  switch (s) {
    case 'connected':
      return tr('collegato', 'connected')
    case 'needs-auth':
      return tr('richiede l’accesso', 'needs sign-in')
    case 'pending':
      return tr('da approvare', 'pending approval')
    case 'rejected':
      return tr('rifiutato nel progetto', 'rejected in the project')
    case 'disabled':
      return tr('spento nel progetto', 'disabled in the project')
    case 'failed':
      return tr('non si collega', 'fails to connect')
    case 'unchecked':
      return tr('non verificato: apri Claude Code nella cartella e conferma che ti fidi', 'not checked: open Claude Code in the folder and confirm you trust it')
    case 'missing':
      return tr('non trovato da Claude Code in questa cartella', 'not found by Claude Code in this folder')
    case 'unknown':
      return tr('stato non riconosciuto', 'unrecognized status')
  }
}

export interface ClaudeMcpStatus {
  /** Istanza dell'inventario. */
  id: string
  state: ClaudeMcpState
  checkedAt: string
}

/** Stati chiesti a Claude da quando l'app è aperta: non si salvano, perché invecchiano in fretta. */
export interface ClaudeMcpReport {
  servers: ClaudeMcpStatus[]
  /** Connettori di claude.ai, per nome. Assente finché non si verifica l'elenco completo. */
  connectors?: { name: string; state: ClaudeMcpState }[]
  /** Istanza con l'accesso in corso nel browser. */
  login?: string
}

/**
 * Connettore dell'account claude.ai, dai file di Claude Code: nessuna definizione locale, quindi niente peso né interruttori.
 * seen: Claude si è collegato almeno una volta (non dice se lo è adesso); needs-auth: chiede l'accesso; off: spento nelle impostazioni.
 */
export interface ClaudeConnector {
  name: string
  apps: AppId[]
  state: 'seen' | 'needs-auth' | 'off'
}

export interface ClaudeMcpTarget {
  /** Nome in `claude mcp`: quello della configurazione, o plugin:<plugin>:<nome>. */
  name: string
  project?: string
  /** Definito nel .mcp.json del progetto: Claude lo usa solo dopo l'approvazione. */
  needsApproval: boolean
  remote: boolean
}

/** Come Claude Code (~/.claude) conosce un server dell'inventario; undefined se non è suo (Codex, Orca, chat di Claude Desktop…). */
export function claudeMcpTarget(inv: Pick<Inventory, 'locations'>, i: Instance): ClaudeMcpTarget | undefined {
  const loc = inv.locations.find((l) => l.id === i.locationId)
  if (i.kind !== 'mcp' || i.override || !i.mcp || !loc?.consumers.includes('claude') || /^user:claude-(desktop|ext):/.test(loc.id)) return undefined
  const plugin = i.source?.startsWith('plugin:') ? i.source.slice(7).split('@')[0] : undefined
  const name = plugin ? `plugin:${plugin}:${i.name}` : i.name
  // Un nome che comincia con un trattino diventerebbe un'opzione del comando.
  if (name.startsWith('-')) return undefined
  return { name, project: loc.project, needsApproval: /[\\/]\.mcp\.json$/.test(loc.path), remote: i.mcp.transport !== 'stdio' }
}
