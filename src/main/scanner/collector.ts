import { nativeMatcher } from '../core/native'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { CODEX_BUNDLED_OFF, CODEX_SKILL_OFF, isToolApp, type AppId, type Entity, type EntityStatus, type Instance, type ItemKind, type Level, type Location, type McpServerDef, type ScanIssue, type TokenWeight } from '@shared/types'
import { contentHash, exists, isDir, linkInfo, normalize, readText, sha256 } from '../core/fsutil'
import { maskDef } from '../core/secrets'
import { addWeights, estimateWeight } from '../core/tokens'
import { isTracked } from '../core/gitIndex'
import { isLoaded, isSyncedPlugin, pluginOffReason } from '@shared/budget'
import { tr } from '@shared/i18n'
import { originText, skillOrigin } from './origin'
import { mcpConfigHash, mcpShapeHash, parseFrontmatter, resolveInstructions, type ParsedMcp } from './parsers'

const SKILL_CONTAINERS = new Set(['synced', '.system'])
const SKIP_IN_SKILLS = new Set(['.trash', '.staging', 'node_modules', '.git'])

/** Percorso con la sola cartella dell'account di Orca (…/codex-accounts/<id>/…) al posto dell'id: uguale per le copie di account diversi. */
function withoutAccount(p: string, account: string): string {
  const n = normalize(p).toLowerCase()
  const seg = `${path.sep}${account.toLowerCase()}${path.sep}`
  const at = n.lastIndexOf(seg)
  return at < 0 ? n : `${n.slice(0, at)}${path.sep}*${path.sep}${n.slice(at + seg.length)}`
}

/** Copia che non si modifica a mano: la riscrive chi la distribuisce (sync di claude.ai, skill incluse con Codex, cache dei plugin). */
const managed = (i: Instance): boolean => i.kind === 'plugin' || i.source === 'poly-reference' || i.source === 'claude.ai' || i.source === 'system' || !!i.source?.startsWith('plugin:')

export interface SkillToggle {
  name?: string
  path?: string
  enabled: boolean
}

/** Accumula location e istanze durante la scansione. */
export class Collector {
  locations = new Map<string, Location>()
  instances: Instance[] = []
  private references = new Map<Instance, RegExpExecArray>()
  issues: ScanIssue[] = []
  /** Definizioni MCP con i segreti reali: restano nel main process per il profiler. */
  mcpDefs = new Map<string, McpServerDef>()

  constructor(private home: string) {}

  location(id: string, label: string, level: Level, p: string, consumers: AppId[], readonly = false, project?: string, account?: string): Location {
    const existing = this.locations.get(id)
    if (existing) return existing
    const loc: Location = { id, label, level, path: p, consumers, readonly, project }
    if (account) loc.account = account
    this.locations.set(id, loc)
    return loc
  }

  issue(p: string, message: string): void {
    this.issues.push({ path: p, message })
  }

  private id(kind: ItemKind, loc: Location, name: string, p: string): string {
    return sha256(`${kind}|${loc.id}|${name}|${p}`).slice(0, 16)
  }

  /**
   * Cartella di skill: ogni sottocartella con SKILL.md. Si scende solo nei contenitori noti
   * (`synced/<bucket>/` di Claude, `.system/` di Codex): le app non caricano skill annidate altrove.
   */
  async skillsDir(dir: string, loc: Location, opts: { source?: string; toggles?: SkillToggle[]; bundledOff?: boolean } = {}, inContainer = false): Promise<Instance[]> {
    const out: Instance[] = []
    let ents: import('node:fs').Dirent[]
    try {
      ents = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return out
    }
    for (const e of ents) {
      const sub = path.join(dir, e.name)
      if (SKIP_IN_SKILLS.has(e.name) || e.name.startsWith('.replaced-') || (opts.source === 'claude.ai' && e.name.startsWith('.'))) continue
      if (e.isSymbolicLink() && !(await isDir(sub))) {
        // Tipico: symlink relativo visto attraverso una junction (es. la home Claude di Orca).
        // fs.access su Windows controlla il reparse point, non il bersaglio: serve stat.
        const broken = await fs.stat(sub).then(
          () => false,
          () => true
        )
        if (broken) this.issue(sub, tr(`link non risolvibile da «${loc.label}»: la skill «${e.name}» non è visibile qui`, `link can't be resolved from «${loc.label}»: the skill «${e.name}» is not visible here`))
        continue
      }
      if (!e.isDirectory() && !e.isSymbolicLink()) continue
      if (await exists(path.join(sub, 'SKILL.md'))) {
        const inst = await this.skill(sub, loc, opts)
        if (inst) out.push(inst)
      } else if (inContainer || SKILL_CONTAINERS.has(e.name)) {
        const source = opts.source ?? (e.name === '.system' ? 'system' : e.name === 'synced' ? 'claude.ai' : undefined)
        // contenitore → bucket → skill: al massimo due livelli extra.
        out.push(...(await this.skillsDir(sub, loc, { ...opts, source }, !inContainer)))
      }
    }
    return out
  }

  async skill(dir: string, loc: Location, opts: { source?: string; toggles?: SkillToggle[]; bundledOff?: boolean } = {}): Promise<Instance | undefined> {
    const file = path.join(dir, 'SKILL.md')
    const text = await readText(file)
    if (text === undefined) return undefined
    const fm = parseFrontmatter(text)
    const name = fm.name ?? path.basename(dir)
    const { real, linked } = await linkInfo(dir)
    // Come Codex: le voci si applicano in ordine, l'ultima che corrisponde vince.
    const toggle = opts.toggles?.filter((t) => (t.name && t.name === name) || (t.path && normalize(t.path).startsWith(normalize(dir)))).pop()
    // [skills.bundled] enabled = false: Codex non carica le skill incluse, e [[skills.config]] non le riaccende.
    const bundledOff = opts.bundledOff && opts.source === 'system'
    const enabled = bundledOff ? false : toggle ? toggle.enabled : true
    const inst: Instance = {
      id: this.id('skill', loc, name, dir),
      kind: 'skill',
      name,
      locationId: loc.id,
      path: dir,
      realPath: real,
      linked,
      contentHash: contentHash(text),
      enabled,
      disabledReason: enabled ? undefined : bundledOff ? CODEX_BUNDLED_OFF : CODEX_SKILL_OFF,
      description: fm.description,
      // Sempre in contesto: solo nome e descrizione; il corpo si carica quando la skill viene invocata.
      weight: estimateWeight(`- ${name}: ${fm.description ?? ''}`),
      onDemandWeight: estimateWeight(fm.body),
      source: opts.source
    }
    const ref = linked && /^<!-- PolyContext skill reference v[12] ([a-f0-9]{64})(?: ([a-f0-9]{64}))? -->/.exec(fm.body)
    if (ref) {
      // Mirroring: il riferimento sta nell'archivio, a qualunque livello. Quello di Poly Bridge sta nei dati dell'app, solo nei progetti.
      const mirror = await exists(path.join(real, '..', '..', 'polycontext.yaml'))
      if (mirror || (loc.level === 'project' && path.basename(path.dirname(real)) === sha256(text))) {
        inst.source = 'poly-reference'
        if (mirror) inst.mirror = true
        this.references.set(inst, ref)
      }
    }
    if (loc.level === 'project') {
      // Skill locale: chi l'ha installata e se è versionata (per proporre di portarla fuori).
      const origin = originText((await skillOrigin(dir, text, loc.project)) ?? (linked ? await skillOrigin(real, text, loc.project) : undefined))
      if (origin) inst.origin = origin
      if ((await isTracked(dir)) || (linked && (await isTracked(real)))) inst.tracked = true
    }
    if (!fm.description) this.issue(file, tr('SKILL.md senza description nel frontmatter: il modello non sa quando usarla', "SKILL.md has no description in the frontmatter: the model doesn't know when to use it"))
    this.instances.push(inst)
    return inst
  }

  mcp(parsed: ParsedMcp[], loc: Location, source?: string): Instance[] {
    const out: Instance[] = []
    for (const p of parsed) {
      const hash = mcpConfigHash(p.def)
      // MCP di progetto: le app li avviano con la cartella del progetto come cwd.
      this.mcpDefs.set(hash, loc.project && !p.def.cwd ? { ...p.def, cwd: loc.project } : p.def)
      const inst: Instance = {
        id: this.id('mcp', loc, p.name, loc.path + (source ?? '')),
        kind: 'mcp',
        name: p.name,
        locationId: loc.id,
        path: loc.path,
        realPath: loc.path,
        linked: false,
        contentHash: mcpShapeHash(p.def),
        enabled: p.enabled,
        disabledReason: p.disabledReason,
        source,
        override: loc.level === 'project' ? p.override : undefined,
        mcp: maskDef(p.def),
        mcpConfigHash: hash,
        ...(p.alwaysLoad !== undefined && { alwaysLoad: p.alwaysLoad })
      }
      this.instances.push(inst)
      out.push(inst)
    }
    return out
  }

  async instructions(file: string, loc: Location, name?: string): Promise<Instance | undefined> {
    if (!(await exists(file))) return undefined
    const r = await resolveInstructions(file, this.home)
    const { real, linked } = await linkInfo(file)
    for (const m of r.missing) this.issue(file, tr(`import non trovato: @${m}`, `import not found: @${m}`))
    const inst: Instance = {
      id: this.id('instructions', loc, file, file),
      kind: 'instructions',
      name: name ?? path.basename(file),
      locationId: loc.id,
      path: file,
      realPath: real,
      linked,
      contentHash: contentHash(r.text),
      enabled: true,
      weight: estimateWeight(r.text),
      imports: r.imports
    }
    this.instances.push(inst)
    return inst
  }

  plugin(id: string, dir: string | undefined, loc: Location, enabled: boolean, children: Instance[], realDir?: string): Instance {
    const childSkills = children.filter((c) => c.kind === 'skill' && c.enabled)
    const nSkills = children.filter((c) => c.kind === 'skill').length
    const nMcp = children.filter((c) => c.kind === 'mcp').length
    const inst: Instance = {
      id: this.id('plugin', loc, id, dir ?? id),
      kind: 'plugin',
      name: id,
      locationId: loc.id,
      path: dir ?? loc.path,
      realPath: realDir ?? dir ?? loc.path,
      linked: !!realDir && !!dir && normalize(realDir) !== normalize(dir),
      contentHash: sha256(children.map((c) => `${c.kind}:${c.name}:${c.contentHash}`).sort().join('|')),
      enabled,
      disabledReason: enabled ? undefined : pluginOffReason(),
      weight: childSkills.length ? addWeights(childSkills.map((c) => c.weight)) : undefined,
      description: tr(`${nSkills} skill, ${nMcp} MCP`, `${nSkills} ${nSkills === 1 ? 'skill' : 'skills'}, ${nMcp} MCP`)
    }
    this.instances.push(inst)
    return inst
  }

  /**
   * Doppione vero: due copie accese, da posti diversi, che la stessa sessione carica insieme.
   * Stessa app (gli strumenti in sola lettura tengono la prima per nome), stesso account di Orca
   * o una copia senza account, e non due progetti diversi. Un plugin @synced e uno marketplace con lo stesso nome non
   * si caricano mai insieme (`shadowedPlugins`), qualunque siano le eccezioni dei progetti. Nemmeno due server MCP con lo
   * stesso nome fuori dai plugin: il client si collega una volta sola, con la definizione che prevale (`mcpRank`).
   */
  private loadedTwice(insts: Instance[]): boolean {
    const on = insts
      .filter(isLoaded)
      .map((i) => {
        const loc = this.locations.get(i.locationId)
        return {
          plugin: i.pluginName,
          synced: isSyncedPlugin(i.source ?? ''),
          namedMcp: i.kind === 'mcp' && !i.source?.startsWith('plugin:'),
          where: i.kind === 'mcp' ? i.id : normalize(i.realPath).toLowerCase(),
          apps: new Set((loc?.consumers ?? []).filter((a) => !isToolApp(a))),
          account: loc?.account,
          project: loc?.level === 'project' ? loc.project?.toLowerCase() : undefined
        }
      })
    return on.some((a, n) =>
      on.slice(n + 1).some(
        (b) =>
          a.where !== b.where &&
          !(a.plugin && a.plugin === b.plugin && a.synced !== b.synced) &&
          !(a.namedMcp && b.namedMcp) &&
          [...a.apps].some((x) => b.apps.has(x)) &&
          (!a.account || !b.account || a.account === b.account) &&
          (!a.project || !b.project || a.project === b.project)
      )
    )
  }

  /** Raggruppa le istanze in entità e calcola lo stato. */
  entities(rules?: string[]): Entity[] {
    // Una skill di progetto può essere scansionata dopo il suo riferimento.
    for (const [inst, ref] of this.references) {
      const source = this.instances.find(i => i.kind === 'skill' && i.name === inst.name && i.source !== 'poly-reference' &&
        sha256(normalize(i.path)) === ref[1])
      if (source) {
        inst.referenceTo = source.id
        inst.referenceStale = ref[2] !== source.contentHash
        inst.contentHash = source.contentHash
      }
    }
    const matches = nativeMatcher(this.home, rules)
    const groups = new Map<string, Instance[]>()
    for (const i of this.instances) {
      // Le istruzioni sono legate al loro file: non si confrontano per nome fra progetti.
      const key = i.kind === 'instructions' ? `${i.kind}:${normalize(i.realPath)}` : `${i.kind}:${i.name.toLowerCase()}`
      i.native = matches(key, i.path, i.source)
      const g = groups.get(key)
      if (g) g.push(i)
      else groups.set(key, [i])
    }
    for (const inst of this.references.keys()) if (inst.referenceTo) inst.native = this.instances.find(s => s.id === inst.referenceTo)?.native
    const out: Entity[] = []
    for (const [key, insts] of groups) {
      // La stessa copia in account diversi di Orca (stesso posto nella home, stesso contenuto) conta una volta sola:
      // ogni sessione usa un account, quindi le copie non si caricano mai insieme e non sono doppioni.
      const distinct = new Map<string, Instance>()
      // Un override di progetto non è una copia: resta fra le istanze, ma non si confronta.
      const defs = insts.filter((i) => !i.override)
      // Nemmeno la copia di un plugin @synced oscurato si confronta: resta visibile fra le istanze, ma a livello utente non si carica.
      const compared = defs.filter((i) => !i.shadowedBy)
      for (const i of compared) {
        const loc = this.locations.get(i.locationId)
        const k = loc?.account ? `${loc.consumers.join(',')}|${withoutAccount(i.path, loc.account)}|${i.contentHash}` : i.id
        if (!distinct.has(k)) distinct.set(k, i)
      }
      const copies = [...distinct.values()]
      const reals = new Set(copies.map((i) => normalize((i.referenceTo && insts.find(s => s.id === i.referenceTo)?.realPath) || i.realPath)))
      const hashes = new Set(copies.map((i) => i.contentHash))
      let status: EntityStatus = 'ok'
      const native = (defs.length ? defs : insts).every(i => i.native)
      const mixed = compared.some(i => i.native) && compared.some(i => !i.native)
      const nativeVariants = native && hashes.size > 1 && insts.some(i => i.source === 'system') && insts.some(i => i.source === 'claude.ai')
      if (mixed) status = hashes.size > 1 ? 'divergent' : 'duplicate'
      else if (!native && copies.length > 1) {
        const twice = this.loadedTwice(insts)
        // Copie che aggiorna il fornitore (claude.ai, incluse con Codex, plugin): se sono tutte così, nomi uguali
        // in app diverse sono prodotti diversi e non c'è niente da allineare. Divergono solo se la stessa app le carica insieme.
        if (hashes.size > 1) status = twice || copies.some((i) => !managed(i)) ? 'divergent' : 'ok'
        else if (twice) status = 'duplicate'
        // Copie identiche in app diverse (o in progetti diversi): ognuna ne carica una, nessun doppione in contesto.
        // Un server MCP è una voce di un file, non un collegamento: due voci dello stesso file hanno lo stesso percorso.
        else if (reals.size === 1 && insts[0].kind !== 'mcp') status = 'linked'
      }
      const apps = new Set<AppId>()
      for (const i of insts) if (isLoaded(i)) for (const a of this.locations.get(i.locationId)?.consumers ?? []) apps.add(a)
      const active = insts.filter((i) => isLoaded(i) && i.weight)
      const weight = active.reduce<TokenWeight | undefined>((m, i) => (!m || (i.weight?.openai ?? 0) > m.openai ? i.weight : m), undefined)
      out.push({ key, native, nativeVariants, kind: insts[0].kind, name: insts[0].name, status, apps: [...apps], instanceIds: insts.map((i) => i.id), weight })
    }
    return out.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
  }
}
