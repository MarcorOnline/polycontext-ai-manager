import { useEffect, useState } from 'react'
import { fmtList, tr } from '@shared/i18n'
import { TARGET_APP_NAMES, type Inventory, type PluginAlignment, type SyncPlan } from '@shared/types'

const count = (n: number, one: string, many: string) => (n ? [`${n} ${n === 1 ? one : many}`] : [])

/** Cosa caricherebbe l'altro agente, in una riga. */
function contents({ loads: x, to, tokens, compatible }: PluginAlignment): string {
  const agent = TARGET_APP_NAMES[to]
  return [
    ...count(x.skills.length, 'skill', tr('skill', 'skills')),
    ...count(x.commands.length, tr('comando', 'command'), tr('comandi', 'commands')),
    ...count(x.agents.length, tr('agente', 'agent'), tr('agenti', 'agents')),
    ...(x.hooks.length ? [`hook ${x.hooks.join(', ')}`] : []),
    ...count(x.servers.length, tr('server MCP', 'MCP server'), tr('server MCP', 'MCP servers')),
    tr(`~${tokens} token in più a sessione in ${agent}`, `~${tokens} more tokens per session in ${agent}`),
    ...(compatible ? [tr(`senza una versione per ${agent}, che ne legge il formato`, `no version for ${agent}, which can read its format`)] : [])
  ].join(' · ')
}

/** «Hai X su Claude ma non su Codex»: propone l'installazione, che passa sempre dall'anteprima, o di lasciare com'è. */
export function PluginAlignments({ inv, busy, preview }: { inv: Inventory; busy: boolean; preview: (prepare: () => Promise<SyncPlan>) => void }) {
  const [all, setAll] = useState<PluginAlignment[]>([])
  const [showIgnored, setShowIgnored] = useState(false)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let current = true
    // Senza suggerimenti il riquadro non c'è: un errore qui non deve fermare la vista.
    window.api.getSuggestions().then((r) => { if (current) setAll(r.align) }, () => undefined)
    return () => { current = false }
  }, [inv, tick])
  const open = all.filter((a) => !a.ignored)
  const left = all.length - open.length
  if (!all.length) return null
  const ignore = (a: PluginAlignment) => void window.api.ignoreSuggestion(a.id, !a.ignored).then(() => setTick((t) => t + 1))
  return (
    <details className="inv-align">
      <summary>{tr('Plugin presenti in un agente solo', 'Plugins on one agent only')} <span>({open.length})</span></summary>
      <ul>
        {(showIgnored ? all : open).map((a) => {
          const [from, to] = [TARGET_APP_NAMES[a.from], TARGET_APP_NAMES[a.to]]
          return (
            <li key={a.id}>
              <div>
                <b>{a.name}</b>{' · '}
                {a.mirrored.length
                  ? tr(`ora si può installare anche in ${to}. Il mirroring di ${fmtList(a.mirrored)} finisce solo a installazione verificata`, `can now be installed in ${to} too. Mirroring of ${fmtList(a.mirrored)} ends only once the installation is verified`)
                  : tr(`è in ${from} ma non in ${to}`, `is in ${from} but not in ${to}`)}
                <div className="small muted">{contents(a)}</div>
              </div>
              {!a.ignored && <button className="btn small" disabled={busy} aria-label={tr(`Installa ${a.name} anche in ${to}`, `Install ${a.name} in ${to} too`)} onClick={() => preview(() => window.api.planPlugin(a.plugin))}>{tr(`Installa anche in ${to}…`, `Install in ${to} too…`)}</button>}
              <button className="btn small ghost" aria-label={(a.ignored ? tr('Proponi di nuovo', 'Suggest again') : tr('Va bene così', 'Fine as it is')) + ' · ' + a.name} onClick={() => ignore(a)}>{a.ignored ? tr('Proponi di nuovo', 'Suggest again') : tr('Va bene così', 'Fine as it is')}</button>
            </li>
          )
        })}
      </ul>
      {!open.length && !showIgnored && <p className="small muted">{tr('Gli altri li hai lasciati così.', 'You left the others as they are.')}</p>}
      {left > 0 && <button className="btn small ghost" onClick={() => setShowIgnored(!showIgnored)}>{showIgnored ? tr('Nascondi quelli lasciati così', 'Hide the ones left as they are') : tr(`Mostra ${left} lasciati così`, `Show ${left} left as they are`)}</button>}
    </details>
  )
}
