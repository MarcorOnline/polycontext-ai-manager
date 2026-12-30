import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { tr } from '@shared/i18n'
import { CODEX_BUNDLED_KEY, type ScopeAppId, type ScopeValue } from '@shared/types'
import { canonical, readJsonPath, readTomlTable, rewrite } from './mcp'
import { HEADER, headerKeys } from './tomlKeys'
import type { InstalledPlugin } from './plugins'
import type { PlannedEdit, ScopeCtx } from './scope'

/**
 * Default a livello utente di ciò che non passa dall'archivio (M3):
 * - plugin: enabledPlugins in ~/.claude/settings.json, [plugins."<id>"] enabled in ~/.codex/config.toml;
 * - skill fuori dall'archivio: skillOverrides in ~/.claude/settings.json (un repo può riaccenderla con "on"),
 *   [[skills.config]] name = "<nome>" in ~/.codex/config.toml. Codex legge [[skills.config]] solo dal file utente
 *   e per nome la spegne ovunque, anche nei repo (codex-rs/config/src/skills_config.rs, verificato il 10/12/2026);
 * - skill incluse con Codex (skills/.system), tutte insieme: [skills.bundled] enabled = false in ~/.codex/config.toml.
 *   Codex le esclude al caricamento e non cancella la cartella (bundled_skills_enabled_from_stack in
 *   codex-rs/config/src/skills_config.rs, filtro in codex-rs/ext/skills/src/host_service.rs, verificato l'11/12/2026).
 * Le copie di Orca (profilo Claude, account Codex) restano in sola lettura: il piano dice dove non c'è ancora il valore.
 */

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
/** claude-profiles/<id>/home, codex-accounts/<id>/home → primi caratteri dell'id. */
const orcaId = (home: string) => path.basename(path.dirname(home)).slice(0, 8)

/** Copia di Orca che non ha ancora il valore voluto: il piano le raccoglie in un avviso per copia (orcaWarnings). */
export interface OrcaNote {
  copy: string
  item: string
  claude: boolean
}

export interface UserEdits {
  edits: PlannedEdit[]
  warnings: string[]
  orca: OrcaNote[]
}

export function orcaWarnings(notes: OrcaNote[]): string[] {
  const by = new Map<string, OrcaNote[]>()
  for (const n of notes) by.set(n.copy, [...(by.get(n.copy) ?? []), n])
  return [...by].map(([copy, list]) => {
    const items = [...new Set(list.map((n) => n.item))]
    const more = `${items.slice(0, 5).join(', ')}${items.length > 5 ? ', …' : ''}`
    const what = items.length === 1 ? items[0] : tr(`${items.length} elementi (${more})`, `${items.length} items (${more})`)
    const how = list[0].claude
      ? tr('Orca copia ~/.claude/settings.json nel suo profilo', 'Orca copies ~/.claude/settings.json into its profile')
      : tr("Orca copia ~/.codex/config.toml quando usi quell'account", 'Orca copies ~/.codex/config.toml when you use that account')
    return tr(`${copy}: non ha ancora il nuovo valore per ${what}. ${how}: se resta diverso compare nelle segnalazioni di Poly`, `${copy}: does not have the new value for ${what} yet. ${how}: if it stays different it shows up in Poly’s notifications`)
  })
}

// ---------------- Plugin ----------------

export async function pluginDefaultEdits(c: ScopeCtx, p: InstalledPlugin, value: ScopeValue, app?: ScopeAppId): Promise<UserEdits> {
  const out: UserEdits = { edits: [], warnings: [], orca: [] }
  if (value === 'inherit') {
    out.warnings.push(tr(`${p.id}: per il default di un plugin scegli acceso o spento`, `${p.id}: for a plugin default choose on or off`))
    return out
  }
  const want = value === 'on'
  const key = `plugin:${p.id}`
  const tail = want ? '' : tr(': resta acceso nei repo che lo accendono', ': stays on in repos that turn it on')
  if (p.id.endsWith('@synced') && app !== 'codex') {
    out.warnings.push(tr('La sorgente si gestisce su claude.ai.', 'Manage the source on claude.ai.'))
  } else if ((!app || app === 'claude') && p.claude !== undefined) {
    const file = path.join(c.paths.claude.home, 'settings.json')
    const cur = await readJsonPath(file, ['enabledPlugins', p.id]).catch(() => undefined)
    if (cur !== want)
      out.edits.push({
        op: 'user',
        itemKey: key,
        auto: false,
        edit: { kind: 'json', file, keyPath: ['enabledPlugins', p.id], value: want },
        detail: want
          ? tr(`Accendi il plugin ${p.id} per Claude a livello utente (enabledPlugins in ${c.short(file)})${tail}`, `Turn on the ${p.id} plugin for Claude for the user (enabledPlugins in ${c.short(file)})${tail}`)
          : tr(`Spegni il plugin ${p.id} per Claude a livello utente (enabledPlugins in ${c.short(file)})${tail}`, `Turn off the ${p.id} plugin for Claude for the user (enabledPlugins in ${c.short(file)})${tail}`)
      })
    for (const h of c.paths.orca.claudeHomes) {
      const v = await readJsonPath(path.join(h, 'settings.json'), ['enabledPlugins', p.id]).catch(() => undefined)
      if (v !== want) out.orca.push({ copy: tr(`Orca·Claude (profilo ${orcaId(h)})`, `Orca·Claude (profile ${orcaId(h)})`), item: p.id, claude: true })
    }
  }
  if ((!app || app === 'codex') && p.codex !== undefined) {
    const file = path.join(c.paths.codex.home, 'config.toml')
    try {
      const table = await readTomlTable(file, ['plugins', p.id])
      if (table?.enabled !== want)
        out.edits.push({
          op: 'user',
          itemKey: key,
          auto: false,
          edit: { kind: 'toml', file, keys: ['plugins', p.id], value: { ...(table ?? {}), enabled: want } },
          detail: want
            ? tr(`Accendi il plugin ${p.id} per Codex a livello utente (enabled = ${want} in ${c.short(file)})${tail}`, `Turn on the ${p.id} plugin for Codex for the user (enabled = ${want} in ${c.short(file)})${tail}`)
            : tr(`Spegni il plugin ${p.id} per Codex a livello utente (enabled = ${want} in ${c.short(file)})${tail}`, `Turn off the ${p.id} plugin for Codex for the user (enabled = ${want} in ${c.short(file)})${tail}`)
        })
    } catch (e) {
      out.warnings.push(tr(`${c.short(file)} non leggibile: ${(e as Error).message}`, `${c.short(file)} is not readable: ${(e as Error).message}`))
    }
    for (const h of c.paths.orca.codexHomes) {
      const t = await readTomlTable(path.join(h, 'config.toml'), ['plugins', p.id]).catch(() => undefined)
      const v = t ? t.enabled !== false : undefined
      if (v !== want) out.orca.push({ copy: `Orca·Codex (account ${orcaId(h)})`, item: p.id, claude: false })
    }
  }
  return out
}

// ---------------- Skill fuori dall'archivio ----------------

/** Chiavi di skillOverrides che valgono per la skill: il nome, o il nome con un prefisso (skill di claude.ai). */
const overrideKeys = (map: unknown, name: string): string[] => (isObj(map) ? Object.keys(map).filter((k) => k === name || k.endsWith(`:${name}`)) : [])

export async function userSkillEdits(c: ScopeCtx, name: string, value: ScopeValue, app?: ScopeAppId): Promise<UserEdits> {
  const out: UserEdits = { edits: [], warnings: [], orca: [] }
  const key = `skill:${name}`
  const off = value === 'off'
  if (!app || app === 'claude') {
    const file = path.join(c.paths.claude.home, 'settings.json')
    const map = await readJsonPath(file, ['skillOverrides']).catch(() => undefined)
    const keys = overrideKeys(map, name)
    const val = (k: string) => (map as Json)[k]
    if (off) {
      if (!keys.some((k) => val(k) === 'off'))
        out.edits.push({
          op: 'user',
          itemKey: key,
          auto: false,
          edit: { kind: 'json', file, keyPath: ['skillOverrides', name], value: 'off' },
          detail: tr(
            `Spegni la skill ${name} per Claude a livello utente (skillOverrides in ${c.short(file)}): un repo può riaccenderla`,
            `Turn off the ${name} skill for Claude for the user (skillOverrides in ${c.short(file)}): a repo can turn it back on`
          )
        })
    } else {
      for (const k of keys) {
        if (val(k) === 'off')
          out.edits.push({
            op: 'user',
            itemKey: key,
            auto: false,
            edit: { kind: 'json', file, keyPath: ['skillOverrides', k], value: undefined },
            detail: tr(`Riaccendi la skill ${name} per Claude: togli skillOverrides "${k}" da ${c.short(file)}`, `Turn the ${name} skill back on for Claude: remove skillOverrides "${k}" from ${c.short(file)}`)
          })
        else if (val(k) !== 'on') out.warnings.push(tr(`${name}: per Claude in ${c.short(file)} resta "${String(val(k))}", una scelta fatta a mano`, `${name}: for Claude in ${c.short(file)} it stays "${String(val(k))}", a choice made by hand`))
      }
    }
    for (const h of c.paths.orca.claudeHomes) {
      const m = await readJsonPath(path.join(h, 'settings.json'), ['skillOverrides']).catch(() => undefined)
      const isOff = overrideKeys(m, name).some((k) => (m as Json)[k] === 'off')
      if (isOff !== off) out.orca.push({ copy: tr(`Orca·Claude (profilo ${orcaId(h)})`, `Orca·Claude (profile ${orcaId(h)})`), item: name, claude: true })
    }
  }
  if (!app || app === 'codex') {
    const file = path.join(c.paths.codex.home, 'config.toml')
    try {
      const cur = await readSkillToggle(file, name)
      if (off && cur !== false)
        out.edits.push({
          op: 'user',
          itemKey: key,
          auto: false,
          edit: { kind: 'skillToggle', file, name, enabled: false },
          detail: tr(
            `Spegni la skill ${name} per Codex a livello utente ([[skills.config]] name = "${name}", enabled = false in ${c.short(file)}): vale in tutti i repo`,
            `Turn off the ${name} skill for Codex for the user ([[skills.config]] name = "${name}", enabled = false in ${c.short(file)}): applies in all repos`
          )
        })
      if (!off && cur === false)
        out.edits.push({
          op: 'user',
          itemKey: key,
          auto: false,
          edit: { kind: 'skillToggle', file, name, enabled: undefined },
          detail: tr(`Riaccendi la skill ${name} per Codex: togli la voce [[skills.config]] per nome da ${c.short(file)}`, `Turn the ${name} skill back on for Codex: remove the [[skills.config]] entry by name from ${c.short(file)}`)
        })
    } catch (e) {
      out.warnings.push(tr(`${c.short(file)} non leggibile: ${(e as Error).message}`, `${c.short(file)} is not readable: ${(e as Error).message}`))
    }
    for (const h of c.paths.orca.codexHomes) {
      const v = await readSkillToggle(path.join(h, 'config.toml'), name).catch(() => undefined)
      if ((v === false) !== off) out.orca.push({ copy: `Orca·Codex (account ${orcaId(h)})`, item: name, claude: false })
    }
  }
  return out
}

// ---------------- Skill incluse con Codex ----------------

export async function bundledSkillsEdits(c: ScopeCtx, value: ScopeValue): Promise<UserEdits> {
  const out: UserEdits = { edits: [], warnings: [], orca: [] }
  if (value === 'inherit') {
    out.warnings.push(tr('Skill incluse con Codex: scegli accese o spente', 'Skills bundled with Codex: choose on or off'))
    return out
  }
  const want = value === 'on'
  const file = path.join(c.paths.codex.home, 'config.toml')
  try {
    const table = await readTomlTable(file, ['skills', 'bundled'])
    const cur = table?.enabled !== false
    if (cur !== want) {
      const rest = Object.fromEntries(Object.entries(table ?? {}).filter(([k]) => k !== 'enabled'))
      out.edits.push({
        op: 'user',
        itemKey: CODEX_BUNDLED_KEY,
        auto: false,
        edit: { kind: 'toml', file, keys: ['skills', 'bundled'], value: want ? (Object.keys(rest).length ? rest : undefined) : { ...rest, enabled: false } },
        detail: want
          ? tr(`Riaccendi le skill incluse con Codex: togli enabled = false da [skills.bundled] in ${c.short(file)}`, `Turn the skills bundled with Codex back on: remove enabled = false from [skills.bundled] in ${c.short(file)}`)
          : tr(
              `Spegni le skill incluse con Codex (skills/.system) a livello utente ([skills.bundled] enabled = false in ${c.short(file)}): valgono in tutti i repo, la cartella resta`,
              `Turn off the skills bundled with Codex (skills/.system) for the user ([skills.bundled] enabled = false in ${c.short(file)}): applies in all repos, the folder stays`
            )
      })
    }
  } catch (e) {
    out.warnings.push(tr(`${c.short(file)} non leggibile: ${(e as Error).message}`, `${c.short(file)} is not readable: ${(e as Error).message}`))
  }
  for (const h of c.paths.orca.codexHomes) {
    const t = await readTomlTable(path.join(h, 'config.toml'), ['skills', 'bundled']).catch(() => undefined)
    if ((t?.enabled !== false) !== want) out.orca.push({ copy: `Orca·Codex (account ${orcaId(h)})`, item: tr('le skill incluse', 'the bundled skills'), claude: false })
  }
  return out
}

// ---------------- [[skills.config]] di Codex, per nome ----------------

const toggles = (t: Json): Json[] => (isObj(t.skills) && Array.isArray(t.skills.config) ? (t.skills.config as unknown[]).filter(isObj) : [])
const byName = (e: Json, name: string) => e.name === name && e.path === undefined

/** enabled dell'ultima voce [[skills.config]] per nome (come in Codex, l'ultima vince); undefined se non c'è. */
export async function readSkillToggle(file: string, name: string): Promise<boolean | undefined> {
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch {
    return undefined
  }
  return toggleIn(raw, name)
}

function toggleIn(raw: string, name: string): boolean | undefined {
  const t = raw.trim() ? (parseToml(raw) as Json) : {}
  const e = toggles(t).filter((x) => byName(x, name)).pop()
  return typeof e?.enabled === 'boolean' ? e.enabled : undefined
}

export function writeSkillToggle(file: string, name: string, enabled: boolean | undefined): Promise<void> {
  return rewrite(file, (raw) => {
    const t = raw.trim() ? (parseToml(raw) as Json) : {}
    const mine = toggles(t).filter((x) => byName(x, name))
    if (enabled === undefined ? !mine.length : mine.length === 1 && mine[0].enabled === enabled) return raw
    return setSkillToggle(raw, name, enabled)
  })
}

/**
 * Toglie le voci [[skills.config]] con name = <nome> e, se enabled è indicato, ne aggiunge una sola dopo l'ultima voce rimasta
 * (o in fondo al file): l'ultima voce vince, così prevale anche su una voce per percorso.
 * Il resto del file resta com'era; il risultato viene riletto per essere sicuri che sia cambiata solo quella voce.
 */
export function setSkillToggle(raw: string, name: string, enabled: boolean | undefined): string {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const lines = raw.length ? raw.split(/\r?\n/) : []
  const heads: { i: number; cfg: boolean }[] = []
  lines.forEach((l, i) => {
    const m = HEADER.exec(l)
    if (!m) return
    const keys = headerKeys(m[2])
    heads.push({ i, cfg: m[1] === '[[' && keys?.length === 2 && keys[0] === 'skills' && keys[1] === 'config' })
  })
  // Righe vuote e commenti in coda a un blocco appartengono a ciò che segue (es. il commento della tabella dopo): restano dove sono.
  const loose = (l: string) => l.trim() === '' || l.trim().startsWith('#')
  const blocks = heads.flatMap((h, k) => {
    if (!h.cfg) return []
    const end = k + 1 < heads.length ? heads[k + 1].i : lines.length
    let cEnd = end
    while (cEnd > h.i + 1 && loose(lines[cEnd - 1])) cEnd--
    let body: Json | undefined
    try {
      body = parseToml(lines.slice(h.i + 1, cEnd).join('\n')) as Json
    } catch {
      body = undefined
    }
    return [{ start: h.i, cEnd, end, mine: !!body && byName(body, name) }]
  })
  const drop = new Set<number>()
  for (const b of blocks.filter((x) => x.mine)) {
    for (let i = b.start; i < b.cEnd; i++) drop.add(i)
    for (let i = b.cEnd; i < b.end && lines[i].trim() === ''; i++) drop.add(i)
  }
  const block = enabled === undefined ? [] : ['[[skills.config]]', `name = ${JSON.stringify(name)}`, `enabled = ${enabled}`]
  const anchor = blocks.filter((b) => !b.mine).pop()
  const pos = anchor && block.length ? anchor.cEnd : -1
  const out: string[] = []
  lines.forEach((l, i) => {
    if (i === pos) out.push('', ...block, ...(l.trim() !== '' ? [''] : []))
    if (!drop.has(i)) out.push(l)
  })
  if (pos === lines.length) out.push('', ...block)
  if (block.length && pos < 0) {
    while (out.length && out[out.length - 1].trim() === '') out.pop()
    out.push(...(out.length ? [''] : []), ...block)
  }
  // Un solo a capo in fondo, se c'era (o se il file era vuoto).
  if (raw.endsWith('\n') || !raw.length) {
    while (out.length && out[out.length - 1].trim() === '') out.pop()
    if (out.length) out.push('')
  }
  const next = out.join(eol)
  verifySkillToggle(raw, next, name, enabled)
  return next
}

function verifySkillToggle(before: string, after: string, name: string, enabled: boolean | undefined): void {
  const fail = () =>
    new Error(
      tr(
        `il file TOML ha una forma che PolyContext non modifica in sicurezza ([[skills.config]] ${name}): aggiornalo a mano`,
        `the TOML file has a shape PolyContext cannot edit safely ([[skills.config]] ${name}): update it by hand`
      )
    )
  let a: Json
  let b: Json
  try {
    a = before.trim() ? (parseToml(before) as Json) : {}
    b = after.trim() ? (parseToml(after) as Json) : {}
  } catch {
    throw fail()
  }
  const strip = (t: Json) => {
    const s = isObj(t.skills) ? { ...t.skills } : {}
    delete s.config
    const r = { ...t }
    if (Object.keys(s).length) r.skills = s
    else delete r.skills
    return r
  }
  const want = [...toggles(a).filter((x) => !byName(x, name)), ...(enabled === undefined ? [] : [{ name, enabled }])]
  if (canonical(toggles(b)) !== canonical(want) || canonical(strip(a)) !== canonical(strip(b))) throw fail()
}
