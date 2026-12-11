import type { McpServerDef } from '@shared/types'

const SENSITIVE_KEY = /key|token|secret|pass|pwd|auth|bearer|cookie|credential|session|private/i

/** Valori da non far mai uscire in chiaro: env, header, bearer token risolto. */
export function secretValues(def: McpServerDef, resolvedEnv?: Record<string, string>): string[] {
  const vals = new Set<string>()
  const add = (v?: string) => {
    if (v && v.length >= 4) vals.add(v)
  }
  for (const v of Object.values(def.env ?? {})) add(v)
  for (const v of Object.values(def.headers ?? {})) {
    add(v)
    add(v.replace(/^Bearer\s+/i, ''))
  }
  if (resolvedEnv) {
    for (const [k, v] of Object.entries(resolvedEnv)) if (SENSITIVE_KEY.test(k)) add(v)
  }
  if (def.bearerTokenEnvVar) add(process.env[def.bearerTokenEnvVar])
  return [...vals].sort((a, b) => b.length - a.length)
}

export function maskSecrets(text: string, secrets: string[]): string {
  let out = text
  for (const s of secrets) out = out.split(s).join('***')
  // Pattern generici di chiavi, anche se non dichiarate in env.
  return out
    .replace(/(\/\/[^/\s:@]+:)[^@\s/]+@/g, '$1***@') // credenziali nell'URL (user:pass@host)
    .replace(/([?&](?:key|token|api_key|apikey|access_token|secret)=)[^&\s]+/gi, '$1***')
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{12,}/g, '$1-***')
    .replace(/\b(ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{12,}/g, '$1_***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***')
}

export function maskValue(key: string, value: string): string {
  if (!value) return value
  // Percorsi e flag non sensibili restano leggibili.
  if (!SENSITIVE_KEY.test(key) && value.length < 120 && !/^[A-Za-z0-9_-]{24,}$/.test(value)) return value
  return `••••${value.length > 8 ? value.slice(-2) : ''} (${value.length})`
}

/** Copia sicura per il renderer: valori env e header mascherati. */
export function maskDef(def: McpServerDef): McpServerDef {
  const m = (o?: Record<string, string>) =>
    o ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, maskValue(k, v)])) : undefined
  const secrets = secretValues(def)
  return {
    ...def,
    env: m(def.env),
    headers: def.headers ? Object.fromEntries(Object.keys(def.headers).map((k) => [k, '••••'])) : undefined,
    args: def.args?.map((a) => maskSecrets(a, secrets)),
    url: def.url ? maskSecrets(def.url, secrets) : undefined,
    command: def.command ? maskSecrets(def.command, secrets) : undefined
  }
}
