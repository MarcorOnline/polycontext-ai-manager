/**
 * Filtro PreToolUse come regex da cercare nel nome, uguale per i due client e per il launcher. Solo un sottoinsieme sicuro.
 * Claude e Codex confrontano per intero i nomi semplici e cercano ovunque le regex: `mcp__.*__write` prende anche write_file.
 * Per Claude il trattino è un carattere semplice, per Codex rende il filtro una regex.
 * Codex scrive `_` al posto del trattino, e Claude antepone plugin_<plugin>_ ai server dei plugin.
 */
export function preMatcher(matcher: unknown, codex: boolean, plugin: string): { filter: string; rename?: string[] } | undefined {
  if (typeof matcher !== 'string' || matcher.length > 200) return
  const shell = matcher.replace(/^\^\(([^()]+)\)\$$/, '$1')
  if (shell === 'Bash' || shell === '^Bash$' || (!codex && ['Bash|PowerShell', 'PowerShell|Bash'].includes(shell))) return { filter: 'Bash' }
  const exact = (codex ? /^\w+$/ : /^[\w-]+$/).test(matcher)
  const parts = /^(\^?)mcp__(.+)__(.+?)(\$?)$/.exec(matcher)
  if (!parts) return
  const [, start, server, tool, end] = parts
  if (!/^(?:\.\*|(?:[\w-]+|\([\w-]+(?:\|[\w-]+)+\))(?:\.\*)?)$/.test(tool)) return
  const alternatives = /^\.\*\(([^()]+)\)\.\*$/.exec(server)?.[1].split('|')
  const literal = /^[\w-]+$/.test(server)
  if (server !== '.*' && !literal && !alternatives?.every(n => /^(?:\[[a-zA-Z]{2}\])?[\w-]+$/.test(n))) return
  const loose = (text: string) => text.replace(codex ? /[-_]/g : /-/g, '[-_]')
  const scope = 'plugin_' + plugin + '_'
  const name = literal ? '(?:' + loose(scope) + ')?' + loose(server.startsWith(scope) ? server.slice(scope.length) : server) : loose(server)
  const filter = (exact ? '^' : start) + 'mcp__' + name + '__' + loose(tool) + (exact ? '$' : end)
  // Lo script riceve il nome che conosce: tutto per un nome esatto, il solo server se è scritto per intero.
  const rename = exact ? [filter, matcher] : literal ? ['^mcp__' + name + '__', 'mcp__' + server + '__'] : undefined
  return { filter, rename }
}

/** Python comune ai launcher. Su Windows subprocess.run() può superare la scadenza se un processo figlio tiene aperta la pipe. */
export const RUN_SCRIPT = String.raw`
def run_script(args, payload, cwd, seconds, taskkill, stderr=subprocess.DEVNULL):
    child = subprocess.Popen(args, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=stderr, start_new_session=os.name != "nt")
    try:
        stdout, _ = child.communicate(json.dumps(payload).encode(), timeout=max(0.5, seconds))
    except subprocess.TimeoutExpired:
        try:
            if taskkill and child.poll() is None:
                subprocess.run([taskkill, "/T", "/F", "/PID", str(child.pid)], timeout=0.4,
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            elif os.name != "nt":
                os.killpg(child.pid, 9)
        finally:
            child.kill()
        raise
    return child.returncode, stdout
`

export function guardLauncher(repo: string, plugin: string, script: string, args: string[], digest: string,
  from: 'claude' | 'codex', timeout: number, event: string, matcher?: string, taskkill?: string, rename?: string[]) {
  return [
    'import hashlib, json, os, re, subprocess, sys',
    'from pathlib import Path',
    'repo, plugin, script, args, digest, source, timeout, kind, matcher, taskkill, rename = ' +
      JSON.stringify([repo, plugin, script, args, digest, from, timeout, event, matcher ?? '', taskkill ?? '', rename ?? []]),
    RUN_SCRIPT + String.raw`
pre = kind == "PreToolUse"

def block(reason):
    if pre:
        return {"hookSpecificOutput": {"hookEventName": kind, "permissionDecision": "deny", "permissionDecisionReason": reason}}
    return {"decision": "block", "reason": reason}

def run(event):
    if event.get("hook_event_name") != kind:
        return
    base = Path(event["cwd"]).resolve()
    if not base.is_relative_to(Path(repo)):
        raise ValueError()
    payload = dict(cwd=str(base), hook_event_name=kind)
    if isinstance(event.get("session_id"), str):
        payload["session_id"] = event["session_id"]
    if pre:
        name = event["tool_name"]
        data = event["tool_input"]
        if matcher == "Bash":
            if name != "Bash" and not (source == "codex" and name == "PowerShell"):
                return
            if not isinstance(data["command"], str):
                raise ValueError()
            name, data = "Bash", {"command": data["command"]}
        elif not re.search(matcher, name):
            return
        elif rename:
            name = re.sub(rename[0], rename[1], name)
        if not isinstance(data, dict):
            raise ValueError()
        payload.update(tool_name=name, tool_input=data)
    else:
        if not isinstance(event["prompt"], str):
            raise ValueError()
        payload["prompt"] = event["prompt"]
    src = Path(script)
    if src.resolve() != src or hashlib.sha256(src.read_bytes()).hexdigest() != digest:
        raise ValueError()
    if source == "claude":
        os.environ.update(CLAUDE_PLUGIN_ROOT=plugin, CLAUDE_PROJECT_DIR=repo)
    else:
        os.environ.update(PLUGIN_ROOT=plugin, CLAUDE_PLUGIN_ROOT=plugin)
    code, stdout = run_script(args, payload, base, timeout - 1, taskkill)
    denied = "Poly Bridge: " + kind + " blocked by plugin."
    if code == 2:
        return block(denied)
    if code:
        raise ValueError()
    text = stdout.decode("utf-8-sig").strip()
    if not text:
        return
    if len(text) > 10000:
        raise ValueError()
    if not text.startswith("{" if source == "claude" else ("{", "[")):
        # Both clients ignore plain text here.
        if pre:
            return
        return {"hookSpecificOutput": {"hookEventName": kind, "additionalContext": text}}
    out = json.loads(text)
    if not isinstance(out, dict):
        raise ValueError()
    if out.get("decision") == "block" or out.get("continue") is False:
        return block(denied)
    if set(out) - {"hookSpecificOutput", "systemMessage"} or not isinstance(out.get("systemMessage", ""), str):
        raise ValueError()
    if "hookSpecificOutput" in out:
        detail = out["hookSpecificOutput"]
        if not isinstance(detail, dict) or detail.get("hookEventName") != kind:
            raise ValueError()
        if pre and detail.get("permissionDecision") == "deny":
            return block(denied)
        if pre and detail.get("permissionDecision") == "ask":
            return block("Poly Bridge: manual approval required. Review this command separately.")
        if set(detail) != {"hookEventName", "additionalContext"} or not isinstance(detail["additionalContext"], str):
            raise ValueError()
    return out

try:
    output = run(json.load(sys.stdin.buffer))
except Exception:
    output = block("Poly Bridge: " + kind + " failed or returned unsupported output. Review hooks.")
if output:
    print(json.dumps(output))
`
  ].join('\n')
}
