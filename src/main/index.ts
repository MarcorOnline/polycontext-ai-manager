import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, shell, Tray } from 'electron'
import { isProbeEngine } from '@shared/types'
import type { BridgeTarget, AdoptRequest, CopilotImageInput, ScopeChange, Settings, ToolAppId } from '@shared/types'
import trayIconPath from '../../resources/tray.png?asset'
import appIconPath from '../../resources/icon.png?asset'
import { applyAutostart, launchedAtLogin } from './autostart'
import { exists } from './core/fsutil'
import { Diagnostics } from './core/diagnostics'
import { withToolDirs } from './core/toolPath'
import { probeProfiles } from './profiler/orcaProfiles'
import { resolvePaths, suggestProjectRoots } from './paths/resolver'
import { CopilotError } from './copilot/chat'
import { confirmText } from './console/console'
import { AppService } from './service'
import { UpdateChecker } from './updates'
import { Mascot } from './mascot/mascot'
import { lang, locale, tr } from '@shared/i18n'
import { type ConsoleRequest } from '@shared/console'

let win: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false
let service: AppService
let updates: UpdateChecker
let mascot: Mascot | null = null

// macOS e Linux: avviata da Finder o dal Dock l'app riceve un PATH minimo. Servono le cartelle dove stanno
// Codex, node, npx e uvx per il copilota e il profiler MCP (src/main/core/toolPath.ts).
if (process.platform !== 'win32') process.env.PATH = withToolDirs(process.env.PATH)

// Solo sviluppo: cartella dati separata (test, snapshot) senza toccare quella reale.
if (!app.isPackaged && process.env.POLYCONTEXT_USERDATA) app.setPath('userData', process.env.POLYCONTEXT_USERDATA)
const diagnostics = new Diagnostics(app.getPath('userData'), app.getVersion())

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  diagnostics.record('app', 'start')
  process.on('uncaughtExceptionMonitor', (error) => diagnostics.record('app', 'error', { error }))
  app.on('render-process-gone', (_event, _contents, details) => {
    if (details.reason !== 'clean-exit') diagnostics.record('renderer', 'error', { exitCode: details.exitCode })
  })
  app.on('will-quit', () => diagnostics.record('app', 'done'))
  app.on('second-instance', () => showWindow())
  void app.whenReady().then(start).catch((error) => {
    diagnostics.record('app', 'error', { error })
    throw error
  })
}

/** La conferma di ogni comando della chat. Predefinito sempre Annulla: un Invio battuto altrove non deve confermare. */
async function confirmCommand(req: ConsoleRequest): Promise<boolean> {
  const opts = {
    type: 'warning' as const,
    title: 'PolyContext',
    ...confirmText(req),
    buttons: [tr('Annulla', 'Cancel'), tr('Esegui e invia a Poly', 'Run and send to Poly')],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  }
  const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
  return r.response === 1
}

async function confirmRepo(root: string, file: string): Promise<boolean> {
  const opts = {
    type: 'question' as const,
    title: 'PolyContext',
    message: tr('Consentire a Poly di accedere a questo progetto?', 'Allow Poly to access this project?'),
    detail: [
      root,
      tr(`Richiesta per ${file}`, `Requested for ${file}`),
      tr('Finché questa chat resta aperta, Poly potrà leggere i file di testo del progetto e condividerli con il modello AI. Potrà proporre modifiche anche a skill, script e hook. Vedrai le differenze e deciderai tu cosa applicare.',
        'While this chat stays open, Poly can read project text files and share them with the AI model. It can propose changes to skills, scripts and hooks. You’ll see the diff and choose what to apply.')
    ].join('\n\n'),
    buttons: [tr('Nega', 'Deny'), tr('Consenti per questa chat', 'Allow for this chat')],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  }
  const result = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
  return result.response === 1
}

/** `claude mcp` avvia i server locali approvati: il consenso è una finestra di sistema, che il modello e il renderer non possono saltare. */
async function confirmMcp(where: string, commands: string[]): Promise<boolean> {
  const shown = commands.length > 12 ? [...commands.slice(0, 12), tr(`… e altri ${commands.length - 12}`, `… and ${commands.length - 12} more`)] : commands
  const opts = {
    type: 'question' as const,
    title: 'PolyContext',
    message: tr('Chiedere a Claude Code lo stato dei server MCP?', 'Ask Claude Code for the status of the MCP servers?'),
    detail: [
      tr(`Cartella: ${where}`, `Folder: ${where}`),
      shown.length
        ? tr(`Claude Code può avviare per qualche secondo questi server, se li hai già approvati:\n${shown.join('\n')}`, `Claude Code may start these servers for a few seconds, if you have already approved them:\n${shown.join('\n')}`)
        : tr('Claude Code contatta i server remoti già approvati. Nessun server locale da avviare.', 'Claude Code contacts the remote servers you have already approved. No local servers to start.')
    ].join('\n\n'),
    buttons: [tr('Annulla', 'Cancel'), tr('Verifica', 'Check')],
    defaultId: 1,
    cancelId: 0,
    noLink: true
  }
  const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
  return r.response === 1
}

/**
 * Avvia l'installer scaricato e chiude l'app, solo su clic. Windows: installazione silenziosa nella stessa cartella
 * e riavvio dell'app (parametri di electron-builder). macOS: apre il dmg, l'app si trascina a mano in Applicazioni.
 */
async function installUpdate(): Promise<void> {
  if (!app.isPackaged) return
  if (service.copilot.state(true).status === 'running') {
    const opts = {
      type: 'question' as const,
      title: 'PolyContext',
      message: tr('Poly sta ancora rispondendo. Aggiornare adesso?', 'Poly is still replying. Update now?'),
      detail: tr('L’aggiornamento chiude PolyContext e interrompe la risposta in corso.', 'Updating closes PolyContext and stops the current reply.'),
      buttons: [tr('Aspetta', 'Wait'), tr('Aggiorna adesso', 'Update now')],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    }
    const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
    if (r.response !== 1) return
  }
  const started = await updates.install(async (file) => {
    await service.sync.idle()
    if (process.platform === 'darwin') {
      const error = await shell.openPath(file)
      if (error) throw new Error(error)
      return
    }
    await new Promise<void>((resolve, reject) => {
      const child = spawn(file, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore' })
      child.once('error', reject)
      child.once('spawn', () => {
        child.unref()
        resolve()
      })
    })
  })
  if (!started) return
  quitting = true
  app.quit()
}

async function start(): Promise<void> {
  app.setAppUserModelId('dev.polycontext.manager')
  // Solo sviluppo: POLYCONTEXT_FAKE_COPILOT=1 sostituisce Claude Code con un motore finto (snapshot della UI).
  const fake = !app.isPackaged && process.env.POLYCONTEXT_FAKE_COPILOT === '1' ? (await import('./copilot/fake')).fakeCopilot((t, r, p) => service.copilot.addPlan(t, r, p, true), (t) => service.copilot.askSetup(t), (q, o) => service.copilot.addChoice(q, o)) : undefined
  service = new AppService(app.getPath('userData'), { packaged: app.isPackaged, diagnostics, version: app.getVersion(), copilot: { confirmRepo, ...fake }, systemLanguages: app.getPreferredSystemLanguages(), confirmMcp, confirmCommand, openUrl: (url) => shell.openExternal(url) })
  await service.init()
  updates = new UpdateChecker(app.getVersion(), (status) => {
    send('ev:updates', status)
    if (!quitting) refreshTray()
  }, path.join(app.getPath('userData'), 'updates'), diagnostics)
  registerIpc()
  forwardEvents()
  createTray()

  const s = service.settings.get()
  updates.setAutomatic(app.isPackaged && s.onboarded && s.autoCheckUpdates)
  await applyAutostart(s.autostart).catch(() => undefined)

  if (launchedAtLogin() && s.onboarded) {
    // Avvio di sistema: niente finestra, priorità bassa, prima scansione dopo il ritardo configurato.
    try {
      os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // non disponibile su alcuni sistemi
    }
    service.schedule(s.autostartDelaySec)
    service.cloud.start((s.autostartDelaySec + 60) * 1000)
  } else if (snapshotDir()) {
    showWindow()
    const { runSnapshot } = await import('./devSnapshot')
    await runSnapshot(win!, snapshotDir()!, () => service.scanNow(), mascot!, () => {
      quitting = true
      app.quit()
    })
  } else {
    showWindow()
    if (s.onboarded) {
      const last = service.getStatus().lastScanAt
      const stale = !last || Date.now() - Date.parse(last) > s.scanIntervalMin * 60_000
      if (stale) void service.scanNow()
      else service.schedule()
    }
    service.cloud.start()
  }
  // macOS: un clic sull'icona nel Dock riapre la finestra chiusa (resta in tray). Registrato qui,
  // dopo l'avvio, perché all'accesso al sistema l'app parte senza finestra.
  app.on('activate', (_e, hasVisibleWindows) => {
    if (!hasVisibleWindows) showWindow()
  })
}

// La finestra chiusa resta in tray: il monitoraggio continua in background.
app.on('window-all-closed', () => undefined)
app.on('before-quit', () => {
  quitting = true
  updates?.setAutomatic(false)
  service?.dispose()
})

function createWindow(): BrowserWindow {
  const w = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: 'PolyContext',
    icon: appIconPath,
    autoHideMenuBar: true,
    backgroundColor: '#0f1115',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  w.on('ready-to-show', () => w.show())
  w.on('focus', () => updates.returned())
  w.on('close', (e) => {
    if (!quitting) {
      e.preventDefault()
      w.hide()
    }
  })
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  w.webContents.on('will-navigate', (e, url) => {
    if (!process.env.ELECTRON_RENDERER_URL || !url.startsWith(process.env.ELECTRON_RENDERER_URL)) e.preventDefault()
  })
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) void w.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void w.loadFile(path.join(__dirname, '../renderer/index.html'))
  return w
}

function inBackground(): boolean {
  return !win || win.isDestroyed() || !win.isVisible() || win.isMinimized() || !win.isFocused()
}

function showWindow(): void {
  if (!win || win.isDestroyed()) win = createWindow()
  else {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
}

function createTray(): void {
  const img = nativeImage.createFromPath(trayIconPath)
  tray = new Tray(img.resize({ width: 16, height: 16 }))
  tray.setToolTip('PolyContext')
  tray.on('click', () => showWindow())
  refreshTray()
}

function refreshTray(): void {
  if (!tray) return
  const release = updates.get().release
  const st = service.getStatus()
  const fmt = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) : '—')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: tr('Apri PolyContext', 'Open PolyContext'), click: () => showWindow() },
      ...(release ? [{
        label: tr(`PolyContext ${release.tag} disponibile`, `PolyContext ${release.tag} available`),
        click: () => (release.installer ? showWindow() : void shell.openExternal(release.url))
      }] : []),
      { label: st.running ? tr('Scansione in corso…', 'Scanning…') : tr('Scansiona ora', 'Scan now'), enabled: !st.running, click: () => void service.scanNow() },
      { type: 'separator' },
      { label: tr(`Ultima scansione: ${fmt(st.lastScanAt)}`, `Last scan: ${fmt(st.lastScanAt)}`), enabled: false },
      { label: tr(`Prossima: ${fmt(st.nextScanAt)}`, `Next: ${fmt(st.nextScanAt)}`), enabled: false },
      { type: 'separator' },
      {
        label: tr('Esci', 'Quit'),
        click: () => {
          quitting = true
          app.quit()
        }
      }
    ])
  )
  tray.setToolTip(st.running ? tr('PolyContext · scansione in corso', 'PolyContext · scanning') : 'PolyContext')
}

function send(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

/** Solo sviluppo: cartella degli screenshot, se l'app gira per farli. */
const snapshotDir = () => (app.isPackaged ? undefined : process.env.POLYCONTEXT_SNAPSHOT_DIR || undefined)

function forwardEvents(): void {
  // Poly: compare solo se la scansione parte mentre PolyContext non è davanti all'utente (tray, ridotta, altra finestra).
  const snapshot = !!snapshotDir()
  mascot = new Mascot({ onOpen: () => showWindow(), home: os.homedir() })
  let polyRun = false
  service.on('scanStatus', (s) => {
    send('ev:scanStatus', s)
    refreshTray()
    if (s.running && !polyRun && !snapshot && service.settings.get().mascot && inBackground()) {
      polyRun = true
      mascot!.start()
    } else if (!s.running && polyRun) {
      polyRun = false
      void service
        .scanNews()
        .catch(() => 0)
        .then((news) => mascot!.finish({ news, error: !!s.error }))
    }
  })
  service.on('scanPhase', (p) => polyRun && mascot!.phase(p))
  service.on('inventory', (i) => send('ev:inventory', i))
  service.on('profileProgress', (p) => send('ev:profileProgress', p))
  service.on('skillUsage', (u) => send('ev:skillUsage', u))
  service.on('copilot', (e) => send('ev:copilot', e))
  service.on('claudeMcp', (r) => send('ev:claudeMcp', r))
  service.on('console', (r) => send('ev:console', r))
  service.on('settings', (s) => {
    send('ev:settings', s)
    if (!s.mascot) mascot?.hide()
    refreshTray()
  })
  service.on('cloud', (s) => send('ev:cloud', s))
  service.sync.on('status', (s) => send('ev:syncStatus', s))
  service.sync.on('notice', (n) => {
    send('ev:syncNotice', n)
    if (service.settings.get().sync.notify && Notification.isSupported()) {
      new Notification({ title: `PolyContext · ${n.title}`, body: n.detail, icon: appIconPath, silent: n.level === 'info' }).show()
    }
  })
}

function registerIpc(): void {
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  ipcMain.handle('app:info', async () => ({
    version: app.getVersion(),
    platform: process.platform,
    isPackaged: app.isPackaged,
    userDataPath: app.getPath('userData'),
    suggestedRoots: await suggestProjectRoots(),
    installedTools: Object.keys((await resolvePaths()).tools ?? {}) as ToolAppId[],
    lang: lang(),
    assistantAtStart: app.isPackaged || !process.env.POLYCONTEXT_SNAPSHOT_DIR || process.env.POLYCONTEXT_FAKE_COPILOT === '1'
  }))
  ipcMain.handle('updates:status', () => updates.get())
  ipcMain.handle('updates:check', () => updates.check())
  ipcMain.handle('updates:download', () => updates.download())
  ipcMain.handle('updates:install', () => installUpdate())
  ipcMain.handle('settings:get', () => service.settings.get())
  ipcMain.handle('settings:update', async (_e, patch: Partial<Settings>) => {
    const prev = service.settings.get()
    const next = await service.updateSettings(patch)
    updates.setAutomatic(app.isPackaged && next.onboarded && next.autoCheckUpdates)
    if (!next.mascot) mascot?.hide()
    if (prev.autostart !== next.autostart) await applyAutostart(next.autostart).catch(() => undefined)
    if (prev.language !== next.language) refreshTray()
    return next
  })
  ipcMain.handle('dialog:pickFolder', async () => {
    const r = await dialog.showOpenDialog(win ?? undefined!, { properties: ['openDirectory', 'multiSelections'], title: tr('Cartelle dei progetti', 'Project folders') })
    return r.canceled ? [] : r.filePaths
  })
  ipcMain.handle('inv:get', () => service.getInventory())
  ipcMain.handle('scan:status', () => service.getStatus())
  ipcMain.handle('scan:now', () => service.scanNow())
  ipcMain.handle('profiles:get', () => service.getProfiles())
  ipcMain.handle('probe:profiles', async () => probeProfiles(await resolvePaths(), service.settings.get().hiddenTools))
  ipcMain.handle('probe:get', () => service.skillProbes.results())
  ipcMain.handle('probe:run', (_e, project: unknown, family: unknown) => {
    const { hiddenTools, openCodeProbe, copilotProbe, cursorProbe, antigravityProbe } = service.settings.get()
    if (family === 'opencode' && !openCodeProbe) throw new Error('OpenCode probe disabled')
    if (family === 'copilot' && !copilotProbe) throw new Error('GitHub Copilot probe disabled')
    if (family === 'cursor' && !cursorProbe) throw new Error('Cursor probe disabled')
    if (family === 'antigravity' && !antigravityProbe) throw new Error('Antigravity probe disabled')
    if (isProbeEngine(family) && hiddenTools.includes(family))
      throw new Error(tr('Motore nascosto nelle impostazioni', 'Engine hidden in settings'))
    return service.skillProbes.run(project, family)
  })
  ipcMain.handle('probe:cancel', () => service.skillProbes.cancel())
  ipcMain.handle('usage:skills', () => service.getSkillUsage())
  ipcMain.handle('rules:suggestions', () => service.getSuggestions())
  ipcMain.handle('rules:ignore', (_e, id: unknown, ignored: unknown) => service.ignoreSuggestion(String(id), ignored === true))
  ipcMain.handle('status:ignore', (_e, key: unknown, reason: unknown) =>
    typeof reason === 'string' ? service.ignoreStatus([{ key: String(key) }], reason) : service.restoreStatus([String(key)]))
  ipcMain.handle('extras:get', () => service.getExtras())
  ipcMain.handle('extras:install', (_e, ids: unknown) => service.installExtras(strings(ids)))
  ipcMain.handle('profiles:run', (_e, hashes: string[], force: boolean) => service.profile(hashes, force))
  ipcMain.handle('claudeMcp:get', () => service.claudeMcp.report())
  ipcMain.handle('claudeMcp:check', async (_e, id: unknown) => void (await service.claudeMcp.check(String(id))))
  ipcMain.handle('claudeMcp:list', async (_e, project: unknown) => {
    const known = typeof project === 'string' ? service.getInventory()?.projects.find((p) => p.path === project)?.path : undefined
    if (typeof project === 'string' && !known) throw new Error(tr('Progetto non trovato: aggiorna la scansione.', 'Project not found: refresh the scan.'))
    await service.claudeMcp.list(known)
  })
  ipcMain.handle('claudeMcp:login', async (_e, id: unknown) => void (await service.mcpSignIn(String(id))))
  ipcMain.handle('claudeMcp:cancelLogin', () => service.claudeMcp.cancel())
  ipcMain.handle('claudeMcp:planApproval', (_e, id: unknown) => service.planMcpApproval(String(id)))
  // I comandi della chat partono da copilot:runScript.
  ipcMain.handle('console:running', () => service.console.running())
  ipcMain.handle('console:stop', (_e, id?: string) => service.console.stop(id))
  ipcMain.handle('sync:status', () => service.sync.getStatus())
  ipcMain.handle('sync:verify', () => service.sync.verifyAndHeal('utente'))
  ipcMain.handle('sync:candidates', () => service.adoptCandidates())
  ipcMain.handle('sync:planShare', (_e, app: string, ids: unknown, repo?: string) =>
    service.sync.planShare(service.getInventory(), app, typeof ids === 'string' ? ids : strings(ids), repo))
  ipcMain.handle('sync:planTarget', (_e, key, app, on) => service.sync.planTarget(key, app, on))
  ipcMain.handle('sync:planReferences', (_e, repo: string, remove: boolean, target?: BridgeTarget, only?: string[], sourceIds?: string[]) =>
    service.sync.planReferences(repo, only === undefined ? undefined : strings(only), remove === true, target, sourceIds === undefined ? undefined : strings(sourceIds)))
  ipcMain.handle('sync:planAdopt', (_e, reqs: AdoptRequest[]) =>
    service.sync.planAdopt(
      (Array.isArray(reqs) ? reqs : [])
        .filter((r) => r && typeof r.key === 'string' && typeof r.sourcePath === 'string')
        .map((r) => ({ key: r.key, sourcePath: r.sourcePath, targets: strings(r.targets) as AdoptRequest['targets'], ...(Array.isArray(r.offExcept) ? { offExcept: strings(r.offExcept) } : {}) }))
    )
  )
  ipcMain.handle('sync:planRealign', () => service.sync.planRealign())
  ipcMain.handle('sync:planPlugin', (_e, id: unknown) => service.sync.planPlugin(service.getInventory(), String(id)))
  ipcMain.handle('sync:planUnmanage', (_e, keys: unknown) => service.sync.planUnmanage(strings(keys)))
  ipcMain.handle('sync:planDelete', (_e, req: unknown) => {
    const r = (req ?? {}) as { key?: unknown; instances?: unknown }
    return service.sync.planDelete(service.getInventory(), typeof r.key === 'string' ? { key: r.key } : { instances: strings(r.instances) })
  })
  // Il menu del tasto destro è quello del sistema: tastiera e lettori di schermo lo conoscono già.
  ipcMain.handle('ui:deleteMenu', (e, label: unknown, enabled: unknown) => new Promise<boolean>((resolve) => {
    let chosen = false
    const text = String(label).slice(0, 300).replace(/&/g, '&&')
    Menu.buildFromTemplate([{ label: text, enabled: enabled === true, click: () => { chosen = true } }])
      // La chiusura può arrivare prima del clic.
      .popup({ window: BrowserWindow.fromWebContents(e.sender) ?? undefined, callback: () => setTimeout(() => resolve(chosen), 50) })
  }))
  ipcMain.handle('sync:planRestore', (_e, id: unknown) => service.sync.planRestore(String(id)))
  ipcMain.handle('sync:planScope', (_e, changes: unknown) =>
    service.sync.planScope(
      (Array.isArray(changes) ? changes : [])
        .filter(
          (x): x is ScopeChange =>
            !!x && typeof x.key === 'string' && ['on', 'off', 'inherit'].includes(x.value) && (x.repo === undefined || typeof x.repo === 'string') && (x.app === undefined || x.app === 'claude' || x.app === 'codex')
        )
        .map((x) => ({ key: x.key, repo: x.repo, value: x.value, app: x.app, ...(x.personal === true ? { personal: true } : {}) }))
    )
  )
  ipcMain.handle('sync:repoScope', (_e, repo: unknown) => service.sync.repoScope(String(repo)))
  // Gli screenshot girano anche sui dati veri: trascinare una skill applica il mirroring senza anteprima, quindi lì non si scrive.
  ipcMain.handle('sync:apply', (_e, planId: unknown, ids: unknown) => {
    if (snapshotDir()) throw new Error(tr('Modalità screenshot: nessuna modifica.', 'Screenshot mode: no changes.'))
    return service.applyPlan(String(planId), strings(ids))
  })
  // «I tuoi PC». Gli scatti girano anche sui dati veri: lì non si contatta GitHub e non si cambia nulla.
  const cloud = (name: string, fn: (...a: unknown[]) => unknown) =>
    ipcMain.handle(`cloud:${name}`, (_e, ...a: unknown[]) => {
      if (snapshotDir()) throw new Error(tr('Modalità screenshot: nessuna modifica.', 'Screenshot mode: no changes.'))
      return fn(...a)
    })
  ipcMain.handle('cloud:state', () => service.cloud.state())
  cloud('connect', (req) => {
    const r = (req ?? {}) as { repo?: unknown; create?: unknown; pcName?: unknown }
    return service.cloud.connect({ repo: String(r.repo ?? ''), create: r.create === true, ...(typeof r.pcName === 'string' ? { pcName: r.pcName } : {}) })
  })
  cloud('createPage', (name) => service.cloud.createPage(String(name ?? '').slice(0, 100)))
  cloud('confirm', (keys) => service.cloud.confirm(strings(keys)))
  cloud('disconnect', () => service.cloud.disconnect())
  cloud('sync', () => service.cloud.sync())
  cloud('plan', (keys) => service.cloud.plan(strings(keys)))
  cloud('keepMine', (keys) => service.cloud.keepMine(strings(keys)))
  cloud('hold', (keys, on) => service.cloud.hold(strings(keys), on === true))
  cloud('exclude', (keys, on) => service.cloud.exclude(strings(keys), on === true))
  cloud('allow', (key, print) => service.cloud.allow(String(key), String(print)))
  cloud('removeRemote', (keys) => service.cloud.removeRemote(strings(keys)))
  cloud('install', (items) => {
    const list = (Array.isArray(items) ? items : []) as ({ id?: unknown; commands?: unknown } | null)[]
    return service.cloud.install(list.map((x) => ({ id: String(x?.id ?? ''), commands: strings(x?.commands) })))
  })
  cloud('mapRepo', (id, dir) => service.cloud.mapRepo(String(id), typeof dir === 'string' ? dir : null))
  ipcMain.handle('sync:log', () => service.sync.getLog(200))
  ipcMain.handle('sync:backups', () => service.sync.getBackups())
  // Copilota: gli errori attesi (CopilotError) arrivano al renderer come { error }, non come eccezioni IPC.
  const guard = async <T>(fn: () => T | Promise<T>): Promise<T | { error: string }> => {
    try {
      return await fn()
    } catch (e) {
      diagnostics.record('chat.request', 'error', { error: e })
      if (!(e instanceof CopilotError)) console.error(e)
      return { error: (e as Error).message }
    }
  }
  ipcMain.handle('copilot:state', (_e, peek: unknown) => service.copilot.state(peek === true))
  ipcMain.handle('copilot:models', (_e) => guard(() => service.copilot.models()))
  ipcMain.handle('copilot:options', (_e, model: unknown, effort: unknown, engine: unknown) => guard(() => service.copilot.setOptions(model, effort, engine)))
  ipcMain.handle('copilot:say', (_e, text: unknown, context: unknown, images: unknown) =>
    guard(() => service.copilot.say(String(text ?? ''), typeof context === 'string' ? context : undefined, images as CopilotImageInput[] | undefined))
  )
  ipcMain.handle('copilot:image', (_e, name: unknown) => service.copilot.image(String(name ?? '')))
  // Allega › Schermata: solo la finestra di chi chiama, mai lo schermo o altre finestre.
  ipcMain.handle('copilot:capture', async (e) => (await e.sender.capturePage()).toPNG())
  ipcMain.handle('copilot:analyze', (_e, context: unknown) => guard(() => service.copilotAnalyze(typeof context === 'string' ? context : undefined)))
  ipcMain.handle('copilot:signal', () => service.copilotSignal())
  ipcMain.handle('copilot:stop', () => guard(() => service.copilot.stop()))
  ipcMain.handle('copilot:compact', () => guard(() => service.copilot.compact()))
  ipcMain.handle('copilot:reset', () => guard(() => service.copilot.reset()))
  ipcMain.handle('copilot:history', () => guard(() => service.copilot.history()))
  ipcMain.handle('copilot:archived', (_e, id: unknown) => guard(() => service.copilot.archived(String(id))))
  ipcMain.handle('copilot:resume', (_e, id: unknown) => guard(() => service.copilot.resume(String(id))))
  ipcMain.handle('copilot:setup', (_e, cancel: unknown) => guard(() => service.copilot.setup(cancel === true)))
  // I piani proposti da Claude si applicano solo da qui: un clic dell'utente sulla scheda della chat.
  ipcMain.handle('copilot:applyPlan', (_e, id: unknown, ids: unknown) => guard(() => service.copilot.applyPlan(String(id), strings(ids))))
  // Il tasto Esegui di un blocco di codice: controlli e conferma nel main, prima che parta qualcosa.
  ipcMain.handle('copilot:runScript', (_e, id: unknown, lang: unknown, code: unknown, cwd?: string) => guard(() => service.copilot.runScript(String(id), String(lang ?? ''), String(code ?? ''), cwd)))
  ipcMain.handle('copilot:discardPlan', (_e, id: unknown) => guard(() => service.copilot.discardPlan(String(id))))
  ipcMain.handle('copilot:refreshPlan', (_e, id: unknown) => guard(() => service.copilot.refreshPlan(String(id))))
  ipcMain.handle('copilot:undoPlan', (_e, id: unknown) => guard(() => service.copilot.undoPlan(String(id))))
  ipcMain.handle('copilot:choose', (_e, id: unknown, option: unknown) => guard(() => service.copilot.choose(String(id), typeof option === 'string' ? option : null)))
  ipcMain.handle('copilot:undoChoice', (_e, id: unknown) => guard(() => service.copilot.undoChoice(String(id))))
  ipcMain.handle('scout:agentSkillState', () => service.agentSkillState())
  ipcMain.handle('sync:planAgentGuide', (_e, remove: boolean) => service.sync.planAgentGuide(remove === true))
  ipcMain.handle('scout:planAgentSkill', () => service.planAgentSkill())
  ipcMain.handle('scout:tools', () => service.scoutTools())
  ipcMain.handle('copilot:toolSetup', (_e, id: unknown, choice: unknown) => guard(() => service.copilot.runToolSetup(String(id), choice === 'install' ? 'install' : 'skip')))
  ipcMain.handle('copilot:mcpLogin', (_e, id: unknown, choice: unknown) =>
    guard(() => service.copilot.runMcpLogin(String(id), choice === 'login' || choice === 'cancel' ? choice : 'skip')))
  ipcMain.handle('shell:reveal', async (_e, p: string) => {
    if (typeof p === 'string' && (await exists(p))) shell.showItemInFolder(p)
  })
}
