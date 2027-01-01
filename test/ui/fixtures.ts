// Impostazioni e inventari finti delle prove delle viste. Percorsi inventati: nessuna lettura del disco.
import { vi } from 'vitest'
import type { Ctx } from '../../src/renderer/src/App'
import type { Inventory, Settings } from '../../src/shared/types'

export const settings = (patch: Partial<Settings> = {}): Settings => ({
  keep: [],
  agentGuide: true,
  agentGuideStatus: 'ready',
  onboarded: true,
  projectRoots: ['/finto/repos'],
  excludeDirs: [],
  hiddenTools: [],
  maxDepth: 4,
  scanIntervalMin: 30,
  autostart: false,
  autostartDelaySec: 0,
  mcpTimeoutSec: 8,
  claudeEstimateFactor: 1.2,
  ssotPath: '/finto/polycontext',
  sync: { watch: false, autoRealign: false, notify: false },
  copilot: { engine: 'claude', model: null, effort: null, autoApply: false },
  mascot: false,
  autoCheckUpdates: false,
  language: 'auto',
  scout: { videoCookies: '', agentSkill: true, agentSkillOffered: true },
  openCodeProbe: false,
  copilotProbe: false,
  cursorProbe: false,
  antigravityProbe: false,
  skillProbe: { engine: 'all', claude: [], codex: [] },
  cloud: { repo: null, auto: true, pcName: '', excluded: [], allowed: {} },
  ...patch
})

export const emptyInventory = (): Inventory => ({
  scannedAt: '2026-01-01T00:00:00Z',
  durationMs: 1,
  platform: 'linux',
  locations: [],
  instances: [],
  entities: [],
  projects: [],
  issues: [],
  drift: []
})

const instance = (id: string, kind: Inventory['instances'][number]['kind'], name: string, locationId: string) => ({
  id, kind, name, locationId, path: `/finto/${id}`, realPath: `/finto/${id}`, linked: false, contentHash: id.repeat(8), enabled: true
})

/** Una skill utente divergente, un server MCP di progetto e un plugin. */
export const smallInventory = (): Inventory => ({
  ...emptyInventory(),
  locations: [
    { id: 'utente', label: 'Claude · utente', level: 'user', path: '/finto/claude', consumers: ['claude'], readonly: false },
    { id: 'codex', label: 'Codex · utente', level: 'user', path: '/finto/codex', consumers: ['codex'], readonly: false },
    { id: 'demo', label: 'demo', level: 'project', path: '/finto/repos/demo', consumers: ['claude'], readonly: false, project: '/finto/repos/demo' }
  ],
  instances: [
    instance('a', 'skill', 'revisione', 'utente'),
    instance('b', 'skill', 'revisione', 'codex'),
    { ...instance('c', 'mcp', 'documenti', 'demo'), mcp: { name: 'documenti', transport: 'stdio' as const, command: 'finto' }, mcpConfigHash: 'h' },
    instance('d', 'plugin', 'attrezzi@negozio', 'utente')
  ],
  entities: [
    { key: 'skill:revisione', kind: 'skill', name: 'revisione', status: 'divergent', apps: ['claude', 'codex'], instanceIds: ['a', 'b'], weight: { openai: 100, claude: 120, claudeExact: false } },
    { key: 'mcp:documenti', kind: 'mcp', name: 'documenti', status: 'ok', apps: ['claude'], instanceIds: ['c'] },
    { key: 'plugin:attrezzi@negozio', kind: 'plugin', name: 'attrezzi@negozio', status: 'ok', apps: ['claude'], instanceIds: ['d'] }
  ],
  projects: [{ path: '/finto/repos/demo', name: 'demo', root: '/finto/repos', isGit: true, markers: ['.git'], locationIds: ['demo'] }]
})

export const context = (patch: Partial<Ctx> = {}): Ctx => ({
  info: { version: '1.0.0', platform: 'linux', isPackaged: false, userDataPath: '/finto/dati', suggestedRoots: [], installedTools: [], assistantAtStart: false, lang: 'it' },
  settings: settings(),
  inventory: smallInventory(),
  status: { running: false },
  profiles: new Map(),
  running: new Set(),
  probes: { stopping: false, notice: '', run: vi.fn(async () => undefined), stop: vi.fn() },
  saveSettings: vi.fn(async (p) => settings(p)),
  profile: vi.fn(),
  goto: vi.fn(),
  ask: vi.fn(),
  setFocus: vi.fn(),
  ...patch
})
