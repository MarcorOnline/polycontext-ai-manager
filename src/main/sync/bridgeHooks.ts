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
import { setExcluded } from './repo'
import type { BackupSession } from './store'

interface Handler { type?: string; command?: string; commandWindows?: string; timeout?: number }
interface Group { matcher?: string; hooks?: Handler[] }
interface HookFile { hooks?: Record<string, Group[]> }
interface Validator { script: string; timeout: number; launcher: string; key: string }
export interface HookChange {
  target: string
  previous?: string
  next?: string
  validators: Validator[]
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
const safeArg = (p: string) => !/["$!%&|<>^\x60\r\n]/.test(p)
const migration = (s: string) => s.startsWith('p="${CLAUDE_PLUGIN_ROOT}"; case ') && s.includes('/plugins/cache/') && s.endsWith('esac; exit 0')

/** Trasmette solo i percorsi risultanti, mai il contenuto della modifica. */
function launcher(repo: string, plugin: string, script: string, args: string[], digest: string, from: 'claude' | 'codex', timeout: number) {
  return [
    'import hashlib, json, os, subprocess, sys',
    'from pathlib import Path',
    'repo, plugin, script, args, digest, source, timeout = ' + JSON.stringify([repo, plugin, script, args, digest, from, timeout]),
    String.raw`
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
    os.environ.update(PLUGIN_ROOT=plugin)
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
        result = subprocess.run(args, input=json.dumps(payload).encode(), cwd=base, stdout=subprocess.PIPE, timeout=max(0.5, timeout - 1))
    except subprocess.TimeoutExpired:
        print("Poly Bridge: validator timed out.", file=sys.stderr)
        sys.exit(2)
    if result.stdout.strip():
        print("Poly Bridge: unsupported validator output, review manually.", file=sys.stderr)
        status = 2
    if result.returncode:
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

/** Solo validatori dopo la modifica. Mai estendere a tutti i file un filtro o un evento sconosciuto. */
export async function inspectHooks(repo: string, plugin: string, tools: Runtimes, validators: Validator[], from: 'claude' | 'codex', id: string) {
  const codex = from === 'codex'
  const manifest = path.join(plugin, '.' + from + '-plugin', 'plugin.json')
  const manual = tr('hook da adattare a mano', 'custom hooks need review')
  try {
    await checkRepoTarget(plugin, manifest)
    const metadata = await readJson<{ hooks?: HookFile | string }>(manifest)
    if (!metadata && (await inspect(manifest)).kind !== 'missing') return manual
    const custom = metadata?.hooks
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
    const found: Validator[] = []
    for (const [event, groups] of Object.entries(obj.hooks)) {
      if (!Array.isArray(groups)) return manual
      for (const g of groups) {
        if (!Array.isArray(g?.hooks)) return manual
        for (const h of g.hooks) {
          const cmd = codex && process.platform === 'win32' && h?.commandWindows !== undefined ? h.commandWindows : h?.command
          if (typeof cmd !== 'string') return manual
          if (event === 'SessionStart' && migration(cmd)) { count++; continue }
          const m = /^(python3?(?: -I)?|bash) "(\$\{CLAUDE_PLUGIN_ROOT\}|\$\{PLUGIN_ROOT\}|%PLUGIN_ROOT%)\/((?:scripts|hooks)\/[\w./-]+\.(?:py|sh))"( hook)?$/.exec(cmd)
          const timeout = h.timeout ?? 30
          const matcher = codex ? /^(?:\^apply_patch\$|apply_patch)$/ : /^(Edit\|Write|Write\|Edit)(\|MultiEdit)?$/
          if (!m || (codex ? m[2].includes('CLAUDE_') : !m[2].includes('CLAUDE_')) || event !== 'PostToolUse' || !matcher.test(g.matcher ?? '') ||
            Object.keys(g).some(k => !['matcher', 'hooks'].includes(k)) || h.type !== 'command' ||
            Object.keys(h).some(k => !(codex && k === 'commandWindows') && !['type', 'command', 'timeout', 'statusMessage'].includes(k)) ||
            !Number.isInteger(timeout) || timeout < 1 || timeout > 120 || m[3].split('/').includes('..') ||
            !tools.python || (m[1] === 'bash' && !tools.bash)) { skipped = true; continue }
          const script = path.join(plugin, m[3])
          await checkRepoTarget(plugin, script)
          const raw = await fs.readFile(script)
          const body = raw.toString('utf8')
          const readsPaths = codex ? body.includes('command') && /\*\*\* (?:Update|Add) File:/.test(body) : body.includes('file_path')
          if (!raw.equals(Buffer.from(body)) || !readsPaths || /\b(?:old_string|new_string|edits|tool_response)\b/.test(body)) {
            skipped = true
            continue
          }
          const args = m[1] === 'bash' ? [tools.bash!, '--noprofile', '--norc'] : [tools.python, '-I', '-B']
          args.push(script)
          if (m[4]) args.push('hook')
          const digest = sha256(body)
          const key = JSON.stringify([id, m[3], digest, m[4]])
          found.push({ script, timeout, key, launcher: launcher(repo, plugin, script, args, digest, from, timeout) })
        }
      }
    }
    validators.push(...found)
    return [found.length && tr('validatore opzionale', 'optional validator'), skipped && manual,
      count && tr('avviso di migrazione Claude escluso', 'Claude migration notice skipped')].filter(Boolean).join(' · ') || undefined
  } catch { return manual }
}

// OpenCode 2 carica direttamente i moduli JS nella cartella plugins del progetto.
function openCodePlugin(python: string, runs: { file: string; timeout: number }[]) {
  return [
    "import { execFile } from 'node:child_process'",
    'const python = ' + JSON.stringify(python),
    'const validators = ' + JSON.stringify(runs, null, 2),
    String.raw`
export default {
  id: 'poly-bridge',
  async setup(ctx) {
    await ctx.tool.hook('execute.after', async event => {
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
        const error = await new Promise(resolve => {
          const child = execFile(python, ['-I', '-B', file], { cwd, windowsHide: true, timeout: timeout * 1000 }, resolve)
          child.stdin?.on('error', () => {})
          child.stdin?.end(payload)
        })
        if (error) failed = true
      }
      if (failed) {
        const text = 'Poly Bridge: file validation failed or timed out. Check the edited files manually.'
        const content = event.result.content
        event.result = { ...event.result, content: Array.isArray(content)
          ? [...content, { type: 'text', text }] : (content || '') + '\n' + text }
      }
    })
  }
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
export async function hookChange(data: string, repo: string, tools: Runtimes, found: Validator[], warnings: string[], remove: boolean, app: BridgeTarget): Promise<HookChange | undefined> {
  const target = path.join(repo, files[app])
  const dir = cache(data, target)
  // OpenCode può vedere lo stesso validatore in entrambe le distribuzioni del plugin.
  const validators = [...new Map(found.map(v => [v.key, v])).values()].sort((a, b) => a.script.localeCompare(b.script))
  let previous
  try { previous = (await current(data, target)).text } catch {
    if (!validators.length && !remove) return
    warnings.push(tr('Lasciato intatto il file hook esistente o protetto · ', 'Existing or protected hook file left intact · ') + target)
    return
  }
  if (!validators.length && !previous) return
  if (!remove && validators.length && (!tools.python || !safeArg(tools.python) || !safeArg(dir) ||
    (app === 'codex' && parseToml(await readText(path.join(repo, '.codex', 'config.toml')) ?? '').hooks))) {
    warnings.push(tr('Verifica interprete, percorso e hook in config.toml. Nessuna modifica agli hook.', 'Check interpreter, path and inline config.toml hooks. No hook changes.'))
    return
  }
  const runs = validators.map(v => ({ file: path.join(dir, sha256(v.launcher) + '.py'), timeout: v.timeout }))
  const hooks = runs.map(({ file, timeout }) => ({
    type: 'command', command: quote(tools.python!) + ' -I -B ' + quote(file), timeout
  }))
  const matcher = app === 'codex' ? '^apply_patch$' : '^(Edit|Write|MultiEdit)$'
  const next = remove || !runs.length ? undefined : app === 'opencode' ? openCodePlugin(tools.python!, runs) : JSON.stringify({
    description: app === 'codex' ? 'Poly Bridge' : undefined, hooks: { PostToolUse: [{ matcher, hooks }] }
  }, null, 2) + '\n'
  if (next === previous) {
    for (const v of validators) {
      const file = path.join(dir, sha256(v.launcher) + '.py')
      await checkRepoTarget(data, file)
      if (await readText(file) !== v.launcher) warnings.push(tr('Adattatore mancante o modificato. Scollega gli hook e verifica i file.', 'Adapter missing or modified. Unlink hooks and review files.'))
    }
    return
  }
  return { target, previous, next, validators }
}

export async function applyHooks(data: string, change: HookChange, backup: BackupSession) {
  const { target, previous, next, validators } = change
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
    for (const v of validators) await keep(v.launcher, '.py')
    if (validators.length) await keep(next, '.json')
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
