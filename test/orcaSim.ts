// Come Orca 1.4.324 aggiorna i suoi profili, ridotto ai server MCP: da rivedere quando cambiano i file seguiti in docs/upstream.json.
// Sorgenti: claude-profile-state.ts, claude-profile-copied-servers.ts, claude-profile-private-settings.ts, codex-config-mirror-merge.ts.
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parse, stringify } from 'smol-toml'

type Obj = Record<string, any>
const json = async (f: string): Promise<Obj> => JSON.parse(await fs.readFile(f, 'utf8').catch(() => '{}'))
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')

/** La copia di un server senza header e variabili di accesso. */
function shared(e: Obj): Obj {
  const out = { ...e }
  for (const [k, isPrivate] of [['headers', (h: string) => !/^(accept|content-type|user-agent)/i.test(h)], ['env', (v: string) => /^(AWS_|AZURE_|ANTHROPIC_)/i.test(v)]] as const) {
    if (!e[k]) continue
    const kept = Object.entries(e[k]).filter(([n]) => !isPrivate(n))
    if (kept.length || !Object.keys(e[k]).length) out[k] = Object.fromEntries(kept)
    else delete out[k]
  }
  return out
}
const copies = (servers: Obj = {}): Obj => Object.fromEntries(Object.entries(servers).map(([n, e]) => [n, shared(e as Obj)]))
/** Una voce del profilo con credenziali proprie vince su quella copiata. */
const merge = (own: Obj = {}, up: Obj): Obj => ({ ...up, ...Object.fromEntries(Object.entries(own).filter(([, e]) => digest(e) !== digest(shared(e as Obj)))) })

/** Avvio di una sessione Claude in Orca: i server utente si aggiungono e basta, quelli di progetto copiati e non toccati si tolgono. */
export async function orcaClaudeSession(stateJson: string, profileHome: string): Promise<void> {
  const record = path.join(path.dirname(profileHome), 'claude-state-sync.json')
  const file = path.join(profileHome, '.claude.json')
  const [up, prof, last] = await Promise.all([json(stateJson), json(file), json(record)])
  const next: Obj = {}
  prof.mcpServers = { ...prof.mcpServers, ...merge(prof.mcpServers, copies(up.mcpServers)) }
  prof.projects ??= {}
  const untouched = (dir: string, own: Obj = {}) => Object.fromEntries(Object.entries(own).filter(([n, e]) => last[dir]?.[n] !== digest(e)))
  for (const [dir, e] of Object.entries(up.projects ?? {}) as [string, Obj][]) {
    const own = prof.projects[dir]?.mcpServers
    if (e.mcpServers) {
      const c = copies(e.mcpServers)
      if (Object.keys(c).length) next[dir] = Object.fromEntries(Object.entries(c).map(([n, x]) => [n, digest(x)]))
      prof.projects[dir] = { ...prof.projects[dir], mcpServers: { ...untouched(dir, own), ...merge(own, c) } }
    } else if (own) prof.projects[dir].mcpServers = untouched(dir, own)
  }
  await fs.mkdir(profileHome, { recursive: true })
  await fs.writeFile(file, JSON.stringify(prof, null, 2))
  await fs.writeFile(record, JSON.stringify(next))
}

/** Avvio di Orca, scelta dell'account o avvio di una sua sessione: ~/.codex/config.toml vince, i server solo dell'account restano. */
export async function orcaCodexSync(codexHome: string, accountHome: string): Promise<void> {
  const read = async (f: string): Promise<Obj> => parse(await fs.readFile(f, 'utf8').catch(() => ''))
  const base = path.join(accountHome, '.orca-config-settings-baseline.json')
  const file = path.join(accountHome, 'config.toml')
  const [up, acc, last] = await Promise.all([read(path.join(codexHome, 'config.toml')), read(file), json(base)])
  const own = Object.fromEntries(Object.entries((acc.mcp_servers ?? {}) as Obj).filter(([n]) => !last.mcpServers?.includes(n)))
  const out = { ...up, mcp_servers: { ...own, ...((up.mcp_servers as Obj) ?? {}) }, projects: { ...((up.projects as Obj) ?? {}), ...((acc.projects as Obj) ?? {}) } }
  await fs.mkdir(accountHome, { recursive: true })
  await fs.writeFile(file, stringify(out))
  await fs.writeFile(base, JSON.stringify({ version: 3, settings: {}, mcpServers: Object.keys((up.mcp_servers as Obj) ?? {}) }))
}
