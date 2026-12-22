import path from 'node:path'
import { tr } from '@shared/i18n'
import type { BridgeTarget, Instance, McpProfileResult } from '@shared/types'
import { normalize, sha256 } from '../core/fsutil'
import { maskSecrets } from '../core/secrets'
import type { bridgeTools } from '../paths/resolver'

export type Runtimes = Awaited<ReturnType<typeof bridgeTools>>
const quote = (s: string) => JSON.stringify(s.replaceAll('\\', '/'))
const id = /^[\w.-]{1,128}$/
const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '_')
/** Come il client nomina lo strumento: Claude antepone il plugin e tiene i trattini, Codex no. */
function mcpTool(app: 'claude' | 'codex', i: Instance, op: string) {
  if (app === 'codex') return 'mcp__' + (i.name + '__' + op).replace(/[^\w]/g, '_')
  const scope = i.source?.startsWith('plugin:') ? 'plugin_' + i.source.slice(7).split('@')[0] + '_' : ''
  return 'mcp__' + (scope + i.name + '__' + op).replace(/[^\w-]/g, '_')
}

/** Nessun comando durante l'analisi. Un profilo MCP è un indizio, i permessi si verificano nella sessione. */
export function adapter(app: BridgeTarget, from: 'claude' | 'codex', s: Instance, plugin: string | undefined, body: string, tools: Runtimes,
  servers: Instance[], profiles: McpProfileResult[], hookNote?: string, required: string[] = []) {
  const hints: string[] = []
  const checks: string[] = []
  const adapted: string[] = []
  const source = from === 'claude' ? 'Claude' : 'Codex'
  const agent = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode' }[app]
  hints.push('Adapt the ' + source + ' instructions to ' + agent + '. If another client loads this reference, use its native equivalents and verify availability first.')
  if (/\b(?:AskUserQuestion|request_user_input(?:_async)?|send_message_to_user_async)\b/i.test(body)) {
    const question = { claude: 'AskUserQuestion', codex: 'the available question tool', opencode: 'the question tool' }[app]
    hints.push('For interactive questions use ' + question + (app === 'opencode' ? '' : ' (question in OpenCode)') + ' or ask in chat and wait for an explicit answer. Preserve choices and confirmations.')
    adapted.push(tr('domande in chat', 'questions in chat'))
  }
  if (/\b(?:Bash|PowerShell|Edit|Write|MultiEdit|Glob|Grep|Read|apply_patch|exec_command|write_stdin|view_image|shell_command)\b/.test(body)) {
    const files = {
      claude: 'Use Read, Glob and Grep for lookups, Edit or Write for apply_patch changes and Bash for compatible commands.',
      codex: 'Use native file tools for Read, Glob, Grep and apply_patch or the native editor for edits.',
      opencode: 'Use read, glob and grep for lookups, edit or write for changes and bash for compatible commands.'
    }
    if (app !== 'opencode') hints.push('In OpenCode use read, glob, grep, edit and write where available.')
    hints.push(files[app] + ' Respect all source tool restrictions. Check the actual shell before executing commands.')
    adapted.push(tr('strumenti locali', 'local tools'))
  }
  if (/\b(?:Task|Agent|TodoWrite|EnterPlanMode|ExitPlanMode|Skill|spawn_agent|wait_agent|update_plan|multi_tool_use|sandbox_permissions|require_escalated|tool_search)\b|^(?:hooks|context|agent|allowed-tools|disable-model-invocation):/m.test(body)) {
    checks.push(tr('strumenti o vincoli ', 'tools or constraints · ') + source)
    hints.push(source + '-specific hooks, permissions, invocation restrictions, agents and isolation are not inherited. Stop if a required constraint cannot be enforced.')
  }
  if (/\b(?:pwsh|powershell)\b|\.ps1\b/i.test(body)) {
    hints.push('Use PowerShell for PowerShell scripts only after verifying interpreter availability and execution policy. Never bypass that policy.')
    checks.push(tr('verifica PowerShell', 'check PowerShell'))
  }
  for (const [kind, match] of [['python', /\bpython3?\b|\.py\b/i], ['bash', /\bbash\b|\.sh\b/i]] as const) {
    if (!match.test(body)) continue
    const bin = tools[kind]
    hints.push('For ' + kind + ' scripts ' + (bin ? 'use the explicit interpreter ' + quote(bin) : 'check that the interpreter is available first') +
      '. Verify the path, quote arguments for the current shell and never run shell syntax under a different interpreter.')
    checks.push(kind + (bin ? tr(' · verifica script', ' · verify scripts') : tr(' non trovato', ' missing')))
  }
  if (/\$\{?(?:CLAUDE_(?:PROJECT_DIR|SKILL_DIR|PLUGIN_ROOT)|PLUGIN_ROOT|CODEX_HOME)|%PLUGIN_ROOT%/.test(body)) adapted.push(tr('percorsi', 'paths'))
  if (!plugin && body.includes('PLUGIN_ROOT')) checks.push(tr('radice plugin sconosciuta', 'unknown plugin root'))
  if (body.includes('CODEX_HOME')) {
    checks.push('CODEX_HOME')
    hints.push('Do not substitute another agent home for CODEX_HOME. Confirm access to the original resources or stop.')
  }
  const calls = new Set(body.match(/\bmcp__[\w.-]+?__[\w-]+/g) ?? [])
  for (const call of calls) {
    const [, server, op] = call.split('__')
    if (!op || !server || !id.test(server) || !id.test(op) || call.split('__').length !== 3) continue
    const service = server.replace(/^plugin_[^_]+_/, '')
    const matches = servers.filter(i => plain(i.name) === plain(service) &&
      profiles.some(p => p.ok && p.configHash === i.mcpConfigHash && p.tools.some(t => t.name === op)))
    const candidate = app !== 'opencode' && matches.length === 1 ? mcpTool(app, matches[0], op) : undefined
    hints.push(call + ' → ' + (candidate || 'look up ' + op + ' on the ' + service + ' connector') + '.')
    checks.push(service + '/' + op + (matches.length === 1 ? tr(' · profilato', ' · profiled') : ' ?'))
  }
  for (const name of required.filter(n => id.test(n))) {
    const configured = servers.some(i => i.name === name)
    checks.push('MCP ' + name + (configured ? tr(' · configurato', ' · configured') : ' ?'))
    hints.push('Verify the ' + name + ' MCP service required by the source.')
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
    'Resolve skill-relative paths against ' + quote(s.path) + '.',
    ...(from === 'claude' ? ['Use that directory for $CLAUDE_SKILL_DIR and the current project root for $CLAUDE_PROJECT_DIR.'] : []),
    ...(plugin ? ['Resolve ' + (from === 'claude' ? '$CLAUDE_PLUGIN_ROOT' : '$PLUGIN_ROOT, ${PLUGIN_ROOT} and %PLUGIN_ROOT%') + ' against ' + quote(plugin) + '.'] : []),
    'Use only tools and permissions already available in this session. Report unavailable dependencies.',
    ...hints, ''
  ].join('\n')
  return { text, reason, review: !!checks.length }
}
