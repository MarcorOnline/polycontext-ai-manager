import { useState } from 'react'
import { tr } from '@shared/i18n'
import { scoutPrompt } from './prompts'

/**
 * Il valutatore di skill nel pannello di Poly: cosa valutare (link, testo, video) e per dove (in generale o un progetto).
 * Prepara la richiesta nella casella della chat; la manda l'utente.
 */
export function ScoutForm({ projects, onReady, onCancel }: { projects: { path: string; name: string }[]; onReady: (text: string) => void; onCancel: () => void }) {
  const [material, setMaterial] = useState('')
  const [scope, setScope] = useState('')
  const project = projects.find((p) => p.path === scope)
  return (
    <div className="cp-scout">
      <div className="row">
        <b>{tr('Valuta skill trovate in rete', 'Evaluate skills found online')}</b>
      </div>
      <textarea
        rows={4}
        autoFocus
        value={material}
        onChange={(e) => setMaterial(e.target.value)}
        placeholder={tr(
          'Incolla link (repo GitHub, skills.sh, un post, un video di Instagram, TikTok o YouTube) o il testo che le consiglia…',
          'Paste links (GitHub repo, skills.sh, a post, an Instagram, TikTok or YouTube video) or the text recommending them…'
        )}
      />
      <label className="row small">
        {tr('Per', 'For')}
        <select value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="">{tr('tutti i progetti (in generale)', 'all projects (in general)')}</option>
          {projects.map((p) => (
            <option key={p.path} value={p.path}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <p className="small muted">
        {tr(
          'Poly scarica le skill in quarantena senza eseguirle, le confronta con quelle che hai e ne controlla la sicurezza (anche con SkillSpector). Alla fine propone l’installazione: scegli tu quali.',
          'Poly downloads the skills into quarantine without running them, compares them with yours and checks their security (also with SkillSpector). At the end it proposes the installation: you choose which ones.'
        )}
      </p>
      <div className="row end">
        <button className="btn small ghost" onClick={onCancel}>
          {tr('Annulla', 'Cancel')}
        </button>
        <button className="btn small primary" disabled={!material.trim()} onClick={() => onReady(scoutPrompt(material, project))}>
          {tr('Prepara la richiesta', 'Prepare the request')}
        </button>
      </div>
    </div>
  )
}
