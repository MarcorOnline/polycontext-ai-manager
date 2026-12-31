import path from 'node:path'
import { promises as fs } from 'node:fs'
import type { BridgeTarget } from '@shared/types'
import { tr } from '@shared/i18n'
import { normalize, readJson, readText, sha256 } from '../core/fsutil'
import { isTracked } from '../core/gitIndex'
import { parse as parseToml } from 'smol-toml'
import type { Runtimes } from './bridge'
import { applyDocOps } from './docEdit'
import { checkRepoTarget } from './configFiles'
import { inspect, samePath } from './fsops'
import { guardLauncher, preMatcher, RUN_SCRIPT } from './guardHooks'
import { notice, sessionLauncher, sessionSources } from './sessionStart'
import { setExcluded } from './repo'
import type { BackupSession } from './store'

interface Handler { type?: string; command?: string; commandWindows?: string; timeout?: number; onFailure?: string }
interface Group { matcher?: string; hooks?: Handler[] }
/** Stato degli hook in config.toml di Codex: chiave <plugin>:<file>:<evento>:<gruppo>:<indice>. */
export type HookStates = Record<string, { enabled?: boolean } | undefined>
interface HookFile { hooks?: Record<string, Group[]> }
interface HookAdapter { event: string; matcher?: string; allowed?: string[]; script: string; timeout: number; launcher: string; key: string }
export interface HookChange {
  target: string
  previous?: string
  next?: string
  adapters: HookAdapter[]
}
const files = {
  codex: '.codex/hooks.json',
  claude: '.claude/settings.local.json',
  opencode: '.opencode/plugins/poly-bridge.js'
}
export function hookRepo(target: string) {
  for (const [app, file] of Object.entries(files)) {
    const repo = path.resolve(target, ...file.split('/').map(() => '..'))
    if (samePath(path.join(repo, file), target)) return { repo, app: app as BridgeTarget, file }
  }
  throw changed()
}
const cache = (data: string, target: string) => path.join(data, 'bridge', sha256(normalize(target)))
const quote = (p: string) => '"' + p + '"'
/**
 * Su Windows Codex passa il comando alla shell della sessione, PowerShell o cmd, e Claude a Git Bash o PowerShell.
 * Un percorso tra virgolette all'inizio in PowerShell è un errore di sintassi e l'hook non parte.
 */
export function hookCommand(app: BridgeTarget, python: string, file: string, bash = true, win = process.platform === 'win32') {
  const args = ' -I -B ' + quote(file)
  if (!win) return quote(python) + args
  const plain = python.replaceAll('\\', '/')
  if (/^[\w:/.-]+$/.test(plain)) return plain + args
  if (app === 'codex') return 'cmd.exe /d /c call ' + quote(python) + args
  return bash ? quote(python) + args : undefined
}
const safeArg = (p: string) => !/["$!%&|<>^\x60\r\n]/.test(p)
const migration = (s: string) => s.startsWith('p="${CLAUDE_PLUGIN_ROOT}"; case ') && s.includes('/plugins/cache/') && s.endsWith('esac; exit 0')

/** Trasmette solo i percorsi risultanti, mai il contenuto della modifica. */
function launcher(repo: string, plugin: string, script: string, args: string[], digest: string, from: 'claude' | 'codex', timeout: number, taskkill?: string) {
  return [
    'import hashlib, json, os, subprocess, sys, time',
    'from pathlib import Path',
    'repo, plugin, script, args, digest, source, timeout, taskkill = ' + JSON.stringify([repo, plugin, script, args, digest, from, timeout, taskkill ?? '']),
    RUN_SCRIPT + String.raw`
deadline = time.monotonic() + max(0.5, timeout - 1)
src = Path(script)
if src.resolve() != src or hashlib.sha256(src.read_bytes()).hexdigest() != digest:
    sys.exit("Poly Bridge: script changed. Review hooks again.")
event = json.load(sys.stdin.buffer)
name = event.get("tool_name")
if event.get("hook_event_name") != "PostToolUse" or name not in ("apply_patch", "Edit", "Write", "MultiEdit"):
    sys.exit(0)
if name != "apply_patch" and isinstance(event.get("tool_response"), str):
    sys.exit(0)
base = Path(event["cwd"]).resolve()
root = Path(repo)
if not base.is_relative_to(root):
    sys.exit("Poly Bridge: unexpected working directory")
files = {}
last = None
if name != "apply_patch":
    files[event["tool_input"]["file_path"]] = "Write" if name == "Write" else "Edit"
patch = event["tool_input"]["command"] if name == "apply_patch" else ""
for line in patch.replace("\r\n", "\n").split("\n"):
    if line.startswith(("*** Add File: ", "*** Update File: ")):
        last = line.split(": ", 1)[1]
        files[last] = "Write" if line.startswith("*** Add") else "Edit"
    elif line.startswith("*** Move to: ") and last:
        files.pop(last, None)
        files[line.split(": ", 1)[1]] = "Edit"
        last = None
    elif line.startswith("*** Delete File: "):
        files.pop(line.split(": ", 1)[1], None)
        last = None
status = 0
if source == "claude":
    os.environ.update(CLAUDE_PLUGIN_ROOT=plugin, CLAUDE_PROJECT_DIR=repo)
else:
    os.environ.update(PLUGIN_ROOT=plugin, CLAUDE_PLUGIN_ROOT=plugin)
for name, tool in files.items():
    f = (base / name).resolve()
    if not f.is_relative_to(root) or not f.is_file():
        continue
    if len((str(f) + ".").splitlines()) != 1:
        sys.exit("Poly Bridge: unsupported path")
    data = {"file_path": str(f)}
    if source == "codex":
        op = "Add" if tool == "Write" else "Update"
        data = {"command": f"*** Begin Patch\n*** {op} File: {f}\n*** End Patch"}
        tool = "apply_patch"
    payload = dict(cwd=str(base), hook_event_name="PostToolUse", tool_name=tool, tool_input=data)
    try:
        # The client applies the timeout to the whole edit, not to each file.
        if deadline <= time.monotonic():
            raise subprocess.TimeoutExpired(args, timeout)
        code, stdout = run_script(args, payload, base, deadline - time.monotonic(), taskkill, None)
    except subprocess.TimeoutExpired:
        print("Poly Bridge: validator timed out.", file=sys.stderr)
        sys.exit(2)
    # Both clients ignore plain text. JSON can carry decisions we do not translate.
    if stdout.strip().startswith((b"{", b"[")):
        print("Poly Bridge: unsupported validator output, review manually.", file=sys.stderr)
        status = 2
    if code:
        # Codex ignores exit code 2 when stderr is empty.
        print("Poly Bridge: validator reported a problem.", file=sys.stderr, flush=True)
        status = 2
sys.exit(status)
`
  ].join('\n')
}

export async function nativeHookWarning(plugin: string) {
  const manifest = await readJson<{ hooks?: unknown }>(path.join(plugin, '.codex-plugin', 'plugin.json'))
  if (manifest?.hooks && (!Array.isArray(manifest.hooks) || manifest.hooks.length)) return false
  const file = await readJson<HookFile>(path.join(plugin, 'hooks', 'hooks.json'))
  const groups = file?.hooks?.SessionStart
  return Array.isArray(groups) && groups.some(g => Array.isArray(g?.hooks) && g.hooks.some(h =>
    typeof h?.command === 'string' && migration(h.command)))
}

/** Mai estendere a tutti i file un filtro o un evento sconosciuto. */
export async function inspectHooks(repo: string, plugin: string, tools: Runtimes, adapters: HookAdapter[], from: 'claude' | 'codex', source: string, states: HookStates = {}) {
  const id = source.split('@')[0]
  const codex = from === 'codex'
  const manifest = path.join(plugin, '.' + from + '-plugin', 'plugin.json')
  const manual = tr('hook da adattare a mano', 'custom hooks need review')
  try {
    await checkRepoTarget(plugin, manifest)
    const metadata = await readJson<{ hooks?: HookFile | string }>(manifest)
    if (!metadata && (await inspect(manifest)).kind !== 'missing') return manual
    const custom = metadata?.hooks
    // Il formato nuovo dichiara gli hook nel plugin.json della radice.
    if (codex && (await readJson<{ extensions?: unknown }>(path.join(plugin, 'plugin.json')))?.extensions) return manual
    let obj: HookFile | undefined
    if (codex && custom && typeof custom === 'object' && !Array.isArray(custom)) obj = custom
    else {
      const rel = codex && custom ? custom : 'hooks/hooks.json'
      if (typeof rel !== 'string' || !/^(?:\.\/)?(?:hooks\/)?[\w-]+\.json$/.test(rel)) return manual
      const file = path.join(plugin, rel)
      await checkRepoTarget(plugin, file)
      if ((await inspect(file)).kind === 'missing') return custom ? manual : undefined
      obj = await readJson<HookFile>(file)
    }
    if (!obj?.hooks || typeof obj.hooks !== 'object' || Array.isArray(obj.hooks)) return manual
    let skipped = !codex && !!custom
    let count = 0
    const found: HookAdapter[] = []
    for (const [event, groups] of Object.entries(obj.hooks)) {
      if (!Array.isArray(groups)) return manual
      for (const [group, g] of groups.entries()) {
        if (!Array.isArray(g?.hooks)) return manual
        for (const [handler, h] of g.hooks.entries()) {
          const cmd = codex && process.platform === 'win32' && h?.commandWindows !== undefined ? h.commandWindows : h?.command
          if (typeof cmd !== 'string') return manual
          // Default dei client: 600 s, tranne UserPromptSubmit in Claude.
          const timeout = h.timeout ?? (!codex && event === 'UserPromptSubmit' ? 30 : 600)
          const session = event === 'SessionStart'
          const pre = event === 'PreToolUse'
          const prompt = event === 'UserPromptSubmit'
          const mcp = pre ? preMatcher(g.matcher, codex, id) : undefined
          const filter = mcp?.filter
          const key = ':' + event.replace(/(?!^)[A-Z]/g, c => '_' + c).toLowerCase() + ':' + group + ':' + handler
          if (codex && Object.entries(states).some(([k, s]) => k.startsWith(source + ':') && k.endsWith(key) && s?.enabled === false)) continue
          const matcher = codex ? /^(?:\^apply_patch\$|apply_patch)$/ : /^(Edit\|Write|Write\|Edit)(\|MultiEdit)?$/
          const allowed = session ? sessionSources(g.matcher) : undefined
          const supported = session ? !!allowed : pre ? !!filter : prompt ? g.matcher === undefined || g.matcher === ''
            : event === 'PostToolUse' && typeof g.matcher === 'string' && matcher.test(g.matcher)
          if (!supported ||
            Object.keys(g).some(k => !['matcher', 'hooks'].includes(k)) || h.type !== 'command' ||
            Object.keys(h).some(k => !(codex && k === 'commandWindows') && !((pre || prompt) && k === 'onFailure') && !['type', 'command', 'timeout', 'statusMessage'].includes(k)) ||
            !Number.isInteger(timeout) || timeout < 1 || timeout > 600 || !tools.python) { skipped = true; continue }

          if (allowed && !codex && migration(cmd)) {
            const matches = notice(cmd, plugin)
            if (matches === false) { count++; continue }
            if (!matches) { skipped = true; continue }
            const script = path.join(plugin, 'hooks', 'hooks.json')
            const digest = sha256(await fs.readFile(script, 'utf8'))
            found.push({ event, script, timeout, allowed, key: JSON.stringify([id, sha256(cmd)]),
              launcher: sessionLauncher(repo, plugin, script, [], digest, from, timeout, allowed, [group, handler]) })
            continue
          }
          const m = /^(python3?(?: -I)?|bash) "(\$\{CLAUDE_PLUGIN_ROOT\}|\$\{PLUGIN_ROOT\}|\$PLUGIN_ROOT|%PLUGIN_ROOT%)\/((?:scripts|hooks)\/[\w./-]+\.(?:py|sh))"( hook)?$/.exec(cmd)
          if (!m || (!codex && !m[2].includes('CLAUDE_')) ||
            m[3].split('/').includes('..') || (m[1] === 'bash' && !tools.bash)) { skipped = true; continue }
          const script = path.join(plugin, m[3])
          await checkRepoTarget(plugin, script)
          const raw = await fs.readFile(script)
          const body = raw.toString('utf8')
          const readsPaths = codex ? body.includes('command') && /\*\*\* (?:Update|Add) File:/.test(body) : body.includes('file_path')
          // Campi, variabili e risposte che il launcher non trasmette: meglio nessuna conversione che un controllo più debole.
          const unsupported = /\b(?:transcript_path|permission_mode|(?:CLAUDE_|CODEX_)?PLUGIN_DATA|CLAUDE_ENV_FILE|turn_id|tool_use_id|agent_type|agent_id|session_title|mcp_server|review_only|tool_target_is_remote|workspace_roots|workspace_cwd)\b|["'.](?:model|effort)\b/.test(body) ||
            (pre || prompt ? /\b(?:attachments|updatedInput|updatedPermissions)\b/.test(body)
            : session ? /\b(?:initialUserMessage|sessionTitle|watchPaths|reloadSkills|permissionDecision|stopReason)\b|["']continue["']/.test(body)
            : !readsPaths || /\b(?:old_string|new_string|edits|tool_response)\b/.test(body) ||
              (codex ? /["']\+|Delete File|Move to/.test(body) : /["'.]content\b/.test(body)))
          if (!raw.equals(Buffer.from(body)) || unsupported) { skipped = true; continue }
          const args = m[1] === 'bash' ? [tools.bash!, '--noprofile', '--norc'] : [tools.python, ...(m[1].endsWith('-I') ? ['-I'] : []), '-B']
          args.push(script)
          if (m[4]) args.push('hook')
          const digest = sha256(body)
          found.push({ event, matcher: filter, script, timeout, key: JSON.stringify([event, id, m[3], digest, m[4], filter]), allowed, launcher: pre || prompt
            ? guardLauncher(repo, plugin, script, args, digest, from, timeout, event, filter, tools.taskkill, mcp?.rename)
            : allowed ? sessionLauncher(repo, plugin, script, args, digest, from, timeout, allowed, undefined, tools.taskkill)
            : launcher(repo, plugin, script, args, digest, from, timeout, tools.taskkill) })
        }
      }
    }
    adapters.push(...found)
    return [found.some(v => v.allowed) && tr('SessionStart opzionale', 'optional SessionStart'),
      found.some(v => v.event === 'PreToolUse') && tr('PreToolUse opzionale', 'optional PreToolUse'),
      found.some(v => v.event === 'UserPromptSubmit') && tr('UserPromptSubmit opzionale', 'optional UserPromptSubmit'),
      found.some(v => v.event === 'PostToolUse') && tr('validatore opzionale', 'optional validator'), skipped && manual,
      count && tr('avviso di migrazione Claude escluso', 'Claude migration notice skipped')].filter(Boolean).join(' · ') || undefined
  } catch { return manual }
}

// OpenCode 2 carica direttamente i moduli JS nella cartella plugins del progetto.
interface Run { file: string; timeout: number; allowed?: string[] }
function openCodePlugin(python: string, runs: Run[], starts: Run[], pre: Run[], prompts: Run[]) {
  return [
    "import { execFile } from 'node:child_process'",
    'const python = ' + JSON.stringify(python),
    'const validators = ' + JSON.stringify(runs, null, 2),
    ...(pre.length || prompts.length ? [
      'const pre = ' + JSON.stringify(pre, null, 2),
      'const prompts = ' + JSON.stringify(prompts, null, 2)
    ] : []),
    ...(starts.length ? ['const starts = ' + JSON.stringify(starts, null, 2)] : []),
    String.raw`
export default {
  id: 'poly-bridge',
  async setup(ctx) {
    function run(file, timeout, payload) {
      return new Promise(resolve => {
        const child = execFile(python, ['-I', '-B', file], { cwd: ctx.location.directory, windowsHide: true, timeout: timeout * 1000 },
          (error, stdout) => resolve(error ? null : stdout))
        child.stdin?.on('error', () => {})
        child.stdin?.end(payload)
      })
    }
${pre.length || prompts.length ? String.raw`    const pending = new Map()
    async function check(handlers, event) {
      const context = []
      const cwd = ctx.location.directory
      const payload = JSON.stringify({ cwd, ...event })
      const failed = 'Poly Bridge: ' + event.hook_event_name + ' blocked. Review hooks.'
      for (const { file, timeout } of handlers) {
        const text = await run(file, timeout, payload)
        if (text === null) throw new Error(failed)
        if (!text) continue
        const result = JSON.parse(text)
        const detail = result.hookSpecificOutput
        if (result.decision || detail?.permissionDecision) throw new Error(failed)
        if (result.systemMessage) console.warn('Poly Bridge: systemMessage is not supported in OpenCode.')
        if (detail?.additionalContext) context.push(detail.additionalContext)
      }
      return context
    }
    function remember(id, context) {
      if (!context.length) return
      if (pending.size >= 256) pending.delete(pending.keys().next().value)
      pending.set(id, context)
    }
    if (prompts.length) await ctx.session.hook('prompt', async event => {
      const context = await check(prompts, {
        hook_event_name: 'UserPromptSubmit', session_id: event.sessionID, prompt: event.prompt.text
      })
      if (context.length) {
        event.metadata = { ...event.metadata, polyBridge: event.messageID }
        remember(event.sessionID + '/' + event.messageID, context)
      }
    })
    if (pre.length) await ctx.tool.hook('execute.before', async event => {
      if (event.tool !== 'shell') return
      const context = await check(pre, {
        hook_event_name: 'PreToolUse', session_id: event.sessionID,
        tool_name: 'Bash', tool_input: { command: event.input.command }
      })
      if (context.length) remember(event.sessionID, [...(pending.get(event.sessionID) || []), ...context].slice(-32))
    })
    await ctx.session.hook('context', ({ sessionID, messages, system }) => {
      const last = messages.findLast(m => m.role === 'user')
      const prompt = pending.get(sessionID + '/' + last?.metadata?.polyBridge) || []
      const tools = pending.get(sessionID) || []
      pending.delete(sessionID)
      for (const text of [...prompt, ...tools]) system.push({ type: 'text', text })
    })
` : ''}${runs.length ? String.raw`    await ctx.tool.hook('execute.after', async event => {
      if (event.status !== 'completed') return
      const { tool, input } = event
      if (!['patch', 'edit', 'write'].includes(tool)) return
      const cwd = ctx.location.directory
      const patch = tool === 'patch'
      const payload = JSON.stringify({
        cwd, hook_event_name: 'PostToolUse',
        tool_name: patch ? 'apply_patch' : tool === 'write' ? 'Write' : 'Edit',
        tool_input: patch ? { command: input.patchText } : { file_path: input.path }
      })
      let failed = false
      for (const { file, timeout } of validators) {
        if (await run(file, timeout, payload) === null) failed = true
      }
      if (failed) {
        const text = 'Poly Bridge: file validation failed or timed out. Check the edited files manually.'
        const content = event.result.content
        event.result = { ...event.result, content: Array.isArray(content)
          ? [...content, { type: 'text', text }] : (content || '') + '\n' + text }
      }
    })
` : ''}${starts.length ? String.raw`    const sessions = new Map()
    const cwd = ctx.location.directory
    const controller = new AbortController()
    const types = ['session.created', 'session.deleted']
    const failure = 'Poly Bridge: SessionStart failed or produced unsupported output. Review manually.'
    async function listen() {
      for await (const { type, data } of ctx.event.subscribe({ types, signal: controller.signal })) {
        if (type === 'session.deleted') sessions.delete(data.sessionID)
        else if (data.location.directory === cwd && !data.parentID && !sessions.has(data.sessionID))
          sessions.set(data.sessionID, null)
      }
    }
    listen().catch(() => { if (!controller.signal.aborted) console.warn(failure) })
    async function start(sessionID) {
      const session = await ctx.session.get({ sessionID })
      if (session.parentID || session.location.directory !== cwd) return []
      const source = session.fork ? 'fork' : 'startup'
      const payload = JSON.stringify({ cwd, hook_event_name: 'SessionStart', source, session_id: sessionID })
      const context = []
      for (const { file, timeout, allowed } of starts) {
        if (!allowed.includes(source)) continue
        const text = await run(file, timeout, payload)
        if (text === null) { console.warn(failure); continue }
        if (!text) continue
        const result = JSON.parse(text)
        if (result.systemMessage) console.warn('Poly Bridge: systemMessage is not supported in OpenCode.')
        if (result.hookSpecificOutput?.additionalContext) context.push(result.hookSpecificOutput.additionalContext)
      }
      return context
    }
    await ctx.session.hook('context', async ({ sessionID, messages, system }) => {
      // The session can be created before this plugin loads. With no reply yet, it is a new session.
      if (!sessions.has(sessionID)) {
        if (!messages?.length || messages.some(m => m.role === 'assistant')) return
        sessions.set(sessionID, null)
      }
      if (!sessions.get(sessionID)) sessions.set(sessionID, start(sessionID).catch(() => { console.warn(failure); return [] }))
      for (const text of await sessions.get(sessionID)) system.push({ type: 'text', text })
    })
    return () => controller.abort()
` : ''}  }
}
`
  ].join('\n')
}

async function current(data: string, target: string) {
  const { repo, app } = hookRepo(target)
  await checkRepoTarget(repo, target)
  await checkRepoTarget(repo, path.join(repo, '.git', 'info', 'exclude'))
  if ((await inspect(path.join(repo, '.git'))).kind !== 'dir' || await isTracked(target)) throw changed()
  if ((await inspect(target)).kind === 'missing') return {}
  const raw = await fs.readFile(target, 'utf8')
  let text = raw
  if (app === 'claude') {
    // Solo la chiave gestita entra nel diff, nella cache e nel backup.
    const settings = JSON.parse(raw)
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw changed()
    if (!Object.hasOwn(settings, 'hooks')) return { raw }
    text = JSON.stringify({ hooks: settings.hooks }, null, 2) + '\n'
  }
  const file = path.join(cache(data, target), sha256(text) + '.json')
  await checkRepoTarget(data, file)
  if (await readText(file) !== text) throw changed()
  return { raw, text }
}

const changed = () => new Error(tr('Le impostazioni hook sono cambiate o non appartengono a Poly Bridge.', 'Hook settings changed or are not owned by Poly Bridge.'))
export async function hookChange(data: string, repo: string, tools: Runtimes, found: HookAdapter[], warnings: string[], remove: boolean, app: BridgeTarget): Promise<HookChange | undefined> {
  const target = path.join(repo, files[app])
  const dir = cache(data, target)
  // Due distribuzioni dello stesso plugin possono avere filtri sovrapposti.
  const adapters: HookAdapter[] = []
  const seen = new Set<string>()
  for (const v of found) {
    if (app === 'opencode' && v.event === 'PreToolUse' && v.matcher !== 'Bash') {
      warnings.push(tr('OpenCode 2 · PreToolUse MCP da verificare a mano.', 'OpenCode 2 · Review MCP PreToolUse manually.'))
      continue
    }
    if (!v.allowed) {
      if (!seen.has(v.key)) adapters.push(v)
      seen.add(v.key)
      continue
    }
    const allowed = v.allowed.filter(n => (app !== 'opencode' || n === 'startup' || n === 'fork') && !seen.has(v.key + n))
    if (allowed.length) adapters.push({ ...v, allowed })
    for (const n of allowed) seen.add(v.key + n)
  }
  adapters.sort((a, b) => a.script.localeCompare(b.script))
  if (adapters.some(v => v.event === 'UserPromptSubmit' || v.event === 'PreToolUse')) {
    warnings.push(tr('Gli script possono leggere prompt, comandi o argomenti MCP e aggiungere contesto al modello. Richieste di autorizzazione, errori e output non supportati bloccano l’operazione se il launcher riesce a rispondere.',
      'Scripts can read prompts, commands or MCP arguments and supply model context. Approval requests, errors and unsupported output block the operation if the launcher can respond.'))
  }
  if (adapters.some(v => v.event === 'PreToolUse' && v.matcher !== 'Bash')) {
    warnings.push(tr('PreToolUse MCP · verifica che i server abbiano lo stesso nome nei due client. Con un filtro generico lo script può vedere _ al posto di - nei nomi.',
      'MCP PreToolUse · check that servers have the same name in both clients. With a generic filter the script may see _ instead of - in names.'))
  }
  if (app === 'opencode' && found.some(v => v.allowed)) {
    warnings.push(tr('OpenCode 2 · SessionStart al primo contesto delle nuove sessioni e dei fork. Nessun avvio su resume, clear o compact.',
      'OpenCode 2 · SessionStart at first context for new sessions and forks. Skips resume, clear and compact.'))
  }
  let previous
  try { previous = (await current(data, target)).text } catch {
    if (!adapters.length && !remove) return
    warnings.push(tr('Lasciato intatto il file hook esistente o protetto · ', 'Existing or protected hook file left intact · ') + target)
    return
  }
  if (!adapters.length && !previous) return
  if (!remove && adapters.length && (!tools.python || !safeArg(tools.python) || !safeArg(dir) || !hookCommand(app, tools.python, dir, !!tools.bash) ||
    (app === 'codex' && parseToml(await readText(path.join(repo, '.codex', 'config.toml')) ?? '').hooks))) {
    warnings.push(tr('Verifica interprete, percorso e hook in config.toml. Nessuna modifica agli hook.', 'Check interpreter, path and inline config.toml hooks. No hook changes.'))
    return
  }
  const runs = (event: string) => adapters.filter(v => v.event === event).map(v => ({
    file: path.join(dir, sha256(v.launcher) + '.py'), timeout: v.timeout, allowed: v.allowed, matcher: v.matcher
  }))
  const post = runs('PostToolUse')
  const starts = runs('SessionStart')
  const pre = runs('PreToolUse')
  const prompts = runs('UserPromptSubmit')
  // onFailure blocca anche se il launcher non parte o il client lo interrompe.
  const command = ({ file, timeout }: Run, guard = false) => ({
    type: 'command', onFailure: guard ? 'block' : undefined, command: hookCommand(app, tools.python!, file, !!tools.bash), timeout
  })
  const before = pre.map(r => ({
    matcher: r.matcher === 'Bash' ? (app === 'claude' ? '^(Bash|PowerShell)$' : '^Bash$') : r.matcher,
    hooks: [command(r, true)]
  }))
  const matcher = app === 'codex' ? '^apply_patch$' : '^(Edit|Write|MultiEdit)$'
  const next = remove || !adapters.length ? undefined : app === 'opencode' ? openCodePlugin(tools.python!, post, starts, pre, prompts) : JSON.stringify({
    description: app === 'codex' ? 'Poly Bridge' : undefined,
    hooks: {
      SessionStart: starts.length ? starts.map(r => ({ matcher: '^(' + r.allowed!.join('|') + ')$', hooks: [command(r)] })) : undefined,
      UserPromptSubmit: prompts.length ? [{ hooks: prompts.map(r => command(r, true)) }] : undefined,
      PreToolUse: before.length ? before : undefined,
      PostToolUse: post.length ? [{ matcher, hooks: post.map(r => command(r)) }] : undefined
    }
  }, null, 2) + '\n'
  if (next === previous) {
    for (const v of adapters) {
      const file = path.join(dir, sha256(v.launcher) + '.py')
      await checkRepoTarget(data, file)
      if (await readText(file) !== v.launcher) warnings.push(tr('Adattatore mancante o modificato. Scollega gli hook e verifica i file.', 'Adapter missing or modified. Unlink hooks and review files.'))
    }
    return
  }
  return { target, previous, next, adapters }
}

/** I progetti in cui Poly Bridge porta all'agente hook di questo plugin (dir: la copia installata, di qualunque versione). */
export async function bridgedHooks(data: string, repos: string[], app: BridgeTarget, dir?: string): Promise<string[]> {
  if (!dir) return []
  const own = /[\\/]plugins[\\/]cache[\\/]/.test(dir) ? path.dirname(dir) + path.sep : dir
  const out: string[] = []
  for (const repo of repos) {
    const target = path.join(repo, files[app])
    const scripts = [...((await readText(target)) ?? '').matchAll(/([a-f0-9]{64})\.py\\?"/g)].map((m) => path.join(cache(data, target), m[1] + '.py'))
    if ((await Promise.all(scripts.map(readText))).some((t) => t?.includes(JSON.stringify(own).slice(1, -1)))) out.push(repo)
  }
  return out
}

export async function applyHooks(data: string, change: HookChange, backup: BackupSession) {
  const { target, previous, next, adapters } = change
  const dir = cache(data, target)
  const { repo, app, file } = hookRepo(target)
  const rule = { file: path.join(repo, '.git', 'info', 'exclude'), line: '/' + file }
  if ((await current(data, target)).text !== previous) throw changed()
  await fs.mkdir(data, { recursive: true })
  async function keep(text: string, ext: string) {
    const file = path.join(dir, sha256(text) + ext)
    await checkRepoTarget(data, file)
    await fs.mkdir(dir, { recursive: true })
    if (await readText(file) !== text) await fs.writeFile(file, text, { flag: 'wx' })
  }
  if (next) {
    for (const v of adapters) await keep(v.launcher, '.py')
    if (adapters.length) await keep(next, '.json')
    else {
      const file = path.join(dir, sha256(next) + '.json')
      await checkRepoTarget(data, file)
      if (await readText(file) !== next) throw changed()
      const names = [...next.matchAll(/([a-f0-9]{64})\.py\\?"/g)]
      if (!names.length) throw changed()
      for (const [, name] of names) {
        const wrapper = path.join(dir, name + '.py')
        await checkRepoTarget(data, wrapper)
        if (sha256(await fs.readFile(wrapper, 'utf8')) !== name) throw changed()
      }
    }
    await fs.mkdir(path.dirname(target), { recursive: true })
  }
  const { raw, text } = await current(data, target)
  if (text !== previous) throw changed()
  let output = next
  if (app === 'claude' && raw !== undefined && raw !== previous) {
    const key = ['hooks']
    output = applyDocOps(raw, 'json', [next ? { op: 'set', key, value: JSON.parse(next).hooks } : { op: 'unset', key }])
  }
  await backup.keepHooks(target, previous, next)
  if (next) await setExcluded(rule, true)
  try {
    if (output !== undefined) await fs.writeFile(target, output, { flag: raw === undefined ? 'wx' : 'w' })
    else if (previous) await fs.unlink(target)
  } catch (e) {
    if (!previous) await setExcluded(rule, false)
    throw e
  }
  if (!next) await setExcluded(rule, false)
}
