import { BrowserWindow, screen, type NativeImage } from 'electron'
import type { ScanPhase } from '@shared/types'
import { MASCOT_PAGE } from './page'
import { outcomeState, outcomeText, phaseText, START_TEXT, type MascotState, type ScanOutcome } from './text'

const W = 420
const H = 175
/** Quanto resta a cercare almeno, anche se la scansione è più veloce: il tempo di guardarsi intorno. */
const MIN_SEARCH_MS = 3500
const DONE_MS = 5000
const NEWS_MS = 10000
const AFTER_HOVER_MS = 2500

/**
 * Poly, la mascotte: una finestra piccola, trasparente, sempre in primo piano e che non prende il focus,
 * nell'angolo dello schermo sopra la tray. Compare solo durante le scansioni in background e sparisce da sola.
 * I clic passano attraverso le parti trasparenti; un clic su Poly o sul fumetto apre PolyContext.
 */
export class Mascot {
  private win?: BrowserWindow
  private ready?: Promise<void>
  private startedAt = 0
  private hideTimer?: NodeJS.Timeout
  private hovering = false
  private hideAfter = 0
  private run = 0

  constructor(private readonly opts: { onOpen: () => void; home?: string }) {}

  get visible(): boolean {
    return !!this.win && !this.win.isDestroyed()
  }

  start(): void {
    this.run++
    clearTimeout(this.hideTimer)
    this.hideAfter = 0
    this.startedAt = Date.now()
    if (!this.visible) this.create()
    void this.show('search', START_TEXT)
  }

  phase(p: ScanPhase): void {
    if (this.visible) void this.show('search', phaseText(p, this.opts.home))
  }

  /** Mostra il risultato dopo almeno MIN_SEARCH_MS di ricerca, poi sparisce da solo (non mentre il mouse è sopra). */
  async finish(o: ScanOutcome): Promise<void> {
    if (!this.visible) return
    const run = this.run
    const wait = MIN_SEARCH_MS - (Date.now() - this.startedAt)
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    if (run !== this.run || !this.visible) return
    const state = outcomeState(o)
    await this.show(state, outcomeText(o))
    this.hideAfter = state === 'done' ? DONE_MS : NEWS_MS
    if (!this.hovering) this.scheduleHide(this.hideAfter)
  }

  hide(): void {
    clearTimeout(this.hideTimer)
    const w = this.win
    if (!w || w.isDestroyed()) return
    this.run++
    this.win = undefined
    void w.webContents.executeJavaScript('poly.leave()').catch(() => undefined)
    setTimeout(() => !w.isDestroyed() && w.destroy(), 350)
  }

  /** Solo sviluppo (snapshot): l'immagine della finestra. */
  async capture(): Promise<NativeImage | undefined> {
    await this.ready
    return this.visible ? this.win!.webContents.capturePage() : undefined
  }

  private create(): void {
    const wa = screen.getPrimaryDisplay().workArea
    const w = new BrowserWindow({
      width: W,
      height: H,
      x: wa.x + wa.width - W - 8,
      y: wa.y + wa.height - H - 4,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: false,
      show: false,
      title: 'Poly',
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false }
    })
    w.setIgnoreMouseEvents(true, { forward: true })
    w.webContents.on('will-navigate', (e) => e.preventDefault())
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    w.on('page-title-updated', (e, title) => {
      e.preventDefault()
      this.onMessage(w, title.split('#')[0])
    })
    this.win = w
    this.hovering = false
    this.ready = w
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(MASCOT_PAGE)}`)
      .then(() => {
        if (!w.isDestroyed()) w.showInactive()
      })
      .catch(() => undefined)
  }

  private onMessage(w: BrowserWindow, msg: string): void {
    if (w !== this.win) return
    if (msg === 'hover') {
      this.hovering = true
      w.setIgnoreMouseEvents(false)
      clearTimeout(this.hideTimer)
    } else if (msg === 'leave') {
      this.hovering = false
      w.setIgnoreMouseEvents(true, { forward: true })
      if (this.hideAfter) this.scheduleHide(AFTER_HOVER_MS)
    } else if (msg === 'open') {
      this.hide()
      this.opts.onOpen()
    } else if (msg === 'close') {
      this.hide()
    }
  }

  private scheduleHide(ms: number): void {
    clearTimeout(this.hideTimer)
    this.hideTimer = setTimeout(() => this.hide(), ms)
  }

  private async show(state: MascotState, text: string): Promise<void> {
    await this.ready
    const w = this.win
    if (!w || w.isDestroyed()) return
    await w.webContents.executeJavaScript(`poly.set(${JSON.stringify(state)}, ${JSON.stringify(text)})`).catch(() => undefined)
  }
}
