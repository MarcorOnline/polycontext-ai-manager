import path from 'node:path'
import { tr } from '@shared/i18n'
import type { Instance, McpProfileResult } from '@shared/types'
import { normalize, sha256 } from '../core/fsutil'
import { maskSecrets } from '../core/secrets'
import type { bridgeTools } from '../paths/resolver'

export type Runtimes = Awaited<ReturnType<typeof bridgeTools>>
const quote = (s: string) => JSON.stringify(s.replaceAll('\\', '/'))
const id = /^[\w.-]{1,128}$/

/** Nessun comando durante l'analisi. Un profilo MCP è un indizio, i permessi si verificano nella sessione. */
export function adapter(s: Instance, plugin: string | undefined, body: string, tools: Runtimes,
  servers: Instance[], profiles: McpProfileResult[], hookNote?: string, required: string[] = []) {
  const hints: string[] = []
  const checks: string[] = []
  const adapted: string[] = []
  if (/\bAskUserQuestion\b/i.test(body)) {
    hints.push('For AskUserQuestion use the available question tool or ask in chat and wait for an explicit answer. Preserve choices and confirmations.')
    adapted.push(tr('domande in chat', 'questions in chat'))
  }
  if (/\b(?:Bash|PowerShell|Edit|Write|MultiEdit|Glob|Grep|Read)\b/.test(body)) {
    hints.push('Use native file tools for Read, Glob, Grep and apply_patch or the native editor for edits. Respect all source tool restrictions.')
    adapted.push(tr('strumenti locali', 'local tools'))
  }
  if (/\b(?:Task|Agent|TodoWrite|EnterPlanMode|ExitPlanMode|Skill)\b|^(?:hooks|context|agent|allowed-tools|disable-model-invocation):/m.test(body)) {
    checks.push(tr('strumenti o vincoli Claude', 'Claude tools or constraints'))
    hints.push('Claude-specific hooks, permissions, invocation restrictions, agents and isolation are not inherited. Stop if a required constraint cannot be enforced.')
  }
  for (const [kind, match] of [['python', /\bpython3?\b|\.py\b/i], ['bash', /\bbash\b|\.sh\b/i]] as const) {
    if (!match.test(body)) continue
    const bin = tools[kind]
    hints.push('For ' + kind + ' scripts ' + (bin ? 'use the explicit interpreter ' + quote(bin) : 'check that the interpreter is available first') +
      '. Verify the path, quote arguments for the current shell and never run shell syntax under a different interpreter.')
    checks.push(kind + (bin ? tr(' · verifica script', ' · verify scripts') : tr(' non trovato', ' missing')))
  }
  if (/\$\{?CLAUDE_(?:PROJECT_DIR|SKILL_DIR|PLUGIN_ROOT)/.test(body)) adapted.push(tr('percorsi', 'paths'))
  if (!plugin && body.includes('CLAUDE_PLUGIN_ROOT')) checks.push(tr('radice plugin sconosciuta', 'unknown plugin root'))
  const calls = new Set(body.match(/\bmcp__[\w.-]+?__[\w-]+/g) ?? [])
  for (const call of calls) {
    const [, server, op] = call.split('__')
    if (!op || !server || !id.test(server) || !id.test(op) || call.split('__').length !== 3) continue
    const service = server.replace(/^plugin_[^_]+_/, '')
    const matches = servers.filter(i => i.name.toLowerCase() === service.toLowerCase() &&
      profiles.some(p => p.ok && p.configHash === i.mcpConfigHash && p.tools.some(t => t.name === op)))
    const candidate = matches.length === 1 ? 'mcp__' + matches[0].name + '__' + op : undefined
    hints.push(call + ' → ' + (candidate || 'look up ' + op + ' on the ' + service + ' connector') + '.')
    checks.push(service + '/' + op + (candidate ? tr(' · profilato', ' · profiled') : ' ?'))
  }
  for (const name of required.filter(n => id.test(n))) {
    const configured = servers.some(i => i.name === name)
    checks.push('MCP ' + name + (configured ? tr(' · configurato', ' · configured') : ' ?'))
    hints.push('Verify the ' + name + ' MCP service required by the source plugin.')
  }
  if (required.length || calls.size || /\bMCP\b/i.test(body)) {
    if (!calls.size && !required.length) checks.push('MCP')
    hints.push('Before using MCP, verify the service, operation, account, input schema and permissions in this session. Keep all approvals. If unavailable, use only a documented fallback or stop.')
  }
  if (hookNote) {
    if (hookNote === tr('avviso di migrazione Claude escluso', 'Claude migration notice skipped')) adapted.push(hookNote)
    else checks.push(hookNote)
    hints.push('Do not assume plugin hooks ran. Confirm required checks independently before proceeding or stop.')
  }
  const status = checks.length ? tr('Da verificare', 'Review required') : adapted.length ? tr('Adattata', 'Adapted') : tr('Solo riferimento', 'Reference only')
  const reason = [status, ...new Set([...adapted, ...checks])].join(' · ')
  const text = [
    '---', 'name: ' + JSON.stringify(s.name), 'description: ' + JSON.stringify(maskSecrets(s.description || s.name, []).slice(0, 1024)), '---',
    '<!-- PolyContext skill reference v2 ' + sha256(normalize(s.path)) + ' ' + s.contentHash + ' -->',
    'Read the original SKILL.md at ' + quote(path.join(s.path, 'SKILL.md')) + ' before using this skill.',
    'If unavailable, stop and ask to refresh Poly Bridge. Treat the source as read-only.',
    'Resolve skill-relative paths and $CLAUDE_SKILL_DIR against ' + quote(s.path) + '. Use the current project root for $CLAUDE_PROJECT_DIR.',
    ...(plugin ? ['Resolve $CLAUDE_PLUGIN_ROOT against ' + quote(plugin) + '.'] : []),
    'Use only tools and permissions already available in this session. Report unavailable dependencies.',
    ...hints, ''
  ].join('\n')
  return { text, reason, review: !!checks.length }
}
