import { describe, expect, it } from 'vitest'
// @ts-expect-error script JavaScript
import { accept, changes, current, fingerprint, publish, report } from '../scripts/upstream.mjs'

const entry = {
  repo: 'acme/tool', reviewed: { date: '2026-12-25', commit: 'c0ffee0000', release: 'v1' },
  watch: [{ path: 'src/a', sha: 'a1', taken: true, why: 'idea a', ours: ['src/x.ts'] }, { path: 'b.md', sha: 'b1', taken: false, why: 'idea b', ours: [] }]
}
const now = (a: string | null = 'a1', b: string | null = 'b1', release: string | null = 'v1') => ({ commit: 'deadbeef00', release, shas: { 'src/a': a, 'b.md': b } })

describe('controllo delle repo da cui prendiamo idee', () => {
  it('legge hash dei percorsi, commit e release, e si ferma se l\'elenco è incompleto', async () => {
    const answers = (truncated = false, tree = [{ path: 'src/a', sha: 'a2' }, { path: 'b.md', sha: 'b1' }, { path: 'altro', sha: 'z' }]) => async (route: string) =>
      route.endsWith('/releases/latest') ? null : route.includes('/git/trees/') ? { truncated, tree } : route.includes('/commits/') ? { sha: 'deadbeef00' } : { default_branch: 'main' }
    expect(await current(entry, answers())).toEqual({ commit: 'deadbeef00', release: null, shas: { 'src/a': 'a2', 'b.md': 'b1' } })
    await expect(current(entry, answers(true, []))).rejects.toThrow('incompleto')
  })

  it('segnala solo i percorsi osservati e la release', () => {
    expect(changes(entry, now()).any).toBe(false)
    expect(report(entry, now())).toContain('niente di nuovo')
    const text = report(entry, now('a2', null, 'v2'))
    expect(text).toContain('compare/c0ffee0000...deadbeef00')
    expect(text).toContain('v1 → **v2**')
    expect(text).toMatch(/Idee che usiamo\n- `src\/a`.*idea a\n {2}Da noi: `src\/x\.ts`/)
    expect(text).toMatch(/Idee scartate, da riconsiderare\n- `b\.md` \(\*\*spostato o eliminato\*\*\)/)
  })

  it('dopo la revisione non segnala più nulla', () => {
    const state = now('a2', 'b2', 'v2')
    const next = accept(entry, state, '2027-01-04')
    expect(changes(next, state).any).toBe(false)
    expect(next.reviewed).toEqual({ date: '2027-01-04', commit: 'deadbeef00', release: 'v2' })
    // Un percorso sparito va corretto a mano, non salvato come rivisto.
    expect(() => accept(entry, now('a2', null))).toThrow('b.md')
  })

  it('senza release fra i dati rivisti contano solo i percorsi', async () => {
    const { release: _, ...reviewed } = entry.reviewed
    const only = { ...entry, reviewed }
    const get = async (route: string) =>
      route.endsWith('/releases/latest') ? { tag_name: 'v9' } : route.includes('/git/trees/') ? { truncated: false, tree: [{ path: 'src/a', sha: 'a1' }, { path: 'b.md', sha: 'b1' }] } : route.includes('/commits/') ? { sha: 'deadbeef00' } : { default_branch: 'main' }
    const state = await current(only, get)
    expect(changes(only, state).any).toBe(false)
    expect(report(only, state)).toContain('niente di nuovo')
    expect(JSON.parse(JSON.stringify(accept(only, state, '2027-01-04'))).reviewed).toEqual({ date: '2027-01-04', commit: 'deadbeef00' })
  })

  it('apre una issue sola, la aggiorna e non riapre quelle già viste', () => {
    const run = (issues: { number: number; title: string; state: string }[], state = now('a2')) => {
      const calls: string[][] = []
      const out = publish(entry, state, (args: string[]) => (args[1] === 'list' ? JSON.stringify(issues) : (calls.push(args.slice(0, 3)), '')))
      return { out, calls }
    }
    const title = (s: ReturnType<typeof now>) => `Upstream: acme/tool è cambiata (${fingerprint(s)})`
    expect(run([]).calls).toEqual([['issue', 'create', '--title']])
    expect(run([{ number: 4, title: title(now('a3')), state: 'OPEN' }]).calls).toEqual([['issue', 'edit', '4']])
    expect(run([{ number: 4, title: title(now('a2')), state: 'CLOSED' }])).toEqual({ out: 'già segnalata', calls: [] })
    expect(run([{ number: 4, title: title(now('a3')), state: 'CLOSED' }]).calls).toEqual([['issue', 'create', '--title']])
  })
})
