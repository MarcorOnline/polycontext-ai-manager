// Solo il sottoinsieme comune ai motori regex dei due client e del launcher.
export function preMatcher(matcher: unknown, codex: boolean) {
  if (typeof matcher !== 'string' || matcher.length > 200) return
  const shell = matcher.replace(/^\^\(([^()]+)\)\$$/, '$1')
  if (shell === 'Bash' || shell === '^Bash$' || (!codex && ['Bash|PowerShell', 'PowerShell|Bash'].includes(shell))) return 'Bash'
  const mcp = matcher.replace(/^\^/, '').replace(/\$$/, '')
  const parts = /^mcp__(.+)__(.+)$/.exec(mcp)
  if (!parts) return
  const [, server, tool] = parts
  if (!/^(?:[\w-]+|\([\w-]+(?:\|[\w-]+)+\))$/.test(tool)) return
  if (server === '.*' || /^[\w-]+$/.test(server)) return mcp
  const alternatives = /^\.\*\(([^()]+)\)\.\*$/.exec(server)?.[1].split('|')
  if (alternatives?.every(n => /^(?:\[[a-zA-Z]{2}\])?[\w-]+$/.test(n))) return mcp
}

export function guardLauncher(repo: string, plugin: string, script: string, args: string[], digest: string,
  from: 'claude' | 'codex', timeout: number, event: string, matcher?: string, taskkill?: string) {
  return [
    'import hashlib, json, os, re, subprocess, sys',
    'from pathlib import Path',
    'repo, plugin, script, args, digest, source, timeout, kind, matcher, taskkill = ' +
      JSON.stringify([repo, plugin, script, args, digest, from, timeout, event, matcher ?? '', taskkill ?? '']),
    String.raw`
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
        elif not re.fullmatch(matcher, name):
            return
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
        os.environ.update(PLUGIN_ROOT=plugin)
    # On Windows, run() can wait past the deadline for pipes held by grandchildren.
    result = subprocess.Popen(args, cwd=base, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, start_new_session=os.name != "nt")
    try:
        stdout, _ = result.communicate(json.dumps(payload).encode(), timeout=max(0.5, timeout - 1))
    except subprocess.TimeoutExpired:
        try:
            if taskkill and result.poll() is None:
                subprocess.run([taskkill, "/T", "/F", "/PID", str(result.pid)], timeout=0.4,
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            elif os.name != "nt":
                os.killpg(result.pid, 9)
        finally:
            result.kill()
        raise
    denied = "Poly Bridge: " + kind + " blocked by plugin."
    if result.returncode == 2:
        return block(denied)
    if result.returncode:
        raise ValueError()
    text = stdout.decode("utf-8-sig").strip()
    if not text:
        return
    if len(text) > 10000:
        raise ValueError()
    if not text.startswith(("{", "[")):
        if pre:
            raise ValueError()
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
