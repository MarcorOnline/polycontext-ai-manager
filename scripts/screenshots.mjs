// Rifà le immagini dei README (docs/images) da una home finta: `npm run build && node scripts/screenshots.mjs`.
// L'app parte con un ambiente costruito da zero, che punta solo alla home finta; prima di copiare le immagini si controlla
// che nessun dato raccolto nomini un percorso fuori da lì. Con `--keep` la home finta resta, per guardare tutti gli scatti.
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const electron = createRequire(import.meta.url)('electron')
const win = process.platform === 'win32'
// Il percorso finisce nelle immagini: deve essere neutro, senza il nome utente.
const demo = win ? path.join(process.env.PUBLIC ?? 'C:\\Users\\Public', 'polycontext-demo') : '/tmp/polycontext-demo'

// Immagine del README → scatto di devSnapshot (in inglese le schede hanno il nome tradotto). La chat di Poly col piano
// non c'è: il motore finto risponde solo in italiano, quindi l'anteprima del piano è quella degli interruttori.
const SHOTS = { dashboard: '00b-dashboard', items: '02-elementi', projects: '04-progetti', plan: '13-progetti-suggerimenti-anteprima' }
const SHOTS_EN = { ...SHOTS, items: '02-items', projects: '04-projects' }

const now = Date.now()
const iso = (daysAgo, minutes = 0) => new Date(now - daysAgo * 86_400_000 + minutes * 60_000).toISOString()

async function write(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2))
}

const skill = (dir, name, description, body) =>
  write(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`)

// Testo di riempimento: dà alle skill un peso credibile nel conto del contesto.
const steps = (topic, n) => Array.from({ length: n }, (_, i) => `${i + 1}. Check the ${topic} step ${i + 1}, record the outcome and move on only when it is verified.`).join('\n')

const USER_SKILLS = [
  ['pdf', 'Read, merge, split and fill PDF files. Use when a task involves a .pdf document.', 60],
  ['docx', 'Create and edit Word documents with styles, tables and tracked changes.', 90],
  ['code-review', 'Review a diff for bugs, missing tests and risky changes before merging.', 35],
  ['release-notes', 'Write release notes from the commits since the last tag.', 20],
  ['commit-helper', 'Write a clear commit message from the staged diff.', 12],
  ['slide-deck', 'Build a short presentation from an outline or a report.', 70]
]

const PROJECTS = [
  { name: 'acme-shop', files: { 'composer.json': '{"require":{"laravel/framework":"^12.0"}}', artisan: '<?php\n' }, about: 'Online shop built with Laravel.', skills: [['laravel-conventions', 'Project conventions for controllers, jobs and tests.', 30], ['checkout-testing', 'Run and read the checkout end-to-end tests.', 18]] },
  { name: 'trail-map', files: { 'package.json': '{"name":"trail-map","dependencies":{"react":"^19.0.0"}}', 'src/App.tsx': 'export const App = () => null\n' }, about: 'Hiking trails on an interactive map (React).', skills: [['map-tiles', 'Generate and check map tiles.', 22]] },
  { name: 'weather-bot', files: { 'pyproject.toml': '[project]\nname = "weather-bot"\n', 'bot.py': 'print("forecast")\n' }, about: 'Chat bot that sends the daily forecast (Python).', skills: [['forecast-format', 'Format forecasts for chat messages.', 14]] },
  { name: 'docs-site', files: { 'package.json': '{"name":"docs-site","devDependencies":{"astro":"^5.0.0"}}' }, about: 'Public documentation site.', skills: [] }
]

async function buildHome(home, userData, lang) {
  const at = (...p) => path.join(home, ...p)
  const roots = at('source', 'repos')

  await write(at('.claude', 'CLAUDE.md'), `# Working agreements\n\n- Keep changes small and tested.\n- Never commit secrets.\n${steps('review', 10)}\n`)
  await write(at('.codex', 'AGENTS.md'), '# Working agreements\n\n- Keep changes small and tested.\n- Never commit secrets.\n')
  for (const [name, description, n] of USER_SKILLS) await skill(at('.claude', 'skills'), name, description, steps(name, n))
  // Una divergenza (pdf, due righe in più in Codex) e un doppione identico (release-notes).
  await skill(at('.agents', 'skills'), 'pdf', USER_SKILLS[0][1], steps('pdf', 60) + '\n\nAlways keep the original file.\nCheck the page count after merging.')
  await skill(at('.agents', 'skills'), 'release-notes', USER_SKILLS[3][1], steps('release-notes', 20))

  const plugins = [['team-toolkit', [['incident-report', 'Write an incident report from logs and notes.', 25], ['onboarding-guide', 'Draft an onboarding guide for a new teammate.', 30]]], ['design-kit', [['ui-checklist', 'Check a screen for spacing, contrast and states.', 40]]], ['api-lab', [['api-contract', 'Compare an API with its published contract.', 25]]]]
  const installed = {}
  for (const [name, skills] of plugins) {
    const dir = at('.claude', 'plugins', 'cache', 'acme-tools', name, '1.2.0')
    await write(path.join(dir, '.claude-plugin', 'plugin.json'), { name, version: '1.2.0', description: `${name} plugin` })
    for (const [s, description, n] of skills) await skill(path.join(dir, 'skills'), s, description, steps(s, n))
    installed[`${name}@acme-tools`] = [{ scope: 'user', installPath: dir, version: '1.2.0' }]
  }
  // Il marketplace offre anche a Codex design-kit (già su tutti e due, in archivio) e api-lab (solo in Claude: si propone). team-toolkit resta in mirroring.
  const market = at('.claude', 'plugins', 'marketplaces', 'acme-tools')
  await write(path.join(market, '.claude-plugin', 'marketplace.json'), { name: 'acme-tools', owner: { name: 'Acme' }, plugins: ['design-kit', 'api-lab'].map((name) => ({ name, source: `./${name}` })) })
  for (const name of ['design-kit', 'api-lab']) {
    const dir = at('.claude', 'plugins', 'cache', 'acme-tools', name, '1.2.0')
    await write(path.join(dir, '.codex-plugin', 'plugin.json'), { name, version: '1.2.0', description: `${name} plugin` })
    if (name === 'api-lab') await write(path.join(dir, '.mcp.json'), { mcpServers: { 'api-mock': { command: 'npx', args: ['-y', '@acme/api-mock'] } } })
    await fs.cp(dir, path.join(market, name), { recursive: true })
  }
  await write(at('.claude', 'plugins', 'known_marketplaces.json'), { 'acme-tools': { source: { source: 'github', repo: 'acme/tools' }, installLocation: market } })
  await fs.cp(path.join(market, 'design-kit'), at('.codex', 'plugins', 'cache', 'acme-tools', 'design-kit', '1.2.0'), { recursive: true })
  await write(at('.claude', 'plugins', 'installed_plugins.json'), { version: 2, plugins: installed })
  await write(at('.claude', 'settings.json'), { enabledPlugins: Object.fromEntries(Object.keys(installed).map((id) => [id, true])) })

  // Archivio di Poly: due skill locali spostate lì e una del plugin in mirroring, con i collegamenti degli agenti.
  const library = at('polycontext')
  const link = async (name, ...agents) => {
    for (const dir of agents) {
      await fs.mkdir(dir, { recursive: true })
      await fs.rm(path.join(dir, name), { recursive: true, force: true })
      await fs.symlink(path.join(library, 'skills', name), path.join(dir, name), 'junction')
    }
  }
  for (const [name, description, n] of USER_SKILLS.filter(([name]) => ['docx', 'slide-deck'].includes(name))) {
    await skill(path.join(library, 'skills'), name, description, steps(name, n))
    await link(name, at('.claude', 'skills'), at('.agents', 'skills'))
  }
  const [guide, guideText] = plugins[0][1][1]
  await write(path.join(library, 'skills', guide, 'SKILL.md'), `---\nname: ${guide}\ndescription: ${guideText}\n---\n<!-- PolyContext skill reference v2 ${'0'.repeat(64)} ${'0'.repeat(64)} -->\n\nRead and follow the original skill.\n`)
  await link(guide, at('.agents', 'skills'))
  await write(path.join(library, 'polycontext.yaml'), `version: 1
skills:
  docx: { targets: [claude, agents] }
  slide-deck: { targets: [claude, agents] }
  ${guide}: { targets: [agents], mirror: { from: claude, source: plugin:team-toolkit@acme-tools } }
instructions: {}
mcp: {}
repos: {}
plugins:
  design-kit@acme-tools: { targets: [claude, codex] }
`)

  // Server MCP senza segreti: comandi e indirizzi inventati, che nessuno avvia.
  await write(at('.claude.json'), {
    mcpServers: {
      issues: { command: 'npx', args: ['-y', '@acme/issues-mcp'] },
      'docs-search': { type: 'http', url: 'https://mcp.example.com/docs' }
    }
  })
  await write(at('.codex', 'config.toml'), '[plugins."design-kit@acme-tools"]\nenabled = true\n\n[marketplaces.acme-tools]\nsource_type = "git"\nsource = "https://github.com/acme/tools.git"\n\n[mcp_servers.issues]\ncommand = "npx"\nargs = ["-y", "@acme/issues-mcp"]\n\n[mcp_servers.browser]\ncommand = "npx"\nargs = ["-y", "@acme/browser-mcp"]\n')

  for (const p of PROJECTS) {
    const dir = path.join(roots, p.name)
    await fs.mkdir(path.join(dir, '.git', 'info'), { recursive: true })
    await write(path.join(dir, 'AGENTS.md'), `# ${p.name}\n\n${p.about}\n\n${steps(p.name, 8)}\n`)
    await write(path.join(dir, 'CLAUDE.md'), '@AGENTS.md\n')
    for (const [file, content] of Object.entries(p.files)) await write(path.join(dir, file), content)
    for (const [name, description, n] of p.skills) await skill(path.join(dir, '.claude', 'skills'), name, description, steps(name, n))
  }
  // Lo stesso code-review anche nel progetto: Claude lo carica due volte (un duplicato).
  await skill(path.join(roots, 'acme-shop', '.claude', 'skills'), USER_SKILLS[2][0], USER_SKILLS[2][1], steps('code-review', 35))
  await write(path.join(roots, 'acme-shop', '.mcp.json'), { mcpServers: { database: { command: 'npx', args: ['-y', '@acme/database-mcp'] } } })

  // Cronologie minime: solo nomi di skill, cartelle, orari e conteggi di token.
  for (const [i, p] of PROJECTS.entries()) {
    const cwd = path.join(roots, p.name)
    for (let s = 0; s < 8 - i; s++) {
      const id = `demo-${p.name}-${s}`
      const base = { sessionId: id, cwd, entrypoint: 'cli' }
      const used = p.skills[0]?.[0] ?? 'release-notes'
      const lines = [
        { ...base, type: 'user', timestamp: iso(s + 1), message: { role: 'user', content: 'Demo request' } },
        { ...base, type: 'assistant', timestamp: iso(s + 1, 1), message: { id: `${id}-m`, model: 'claude-opus-5-5', usage: { input_tokens: 2100, cache_creation_input_tokens: 21000 + i * 1800, cache_read_input_tokens: 0 }, content: [{ type: 'tool_use', name: 'Skill', input: { skill: s % 2 ? 'code-review' : used } }] } }
      ]
      await write(at('.claude', 'projects', p.name, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
    }
  }

  await write(path.join(userData, 'settings.json'), {
    format: 3,
    onboarded: true,
    language: lang,
    projectRoots: [roots],
    // Senza Orca finto la sua colonna resterebbe vuota.
    hiddenTools: ['orca'],
    ssotPath: at('polycontext'),
    autostart: false,
    mascot: false,
    autoCheckUpdates: false,
    sync: { watch: false, autoRealign: false, notify: false },
    scout: { videoCookies: '', agentSkill: true, agentSkillOffered: true }
  })
}

/** Solo le variabili che servono: niente CLAUDE_CONFIG_DIR, CODEX_HOME, ORCA_*, token o PATH di questa sessione. */
function demoEnv(home) {
  const system = process.env.SystemRoot ?? 'C:\\Windows'
  const keep = ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'DISPLAY', 'WAYLAND_DISPLAY']
  return {
    ...Object.fromEntries(keep.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : []))),
    PATH: win ? [path.join(system, 'System32'), system].join(path.delimiter) : '/usr/bin:/bin',
    USERNAME: 'demo',
    USER: 'demo',
    USERPROFILE: home,
    HOME: home,
    HOMEDRIVE: home.slice(0, 2),
    HOMEPATH: home.slice(2),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    ProgramData: path.join(home, 'ProgramData'),
    ProgramFiles: path.join(home, 'ProgramFiles'),
    TEMP: path.join(home, 'tmp'),
    TMP: path.join(home, 'tmp'),
    TMPDIR: path.join(home, 'tmp'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_STATE_HOME: path.join(home, '.local', 'state')
  }
}

/** Ogni percorso assoluto nei JSON raccolti dall'app sta nella home finta, e il nome utente vero non compare. */
async function assertOnlyDemo(userData, home) {
  const norm = (s) => s.replaceAll('\\', '/').toLowerCase()
  const inside = norm(home)
  const user = os.userInfo().username.toLowerCase()
  const bad = new Set()
  let paths = 0
  const visit = (v) => {
    if (typeof v === 'string') {
      if (norm(v).includes(`/users/${user}`) || norm(v).includes(`/home/${user}`)) bad.add(v)
      for (const m of norm(v).matchAll(/(?<![a-z0-9])[a-z]:\/[^"'\n|<>*?]*/g)) {
        paths++
        if (!m[0].startsWith(inside)) bad.add(v)
      }
      if (!win && v.startsWith('/')) {
        paths++
        if (!v.startsWith(home)) bad.add(v)
      }
    } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) (visit(k), visit(x))
  }
  for (const f of await fs.readdir(userData, { recursive: true })) {
    if (!f.endsWith('.json') || /(^|[\\/])(Cache|Code Cache|GPUCache|DawnCache|Network|Local Storage|Session Storage)[\\/]/.test(f)) continue
    try {
      visit(JSON.parse(await fs.readFile(path.join(userData, f), 'utf8')))
    } catch {
      // non è JSON: file interni di Chromium
    }
  }
  if (!paths) throw new Error('Nessun percorso nei dati raccolti: la scansione non è avvenuta.')
  if (bad.size) throw new Error(`Dati fuori dalla home finta:\n${[...bad].slice(0, 20).join('\n')}`)
  console.log(`  ${paths} percorsi controllati, tutti sotto ${home}`)
}

async function run(lang) {
  const home = path.join(demo, 'home')
  const userData = path.join(demo, 'data')
  const shots = path.join(demo, 'shots-' + lang)
  await fs.rm(home, { recursive: true, force: true })
  await fs.rm(userData, { recursive: true, force: true })
  await buildHome(home, userData, lang)
  await fs.mkdir(path.join(home, 'tmp'), { recursive: true })
  console.log(`Scatti (${lang})…`)
  const r = spawnSync(electron, ['.', '--force-device-scale-factor=1', '--force-dark-mode'], {
    cwd: repo,
    stdio: 'inherit',
    timeout: 300_000,
    env: { ...demoEnv(home), POLYCONTEXT_USERDATA: userData, POLYCONTEXT_SNAPSHOT_DIR: shots, POLYCONTEXT_FAKE_COPILOT: '1' }
  })
  if (r.status !== 0) throw new Error(`Electron è uscito con ${r.status ?? r.signal}`)
  await assertOnlyDemo(userData, home)
  const out = path.join(repo, 'docs', 'images')
  await fs.mkdir(out, { recursive: true })
  for (const [name, shot] of Object.entries(lang === 'en' ? SHOTS_EN : SHOTS)) {
    const file = path.join(out, `${name}-${lang}.png`)
    await fs.copyFile(path.join(shots, shot + '.png'), file)
    console.log(`  docs/images/${name}-${lang}.png ${Math.round((await fs.stat(file)).size / 1024)} KB`)
  }
}

const marker = path.join(demo, '.polycontext-demo')
// Si cancella solo una cartella creata da questo script.
if (await fs.stat(demo).catch(() => null)) {
  if (!(await fs.stat(marker).catch(() => null))) throw new Error(`${demo} esiste e non è di questo script: spostala o cancellala.`)
  await fs.rm(demo, { recursive: true, force: true })
}
await write(marker, '')
try {
  for (const lang of ['en', 'it']) await run(lang)
} finally {
  if (process.argv.includes('--keep')) console.log(`Home finta tenuta in ${demo}: cancellala dopo averla guardata.`)
  else await fs.rm(demo, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
}
