import { promises as fs } from 'node:fs'
import { DEFAULT_NATIVE } from './native'
import { CLAUDE_FACTOR } from './tokens'
import os from 'node:os'
import path from 'node:path'
import { LANG_SETTINGS } from '@shared/i18n'
import { isProbeEngine, COPILOT_EFFORTS, COPILOT_ENGINES, DEFAULT_EXCLUDES, TOOL_APPS, TOOL_CHOICES, VIDEO_COOKIE_BROWSERS, type CopilotEffort, type CopilotEngine, type Settings } from '@shared/types'
import { CLOUD_REPO } from '@shared/cloud'

export const DEFAULT_SETTINGS: Settings = {
  native: DEFAULT_NATIVE,
  keep: [],
  agentGuide: true,
  agentGuideStatus: 'pending',
  onboarded: false,
  projectRoots: [],
  excludeDirs: DEFAULT_EXCLUDES,
  hiddenTools: [],
  openCodeProbe: false,
  copilotProbe: false,
  cursorProbe: false,
  antigravityProbe: false,
  maxDepth: 6,
  scanIntervalMin: 30,
  autostart: true,
  autostartDelaySec: 120,
  mcpTimeoutSec: 8,
  claudeEstimateFactor: CLAUDE_FACTOR,
  ssotPath: path.join(os.homedir(), 'polycontext'),
  sync: { watch: true, autoRealign: true, notify: true },
  // Motore, modello e ragionamento si scelgono nella chat del copilota, dai modelli che offre il motore installato.
  // I piani a basso rischio si applicano senza chiedere (decisione di Marco: l'app parte a piena potenza); chi non li vuole spegne l'impostazione.
  copilot: { engine: 'claude', model: null, effort: null, autoApply: true },
  mascot: true,
  autoCheckUpdates: true,
  language: 'auto',
  scout: { videoCookies: '', agentSkill: true, agentSkillOffered: false },
  skillProbe: { engine: 'all', claude: [], codex: [] },
  // Spento finché l'utente non collega un repo; da lì l'applicazione automatica parte accesa (docs/CLOUD.md).
  cloud: { repo: null, auto: true, pcName: '', excluded: [], allowed: {} }
}

const clamp = (v: number, lo: number, hi: number, d: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d)

function sanitize(raw: Settings): Settings {
  // `ai` (provider e modelli con chiave API) è delle versioni prima del copilota con il Claude Code installato.
  const { ai: _old, ...s } = raw as Settings & { ai?: unknown }
  const effort = COPILOT_EFFORTS.includes(s.copilot.effort as CopilotEffort) ? s.copilot.effort : null
  const accounts = (v: unknown): string[] => Array.isArray(v)
    ? [...new Set(v.filter(x => typeof x === 'string' && !x.includes('@')))]
    : typeof v === 'string' && v && !v.includes('@') ? [v] : []
  const uniq = (xs: string[]) => [...new Map(xs.filter(Boolean).map((x) => [process.platform === 'win32' ? x.toLowerCase() : x, x.trim()])).values()]
  const hiddenTools = Array.isArray(s.hiddenTools) ? TOOL_CHOICES.filter((t) => s.hiddenTools.includes(t)) : []
  return {
    ...s,
    native: Array.isArray(s.native) ? s.native.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()) : DEFAULT_NATIVE,
    keep: Array.isArray(s.keep) ? [...new Set(s.keep.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x.replace(/^!\s*/, '')))] : [],
    copilot: {
      engine: COPILOT_ENGINES.includes(s.copilot.engine as CopilotEngine) ? s.copilot.engine : 'claude',
      model: typeof s.copilot.model === 'string' && s.copilot.model ? s.copilot.model : null,
      effort,
      autoApply: s.copilot.autoApply !== false
    },
    ssotPath: path.resolve(s.ssotPath || DEFAULT_SETTINGS.ssotPath),
    projectRoots: uniq(s.projectRoots.map((r) => path.resolve(r))),
    excludeDirs: uniq(s.excludeDirs),
    hiddenTools,
    maxDepth: clamp(s.maxDepth, 1, 12, DEFAULT_SETTINGS.maxDepth),
    scanIntervalMin: clamp(s.scanIntervalMin, 5, 1440, DEFAULT_SETTINGS.scanIntervalMin),
    autostartDelaySec: clamp(s.autostartDelaySec, 0, 1800, DEFAULT_SETTINGS.autostartDelaySec),
    mcpTimeoutSec: clamp(s.mcpTimeoutSec, 2, 60, DEFAULT_SETTINGS.mcpTimeoutSec),
    claudeEstimateFactor: Number.isFinite(s.claudeEstimateFactor) ? Math.min(2, Math.max(1, s.claudeEstimateFactor)) : DEFAULT_SETTINGS.claudeEstimateFactor,
    agentGuide: s.agentGuide !== false,
    agentGuideStatus: s.agentGuideStatus === 'ready' || s.agentGuideStatus === 'partial' ? s.agentGuideStatus : 'pending',
    mascot: s.mascot !== false,
    autoCheckUpdates: s.autoCheckUpdates !== false,
    scout: {
      videoCookies: VIDEO_COOKIE_BROWSERS.includes(s.scout?.videoCookies) ? s.scout.videoCookies : '',
      agentSkill: s.scout?.agentSkill !== false,
      agentSkillOffered: s.scout?.agentSkillOffered === true
    },
    cloud: {
      repo: typeof s.cloud?.repo === 'string' && CLOUD_REPO.test(s.cloud.repo) ? s.cloud.repo : null,
      auto: s.cloud?.auto !== false,
      pcName: typeof s.cloud?.pcName === 'string' ? s.cloud.pcName.replace(/\s+/g, ' ').trim().slice(0, 60) : '',
      excluded: Array.isArray(s.cloud?.excluded) ? [...new Set(s.cloud.excluded.filter((x) => typeof x === 'string' && x))].sort() : [],
      allowed: Object.fromEntries(Object.entries(s.cloud?.allowed ?? {}).filter(([, v]) => typeof v === 'string'))
    },
    cursorProbe: s.cursorProbe === true && !hiddenTools.includes('cursor'),
    antigravityProbe: s.antigravityProbe === true && !hiddenTools.includes('antigravity'),
    copilotProbe: s.copilotProbe === true && !hiddenTools.includes('copilot'),
    openCodeProbe: s.openCodeProbe === true && !hiddenTools.includes('opencode'),
    skillProbe: {
      engine: isProbeEngine(s.skillProbe?.engine) ? s.skillProbe.engine : 'all',
      claude: accounts(s.skillProbe?.claude),
      codex: accounts(s.skillProbe?.codex),
      ...Object.fromEntries(TOOL_APPS.flatMap(f => {
        const ids = accounts(s.skillProbe?.[f])
        return ids.length ? [[f, ids]] : []
      }))
    },
    language: LANG_SETTINGS.includes(s.language) ? s.language : 'auto'
  }
}

/**
 * Formato del file. Dal 2 `copilot.autoApply: false` è una scelta dell'utente: la 0.8.6 lo salvava come default,
 * quindi nei file di prima l'applicazione automatica si riaccende.
 * 3: il fattore di stima di Claude passa da 1,25 (il valore di partenza di prima, troppo basso) a quello misurato.
 */
const FORMAT = 3

export class SettingsStore {
  private current: Settings = DEFAULT_SETTINGS

  constructor(private file: string) {}

  async load(): Promise<Settings> {
    try {
      const raw = JSON.parse(await fs.readFile(this.file, 'utf8')) as Partial<Settings> & { format?: number }
      const format = raw.format ?? 1
      const old = format < 2 ? { autoApply: true } : {}
      if (format < 3 && raw.claudeEstimateFactor === 1.25) delete raw.claudeEstimateFactor
      this.current = sanitize({ ...DEFAULT_SETTINGS, ...raw, copilot: { ...DEFAULT_SETTINGS.copilot, ...(raw.copilot ?? {}), ...old }, sync: { ...DEFAULT_SETTINGS.sync, ...(raw.sync ?? {}) }, scout: { ...DEFAULT_SETTINGS.scout, ...(raw.scout ?? {}) }, cloud: { ...DEFAULT_SETTINGS.cloud, ...(raw.cloud ?? {}) } })
    } catch {
      this.current = { ...DEFAULT_SETTINGS }
    }
    return this.current
  }

  get(): Settings {
    return this.current
  }

  async update(patch: Partial<Settings>): Promise<{ prev: Settings; next: Settings }> {
    const prev = this.current
    this.current = sanitize({ ...prev, ...patch, copilot: { ...prev.copilot, ...(patch.copilot ?? {}) }, sync: { ...prev.sync, ...(patch.sync ?? {}) }, scout: { ...prev.scout, ...(patch.scout ?? {}) }, cloud: { ...prev.cloud, ...(patch.cloud ?? {}) } })
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    await fs.writeFile(this.file, JSON.stringify({ ...this.current, format: FORMAT }, null, 2))
    return { prev, next: this.current }
  }
}
