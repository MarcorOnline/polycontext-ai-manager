import { ALL_APPS, APP_LABELS, type AppId, type DriftNote, type Entity, type EntityStatus, type Inventory, type ScanIssue, type SkillUsage } from '@shared/types'
import { appBudget, entityWeight, inProject, instMap, isClaudeApp, locMap, skillUseCounts, usageName, type ProfileMap } from '@shared/budget'

/**
 * Testi per l'assistente AI, costruiti da quello che PolyContext vede installato:
 * le domande iniziali della chat e le richieste dei pulsanti «Chiedi a Poly».
 * Non partono mai da sé: finiscono nella casella della chat e li manda l'utente.
 */

export interface PromptData {
  inv: Inventory
  profiles: ProfileMap
  usage?: SkillUsage
}

const KIND: Record<Entity['kind'], string> = { skill: 'skill', mcp: 'server MCP', instructions: 'istruzioni', plugin: 'plugin' }
/** Soggetto con l'articolo e accordo del verbo: «La skill … è», «Le istruzioni … sono». */
const SUBJECT: Record<Entity['kind'], { the: string; is: string; has: string }> = {
  skill: { the: 'La skill', is: 'è', has: 'ha' },
  mcp: { the: 'Il server MCP', is: 'è', has: 'ha' },
  plugin: { the: 'Il plugin', is: 'è', has: 'ha' },
  instructions: { the: 'Le istruzioni', is: 'sono', has: 'hanno' }
}
const MAX_LIST = 30

/** "A", "A e B", "A, B e C". */
const and = (xs: string[]) => (xs.length < 2 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} e ${xs.at(-1)}`)

/** Le app nominate per famiglia: le due di Orca diventano "Orca". */
export function appsPhrase(apps: AppId[]): string {
  const set = new Set(apps)
  const names = ALL_APPS.filter((a) => set.has(a) && !a.startsWith('orca-')).map((a) => APP_LABELS[a])
  if (set.has('orca-claude') && set.has('orca-codex')) names.push('Orca')
  else if (set.has('orca-claude')) names.push(APP_LABELS['orca-claude'])
  else if (set.has('orca-codex')) names.push(APP_LABELS['orca-codex'])
  return and(names)
}

const kTok = (n: number) => (n >= 1000 ? `${(n / 1000).toLocaleString('it-IT', { maximumFractionDigits: 1 })}k` : String(n))

/** Elenco puntato, al massimo MAX_LIST righe. */
function bullets(lines: string[]): string {
  const shown = lines.slice(0, MAX_LIST).map((l) => `- ${l}`)
  if (lines.length > MAX_LIST) shown.push(`- … e altri ${lines.length - MAX_LIST}`)
  return shown.join('\n')
}

/** Le app con almeno un elemento acceso: quelle installate e configurate su questo computer. */
function presentApps(inv: Inventory): AppId[] {
  const locs = locMap(inv)
  return ALL_APPS.filter((a) => inv.instances.some((i) => i.enabled && locs.get(i.locationId)?.consumers.includes(a)))
}

/** Skill accese in almeno un'app e mai usate nella finestra delle cronologie. */
function unusedSkills(inv: Inventory, usage: SkillUsage | undefined): Entity[] {
  if (!usage || usage.sessions.length < 5) return []
  const used = skillUseCounts(usage)
  return inv.entities.filter((e) => e.kind === 'skill' && e.apps.length > 0 && !used.has(usageName(e.name)))
}

/** Il progetto con più sessioni nella finestra delle cronologie. */
function topProject(inv: Inventory, usage: SkillUsage | undefined): string | null {
  if (!usage) return null
  let best: { name: string; n: number } | null = null
  for (const p of inv.projects) {
    const n = usage.sessions.filter((s) => inProject(s.cwd, p.path)).length
    if (n > 0 && (!best || n > best.n)) best = { name: p.name, n }
  }
  return best?.name ?? null
}

/** Le domande iniziali della chat: al massimo 4, dalle cose che PolyContext vede su questo computer. */
export function starters({ inv, profiles, usage }: PromptData): string[] {
  const out: string[] = []
  const apps = presentApps(inv)
  const budgets = apps.map((a) => appBudget(inv, profiles, a))

  const doubled = budgets.filter((b) => b.doubleLoaded.length).sort((a, b) => b.doubleLoaded.length - a.doubleLoaded.length)[0]
  if (doubled) {
    const n = doubled.doubleLoaded.length
    out.push(
      n === 1
        ? `Perché in ${APP_LABELS[doubled.app]} la skill «${doubled.doubleLoaded[0]}» è caricata due volte, e quale copia tengo?`
        : `Perché in ${APP_LABELS[doubled.app]} ${n} skill sono caricate due volte, e quali copie tengo?`
    )
  }

  const divergent = inv.entities.filter((e) => e.status === 'divergent')
  if (divergent.length === 1) out.push(`«${divergent[0].name}» ha contenuti diversi fra ${appsPhrase(divergent[0].apps) || 'più cartelle'}: quale versione tengo?`)
  else if (divergent.length > 1) {
    const where = appsPhrase([...new Set(divergent.flatMap((e) => e.apps))])
    out.push(`Ho ${divergent.length} elementi divergenti${where ? ` fra ${where}` : ''}: quali conviene allineare per primi?`)
  }

  // Il titolo della differenza nomina già gli strumenti coinvolti (es. «MCP utente diversi fra Claude e Orca · Claude»).
  if (inv.drift.length === 1) out.push(`${inv.drift[0].title}: cosa conviene allineare?`)
  else if (inv.drift.length) out.push(`${inv.drift.length} impostazioni non coincidono fra gli strumenti, per esempio «${inv.drift[0].title}»: cosa conviene allineare per primo?`)

  const heavy = budgets
    .map((b) => ({ app: b.app, n: isClaudeApp(b.app) ? b.total.claude : b.total.openai }))
    .sort((a, b) => b.n - a.n)[0]
  if (heavy && heavy.n > 0) {
    out.push(
      apps.length > 1
        ? `${APP_LABELS[heavy.app]} carica ${kTok(heavy.n)} token a inizio sessione, più di ${apps.length === 2 ? APP_LABELS[apps.find((a) => a !== heavy.app)!] : 'tutte le altre'}: cosa pesa di più e cosa posso togliere?`
        : `${APP_LABELS[heavy.app]} carica ${kTok(heavy.n)} token a inizio sessione: cosa pesa di più e cosa posso togliere?`
    )
  }

  const unused = unusedSkills(inv, usage)
  if (unused.length === 1) out.push(`Posso spegnere «${unused[0].name}», che non uso da ${usage!.days} giorni?`)
  else if (unused.length) out.push(`Quali delle ${unused.length} skill accese che non uso da ${usage!.days} giorni posso spegnere?`)

  const project = topProject(inv, usage)
  if (project) out.push(`Cosa mi suggerisci per ${project}, il progetto che uso di più?`)

  const dup = inv.entities.filter((e) => e.status === 'duplicate')
  if (dup.length === 1) out.push(`«${dup[0].name}» è copiato identico in più cartelle: conviene unificarlo?`)
  else if (dup.length) out.push(`Conviene unificare i ${dup.length} elementi copiati identici in più cartelle?`)

  if (!out.length) out.push(apps.length ? `Cosa c’è da sistemare nella configurazione di ${appsPhrase(apps)}?` : 'Cosa trova PolyContext su questo computer?')
  return out.slice(0, 4)
}

// ---------------- Pulsanti «Chiedi a Poly» ----------------

/** Skill caricate due volte con lo stesso nome in un'app. */
export function askDoubleLoaded(inv: Inventory, app: AppId, names: string[]): string {
  const insts = instMap(inv)
  const locs = locMap(inv)
  const lines = names.map((n) => {
    const where = inv.entities
      .filter((x) => x.kind === 'skill' && x.name.toLowerCase() === n.toLowerCase())
      .flatMap((x) => x.instanceIds.map((id) => insts.get(id)))
      .filter((i) => i?.enabled && locs.get(i.locationId)?.consumers.includes(app))
      .map((i) => `${locs.get(i!.locationId)?.label}${i!.source ? ` · ${i!.source}` : ''}`)
    return where.length ? `${n} (${[...new Set(where)].join('; ')})` : n
  })
  return [
    `In ${APP_LABELS[app]} ${names.length === 1 ? '1 skill è caricata' : `${names.length} skill sono caricate`} due volte con lo stesso nome:`,
    bullets(lines),
    '',
    'Per ognuna dimmi da dove arrivano le due copie, se sono uguali o diverse e quale conviene tenere.',
    'Poi preparami il piano per togliere i doppioni.'
  ].join('\n')
}

const STATUS_TEXT: Partial<Record<EntityStatus, { one: string; what: string; ask: string[] }>> = {
  divergent: {
    one: 'un elemento divergente (stesso nome, contenuto diverso in più cartelle)',
    what: 'elementi divergenti (stesso nome, contenuto diverso in più cartelle)',
    ask: [
      'Per ognuno confronta le versioni, dimmi in cosa differiscono e quale conviene tenere come riferimento.',
      'Raggruppa quelli che si risolvono allo stesso modo e comincia dai più pesanti.',
      'Aspetta che ti dica quali sistemare prima di preparare i piani.'
    ]
  },
  duplicate: {
    one: 'un elemento duplicato (copie identiche in più cartelle)',
    what: 'elementi duplicati (copie identiche in più cartelle)',
    ask: [
      'Dimmi quali conviene portare nell’archivio di PolyContext e collegare, al posto delle copie, e quali lasciare come sono.',
      'Aspetta che ti dica quali sistemare prima di preparare i piani.'
    ]
  }
}

/** Tutti gli elementi con lo stato dato, i più pesanti per primi. */
export function askStatus({ inv, profiles }: PromptData, status: 'divergent' | 'duplicate'): string {
  const t = STATUS_TEXT[status]!
  const list = inv.entities
    .filter((e) => e.status === status)
    .map((e) => ({ e, w: entityWeight(e, inv, profiles)?.openai ?? 0 }))
    .sort((a, b) => b.w - a.w)
  const lines = list.map(({ e }) => `${e.name} (${KIND[e.kind]}, ${e.instanceIds.length} copie${e.apps.length ? `, acceso in ${appsPhrase(e.apps)}` : ''})`)
  return [`PolyContext segnala ${list.length === 1 ? t.one : `${list.length} ${t.what}`}:`, bullets(lines), '', ...t.ask].join('\n')
}

/** Un elemento dell'Inventario: le sue copie, con cartella, stato e hash. */
export function askEntity(inv: Inventory, e: Entity): string {
  const insts = instMap(inv)
  const locs = locMap(inv)
  const copies = e.instanceIds.map((id) => {
    const i = insts.get(id)!
    const l = locs.get(i.locationId)
    return `${l?.label ?? i.locationId}: ${i.path} (hash ${i.contentHash.slice(0, 8)}, ${i.enabled ? 'acceso' : 'spento'}${l?.readonly ? ', sola lettura' : ''})`
  })
  const k = SUBJECT[e.kind]
  const head =
    e.status === 'divergent'
      ? `${k.the} «${e.name}» ${k.is} divergente: ${copies.length} copie con lo stesso nome e contenuto diverso.`
      : `${k.the} «${e.name}» ${k.has} ${copies.length} copie identiche in cartelle diverse.`
  const ask =
    e.status === 'divergent'
      ? 'Confronta le copie, dimmi in cosa differiscono e quale conviene tenere. Poi preparami il piano per allinearle.'
      : 'Dimmi se conviene portarlo nell’archivio di PolyContext e collegare le cartelle, invece di tenere le copie. Se sì, preparami il piano.'
  return [head, 'Copie:', bullets(copies), '', ask].join('\n')
}

/** Una differenza di configurazione fra strumenti (Dashboard, «Drift fra strumenti»). */
export function askDrift(d: DriftNote): string {
  return [
    `PolyContext segnala una differenza fra strumenti: «${d.title}».`,
    '',
    d.detail.trim(),
    '',
    d.paths.length ? `File coinvolti:\n${bullets(d.paths)}\n` : '',
    'Spiegami cosa comporta e come conviene allinearla. I file interni di Orca sono in sola lettura: se serve cambiarli, dimmi cosa fare a mano.'
  ]
    .filter((x, i, a) => x !== '' || a[i - 1] !== '')
    .join('\n')
}

/** Le segnalazioni della scansione (file illeggibili, configurazioni non valide). */
export function askIssues(issues: ScanIssue[]): string {
  return [
    `La scansione di PolyContext ha ${issues.length === 1 ? 'una segnalazione' : `${issues.length} segnalazioni`}:`,
    bullets(issues.map((i) => `${i.message} — ${i.path}`)),
    '',
    'Dimmi quali sono problemi veri, cosa li causa e come si risolvono.'
  ].join('\n')
}
