import path from 'node:path'
import { promises as fs } from 'node:fs'
import { tr } from '@shared/i18n'
import { normalize, readJson, readText, sha256 } from '../core/fsutil'
import { isTracked } from '../core/gitIndex'
import { parse as parseToml } from 'smol-toml'
import type { Runtimes } from './bridge'
import { checkRepoTarget } from './configFiles'
import { inspect, samePath } from './fsops'
import { setExcluded } from './repo'
import type { BackupSession } from './store'

interface Handler { type?: string; command?: string; timeout?: number }
interface Group { matcher?: string; hooks?: Handler[] }
interface HookFile { hooks?: Record<string, Group[]> }
interface Validator { script: string; timeout: number; launcher: string }
export interface HookChange {
  target: string
  previous?: string
  next?: string
  validators: Validator[]
}
const hookFile = (repo: string) => path.join(repo, '.codex', 'hooks.json')
const cache = (data: string, target: string) => path.join(data, 'bridge', sha256(normalize(target)))
const quote = (p: string) => '"' + p + '"'
const safeArg = (p: string) => !/["$!%&|<>^\x60\r\n]/.test(p)
const migration = (s: string) => s.startsWith('p="${CLAUDE_PLUGIN_ROOT}"; case ') && s.includes('/plugins/cache/') && s.endsWith('esac; exit 0')

/** Il launcher è locale. Codex lo avvia solo dopo la propria verifica di fiducia. */
function launcher(repo: string, plugin: string, script: string, args: string[], digest: string) {
  return [
    'import hashlib, json, os, subprocess, sys',
    'from pathlib import Path',
    'repo, plugin, script, args, digest = ' + JSON.stringify([repo, plugin, script, args, digest]),
    String.raw`
src = Path(script)
if src.resolve() != src or hashlib.sha256(src.read_bytes()).hexdigest() != digest:
    sys.exit("Poly Bridge: script changed. Review hooks again.")
event = json.load(sys.stdin.buffer)
if event.get("tool_name") != "apply_patch" or event.get("hook_event_name") != "PostToolUse":
    sys.exit(0)
base = Path(event["cwd"]).resolve()
root = Path(repo)
if not base.is_relative_to(root):
    sys.exit("Poly Bridge: unexpected working directory")
files = {}
last = None
for line in event["tool_input"]["command"].splitlines():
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
os.environ.update(CLAUDE_PLUGIN_ROOT=plugin, CLAUDE_PROJECT_DIR=repo)
for name, tool in files.items():
    f = (base / name).resolve()
    if not f.is_relative_to(root) or not f.is_file():
        continue
    payload = dict(cwd=str(base), hook_event_name="PostToolUse", tool_name=tool, tool_input={"file_path": str(f)})
    result = subprocess.run(args, input=json.dumps(payload).encode(), cwd=base, stdout=subprocess.PIPE)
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
export async function inspectHooks(repo: string, plugin: string, tools: Runtimes, validators: Validator[]) {
  const file = path.join(plugin, 'hooks', 'hooks.json')
  const manifest = path.join(plugin, '.claude-plugin', 'plugin.json')
  const manual = tr('hook da adattare a mano', 'custom hooks need review')
  try {
    await checkRepoTarget(plugin, manifest)
    const custom = (await readJson<{ hooks?: unknown }>(manifest))?.hooks
    if ((await inspect(file)).kind === 'missing') return custom ? manual : undefined
    await checkRepoTarget(plugin, file)
    const obj = await readJson<HookFile>(file)
    if (!obj?.hooks || typeof obj.hooks !== 'object') return manual
    let skipped = !!custom
    let count = 0
    const found: Validator[] = []
    for (const [event, groups] of Object.entries(obj.hooks)) {
      if (!Array.isArray(groups)) return manual
      for (const g of groups) {
        if (!Array.isArray(g?.hooks)) return manual
        for (const h of g.hooks) {
          const cmd = h?.command
          if (typeof cmd !== 'string') return manual
          if (event === 'SessionStart' && migration(cmd)) { count++; continue }
          const m = /^(python3?|bash) "\$\{CLAUDE_PLUGIN_ROOT\}\/((?:scripts|hooks)\/[\w./-]+\.(?:py|sh))"( hook)?$/.exec(cmd)
          const timeout = h.timeout ?? 30
          if (!m || event !== 'PostToolUse' || !/^(Edit\|Write|Write\|Edit)(\|MultiEdit)?$/.test(g.matcher ?? '') ||
            Object.keys(g).some(k => !['matcher', 'hooks'].includes(k)) || h.type !== 'command' ||
            Object.keys(h).some(k => !['type', 'command', 'timeout', 'statusMessage'].includes(k)) ||
            !Number.isInteger(timeout) || timeout < 1 || timeout > 120 || m[2].split('/').includes('..') ||
            !tools.python || (m[1] === 'bash' && !tools.bash)) { skipped = true; continue }
          const script = path.join(plugin, m[2])
          await checkRepoTarget(plugin, script)
          const raw = await fs.readFile(script)
          const body = raw.toString('utf8')
          if (!raw.equals(Buffer.from(body)) || !body.includes('file_path') || /\b(?:old_string|new_string|edits|tool_response)\b/.test(body)) {
            skipped = true
            continue
          }
          const args = m[1] === 'bash' ? [tools.bash!, '--noprofile', '--norc'] : [tools.python, '-I', '-B']
          args.push(script)
          if (m[3]) args.push('hook')
          found.push({ script, timeout, launcher: launcher(repo, plugin, script, args, sha256(body)) })
        }
      }
    }
    validators.push(...found)
    return [found.length && tr('validatore opzionale', 'optional validator'), skipped && manual,
      count && tr('avviso di migrazione Claude escluso', 'Claude migration notice skipped')].filter(Boolean).join(' · ') || undefined
  } catch { return manual }
}

async function current(data: string, target: string) {
  const repo = path.dirname(path.dirname(target))
  await checkRepoTarget(repo, target)
  await checkRepoTarget(repo, path.join(repo, '.git', 'info', 'exclude'))
  if (!samePath(hookFile(repo), target) || (await inspect(path.join(repo, '.git'))).kind !== 'dir' || await isTracked(target)) throw changed()
  if ((await inspect(target)).kind === 'missing') return
  const text = await fs.readFile(target, 'utf8')
  const file = path.join(cache(data, target), sha256(text) + '.json')
  await checkRepoTarget(data, file)
  if (await readText(file) !== text) throw changed()
  return text
}

const changed = () => new Error(tr('Le impostazioni hook sono cambiate o non appartengono a Poly Bridge.', 'Hook settings changed or are not owned by Poly Bridge.'))
export async function hookChange(data: string, repo: string, tools: Runtimes, found: Validator[], warnings: string[], remove: boolean): Promise<HookChange | undefined> {
  const target = hookFile(repo)
  const dir = cache(data, target)
  const validators = [...new Map(found.map(v => [v.launcher, v])).values()].sort((a,b) => a.script.localeCompare(b.script))
  if (!validators.length && (await inspect(target)).kind === 'missing') return
  let previous
  try { previous = await current(data, target) } catch {
    warnings.push(tr('Lasciato intatto il file hook esistente o protetto · ', 'Existing or protected hook file left intact · ') + target)
    return
  }
  if (!remove && validators.length && (!tools.python || !safeArg(tools.python) || !safeArg(dir) ||
    parseToml(await readText(path.join(repo, '.codex', 'config.toml')) ?? '').hooks)) {
    warnings.push(tr('Verifica interprete, percorso e hook in config.toml. Nessuna modifica agli hook.', 'Check interpreter, path and inline config.toml hooks. No hook changes.'))
    return
  }
  const hooks = validators.map(v => ({
    type: 'command', command: quote(tools.python!) + ' -I -B ' + quote(path.join(dir, sha256(v.launcher) + '.py')), timeout: v.timeout
  }))
  const next = !remove && hooks.length ? JSON.stringify({
    description: 'Poly Bridge', hooks: { PostToolUse: [{ matcher: '^apply_patch$', hooks }] }
  }, null, 2) + '\n' : undefined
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
  const repo = path.dirname(path.dirname(target))
  const rule = { file: path.join(repo, '.git', 'info', 'exclude'), line: '/.codex/hooks.json' }
  if (await current(data, target) !== previous) throw changed()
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
      for (const h of JSON.parse(next).hooks.PostToolUse[0].hooks) {
        const name = /([a-f0-9]{64})\.py"$/.exec(h.command)?.[1]
        const wrapper = path.join(dir, name + '.py')
        await checkRepoTarget(data, wrapper)
        if (!name || sha256(await fs.readFile(wrapper, 'utf8')) !== name) throw changed()
      }
    }
    await fs.mkdir(path.dirname(target), { recursive: true })
  }
  if (await current(data, target) !== previous) throw changed()
  await backup.keepHooks(target, previous, next)
  if (next) {
    await setExcluded(rule, true)
    try { await fs.writeFile(target, next, { flag: previous ? 'w' : 'wx' }) }
    catch (e) { if (!previous) await setExcluded(rule, false); throw e }
  } else if (previous) {
    await fs.unlink(target)
    await setExcluded(rule, false)
  }
}
