import { tr } from '@shared/i18n'
import type { UpdateStatus } from '@shared/types'

/** L'avviso di una versione nuova, sopra il numero di versione: scarica nell'app, poi riavvia e aggiorna. */
export function UpdateCard({ updates, mac }: { updates: UpdateStatus; mac: boolean }) {
  const { release, download } = updates
  if (!release) return null
  const state = download?.state
  return (
    <section className="update-card" aria-label={tr('Aggiornamento di PolyContext', 'PolyContext update')}>
      <p role="status">
        <b>{state === 'ready' ? tr(`${release.tag} pronta`, `${release.tag} ready`) : tr(`${release.tag} disponibile`, `${release.tag} available`)}</b>
        {state === 'error' && <><br />{tr('Aggiornamento non riuscito.', 'The update failed.')}</>}
      </p>
      {state === 'running' ? (
        <label className="small">
          {tr('Scaricamento', 'Downloading')} {download?.percent ?? 0}%
          <progress max={100} value={download?.percent ?? 0} />
        </label>
      ) : state === 'ready' || state === 'installing' ? (
        <button className="btn primary" disabled={state === 'installing'} onClick={() => void window.api.installUpdate()}>
          {state === 'installing' ? tr('Chiusura…', 'Closing…') : mac ? tr('Chiudi e apri il dmg', 'Quit and open the dmg') : tr('Riavvia e aggiorna', 'Restart and update')}
        </button>
      ) : (
        release.installer && (
          <button className="btn primary" onClick={() => void window.api.downloadUpdate()}>
            {state === 'error' ? tr('Riprova', 'Try again') : tr('Scarica', 'Download')}
          </button>
        )
      )}
      <a className="update-link small" href={release.url} target="_blank" rel="noreferrer noopener">
        {release.installer && state !== 'error' ? tr('Novità ↗', 'What’s new ↗') : tr('Scarica da GitHub ↗', 'Get it on GitHub ↗')}
      </a>
    </section>
  )
}
