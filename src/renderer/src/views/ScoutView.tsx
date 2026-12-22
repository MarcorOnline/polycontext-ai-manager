import { useEffect, useState } from 'react'
import { tr } from '@shared/i18n'
import type { ScoutTools } from '@shared/types'
import type { Ctx } from '../App'
import { agentSkillLabel, useAgentSkill } from './AgentSkill'

/**
 * La scheda del valutatore di skill: a cosa serve e come si usa. La richiesta si fa nella chat di Poly, aperta accanto
 * con gli esempi. Qui solo letture (programmi trovati, stato di skill-evaluator) e il piano di skill-evaluator, su clic.
 */
export function ScoutView({ ctx }: { ctx: Ctx }) {
  const s = ctx.settings
  const [tools, setTools] = useState<ScoutTools>()
  const skill = useAgentSkill()
  useEffect(() => void window.api.scoutTools().then(setTools, () => undefined), [])
  const mine = ctx.inventory?.entities.filter((e) => e.kind === 'skill').length
  const win = ctx.info.platform === 'win32'
  const install = (winget: string, brew: string) => (win ? `winget install ${winget}` : `brew install ${brew}`)

  const tool = (on: boolean | undefined, name: string, what: string, missing: string) => (
    <li>
      <span className={on ? 'ok' : 'no'} aria-hidden>
        {on ? '✓' : '○'}
      </span>
      <span>
        <b>{name}</b> · {what}
        {tools && !on && <span className="muted small"> — {missing}</span>}
      </span>
    </li>
  )

  return (
    <div className="stack settings scout-view">
      {skill.modal}
      {skill.result && <div className="toast">{skill.result}</div>}
      <section className="stack-sm">
        <h2>{tr('Valutatore di skill', 'Skill evaluator')}</h2>
        <p className="lead">
          {tr(
            'Hai visto un video, un post o un repo che consiglia delle skill? Prima di installarle, Poly le valuta per te: se servono ai tuoi progetti, se si sovrappongono a quelle che hai già, quanto pesano nel contesto e se sono sicure.',
            'Saw a video, a post or a repo recommending some skills? Before you install them, Poly evaluates them for you: whether they help your projects, whether they overlap with the ones you already have, how much context they take and whether they are safe.'
          )}
        </p>
        <p className="muted">{tr('Scrivi la richiesta nella chat di Poly qui a destra: in una conversazione nuova trovi degli esempi da completare.', 'Write the request in Poly’s chat on the right: a new conversation has some examples to complete.')}</p>
      </section>

      <section className="stack-sm">
        <h3>{tr('Come funziona', 'How it works')}</h3>
        <ol className="scout-steps">
          <li>
            {tr(
              'Dai a Poly quello che hai trovato: il link di un repo GitHub o di skills.sh, una pagina, un video di Instagram, TikTok o YouTube, il testo di un post, o uno screenshot (Ctrl+V nella chat).',
              'Give Poly what you found: a GitHub or skills.sh repo link, a page, an Instagram, TikTok or YouTube video, the text of a post, or a screenshot (Ctrl+V in the chat).'
            )}
          </li>
          <li>
            {tr(
              'Poly guarda il video (fotogrammi e audio trascritto sul computer), trova le skill e le scarica in quarantena, senza eseguirle.',
              'Poly watches the video (frames and audio transcribed on the computer), finds the skills and downloads them into quarantine, without running them.'
            )}
          </li>
          <li>
            {mine
              ? tr(
                  `Le confronta con le tue ${mine} skill e con quanto le usi, e ne controlla la sicurezza.`,
                  `It compares them with your ${mine} skills and how much you use them, and checks their security.`
                )
              : tr('Le confronta con le tue skill e con quanto le usi, e ne controlla la sicurezza.', 'It compares them with your skills and how much you use them, and checks their security.')}
          </li>
          <li>
            {tr(
              'Ti propone un piano di installazione, in generale o per un solo progetto: le consigliate sono già spuntate, quelle a rischio alto chiedono una seconda conferma. Niente si installa finché non premi Installa, e ogni installazione ha il suo backup.',
              'It proposes an installation plan, in general or for a single project: the recommended ones are already checked, high-risk ones ask for a second confirmation. Nothing is installed until you press Install, and every installation has its backup.'
            )}
          </li>
        </ol>
      </section>

      <section className="stack-sm">
        <h3>{tr('Programmi', 'Programs')}</h3>
        <ul className="scout-tools">
          {tool(tools?.ytdlp, 'yt-dlp', tr('scarica i video', 'downloads the videos'), tr(`installalo con «${install('yt-dlp.yt-dlp', 'yt-dlp')}»`, `install it with “${install('yt-dlp.yt-dlp', 'yt-dlp')}”`))}
          {tool(tools?.ffmpeg, 'ffmpeg', tr('estrae i fotogrammi', 'extracts the frames'), tr(`installalo con «${install('Gyan.FFmpeg', 'ffmpeg')}»`, `install it with “${install('Gyan.FFmpeg', 'ffmpeg')}”`))}
          {tool(tools?.whisper, 'Whisper', tr('trascrive l’audio sul computer', 'transcribes the audio on the computer'), tr('Poly lo propone dalla chat al primo video', 'Poly offers it in the chat at the first video'))}
          {tool(tools?.skillspector, 'SkillSpector', tr('controlla la sicurezza delle skill', 'checks the security of skills'), tr('Poly lo propone dalla chat alla prima valutazione', 'Poly offers it in the chat at the first evaluation'))}
        </ul>
        <p className="muted small">
          {tr('Cookie per i video che chiedono l’accesso', 'Cookies for videos that require a login')}: {s.scout.videoCookies || tr('nessuno', 'none')} ·{' '}
          <button className="btn link small" onClick={() => ctx.goto('settings')}>
            {tr('Impostazioni', 'Settings')}
          </button>
        </p>
      </section>

      <section className="stack-sm">
        <h3>{tr('Anche in Claude Code e Codex', 'In Claude Code and Codex too')}</h3>
        <p className="muted small">
          {tr(
            'Con la skill «skill-evaluator», quando chiedi a Claude Code o a Codex di installare una skill la valutano allo stesso modo e lasciano a PolyContext la richiesta, che ritrovi nella chat di Poly come piano da approvare. Prende il posto di skill-installer e pesa circa 100 token in ogni sessione.',
            'With the “skill-evaluator” skill, when you ask Claude Code or Codex to install a skill they evaluate it the same way and leave the request to PolyContext, which you find in Poly’s chat as a plan to approve. It replaces skill-installer and costs about 100 tokens per session.'
          )}
        </p>
        {!s.scout.agentSkill ? (
          <p className="small">
            {tr('Spenta in Impostazioni.', 'Turned off in Settings.')}{' '}
            <button className="btn link small" onClick={() => ctx.goto('settings')}>
              {tr('Impostazioni', 'Settings')}
            </button>
          </p>
        ) : (
          skill.state && (
            <div className="row">
              <span className="muted">{agentSkillLabel(skill.state.state)}</span>
              {skill.state.state !== 'current' && (
                <button className="btn small primary" onClick={skill.propose}>
                  {skill.state.state === 'outdated' ? tr('Aggiorna…', 'Update…') : tr('Installa…', 'Install…')}
                </button>
              )}
            </div>
          )
        )}
      </section>
    </div>
  )
}
