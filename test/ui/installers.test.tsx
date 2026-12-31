// @vitest-environment happy-dom
// Elementi → Archivio e backup: le skill di un installatore si vedono, ma non fra quelle da adottare.
import { expect, it } from 'vitest'
import { SyncView } from '../../src/renderer/src/views/SyncView'
import type { Instance, Inventory } from '../../src/shared/types'
import { context, emptyInventory } from './fixtures'
import { fakeApi, mount, text } from './helpers'

const inventory = (): Inventory => {
  const projects = ['uno', 'due', 'tre']
  const skill = (project: string, name: string, origin?: string): Instance => {
    const path = `/finto/repos/${project}/.claude/skills/${name}`
    return { id: path, kind: 'skill', name, locationId: project, path, realPath: path, linked: false, contentHash: 'h', enabled: true, origin }
  }
  return {
    ...emptyInventory(),
    locations: projects.map((p) => ({ id: p, label: p, level: 'project', path: `/finto/repos/${p}`, consumers: ['claude'], readonly: false, project: `/finto/repos/${p}` })),
    instances: [
      ...projects.flatMap((p) => [skill(p, 'speckit-piano', 'spec-kit 1.1.0'), skill(p, 'speckit-prove', 'spec-kit 1.2.0')]),
      skill('uno', 'acme-rivedi', 'acme-kit 2.0.0, modificata'),
      skill('uno', 'di-team', 'acme-blueprints 0.4.0'),
      skill('due', 'a-mano')
    ]
  }
}

it('una riga per installatore, e niente da adottare', async () => {
  fakeApi()
  const host = await mount(<SyncView ctx={context({ inventory: inventory() })} />)
  expect(text(host)).toContain('2 skill gestite da spec-kit in 3 progetti: le aggiorna lui, non vanno in archivio')
  expect(text(host)).toContain('1 skill gestita da acme-kit in 1 progetto: la aggiorna lui, non va in archivio')
  expect(text(host)).not.toContain('blueprints')
  expect(text(host)).toContain('Niente da adottare.')
  expect(host.querySelector('[title="speckit-piano, speckit-prove"]')).toBeTruthy()
})
