import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ScanPhase } from '../src/shared/types'
import { SettingsStore } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { scan } from '../src/main/scanner'
import { outcomeState, outcomeText, phaseText, shortDir } from '../src/main/mascot/text'

describe('Poly, la mascotte', () => {
  it('le frasi delle fasi nominano solo le ultime due parti della cartella', () => {
    const root = path.join('C:', 'Users', 'qualcuno', 'source', 'repos')
    expect(shortDir(root)).toBe(path.join('source', 'repos'))
    expect(phaseText({ step: 'projects', root })).toBe(`cerca nei progetti in ${path.join('source', 'repos')}`)
    expect(phaseText({ step: 'projects', root: path.join('C:', 'Users', 'qualcuno') }, path.join('C:', 'Users', 'qualcuno'))).toBe('cerca nei progetti nella home')
    expect(phaseText({ step: 'claude' })).toContain('Claude')
    expect(phaseText({ step: 'orca' })).toContain('Orca')
  })

  it('il risultato: nessuna novità, una, tante, errore', () => {
    expect([outcomeState({ news: 0 }), outcomeText({ news: 0 })]).toEqual(['done', 'ha finito: nessuna novità.'])
    expect([outcomeState({ news: 1 }), outcomeText({ news: 1 })]).toEqual(['news', 'ha trovato una novità da guardare. Clicca per aprire.'])
    expect(outcomeText({ news: 4 })).toBe('ha trovato 4 novità da guardare. Clicca per aprire.')
    expect(outcomeState({ news: 4, error: true })).toBe('error')
  })

  it('la scansione avvisa le fasi in ordine, con le root dei progetti', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-poly-'))
    const repos = path.join(home, 'repos')
    await fs.mkdir(path.join(repos, 'a', '.git'), { recursive: true })
    const paths: ResolvedPaths = {
      platform: process.platform,
      home,
      claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
      codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
      orca: { claudeHomes: [path.join(home, 'orca-claude')], codexHomes: [] },
      machine: { claudeManaged: [], codex: [] }
    }
    const phases: ScanPhase[] = []
    const { inventory } = await scan({ roots: [repos], excludeDirs: [], maxDepth: 2, onPhase: (p) => phases.push(p) }, paths)
    expect(phases).toEqual([{ step: 'claude' }, { step: 'orca' }, { step: 'codex' }, { step: 'projects', root: repos }])
    expect(inventory.projects).toHaveLength(1)
    // Un ascoltatore che lancia non ferma la scansione.
    const again = await scan({ roots: [repos], excludeDirs: [], maxDepth: 2, onPhase: () => { throw new Error('no') } }, paths)
    expect(again.inventory.projects).toHaveLength(1)
  })

  it('acceso di default; si spegne dalle impostazioni e resta spento', async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-poly-set-')), 'settings.json')
    const store = new SettingsStore(file)
    expect((await store.load()).mascot).toBe(true)
    await store.update({ mascot: false })
    expect((await new SettingsStore(file).load()).mascot).toBe(false)
    // Impostazioni di versioni precedenti, senza il campo: acceso.
    await fs.writeFile(file, JSON.stringify({ onboarded: true }))
    expect((await new SettingsStore(file).load()).mascot).toBe(true)
  })
})
