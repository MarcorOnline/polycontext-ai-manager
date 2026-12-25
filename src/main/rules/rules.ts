import { promises as fs } from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import { USAGE_DAYS, type Rule, type RulesChange, type RulesInfo, type RuleWhen } from '@shared/types'
import { tr } from '@shared/i18n'

/**
 * Regole dei suggerimenti per progetto: ~/polycontext/rules.yaml, accanto a polycontext.yaml (versionato con git).
 * Le scrive il copilota (M4) tramite piano; le regole non scrivono mai nulla, propongono.
 * Se il file manca o non è valido vale la regola predefinita sull'uso delle skill.
 */

export const RULES_FILE = 'rules.yaml'
/** Finestra delle cronologie lette: unused non può andare oltre. */
export const MAX_UNUSED_DAYS = USAGE_DAYS

export const DEFAULT_RULES: Rule[] = [{ name: 'Skill mai usate', off: ['skill:*'], unused: USAGE_DAYS, minSessions: 5 }]

const KEY = /^(skill|mcp|plugin):\S+$/
const WHEN_KEYS = ['files', 'extensions', 'keywords', 'path'] as const
const RULE_KEYS = new Set(['name', 'when', 'unless', 'on', 'off', 'unused', 'minSessions', 'except'])

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function strings(v: unknown, where: string, errors: string[]): string[] | undefined {
  if (v === undefined) return undefined
  const list = typeof v === 'string' ? [v] : v
  if (!Array.isArray(list) || list.some((x) => typeof x !== 'string' || !x.trim())) {
    errors.push(tr(`${where}: serve una lista di testi`, `${where}: expected a list of strings`))
    return undefined
  }
  return list.map((x: string) => x.trim())
}

function keys(v: unknown, where: string, errors: string[]): string[] | undefined {
  const list = strings(v, where, errors)
  for (const k of list ?? []) if (!KEY.test(k)) errors.push(tr(`${where}: "${k}" non è un elemento (skill:<nome>, mcp:<nome>, plugin:<id>, anche con *)`, `${where}: "${k}" is not an item (skill:<name>, mcp:<name>, plugin:<id>, wildcards allowed)`))
  return list
}

function when(v: unknown, where: string, errors: string[]): RuleWhen | undefined {
  if (v === undefined) return undefined
  if (!isObj(v)) {
    errors.push(tr(`${where}: serve un oggetto con files, extensions, keywords o path`, `${where}: expected an object with files, extensions, keywords or path`))
    return undefined
  }
  const out: RuleWhen = {}
  for (const k of Object.keys(v)) if (!(WHEN_KEYS as readonly string[]).includes(k)) errors.push(tr(`${where}: chiave sconosciuta "${k}"`, `${where}: unknown key "${k}"`))
  for (const k of WHEN_KEYS) {
    const list = strings(v[k], `${where}.${k}`, errors)
    if (list?.length) out[k] = k === 'extensions' ? list.map((e) => e.replace(/^\*?\./, '').toLowerCase()) : list
  }
  if (!Object.keys(out).length) errors.push(tr(`${where}: nessuna condizione`, `${where}: no condition`))
  return out
}

/** Valida il contenuto di rules.yaml. Rigida: le chiavi sconosciute sono errori (il file lo scrive il copilota, un refuso va visto). */
export function parseRules(text: string): Rule[] {
  const raw: unknown = YAML.parse(text)
  const errors: string[] = []
  if (!isObj(raw)) throw new Error(tr('serve un oggetto con version e rules', 'expected an object with version and rules'))
  if (raw.version !== undefined && raw.version !== 1) errors.push(tr(`version ${String(raw.version)} non supportata (solo 1)`, `version ${String(raw.version)} not supported (only 1)`))
  for (const k of Object.keys(raw)) if (k !== 'version' && k !== 'rules') errors.push(tr(`chiave sconosciuta "${k}"`, `unknown key "${k}"`))
  if (!Array.isArray(raw.rules)) throw new Error(tr('rules: serve una lista di regole', 'rules: expected a list of rules'))
  const rules: Rule[] = []
  raw.rules.forEach((r: unknown, i: number) => {
    const at = tr(`regola ${i + 1}`, `rule ${i + 1}`)
    if (!isObj(r)) {
      errors.push(tr(`${at}: serve un oggetto`, `${at}: expected an object`))
      return
    }
    const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : undefined
    const w = name ? tr(`regola "${name}"`, `rule "${name}"`) : at
    if (!name) errors.push(tr(`${at}: manca name`, `${at}: name is missing`))
    for (const k of Object.keys(r)) if (!RULE_KEYS.has(k)) errors.push(tr(`${w}: chiave sconosciuta "${k}"`, `${w}: unknown key "${k}"`))
    const rule: Rule = { name: name ?? at, when: when(r.when, `${w}.when`, errors), unless: when(r.unless, `${w}.unless`, errors), on: keys(r.on, `${w}.on`, errors), off: keys(r.off, `${w}.off`, errors), except: keys(r.except, `${w}.except`, errors) }
    if (!rule.on?.length && !rule.off?.length) errors.push(tr(`${w}: serve on o off`, `${w}: on or off is required`))
    if (r.unused !== undefined) {
      if (!Number.isInteger(r.unused) || (r.unused as number) < 1 || (r.unused as number) > MAX_UNUSED_DAYS) errors.push(tr(`${w}.unused: giorni da 1 a ${MAX_UNUSED_DAYS} (la finestra delle cronologie lette)`, `${w}.unused: days from 1 to ${MAX_UNUSED_DAYS} (the window of chat history read)`))
      else rule.unused = r.unused as number
      if (rule.on?.length) errors.push(tr(`${w}: unused vale solo con off`, `${w}: unused only works with off`))
    }
    if (r.minSessions !== undefined) {
      if (!Number.isInteger(r.minSessions) || (r.minSessions as number) < 1) errors.push(tr(`${w}.minSessions: serve un intero da 1 in su`, `${w}.minSessions: expected an integer of 1 or more`))
      else if (rule.unused === undefined) errors.push(tr(`${w}: minSessions vale solo con unused`, `${w}: minSessions only works with unused`))
      else rule.minSessions = r.minSessions as number
    }
    for (const k of Object.keys(rule) as (keyof Rule)[]) if (rule[k] === undefined) delete rule[k]
    rules.push(rule)
  })
  if (errors.length) throw new Error(errors.join('; '))
  return rules
}

const HEADER = [
  '# Regole dei suggerimenti per progetto di PolyContext (formato in docs/INTERRUTTORI.md).',
  '# Le scrive l’assistente AI di PolyContext tramite piano, con anteprima e backup: sullo stesso elemento vince la prima regola.',
  ''
].join('\n')

/** Testo di rules.yaml per queste regole, nella forma della validazione (chiavi in ordine, estensioni senza punto). */
export function rulesYaml(rules: Rule[]): string {
  return HEADER + YAML.stringify({ version: 1, rules }, { lineWidth: 0 })
}

/** La regola come la vede la validazione, per confrontarla; se non è valida, così com'è. */
function canon(r: Rule): string {
  try {
    return JSON.stringify(parseRules(YAML.stringify({ rules: [r] }))[0])
  } catch {
    return JSON.stringify(r)
  }
}

export interface RulesEdit {
  rules: Rule[]
  added: string[]
  changed: string[]
  removed: string[]
  /** name citati in remove o order che non ci sono. */
  missing: string[]
  reordered: boolean
}

/** Applica una modifica proposta alle regole attuali, senza validarla: la validazione è parseRules sul testo che ne esce. */
export function editRules(base: Rule[], change: RulesChange): RulesEdit {
  let rules = [...base]
  const out: Omit<RulesEdit, 'rules' | 'reordered'> = { added: [], changed: [], removed: [], missing: [] }
  for (const name of change.remove ?? []) {
    const i = rules.findIndex((r) => r.name === name)
    if (i < 0) out.missing.push(name)
    else {
      rules.splice(i, 1)
      out.removed.push(name)
    }
  }
  for (const r of change.set ?? []) {
    const i = rules.findIndex((x) => x.name === r.name)
    if (i < 0) {
      rules.push(r)
      out.added.push(r.name)
    } else if (canon(rules[i]) !== canon(r)) {
      rules[i] = r
      if (!out.added.includes(r.name) && !out.changed.includes(r.name)) out.changed.push(r.name)
    }
  }
  let reordered = false
  if (change.order?.length) {
    const first: Rule[] = []
    for (const n of change.order) {
      const r = rules.find((x) => x.name === n)
      if (!r) out.missing.push(n)
      else if (!first.includes(r)) first.push(r)
    }
    const next = [...first, ...rules.filter((r) => !first.includes(r))]
    reordered = next.some((r, i) => r !== rules[i])
    rules = next
  }
  return { rules, ...out, reordered }
}

export async function loadRules(root: string): Promise<RulesInfo> {
  const file = path.join(root, RULES_FILE)
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { file, exists: false, rules: DEFAULT_RULES, builtin: true }
    return { file, exists: true, rules: DEFAULT_RULES, builtin: true, error: (e as Error).message }
  }
  try {
    return { file, exists: true, rules: parseRules(text), builtin: false }
  } catch (e) {
    return { file, exists: true, rules: DEFAULT_RULES, builtin: true, error: tr(`${RULES_FILE} non valido: ${(e as Error).message}`, `${RULES_FILE} is not valid: ${(e as Error).message}`) }
  }
}

/** Glob → espressione regolare, senza maiuscole: ** attraversa le cartelle, * e ? no. Separatori \ e / equivalenti. */
export function globRe(glob: string): RegExp {
  const g = glob.replace(/\\/g, '/')
  let re = ''
  for (let i = 0; i < g.length; i++) {
    const ch = g[i]
    if (ch === '*' && g[i + 1] === '*') {
      i++
      if (g[i + 1] === '/') {
        i++
        re += '(?:.*/)?'
      } else re += '.*'
    } else if (ch === '*') re += '[^/]*'
    else if (ch === '?') re += '[^/]'
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, 'i')
}

export const hasWildcard = (g: string) => /[*?]/.test(g)

/** La chiave dell'elemento (skill:x, mcp:x, plugin:x) corrisponde a uno dei modelli. */
export function keyMatches(key: string, patterns: string[] | undefined): boolean {
  return !!patterns?.some((p) => globRe(p).test(key))
}
