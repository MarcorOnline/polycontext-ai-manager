import { RUN_SCRIPT } from './guardHooks'

const sources = ['startup', 'resume', 'clear', 'compact', 'fork']

export function sessionSources(matcher?: string) {
  if (matcher === undefined || matcher === '' || matcher === '*' || matcher === '.*') return sources
  if (typeof matcher !== 'string') return
  const names = matcher.replace(/^\^\(([^()]+)\)\$$/, '$1').replace(/^\^(\w+)\$$/, '$1').split('|')
  if (names.every(n => sources.includes(n))) return sources.filter(n => names.includes(n))
}

// Solo un echo letterale. Il messaggio resta nel manifesto originale.
export function notice(cmd: string, plugin: string) {
  const match = /^p="\$\{CLAUDE_PLUGIN_ROOT\}"; case "(?:\$p|\$\{p\/\/\\\\\/\/\})" in \*\/plugins\/cache\/([\w.-]+)\/\*\) echo "([^"$\x60\\\r\n]+)";; esac; exit 0$/.exec(cmd)
  if (!match) return
  return plugin.replaceAll('\\', '/').includes('/plugins/cache/' + match[1] + '/')
}

export function sessionLauncher(repo: string, plugin: string, script: string, args: string[], digest: string,
  from: 'claude' | 'codex', timeout: number, allowed: string[], literal?: number[], taskkill?: string) {
  return [
    'import hashlib, json, os, subprocess, sys',
    'from pathlib import Path',
    'repo, plugin, script, args, digest, source, timeout, allowed, literal, taskkill = ' +
      JSON.stringify([repo, plugin, script, args, digest, from, timeout, allowed, literal ?? [], taskkill ?? '']),
    RUN_SCRIPT + String.raw`
event = json.load(sys.stdin.buffer)
start = event.get("source")
if event.get("hook_event_name") != "SessionStart" or start not in allowed:
    sys.exit(0)
base = Path(event["cwd"]).resolve()
if not base.is_relative_to(Path(repo)):
    sys.exit("Poly Bridge: unexpected working directory")
src = Path(script)
if src.resolve() != src or not src.is_file():
    sys.exit("Poly Bridge: script changed. Review hooks again.")
raw = src.read_bytes()
if hashlib.sha256(raw).hexdigest() != digest:
    sys.exit("Poly Bridge: script changed. Review hooks again.")
if literal:
    group, handler = literal
    cmd = json.loads(raw)["hooks"]["SessionStart"][group]["hooks"][handler]["command"]
    text = cmd.split(') echo "', 1)[1].split('";;', 1)[0]
else:
    payload = dict(cwd=str(base), hook_event_name="SessionStart", source=start)
    if isinstance(event.get("session_id"), str):
        payload["session_id"] = event["session_id"]
    if source == "claude":
        os.environ.update(CLAUDE_PLUGIN_ROOT=plugin, CLAUDE_PROJECT_DIR=repo)
    else:
        os.environ.update(PLUGIN_ROOT=plugin, CLAUDE_PLUGIN_ROOT=plugin)
    try:
        code, stdout = run_script(args, payload, base, timeout - 1, taskkill)
    except subprocess.TimeoutExpired:
        sys.exit("Poly Bridge: SessionStart timed out.")
    if code:
        sys.exit("Poly Bridge: SessionStart failed.")
    try:
        text = stdout.decode("utf-8-sig").strip()
    except UnicodeError:
        sys.exit("Poly Bridge: expected UTF-8 output.")
if not text:
    sys.exit(0)
error = "Poly Bridge: unsupported SessionStart output. Review manually."
if len(text) > 10000:
    sys.exit(error)
if not literal and text.startswith("{" if source == "claude" else ("{", "[")):
    try:
        out = json.loads(text)
    except ValueError:
        sys.exit(error)
    if not isinstance(out, dict) or set(out) - {"hookSpecificOutput", "systemMessage"}:
        sys.exit(error)
    if not isinstance(out.get("systemMessage", ""), str):
        sys.exit(error)
    if "hookSpecificOutput" in out:
        detail = out["hookSpecificOutput"]
        if not isinstance(detail, dict) or set(detail) != {"hookEventName", "additionalContext"} or detail["hookEventName"] != "SessionStart" or not isinstance(detail["additionalContext"], str):
            sys.exit(error)
else:
    out = {"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": text}}
print(json.dumps(out))
`
  ].join('\n')
}
