import { ALL_APPS, APP_LABELS, type AppId, type DriftNote, type Entity, type EntityStatus, type Inventory, type ScanIssue, type SkillUsage } from '@shared/types'
import { locale, tr } from '@shared/i18n'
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

const KIND: Record<Entity['kind'], string> = { skill: 'skill', mcp: tr('server MCP', 'MCP server'), instructions: tr('istruzioni', 'instructions'), plugin: 'plugin' }
/** Soggetto con l'articolo e accordo del verbo: «La skill … è», «Le istruzioni … sono». */
const SUBJECT: Record<Entity['kind'], { the: string; is: string; has: string }> = {
  skill: { the: tr('La skill', 'The skill'), is: tr('è', 'is'), has: tr('ha', 'has') },
  mcp: { the: tr('Il server MCP', 'The MCP server'), is: tr('è', 'is'), has: tr('ha', 'has') },
  plugin: { the: tr('Il plugin', 'The plugin'), is: tr('è', 'is'), has: tr('ha', 'has') },
  instructions: { the: tr('Le istruzioni', 'The instructions'), is: tr('sono', 'are'), has: tr('hanno', 'have') }
}
const MAX_LIST = 30

/** "A", "A e B", "A, B e C" (in inglese "A and B"). */
const and = (xs: string[]) => (xs.length < 2 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} ${tr('e', 'and')} ${xs.at(-1)}`)

/** Le app nominate per famiglia: le due di Orca diventano "Orca". */
export function appsPhrase(apps: AppId[]): string {
  const set = new Set(apps)
  const names = ALL_APPS.filter((a) => set.has(a) && !a.startsWith('orca-')).map((a) => APP_LABELS[a])
  if (set.has('orca-claude') && set.has('orca-codex')) names.push('Orca')
  else if (set.has('orca-claude')) names.push(APP_LABELS['orca-claude'])
  else if (set.has('orca-codex')) names.push(APP_LABELS['orca-codex'])
  return and(names)
}

const kTok = (n: number) => (n >= 1000 ? `${(n / 1000).toLocaleString(locale(), { maximumFractionDigits: 1 })}k` : String(n))

/** Elenco puntato, al massimo MAX_LIST righe. */
function bullets(lines: string[]): string {
  const shown = lines.slice(0, MAX_LIST).map((l) => `- ${l}`)
  if (lines.length > MAX_LIST) shown.push(tr(`- … e altri ${lines.length - MAX_LIST}`, `- … and ${lines.length - MAX_LIST} more`))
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
        ? tr(
            `Perché in ${APP_LABELS[doubled.app]} la skill «${doubled.doubleLoaded[0]}» è caricata due volte, e quale copia tengo?`,
            `Why is the skill “${doubled.doubleLoaded[0]}” loaded twice in ${APP_LABELS[doubled.app]}, and which copy should I keep?`
          )
        : tr(
            `Perché in ${APP_LABELS[doubled.app]} ${n} skill sono caricate due volte, e quali copie tengo?`,
            `Why are ${n} skills loaded twice in ${APP_LABELS[doubled.app]}, and which copies should I keep?`
          )
    )
  }

  const divergent = inv.entities.filter((e) => e.status === 'divergent')
  if (divergent.length === 1) {
    const where = appsPhrase(divergent[0].apps)
    out.push(
      tr(
        `«${divergent[0].name}» ha contenuti diversi fra ${where || 'più cartelle'}: quale versione tengo?`,
        `“${divergent[0].name}” has different contents across ${where || 'several folders'}: which version should I keep?`
      )
    )
  } else if (divergent.length > 1) {
    const where = appsPhrase([...new Set(divergent.flatMap((e) => e.apps))])
    out.push(
      tr(
        `Ho ${divergent.length} elementi divergenti${where ? ` fra ${where}` : ''}: quali conviene allineare per primi?`,
        `I have ${divergent.length} divergent items${where ? ` across ${where}` : ''}: which should I align first?`
      )
    )
  }

  // Il titolo della differenza nomina già gli strumenti coinvolti (es. «MCP utente diversi fra Claude e Orca · Claude»).
  if (inv.drift.length === 1) out.push(tr(`${inv.drift[0].title}: cosa conviene allineare?`, `${inv.drift[0].title}: what should I align?`))
  else if (inv.drift.length)
    out.push(
      tr(
        `${inv.drift.length} impostazioni non coincidono fra gli strumenti, per esempio «${inv.drift[0].title}»: cosa conviene allineare per primo?`,
        `${inv.drift.length} settings don’t match across the tools, for example “${inv.drift[0].title}”: what should I align first?`
      )
    )

  const heavy = budgets
    .map((b) => ({ app: b.app, n: isClaudeApp(b.app) ? b.total.claude : b.total.openai }))
    .sort((a, b) => b.n - a.n)[0]
  if (heavy && heavy.n > 0) {
    const other = apps.length === 2 ? APP_LABELS[apps.find((a) => a !== heavy.app)!] : null
    out.push(
      apps.length > 1
        ? tr(
            `${APP_LABELS[heavy.app]} carica ${kTok(heavy.n)} token a inizio sessione, più di ${other ?? 'tutte le altre'}: cosa pesa di più e cosa posso togliere?`,
            `${APP_LABELS[heavy.app]} loads ${kTok(heavy.n)} tokens at session start, more than ${other ?? 'all the others'}: what weighs the most and what can I remove?`
          )
        : tr(
            `${APP_LABELS[heavy.app]} carica ${kTok(heavy.n)} token a inizio sessione: cosa pesa di più e cosa posso togliere?`,
            `${APP_LABELS[heavy.app]} loads ${kTok(heavy.n)} tokens at session start: what weighs the most and what can I remove?`
          )
    )
  }

  const unused = unusedSkills(inv, usage)
  if (unused.length === 1) out.push(tr(`Posso spegnere «${unused[0].name}», che non uso da ${usage!.days} giorni?`, `Can I turn off “${unused[0].name}”, which I haven’t used in ${usage!.days} days?`))
  else if (unused.length)
    out.push(
      tr(
        `Quali delle ${unused.length} skill accese che non uso da ${usage!.days} giorni posso spegnere?`,
        `Which of the ${unused.length} skills that are on but unused for ${usage!.days} days can I turn off?`
      )
    )

  const project = topProject(inv, usage)
  if (project) out.push(tr(`Cosa mi suggerisci per ${project}, il progetto che uso di più?`, `What do you suggest for ${project}, the project I use the most?`))

  const dup = inv.entities.filter((e) => e.status === 'duplicate')
  if (dup.length === 1) out.push(tr(`«${dup[0].name}» è copiato identico in più cartelle: conviene unificarlo?`, `“${dup[0].name}” is copied identically in several folders: should I unify it?`))
  else if (dup.length) out.push(tr(`Conviene unificare i ${dup.length} elementi copiati identici in più cartelle?`, `Should I unify the ${dup.length} items copied identically in several folders?`))

  if (!out.length)
    out.push(
      apps.length
        ? tr(`Cosa c’è da sistemare nella configurazione di ${appsPhrase(apps)}?`, `What needs fixing in the ${appsPhrase(apps)} configuration?`)
        : tr('Cosa trova PolyContext su questo computer?', 'What does PolyContext find on this computer?')
    )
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
    tr(
      `In ${APP_LABELS[app]} ${names.length === 1 ? '1 skill è caricata' : `${names.length} skill sono caricate`} due volte con lo stesso nome:`,
      `In ${APP_LABELS[app]} ${names.length === 1 ? '1 skill is' : `${names.length} skills are`} loaded twice with the same name:`
    ),
    bullets(lines),
    '',
    tr('Per ognuna dimmi da dove arrivano le due copie, se sono uguali o diverse e quale conviene tenere.', 'For each one tell me where the two copies come from, whether they are the same or different, and which one to keep.'),
    tr('Poi preparami il piano per togliere i doppioni.', 'Then prepare the plan to remove the duplicates.')
  ].join('\n')
}

const STATUS_TEXT: Partial<Record<EntityStatus, { one: string; what: string; ask: string[] }>> = {
  divergent: {
    one: tr('un elemento divergente (stesso nome, contenuto diverso in più cartelle)', 'one divergent item (same name, different content in several folders)'),
    what: tr('elementi divergenti (stesso nome, contenuto diverso in più cartelle)', 'divergent items (same name, different content in several folders)'),
    ask: [
      tr('Per ognuno confronta le versioni, dimmi in cosa differiscono e quale conviene tenere come riferimento.', 'For each one compare the versions, tell me how they differ and which one to keep as the reference.'),
      tr('Raggruppa quelli che si risolvono allo stesso modo e comincia dai più pesanti.', 'Group the ones that are fixed the same way and start with the heaviest.'),
      tr('Aspetta che ti dica quali sistemare prima di preparare i piani.', 'Wait for me to tell you which ones to fix before preparing the plans.')
    ]
  },
  duplicate: {
    one: tr('un elemento duplicato (copie identiche in più cartelle)', 'one duplicate item (identical copies in several folders)'),
    what: tr('elementi duplicati (copie identiche in più cartelle)', 'duplicate items (identical copies in several folders)'),
    ask: [
      tr(
        'Dimmi quali conviene portare nell’archivio di PolyContext e collegare, al posto delle copie, e quali lasciare come sono.',
        'Tell me which ones to bring into the PolyContext library and link instead of the copies, and which to leave as they are.'
      ),
      tr('Aspetta che ti dica quali sistemare prima di preparare i piani.', 'Wait for me to tell you which ones to fix before preparing the plans.')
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
  const lines = list.map(({ e }) =>
    tr(
      `${e.name} (${KIND[e.kind]}, ${e.instanceIds.length} copie${e.apps.length ? `, acceso in ${appsPhrase(e.apps)}` : ''})`,
      `${e.name} (${KIND[e.kind]}, ${e.instanceIds.length} ${e.instanceIds.length === 1 ? 'copy' : 'copies'}${e.apps.length ? `, on in ${appsPhrase(e.apps)}` : ''})`
    )
  )
  const what = list.length === 1 ? t.one : `${list.length} ${t.what}`
  return [tr(`PolyContext segnala ${what}:`, `PolyContext reports ${what}:`), bullets(lines), '', ...t.ask].join('\n')
}

/** Un elemento dell'Inventario: le sue copie, con cartella, stato e hash. */
export function askEntity(inv: Inventory, e: Entity): string {
  const insts = instMap(inv)
  const locs = locMap(inv)
  const copies = e.instanceIds.map((id) => {
    const i = insts.get(id)!
    const l = locs.get(i.locationId)
    return `${l?.label ?? i.locationId}: ${i.path} (hash ${i.contentHash.slice(0, 8)}, ${i.enabled ? tr('acceso', 'on') : tr('spento', 'off')}${l?.readonly ? tr(', sola lettura', ', read-only') : ''})`
  })
  const k = SUBJECT[e.kind]
  const head =
    e.status === 'divergent'
      ? tr(
          `${k.the} «${e.name}» ${k.is} divergente: ${copies.length} copie con lo stesso nome e contenuto diverso.`,
          `${k.the} “${e.name}” ${k.is} divergent: ${copies.length} copies with the same name and different content.`
        )
      : tr(
          `${k.the} «${e.name}» ${k.has} ${copies.length} copie identiche in cartelle diverse.`,
          `${k.the} “${e.name}” ${k.has} ${copies.length} identical copies in different folders.`
        )
  const ask =
    e.status === 'divergent'
      ? tr(
          'Confronta le copie, dimmi in cosa differiscono e quale conviene tenere. Poi preparami il piano per allinearle.',
          'Compare the copies, tell me how they differ and which one to keep. Then prepare the plan to align them.'
        )
      : tr(
          'Dimmi se conviene portarlo nell’archivio di PolyContext e collegare le cartelle, invece di tenere le copie. Se sì, preparami il piano.',
          'Tell me whether to bring it into the PolyContext library and link the folders, instead of keeping the copies. If so, prepare the plan.'
        )
  return [head, tr('Copie:', 'Copies:'), bullets(copies), '', ask].join('\n')
}

/** Una differenza di configurazione fra strumenti (Dashboard, «Drift fra strumenti»). */
export function askDrift(d: DriftNote): string {
  return [
    tr(`PolyContext segnala una differenza fra strumenti: «${d.title}».`, `PolyContext reports a difference between tools: “${d.title}”.`),
    '',
    d.detail.trim(),
    '',
    d.paths.length ? `${tr('File coinvolti:', 'Files involved:')}\n${bullets(d.paths)}\n` : '',
    tr(
      'Spiegami cosa comporta e come conviene allinearla. I file interni di Orca sono in sola lettura: se serve cambiarli, dimmi cosa fare a mano.',
      'Explain what it means and how best to align it. Orca’s internal files are read-only: if they need changing, tell me what to do by hand.'
    )
  ]
    .filter((x, i, a) => x !== '' || a[i - 1] !== '')
    .join('\n')
}

/** Le segnalazioni della scansione (file illeggibili, configurazioni non valide). */
export function askIssues(issues: ScanIssue[]): string {
  return [
    tr(
      `La scansione di PolyContext ha ${issues.length === 1 ? 'una segnalazione' : `${issues.length} segnalazioni`}:`,
      `The PolyContext scan has ${issues.length === 1 ? 'one issue' : `${issues.length} issues`}:`
    ),
    bullets(issues.map((i) => `${i.message} — ${i.path}`)),
    '',
    tr('Dimmi quali sono problemi veri, cosa li causa e come si risolvono.', 'Tell me which are real problems, what causes them and how to fix them.')
  ].join('\n')
}

/**
 * La richiesta del valutatore di skill: quello che l'utente ha trovato (link, testo, video) e la portata,
 * in generale o per un progetto. Va nella casella della chat, la manda l'utente.
 */
export function scoutPrompt(material: string, project?: { path: string; name: string }): string {
  const what = material.trim()
  return [
    tr(
      'Ho trovato in rete queste skill (o un video, un post, una pagina che ne parla). Ci sono skill che possono servire nei miei lavori? Vale la pena installarle? Dimmi se si sovrappongono a quelle che ho già, quanto pesano e se sono sicure.',
      'I found these skills online (or a video, post or page about them). Are there skills that could help in my work? Are they worth installing? Tell me whether they overlap with the ones I already have, how heavy they are and whether they are safe.'
    ),
    '',
    what,
    '',
    project
      ? tr(`Valutale per il progetto ${project.name} (${project.path}): se le consigli, accese solo lì.`, `Evaluate them for the project ${project.name} (${project.path}): if you recommend them, on only there.`)
      : tr('Valutale in generale, per tutti i miei progetti.', 'Evaluate them in general, for all my projects.')
  ].join('\n')
}

/** Il segnaposto fra parentesi quadre di un esempio: si seleziona nella casella, così si incolla sopra. */
export const PLACEHOLDER = /\[[^\]\n]+\]/

/**
 * Esempi di richieste per la scheda del valutatore di skill, dal progetto più usato e dalla skill più usata.
 * Vanno nella casella della chat, con il segnaposto selezionato: li completa e li manda l'utente.
 */
export function scoutExamples({ inv, usage }: Pick<PromptData, 'inv' | 'usage'>): string[] {
  const project = topProject(inv, usage)
  // Solo skill che PolyContext vede installate: nelle cronologie ci sono anche comandi come /compact.
  const mine = new Set(inv.entities.filter((e) => e.kind === 'skill').map((e) => usageName(e.name)))
  const top = [...skillUseCounts(usage)].filter(([k]) => mine.has(k)).sort((a, b) => b[1].n - a[1].n)[0]?.[0]
  return [
    tr(
      'Ho visto questo video che consiglia delle skill: [incolla il link di Instagram, TikTok o YouTube]. Quali mi servono davvero, e si sovrappongono a quelle che ho già?',
      'I saw this video recommending some skills: [paste the Instagram, TikTok or YouTube link]. Which ones do I really need, and do they overlap with the ones I already have?'
    ),
    project
      ? tr(
          `Valuta questo repo di skill per il progetto ${project}: [incolla il link GitHub o skills.sh]. Se lo consigli, accendilo solo lì.`,
          `Evaluate this skill repo for the project ${project}: [paste the GitHub or skills.sh link]. If you recommend it, turn it on only there.`
        )
      : tr(
          'Valuta questo repo di skill: [incolla il link GitHub o skills.sh]. Vale la pena installarlo per tutti i progetti?',
          'Evaluate this skill repo: [paste the GitHub or skills.sh link]. Is it worth installing for all projects?'
        ),
    top
      ? tr(
          `Uso spesso la skill «${top}». Cerca sul web se c’è qualcosa di meglio o di più leggero che fa la stessa cosa, e valutalo prima di propormelo.`,
          `I often use the skill “${top}”. Search the web for something better or lighter that does the same thing, and evaluate it before proposing it.`
        )
      : tr(
          'Cerca sul web una skill per [cosa ti serve, per esempio scrivere test end-to-end] e valutala prima di propormela.',
          'Search the web for a skill to [what you need, for example write end-to-end tests] and evaluate it before proposing it.'
        ),
    tr(
      'Ti incollo lo screenshot di un post che consiglia delle skill: leggi i nomi, trovale e dimmi quali valgono la pena.',
      'Here is a screenshot of a post recommending some skills: read the names, find them and tell me which are worth it.'
    )
  ]
}
