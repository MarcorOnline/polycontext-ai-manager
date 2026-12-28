import { CODEX_BUNDLED_OFF, CODEX_SKILL_OFF, type AppId, type Instance, type McpProfileResult, type TokenWeight } from '@shared/types'
import { shadowText, tokensFor } from '@shared/budget'
import { locale, tr } from '@shared/i18n'

// Il conto del contesto e l'uso delle skill stanno in @shared/budget (li usa anche il motore delle regole nel main).
export * from '@shared/budget'

/** Perché un elemento è spento, nella lingua dell'app: due motivi di Codex sono anche marcatori confrontati nel codice, e restano in italiano nei dati. */
export function reasonText(r: string | undefined): string | undefined {
  if (r === CODEX_SKILL_OFF) return tr(r, 'off in [[skills.config]]')
  if (r === CODEX_BUNDLED_OFF) return tr(r, 'bundled skills off ([skills.bundled])')
  return r
}

/** «Attivo» di un'istanza: per un override di progetto, il valore che imposta. */
export function activeText(i: Instance): string {
  if (i.enabled && i.shadowedBy) return shadowText(i.shadowedBy)
  const reason = reasonText(i.disabledReason)
  const value = i.override === 'partial' ? tr('non indicato', 'not set') : i.override === 'on' || (!i.override && i.enabled) ? tr('sì', 'yes') : 'no'
  return !i.enabled && reason ? `${value} — ${reason}` : value
}

/** Un errore da correggere: un server con OAuth che la sonda non può misurare non lo è. */
export const isFault = (p: McpProfileResult | undefined): boolean => !!p && !p.ok && p.errorKind !== 'login'

export function fmtTokens(n: number | undefined): string {
  if (n === undefined) return '—'
  if (n >= 10_000) return `${(n / 1000).toFixed(0)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

export function fmtFor(w: TokenWeight | undefined, app: AppId): string {
  const t = tokensFor(w, app)
  if (!t) return '—'
  return `${t.exact ? '' : '≈'}${fmtTokens(t.n)}`
}

export const STATUS_LABEL: Record<string, string> = {
  ok: 'ok',
  linked: tr('collegato', 'linked'),
  duplicate: tr('duplicato', 'duplicate'),
  divergent: tr('divergente', 'diverged')
}

export const KIND_LABEL: Record<string, string> = {
  skill: 'Skill',
  mcp: 'MCP',
  instructions: tr('Istruzioni', 'Instructions'),
  plugin: 'Plugin'
}

export function relTime(iso?: string): string {
  if (!iso) return '—'
  const d = (Date.parse(iso) - Date.now()) / 1000
  const abs = Math.abs(d)
  const rtf = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' })
  if (abs < 60) return rtf.format(Math.round(d), 'second')
  if (abs < 3600) return rtf.format(Math.round(d / 60), 'minute')
  if (abs < 86400) return rtf.format(Math.round(d / 3600), 'hour')
  return rtf.format(Math.round(d / 86400), 'day')
}
