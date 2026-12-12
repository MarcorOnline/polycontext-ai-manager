import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import type { Mascot } from './mascot/mascot'
import { lang, tr } from '@shared/i18n'

/**
 * Solo sviluppo: POLYCONTEXT_SNAPSHOT_DIR=<dir> fa scansionare l'app, salvare uno screenshot
 * per scheda e uscire. Serve a verificare la UI senza interazione manuale.
 */
export async function runSnapshot(win: BrowserWindow, dir: string, scan: () => Promise<void>, poly: Mascot, quit: () => void): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  await new Promise<void>((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', () => r()) : r()))
  await wait(800)
  const shot = async (name: string) => {
    const img = await win.webContents.capturePage()
    await fs.writeFile(path.join(dir, `${name}.png`), img.toPNG())
  }
  const onboarding = await win.webContents.executeJavaScript(`!!document.querySelector('.onboard')`)
  if (onboarding) {
    await shot('00-onboarding')
    quit()
    return
  }
  await scan()
  await wait(800)
  // Le etichette sono nella lingua dell'app: il testo cercato passa da tr, e può avere più inizi possibili.
  const click = (sel: string, text: string | string[]) =>
    win.webContents.executeJavaScript(
      `(() => { const t = ${JSON.stringify([text].flat())}; const b = [...document.querySelectorAll(${JSON.stringify(sel)})].find(x => t.some((s) => x.textContent.trim().startsWith(s))); b && b.click(); return !!b })()`
    )
  const tabs = ['Dashboard', tr('Inventario', 'Inventory'), 'MCP Profiler', tr('Progetti', 'Projects'), tr('Sincronizzazione', 'Sync'), tr('Impostazioni', 'Settings')]
  for (const [i, t] of tabs.entries()) {
    await click('.nav', t)
    await wait(600)
    await shot(`${String(i + 1).padStart(2, '0')}-${t.toLowerCase().replace(/\s+/g, '-')}`)
  }
  // Dettaglio: prima riga espansa in Inventario e Progetti.
  await click('.nav', tr('Inventario', 'Inventory'))
  await wait(300)
  await win.webContents.executeJavaScript(`document.querySelector('tr.trow')?.click()`)
  await wait(400)
  await shot('07-inventario-dettaglio')
  // Plugin di Claude: dettaglio e anteprima della disinstallazione (solo anteprima: si chiude con Annulla, nessun processo).
  const kindFilter = (v: string) =>
    win.webContents.executeJavaScript(
      `(() => { const s = document.querySelector('.filters select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(v)}); s.dispatchEvent(new Event('change', { bubbles: true })) })()`
    )
  await kindFilter('plugin')
  await wait(300)
  await win.webContents.executeJavaScript(`document.querySelector('tr.trow.open')?.click(); document.querySelector('tr.trow')?.click()`)
  await wait(400)
  await shot('07b-inventario-plugin')
  if (await click('.btn', tr('Disinstalla da Claude', 'Uninstall from Claude'))) {
    await wait(1000)
    await shot('07c-inventario-disinstalla-anteprima')
    await click('.modal .btn', tr('Annulla', 'Cancel'))
    await wait(200)
  }
  await kindFilter('')
  // Anteprima di adozione (sola lettura: nessun piano viene applicato).
  await click('.nav', tr('Sincronizzazione', 'Sync'))
  await wait(800)
  await win.webContents.executeJavaScript(`document.querySelectorAll('tr.trow td:first-child input[type=checkbox]').forEach((x, i) => i < 4 && x.click())`)
  await wait(200)
  await click('.btn', tr('Anteprima adozione', 'Adoption preview'))
  await wait(800)
  await shot('08-sync-anteprima')
  // Suggerimenti e interruttori del primo progetto con skill doppie, se no con suggerimenti, se no del primo (sola lettura).
  await click('.nav', tr('Progetti', 'Projects'))
  await wait(300)
  // I suggerimenti aspettano l'uso delle skill (prima lettura delle cronologie: qualche secondo).
  for (let i = 0; i < 40 && !(await win.webContents.executeJavaScript(`!!document.querySelector('tr.trow .tag.sugg')`)); i++) await wait(500)
  await win.webContents.executeJavaScript(`(document.querySelector('tr.trow .tag.dup')?.closest('tr') ?? document.querySelector('tr.trow .tag.sugg')?.closest('tr') ?? document.querySelector('tr.trow'))?.click()`)
  await wait(2500)
  await win.webContents.executeJavaScript('document.querySelector(\'tr.detail\')?.scrollIntoView({ block: \'start\' })')
  await wait(500)
  await shot('09-progetti-suggerimenti')
  await win.webContents.executeJavaScript(`[...document.querySelectorAll('h3')].find((h) => h.textContent.startsWith(${JSON.stringify(tr('Interruttori', 'Switches'))}))?.scrollIntoView({ block: 'start' })`)
  await wait(400)
  await shot('10-progetti-interruttori')
  await win.webContents.executeJavaScript(`[...document.querySelectorAll('h3')].find((h) => h.textContent.startsWith(${JSON.stringify(tr('Uso delle skill', 'Skill usage'))}))?.scrollIntoView({ block: 'start' })`)
  await wait(400)
  await shot('11-progetti-uso-skill')
  // Fine del pannello dei suggerimenti e anteprima del piano: solo il piano, nulla viene applicato.
  await win.webContents.executeJavaScript(`document.querySelector('tr.detail .btn.primary')?.scrollIntoView({ block: 'end' })`)
  await wait(400)
  await shot('12-progetti-suggerimenti-totali')
  if (await click('tr.detail .btn.primary', lang() === 'en' ? ['Preview', 'Switches preview'] : 'Anteprima')) {
    await wait(1500)
    await shot('13-progetti-suggerimenti-anteprima')
    await click('.modal .btn', tr('Annulla', 'Cancel'))
    await wait(300)
  }
  // Default per l'utente: suggerimenti, plugin, skill spente; anteprima senza applicare nulla.
  await click('.userdefaults .btn', tr('Apri', 'Open'))
  await wait(800)
  await win.webContents.executeJavaScript(`document.querySelector('.userdefaults')?.scrollIntoView({ block: 'start' })`)
  await wait(400)
  await shot('14-progetti-default-utente')
  await win.webContents.executeJavaScript(`[...document.querySelectorAll('.userdefaults h3')].find((h) => h.textContent === 'Plugin')?.scrollIntoView({ block: 'start' })`)
  await wait(400)
  await shot('15-progetti-default-plugin')
  if (await click('.userdefaults .btn.primary', lang() === 'en' ? ['Preview', 'Switches preview'] : 'Anteprima')) {
    await wait(1500)
    await shot('16-progetti-default-anteprima')
    await click('.modal .btn', tr('Annulla', 'Cancel'))
    await wait(300)
  }
  // MCP definito solo per un progetto: proposto spento di default; anteprima senza applicare nulla.
  await click('.nav', tr('Sincronizzazione', 'Sync'))
  await wait(800)
  const offRow = `[...document.querySelectorAll('tr.trow')].find((r) => r.textContent.includes(${JSON.stringify(tr('spento di default, acceso solo in', 'off by default, on only in'))}))`
  if (await win.webContents.executeJavaScript(`(() => { const r = ${offRow}; if (!r) return false; r.scrollIntoView({ block: 'center' }); return true })()`)) {
    await wait(400)
    await shot('17-sync-adozione-spenta')
    await win.webContents.executeJavaScript(`(() => { const x = ${offRow}?.querySelector('td:first-child input[type=checkbox]'); x && !x.checked && x.click() })()`)
    await wait(200)
    await click('.btn', tr('Anteprima adozione', 'Adoption preview'))
    await wait(1500)
    await shot('18-sync-adozione-spenta-anteprima')
    await click('.modal .btn', tr('Annulla', 'Cancel'))
    await wait(300)
  }
  // Server MCP dell'archivio: anteprima della rimozione dalle app, chiusa con Annulla (nessun piano applicato).
  if (await click('.btn', tr('Rimuovi dalle app', 'Remove from the apps'))) {
    await wait(1200)
    await shot('18c-sync-rimozione-anteprima')
    await click('.modal .btn', tr('Annulla', 'Cancel'))
    await wait(300)
  }
  // Assistente AI, solo con il motore finto (POLYCONTEXT_FAKE_COPILOT=1): con quello vero partirebbe Claude Code.
  // Con il finto il pannello è aperto dall'avvio, con Opus preselezionato e le domande calcolate dall'inventario.
  if (process.env.POLYCONTEXT_FAKE_COPILOT === '1') {
    await click('.nav', 'Dashboard')
    // Il segnale locale arriva dopo suggerimenti e candidati.
    await win.webContents.executeJavaScript(`new Promise((r) => { const t = Date.now(); const f = () => (document.querySelector('.cp-signal.worth') || Date.now() - t > 15000 ? r(null) : setTimeout(f, 200)); f() })`)
    await wait(600)
    await shot('19-assistente')
    // «Chiedi a Poly» dalla Dashboard: la richiesta finisce nella casella, non parte.
    if (await click('.ask-btn', '✦')) {
      await wait(500)
      await shot('19b-assistente-chiedi-dashboard')
    }
    await click('.nav', tr('Inventario', 'Inventory'))
    await wait(300)
    await win.webContents.executeJavaScript(`(() => { document.querySelector('tr.trow.open')?.click(); const r = [...document.querySelectorAll('tr.trow')].find((x) => x.querySelector('.status.divergent')); r?.click(); r?.scrollIntoView({ block: 'start' }) })()`)
    await wait(400)
    if (await click('tr.detail .ask-btn', '✦')) {
      await wait(500)
      await shot('19c-assistente-chiedi-inventario')
    }
    await click('.nav', 'Dashboard')
    await win.webContents.executeJavaScript(`(() => { const t = document.querySelector('.cp-input textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, ''); t.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await wait(300)
    await win.webContents.executeJavaScript(`document.querySelector('.cp-starter')?.click()`)
    await wait(1500)
    await win.webContents.executeJavaScript(`document.querySelector('.cp-tool-line')?.click()`)
    await wait(300)
    await shot('20-assistente-risposta')
    await win.webContents.executeJavaScript(`document.querySelector('.cp-plan')?.scrollIntoView({ block: 'center' })`)
    await wait(300)
    await shot('20b-assistente-piano')
    // Un secondo piano: il riepilogo in fondo mostra tutti quelli da decidere, con «Tutti».
    await win.webContents.executeJavaScript(`(() => { const t = document.querySelector('.cp-input textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, 'E poi?'); t.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await wait(200)
    await click('.cp-input .btn', tr('Invia', 'Send'))
    await wait(1500)
    await win.webContents.executeJavaScript(`document.querySelector('.cp-queue input[type=checkbox]')?.click()`)
    await wait(300)
    await shot('20b2-assistente-piani-da-decidere')
    await click('.cp-plan .btn', tr('Scarta', 'Discard'))
    await wait(400)
    await click('.cp-plan.ready .btn', tr('Scarta', 'Discard'))
    await wait(400)
    await shot('20c-assistente-piano-scartato')
    // Analizza: il messaggio preparato dal segnale locale; il finto risponde con un piano per rules.yaml.
    if (await click('.cp-signal .btn', tr('Analizza', 'Analyze'))) {
      await wait(1500)
      await win.webContents.executeJavaScript(`(() => { const p = [...document.querySelectorAll('.cp-plan')].at(-1); p?.querySelector('.plan-preview')?.setAttribute('open', ''); p?.scrollIntoView({ block: 'start' }) })()`)
      await wait(300)
      await shot('20d-assistente-analizza-regole')
      await win.webContents.executeJavaScript(`document.querySelector('.cp-list').scrollTop = 1e6`)
      await wait(200)
      await shot('20e-assistente-analizza-segnale')
    }
    await click('.cp-head .btn', tr('Nuova', 'New'))
    await wait(300)
    await click('.cp-head .btn', tr('Cronologia', 'History'))
    await wait(500)
    await shot('21-assistente-cronologia')
    // Codex come motore: con il finto risulta non installato, e il menu resta per tornare a Claude Code.
    const engine = (v: string) =>
      win.webContents.executeJavaScript(
        `(() => { const s = document.querySelector('.cp-engine'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '${v}'); s.dispatchEvent(new Event('change', { bubbles: true })) })()`
      )
    await click('.cp-head .btn', tr('Chiudi cronologia', 'Close history'))
    await wait(300)
    await engine('codex')
    await wait(800)
    await shot('21c-assistente-codex')
    await engine('claude')
    await wait(800)
    // Chiuso: il pulsante in alto, con il pallino quando vale la pena un'analisi.
    await click('.cp-head .btn', '✕')
    await wait(400)
    await shot('21b-assistente-chiuso')
  }
  // Poly, la mascotte: mentre cerca e con il risultato (qui comandato a mano, senza scansione in background).
  const polyShot = async (name: string) => {
    const img = await poly.capture()
    if (img) await fs.writeFile(path.join(dir, `${name}.png`), img.toPNG())
  }
  poly.start()
  await wait(900)
  await polyShot('22-poly-inizia')
  poly.phase({ step: 'projects', root: path.join(process.env.USERPROFILE ?? 'C:\\Users\\utente', 'source', 'repos') })
  await wait(1300)
  await polyShot('22b-poly-cerca')
  await poly.finish({ news: 3 })
  await wait(500)
  await polyShot('22c-poly-novita')
  poly.start()
  await poly.finish({ news: 0 })
  await wait(1200)
  await polyShot('22d-poly-fatto')
  poly.hide()
  await wait(400)
  quit()
}
