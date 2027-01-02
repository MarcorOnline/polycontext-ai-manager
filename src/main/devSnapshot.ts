import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import type { Mascot } from './mascot/mascot'
import { lang, tr } from '@shared/i18n'
import type { ConsoleRun } from '@shared/console'
import { BRIDGE_ROUTES, type UpdateStatus } from '@shared/types'

/**
 * Solo sviluppo: POLYCONTEXT_SNAPSHOT_DIR=<dir> fa scansionare l'app, salvare uno screenshot
 * per scheda e uscire. Serve a verificare la UI senza interazione manuale.
 */
export async function runSnapshot(win: BrowserWindow, dir: string, scan: () => Promise<void>, poly: Mascot, quit: () => void): Promise<void> {
  win.webContents.setBackgroundThrottling(false)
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
  const selectOption = (selector: string, value: string) =>
    win.webContents.executeJavaScript(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      el.value = ${JSON.stringify(value)}
      el.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
  const drag = (event: 'dragstart' | 'dragend') => win.webContents.executeJavaScript(
    `document.querySelector('.inv-package[aria-pressed=true]').dispatchEvent(new DragEvent('${event}', { bubbles: true, dataTransfer: new DataTransfer() }))`)
  // Primo avvio dopo l'onboarding: la proposta di skill-evaluator, poi «Non ora» (si salva solo nella cartella dati di sviluppo).
  if (await win.webContents.executeJavaScript(`!!document.querySelector('.agent-offer')`)) {
    await shot('00b-proposta-skill-evaluator')
    await click('.agent-offer .btn', tr('Non ora', 'Not now'))
    await wait(300)
  }
  for (let i = 0; i < 40 && await win.webContents.executeJavaScript(`!!document.querySelector('.guide[aria-busy="true"]')`); i++) await wait(250)
  for (let i = 0; i < 40 && !await win.webContents.executeJavaScript("!!document.querySelector('.agent-total')"); i++) await wait(250)
  // Un avviso della sincronizzazione resta 8 secondi e coprirebbe l'immagine del README.
  for (let i = 0; i < 40 && await win.webContents.executeJavaScript("!!document.querySelector('.toast')"); i++) await wait(250)
  await shot('00b-dashboard')
  if (await click('.inv-group.native summary', '')) {
    await wait(180)
    await shot('00b-native')
    await click('.inv-group.native summary', '')
  }
  if (await click('.poly-bell', '')) {
    await wait(220)
    await shot('00b-notifications')
    await click('.poly-bell', '')
  }
  if (await click('.agent-total', '')) {
    await wait(220)
    await shot('00b-context')
    await click('.agent-total', '')
  }
  // La misura arriva dopo la lettura delle cronologie, che la prima volta dura diversi secondi.
  const measured = '.agent-total:has(small)'
  for (let i = 0; i < 120 && !await win.webContents.executeJavaScript(`!!document.querySelector('${measured}')`); i++) await wait(250)
  if (await click(measured, '')) {
    await wait(220)
    await shot('00b-context-measured')
    await click(measured, '')
  }
  const [width, height] = win.getSize()
  if (width > 960) {
    win.setSize(960, height)
    await wait(300)
    await shot('00b-dashboard-small')
    if (await click('.agent-total', '')) {
      await wait(200)
      await shot('00b-context-small')
      await click('.agent-total', '')
    }
    win.setSize(width, height)
    await wait(300)
  }
  if (await click('.guide-start', '')) {
    await wait(250)
    await shot('00c-guide')
    if (await click('.guide-item', '')) {
      await wait(700)
      await shot('00c-guide-detail')
      if (await click('.guide-advice .primary', '')) {
        await wait(800)
        await shot('00c-guide-preview')
        await click('.modal .btn', tr('Annulla', 'Cancel'))
        await wait(250)
      }
    }
    for (const step of ['mcp', 'tips']) {
      await click('.guide .primary', '')
      await wait(250)
      await shot('00d-' + step)
      if (step === 'mcp' && await click('.guide-item', '')) {
        await wait(700)
        await shot('00d-mcp-detail')
      }
    }
    await click('.guide .primary', '')
  }
  const tabs = [tr('Agenti', 'Agents'), tr('Elementi', 'Items'), tr('Sonda', 'Probe'), tr('Progetti', 'Projects'), tr('Archivio e backup', 'Library and backups'), tr('Impostazioni', 'Settings')]
  for (const [i, t] of tabs.entries()) {
    if (i === 4) await click('.nav', tabs[1])
    await click(i === 4 ? '.check-tabs button' : '.nav', t)
    if (i === 1) {
      await wait(300)
      await shot('02a-default')
      if (await click('.inventory tbody button[aria-expanded]', '')) {
        await wait(180)
        await shot('02a-native')
        await click('.inventory tbody button[aria-expanded]', '')
      }
      // Una segnalazione ignorata, con il motivo: esce dal conteggio e si ritrova con «Mostra ignorati».
      if (await click('.inventory-overview .stat', '')) {
        await wait(250)
        await win.webContents.executeJavaScript(`document.querySelector('tr.trow')?.click()`)
        await wait(200)
        if (await click('.detail .btn', tr('ignora…', 'ignore…'))) {
          await wait(150)
          await win.webContents.executeJavaScript(
            `(() => { const t = document.querySelector('.ignore-report input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(t, 'versioni diverse volute'); t.dispatchEvent(new Event('input', { bubbles: true })); t.scrollIntoView({ block: 'center' }) })()`
          )
          await wait(150)
          await shot('02a-ignora')
          await click('.ignore-report .btn', tr('Ignora', 'Ignore'))
          await wait(400)
          await click('.ask-row .btn', tr('Mostra ignorati', 'Show ignored'))
          await wait(250)
          await win.webContents.executeJavaScript(`document.querySelector('tr.trow')?.click()`)
          await wait(200)
          await win.webContents.executeJavaScript(`document.querySelector('.detail > td > .row:last-of-type')?.scrollIntoView({ block: 'center' })`)
          await wait(250)
          await shot('02a-ignorati')
          await click('.detail .btn', tr('ripristina', 'restore'))
          await wait(300)
        }
        await selectOption('.filters select:nth-of-type(2)', '')
      }
      win.setSize(960, height)
      await wait(300)
      await shot('02a-small')
      if (await click('.heaviest-more', '')) {
        await wait(200)
        await shot('02a-heaviest')
        await click('.heaviest-more', '')
      }
      if (await click('.inventory-overview .stat:nth-child(3)', '')) {
        await wait(250)
        await shot('02a-status')
        await selectOption('.filters select:nth-of-type(2)', '')
      }
      win.setSize(width, height)
    }
    if (i === 2) await click('.check-tabs button', tr('Server MCP', 'MCP servers'))
    await wait(600)
    await shot(`${String(i + 1).padStart(2, '0')}-${t.toLowerCase().replace(/\s+/g, '-')}`)
    if (i === 0 && await win.webContents.executeJavaScript("!!document.querySelector('.inv-picker')")) {
      await wait(350)
      await shot('02b-sets')
      win.setSize(960, height)
      await wait(350)
      await shot('02c-sets-small')
      win.setSize(1680, 960)
      await wait(350)
      await shot('02d-sets-large')
      await click('.inv-picker button', '')
      await wait(250)
      await win.webContents.executeJavaScript(`(() => {
        const el = document.querySelector('.inv-pop input')
        const name = document.querySelectorAll('.inv-pop b')[1]?.textContent
        if (!name) return
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, name.slice(0, 5))
        el.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      await wait(200)
      await shot('02e-projects')
      await click('.inv-pop [role=option]', '')
      await wait(250)
      await shot('02e-repo')
      for (const target of ['codex', 'claude', 'opencode'] as const) {
        if (!await click('[popovertarget=project-bridge]', '')) break
        await wait(200)
        if (target === 'codex') await shot('02e-project-bridge')
        const row = await win.webContents.executeJavaScript(`(() => {
          const li = [...document.querySelectorAll('.project-bridge li')].find(x => x.textContent.startsWith(${JSON.stringify(BRIDGE_ROUTES[target])}))
          li?.querySelector('button').click()
          return !!li
        })()`)
        if (!row) { await click('[popovertarget=project-bridge]', ''); continue }
        for (let attempt = 0; attempt < 100; attempt++) {
          await wait(200)
          if (await win.webContents.executeJavaScript("!!document.querySelector('.modal, [role=alert]')")) break
        }
        await shot('02e-references' + (target === 'codex' ? '' : '-' + target))
        await click('.modal .btn', tr('Annulla', 'Cancel'))
      }
      await selectOption('.inv-tools > select', 'instructions')
      await wait(200)
      if (await click('.inv-agent .inv-group:not(.native) .inv-package', '')) {
        await wait(250)
        await shot('02e-file')
        await click('.inv-info .btn[aria-label]', '')
      }
      await selectOption('.inv-tools > select', '')
      await wait(200)
      if (await click('.inv-agent-note', '')) {
        await wait(250)
        await shot('02e-visibility')
        await click('.inv-agent-note', '')
      }
      await click('.inv-picker button', '')
      await wait(150)
      await click('.inv-pop [role=option]', '')
      await wait(200)
      await selectOption('.inv-tools > select', 'skill')
      await wait(200)
      // Il cestino di una scheda si vede al passaggio o da tastiera.
      await win.webContents.executeJavaScript(`document.querySelector('.inv-agent .inv-item > .trash')?.focus({ focusVisible: true })`)
      await wait(150)
      await shot('02e-cestino')
      // Solo quelli che si spostano: il rilascio apre l'anteprima. Il mirroring partirebbe subito, qui se ne vede solo il riquadro.
      if (await click('.inv-package[data-route=mirror]', '')) {
        await wait(250)
        await shot('02f-mirror')
        await drag('dragstart')
        await wait(350)
        await shot('02f-mirroring')
        await drag('dragend')
        await wait(200)
      }
      if (await click('.inv-library .inv-package.mirror', '')) {
        await wait(250)
        await shot('02f-mirrored')
      }
      // Un plugin per tutti e due gli agenti: qui si apre solo l'anteprima, che non scrive e non installa.
      if (await click('.inv-library .inv-package.everywhere', '')) {
        await wait(250)
        await shot('02i-plugin')
      }
      if (await click('.inv-align summary', '')) {
        await wait(250)
        await shot('02i-align')
        if (await click('.inv-align li .btn', '')) {
          for (let attempt = 0; attempt < 120; attempt++) {
            await wait(200)
            if (await win.webContents.executeJavaScript("!!document.querySelector('.inventory .modal, .inventory [role=alert]')")) break
          }
          await wait(350)
          await shot('02i-plan')
          await click('.modal .btn', tr('Annulla', 'Cancel'))
        }
        await click('.inv-align summary', '')
      }
      if (await click('.inv-package[data-route=move]', '')) {
        await wait(250)
        await shot('02f-package')
        await drag('dragstart')
        await wait(350)
        await shot('02f-sharing')
        await win.webContents.executeJavaScript(`document.querySelector('.inv-library').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: new DataTransfer() }))`)
        for (let attempt = 0; attempt < 120; attempt++) {
          await wait(200)
          if (await win.webContents.executeJavaScript("!!document.querySelector('.inventory .modal, .inventory [role=alert]')")) break
        }
        await wait(350)
        await shot('02g-plan')
        await click('.modal .btn', tr('Annulla', 'Cancel'))
      }
    }
    if (i === 1) {
      win.setSize(1680, 960)
      await wait(300)
      await shot('02h-list-large')
      win.setSize(width, height)
    }
  }
  await click('.nav', tr('Sonda', 'Probe'))
  await win.webContents.executeJavaScript('window.api.getSkillUsage().then(() => true, () => false)')
  await wait(400)
  await shot('03b-sonda-skill')
  if (await click('.skill-probe tr.probe-row[data-session] .probe-expand', '') || await click('.skill-probe tr.probe-row .probe-expand', '')) {
    await wait(300)
    await win.webContents.executeJavaScript("document.querySelector('.skill-probe tr.probe-detail')?.scrollIntoView({ block: 'center' })")
    await wait(300)
    await shot('03c-skill-detail')
  }
  // La scheda del valutatore di skill (la chat accanto, con gli esempi, solo con il copilota finto).
  await click('.nav', tr('Valutatore di skill', 'Skill evaluator'))
  await wait(600)
  await shot('01b-valutatore')
  // «I tuoi PC»: solo lo stato, che non contatta GitHub. Il controllo parte dai pulsanti, e qui non se ne preme nessuno.
  await click('.nav', tr('I tuoi PC', 'Your computers'))
  await wait(600)
  await shot('01c-i-tuoi-pc')
  await click('.nav', tr('Impostazioni', 'Settings'))
  await wait(300)
  await shot('06-guida-agenti')
  await win.webContents.executeJavaScript(
    `[...document.querySelectorAll('h2')].find(h => h.textContent === ${JSON.stringify(tr('Strumenti da mostrare', 'Tools to show'))})?.scrollIntoView()`
  )
  await wait(300)
  await shot('06a-impostazioni-strumenti')
  // Impostazioni: il riquadro del valutatore di skill, più in basso.
  await win.webContents.executeJavaScript(
    `[...document.querySelectorAll('h2')].find((h) => h.textContent === ${JSON.stringify(tr('Valutatore di skill', 'Skill evaluator'))})?.scrollIntoView({ block: 'start' })`
  )
  await wait(300)
  await shot('06b-impostazioni-valutatore')
  await win.webContents.executeJavaScript(
    `[...document.querySelectorAll('h2')].find((h) => h.textContent === ${JSON.stringify(tr('Elementi protetti', 'Protected items'))})?.scrollIntoView({ block: 'start' })`
  )
  await wait(300)
  await shot('06d-impostazioni-protetti')
  // L'avviso di aggiornamento sopra la versione: stati finti, nessuna richiesta a GitHub.
  const release = { tag: 'v9.9.9', url: 'https://github.com/MarcorOnline/polycontext-ai-manager/releases', installer: true as const }
  const updateShots: [string, UpdateStatus['download']][] = [['disponibile', undefined], ['scaricamento', { state: 'running', percent: 42 }], ['pronto', { state: 'ready' }], ['errore', { state: 'error' }]]
  for (const [name, download] of updateShots) {
    win.webContents.send('ev:updates', { state: 'available', release, download } satisfies UpdateStatus)
    await wait(200)
    await shot('06c-aggiornamento-' + name)
  }
  win.webContents.send('ev:updates', { state: 'idle' } satisfies UpdateStatus)
  // Dettaglio: prima riga espansa in Elementi e Progetti.
  await click('.nav', tr('Elementi', 'Items'))
  await wait(250)
  await wait(300)
  await win.webContents.executeJavaScript(`document.querySelector('tr.trow')?.click()`)
  await wait(400)
  await shot('07-inventario-dettaglio')
  // Un plugin: dettaglio e anteprima del cestino (solo anteprima: si chiude con Annulla, nessun processo).
  const kindFilter = (v: string) =>
    win.webContents.executeJavaScript(
      `(() => { const s = document.querySelector('.filters select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(v)}); s.dispatchEvent(new Event('change', { bubbles: true })) })()`
    )
  await kindFilter('plugin')
  await wait(300)
  await win.webContents.executeJavaScript(`document.querySelector('tr.trow.open')?.click(); document.querySelector('tr.trow')?.click()`)
  await wait(400)
  await shot('07b-inventario-plugin')
  if (await click('tr.trow.open .trash', '')) {
    await wait(1000)
    await shot('07c-inventario-disinstalla-anteprima')
    await click('.modal .btn', tr('Annulla', 'Cancel'))
    await wait(200)
  }
  await kindFilter('')
  // Anteprima di adozione (sola lettura: nessun piano viene applicato).
  await click('.nav', tabs[1])
  await click('.check-tabs button', tabs[4])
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
  await click('tr.detail thead input[type=checkbox]', '')
  await wait(300)
  await shot('12b-progetti-suggerimenti-tutti')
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
  await click('.userdefaults thead input[type=checkbox]', '')
  await wait(200)
  if (await click('.userdefaults .btn.primary', lang() === 'en' ? ['Preview', 'Switches preview'] : 'Anteprima')) {
    await wait(1500)
    await shot('16-progetti-default-anteprima')
    await click('.modal .btn', tr('Annulla', 'Cancel'))
    await wait(300)
  }
  // MCP definito solo per un progetto: proposto spento di default; anteprima senza applicare nulla.
  await click('.nav', tabs[1])
  await click('.check-tabs button', tabs[4])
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
  // Server MCP dell'archivio: anteprima del cestino, chiusa con Annulla (nessun piano applicato).
  await click('.managed-details summary', '')
  if (await click('.managed-details tr:has(.tag.mcp) .trash', '')) {
    await wait(1200)
    await shot('18c-sync-rimozione-anteprima')
    await click('.modal .btn', tr('Annulla', 'Cancel'))
    await wait(300)
  }
  // Assistente AI, solo con il motore finto (POLYCONTEXT_FAKE_COPILOT=1): con quello vero partirebbe Claude Code.
  // Con il finto il pannello è aperto dall'avvio, con Opus preselezionato e le domande calcolate dall'inventario.
  if (process.env.POLYCONTEXT_FAKE_COPILOT === '1') {
    // L'applicazione automatica è accesa di default: si spegne da Impostazioni finché i piani finti devono restare da decidere (fino a 20n).
    const autoApply = async (on: boolean) => {
      await click('.nav', tr('Impostazioni', 'Settings'))
      await wait(400)
      await win.webContents.executeJavaScript(
        `(() => { const l = [...document.querySelectorAll('label.check')].find((x) => x.textContent.includes(${JSON.stringify(tr('Applica senza chiedere', 'Apply low-risk plans'))})); const i = l?.querySelector('input'); if (i && i.checked !== ${on}) i.click(); l?.scrollIntoView({ block: 'center' }) })()`
      )
      await wait(400)
    }
    await autoApply(false)
    await click('.nav', tr('Agenti', 'Agents'))
    // Il segnale locale arriva dopo suggerimenti e candidati.
    await win.webContents.executeJavaScript(`new Promise((r) => { const t = Date.now(); const f = () => (document.querySelector('.cp-signal.worth') || Date.now() - t > 15000 ? r(null) : setTimeout(f, 200)); f() })`)
    await wait(600)
    await shot('19-assistente')
    // Valutatore di skill: gli esempi nella chat; uno scelto va nella casella con il segnaposto selezionato.
    await click('.nav', tr('Valutatore di skill', 'Skill evaluator'))
    await wait(500)
    await shot('19a-valutatore-esempi')
    await win.webContents.executeJavaScript(`document.querySelector('.cp-examples .cp-starter')?.click()`)
    await wait(300)
    await shot('19a2-valutatore-esempio-scelto')
    await click('.nav', tr('Agenti', 'Agents'))
    await click('.poly-bell', '')
    await wait(300)
    // «Chiedi a Poly» dalle segnalazioni: la richiesta finisce nella casella, non parte.
    if (await click('.ask-btn', '✦')) {
      await wait(500)
      await shot('19b-assistente-chiedi-dashboard')
    }
    await click('.nav', tr('Elementi', 'Items'))
    await wait(300)
    await win.webContents.executeJavaScript(`(() => { document.querySelector('tr.trow.open')?.click(); const r = [...document.querySelectorAll('tr.trow')].find((x) => x.querySelector('.status.divergent')); r?.click(); r?.scrollIntoView({ block: 'start' }) })()`)
    await wait(400)
    if (await click('tr.detail .ask-btn', '✦')) {
      await wait(500)
      await shot('19c-assistente-chiedi-inventario')
    }
    // Un server MCP in errore, se la cache dei profili ne ha: il pulsante accanto a Rimisura.
    await click('.nav', tr('Sonda', 'Probe'))
    await click('.check-tabs button', tr('Server MCP', 'MCP servers'))
    await wait(300)
    await selectOption('.mcp-view .filters select', 'failed')
    await wait(300)
    if (await click('.mcp-view .ask-btn', '✦')) {
      await wait(500)
      await shot('19d-assistente-chiedi-mcp')
    }
    await click('.nav', tr('Agenti', 'Agents'))
    await win.webContents.executeJavaScript(`(() => { const t = document.querySelector('.cp-input textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, ''); t.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await wait(300)
    await win.webContents.executeJavaScript(`document.querySelector('.cp-starter')?.click()`)
    await wait(200)
    await click('.cp-input .btn', tr('Invia', 'Send'))
    await wait(1500)
    await win.webContents.executeJavaScript(`document.querySelector('.cp-tool-line')?.click()`)
    await wait(300)
    await shot('20-assistente-risposta')
    // Il tasto Esegui di un blocco di codice: con il finto niente conferma e niente processi, l'uscita compare sotto.
    await click('.cp-code-bar .btn', tr('Esegui', 'Run'))
    await wait(800)
    await win.webContents.executeJavaScript(`document.querySelector('.cp-code-out')?.scrollIntoView({ block: 'center' })`)
    await wait(200)
    await shot('20a-assistente-script-eseguito')
    // Un comando in corso, mandato alla UI senza avviare processi: la riga con Ferma sopra la casella.
    const live: ConsoleRun = { id: 'finto', chatItem: 'finto', shell: 'powershell', command: 'npm run build', cwd: 'C:\\progetti\\sito', startedAt: new Date().toISOString(), status: 'running', code: null, out: '', cut: false }
    win.webContents.send('ev:console', live)
    await wait(300)
    await shot('20a2-assistente-comando-in-corso')
    win.webContents.send('ev:console', { ...live, status: 'done', code: 0 })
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
    // La casella cresce con il testo, poi scorre: qualche riga, e molte più di metà finestra.
    for (const n of [8, 60, 0]) {
      await win.webContents.executeJavaScript(`(() => { const t = document.querySelector('.cp-input > textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, Array.from({ length: ${n} }, (_, i) => 'Riga ' + (i + 1)).join('\\n')); t.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await wait(300)
      if (n) await shot(`20b3-casella-${n}-righe`)
    }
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
    // Valutatore di skill: il modulo, la richiesta nella casella, il resoconto con il piano a elementi e la conferma del rischio alto.
    await click('.cp-head .btn', tr('Nuova', 'New'))
    await wait(400)
    await click('.nav', tr('Valutatore di skill', 'Skill evaluator'))
    await wait(400)
    const material = (text: string) =>
      win.webContents.executeJavaScript(
        `(() => { const t = document.querySelector('.scout-form textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, ${JSON.stringify(text)}); t.dispatchEvent(new Event('input', { bubbles: true })) })()`
      )
    await material('https://www.instagram.com/p/DgxCu--NbUP/')
    await win.webContents.executeJavaScript(
      `(() => { const s = document.querySelector('.scout-form select'); if (s.options.length > 1) { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, s.options[1].value); s.dispatchEvent(new Event('change', { bubbles: true })) } })()`
    )
    await wait(300)
    await shot('20f-valuta-modulo')
    await click('.scout-form .btn', tr('Prepara la richiesta', 'Prepare the request'))
    await wait(300)
    await shot('20g-valuta-richiesta')
    await click('.cp-input .btn', tr('Invia', 'Send'))
    await wait(1800)
    await win.webContents.executeJavaScript(`(() => { const p = [...document.querySelectorAll('.cp-plan')].find((x) => x.querySelector('.plan-items')); p?.scrollIntoView({ block: 'start' }) })()`)
    await wait(300)
    await shot('20h-valuta-piano')
    await win.webContents.executeJavaScript(`document.querySelector('.plan-item.risky input[type=checkbox]')?.click()`)
    await wait(300)
    await shot('20i-valuta-rischio-spuntato')
    await win.webContents.executeJavaScript(`[...document.querySelectorAll('.cp-plan .btn')].find((b) => b.className.includes('danger'))?.click()`)
    await wait(400)
    await shot('20j-valuta-conferma')
    await click('.modal .btn', tr('No, torna indietro', 'No, go back'))
    await wait(300)
    // Le richieste di installazione: SkillSpector e, per un video senza sottotitoli, la trascrizione.
    await win.webContents.executeJavaScript(`document.querySelector('.cp-setup')?.scrollIntoView({ block: 'start' })`)
    await wait(300)
    await shot('20k-valuta-installazioni')
    // Con una conversazione aperta la richiesta chiede dove andare: in quella aperta, poi in una nuova.
    const where = async (choice: string) => {
      await material('https://github.com/anthropics/skills [document-skills]')
      await wait(200)
      await click('.scout-form .btn', tr('Prepara la richiesta', 'Prepare the request'))
      await wait(400)
      if (choice === 'append') await shot('20k2-valuta-dove')
      await win.webContents.executeJavaScript(`document.querySelector('.scout-where [value=${choice}]')?.click()`)
      await wait(600)
      await shot(`20k2-valuta-dove-${choice}`)
    }
    await where('append')
    await where('new')
    // Modifica di un file di configurazione: leggi_file, poi il piano con il diff (segreti mascherati).
    const say = async (text: string) => {
      await win.webContents.executeJavaScript(
        `(() => { const t = document.querySelector('.cp-input textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, ${JSON.stringify(text)}); t.dispatchEvent(new Event('input', { bubbles: true })) })()`
      )
      await wait(200)
      await click('.cp-input .btn', tr('Invia', 'Send'))
      await wait(1500)
    }
    await click('.cp-head .btn', tr('Nuova', 'New'))
    await wait(400)
    await say(tr('Imposta Fable come modello predefinito di Claude Code', 'Set Fable as the default model for Claude Code'))
    await win.webContents.executeJavaScript(`[...document.querySelectorAll('.cp-plan')].at(-1)?.scrollIntoView({ block: 'start' })`)
    await wait(300)
    await shot('20n-modifica-diff')
    // L'applicazione automatica, riaccesa da Impostazioni: il piano dopo è già applicato, con Annulla.
    await autoApply(true)
    await shot('20o-impostazione-applica-senza-chiedere')
    await click('.nav', tr('Agenti', 'Agents'))
    await wait(400)
    await say(tr('Tieni le conversazioni di Claude Code per 90 giorni', 'Keep Claude Code conversations for 90 days'))
    await win.webContents.executeJavaScript(`[...document.querySelectorAll('.cp-plan')].at(-1)?.scrollIntoView({ block: 'start' })`)
    await wait(300)
    await shot('20p-applicato-senza-chiedere')
    await click('.cp-plan .btn', tr('Annulla', 'Undo'))
    await wait(500)
    await win.webContents.executeJavaScript(`[...document.querySelectorAll('.cp-plan')].at(-1)?.scrollIntoView({ block: 'start' })`)
    await wait(300)
    await shot('20q-annullato')
    // Più interventi possibili: la scheda di scelta, poi l'anteprima aperta dal clic (che non si applica).
    await click('.cp-head .btn', tr('Nuova', 'New'))
    await wait(400)
    await say(tr('Ho due versioni di pdf: cosa faccio?', 'I have two versions of pdf: what should I do?'))
    await win.webContents.executeJavaScript(`document.querySelector('.cp-choice')?.scrollIntoView({ block: 'start' })`)
    await wait(300)
    await shot('20q2-scelta')
    await click('.cp-choice .cp-option', '')
    await wait(500)
    await shot('20q3-scelta-anteprima')
    await autoApply(false)
    await click('.nav', tr('Agenti', 'Agents'))
    await wait(400)
    // Allega › Schermata: la vista accanto alla chat, senza la chat. Si salva anche l'immagine allegata.
    if (await click('.cp-attach .btn', tr('Schermata', 'Screenshot'))) {
      await wait(1000)
      await shot('20r-allega-schermata')
      const url = (await win.webContents.executeJavaScript(`document.querySelector('.cp-shot img')?.src ?? ''`)) as string
      await fs.writeFile(path.join(dir, '20r-allegato.png'), Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'))
      await win.webContents.executeJavaScript(`document.querySelector('.cp-shot-x')?.click()`)
    }
    // Uno screenshot incollato con Ctrl+V: miniatura sopra la casella, poi nel messaggio inviato.
    await click('.cp-head .btn', tr('Nuova', 'New'))
    await wait(400)
    await win.webContents.executeJavaScript(`(async () => {
      const c = document.createElement('canvas'); c.width = 900; c.height = 480
      const g = c.getContext('2d'); g.fillStyle = '#1e1e2e'; g.fillRect(0, 0, 900, 480); g.fillStyle = '#fff'
      g.font = 'bold 40px sans-serif'; g.fillText('3 skill da installare subito', 40, 80)
      g.font = '30px sans-serif'; ['commit-coach', 'turbo-setup', 'pdf-tools'].forEach((t, i) => g.fillText('• ' + t, 60, 170 + i * 70))
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'))
      const dt = new DataTransfer(); dt.items.add(new File([blob], 'screenshot.png', { type: 'image/png' }))
      const t = document.querySelector('.cp-input textarea'); t.focus()
      t.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, 'Ci sono skill utili per noi?'); t.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await wait(600)
    await shot('20l-screenshot-incollato')
    await click('.cp-input .btn', tr('Invia', 'Send'))
    await wait(1200)
    await shot('20m-screenshot-inviato')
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
