import type { AppId, TokenWeight } from '@shared/types'
import { tokensFor } from '@shared/budget'

// Il conto del contesto e l'uso delle skill stanno in @shared/budget (li usa anche il motore delle regole nel main).
export * from '@shared/budget'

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
  linked: 'collegato',
  duplicate: 'duplicato',
  divergent: 'divergente'
}

export const KIND_LABEL: Record<string, string> = {
  skill: 'Skill',
  mcp: 'MCP',
  instructions: 'Istruzioni',
  plugin: 'Plugin'
}

export function relTime(iso?: string): string {
  if (!iso) return '—'
  const d = (Date.parse(iso) - Date.now()) / 1000
  const abs = Math.abs(d)
  const rtf = new Intl.RelativeTimeFormat('it', { numeric: 'auto' })
  if (abs < 60) return rtf.format(Math.round(d), 'second')
  if (abs < 3600) return rtf.format(Math.round(d / 60), 'minute')
  if (abs < 86400) return rtf.format(Math.round(d / 3600), 'hour')
  return rtf.format(Math.round(d / 86400), 'day')
}
