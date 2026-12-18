import { promises as fs } from 'node:fs'
import type { Diagnostics } from '../core/diagnostics'
import path from 'node:path'
import type { VideoCookieBrowser } from '@shared/types'
import { tr } from '@shared/i18n'
import { findTool, runTool, tail } from './proc'
import { transcribe } from './whisper'

/**
 * Video (Instagram, TikTok, YouTube…) che consigliano skill: yt-dlp scarica video, didascalia e sottotitoli,
 * ffmpeg ne estrae alcuni fotogrammi, che il copilota guarda come immagini (link e nomi spesso sono scritti nel video).
 * Se non ci sono sottotitoli, l'audio si trascrive in locale con whisper (whisper.ts), quando è installato.
 * Tutto in userData/scout/video-<id>/; il video si cancella dopo l'estrazione, restano didascalia, trascrizione e fotogrammi.
 */

export const findYtDlp = (env: NodeJS.ProcessEnv = process.env) => findTool(['yt-dlp'], { envVar: 'POLYCONTEXT_YTDLP', env })
export const findFfmpeg = (env: NodeJS.ProcessEnv = process.env) => findTool(['ffmpeg'], { envVar: 'POLYCONTEXT_FFMPEG', env })

export interface VideoResult {
  url: string
  title?: string
  uploader?: string
  duration?: number
  description?: string
  subtitles?: string
  /** L'audio trascritto con whisper, quando non ci sono sottotitoli. */
  transcript?: string
  /** Niente sottotitoli e whisper non installato: l'audio non si è potuto ascoltare. */
  needsTranscriber?: boolean
  /** Link nella didascalia: spesso sono i repo delle skill. */
  links: string[]
  frames: string[]
  warnings: string[]
}

const MAX_FRAMES = 12

/** Il testo di un file .vtt, senza tempi, tag e righe ripetute (i sottotitoli automatici si ripetono). */
export function vttText(vtt: string): string {
  const out: string[] = []
  for (const raw of vtt.split(/\r?\n/)) {
    const line = raw.replace(/<[^>]+>/g, '').trim()
    if (!line || line === 'WEBVTT' || /^(Kind|Language|NOTE)\b/.test(line) || /-->/.test(line) || /^\d+$/.test(line)) continue
    if (out.at(-1) !== line) out.push(line)
  }
  return out.join(' ').replace(/\s+/g, ' ').trim()
}

export const linksIn = (text: string) => [...new Set(text.match(/https?:\/\/[^\s)<>"'\]]+/g) ?? [])].map((u) => u.replace(/[.,;:!?]+$/, '')).slice(0, 30)

const cookiesUnreadable = (err: string) => /could not find .*cookies? database|failed to decrypt|could not copy .*cookie|cookie.*(?:locked|permission denied)|app.?bound|dpapi/.test(err.toLowerCase())
const needsLogin = (err: string) => /429|too many requests|rate.?limit|login required|log in|cookies|private|empty media response|requested content is not available/.test(err.toLowerCase())

/** Un errore di yt-dlp in parole semplici, con il rimedio quando c'è. */
export function explain(err: string, cookies: VideoCookieBrowser): string {
  const e = err.toLowerCase()
  // Prima dei limiti del sito: un browser senza profilo o con i cookie protetti non è un problema di accesso.
  if (cookies && cookiesUnreadable(e))
    return tr(
      `yt-dlp non riesce a leggere i cookie di ${cookies} (${tail(err, 1).replace(/^ERROR:\s*/, '')}). In Impostazioni › Valutatore di skill scegli un browser installato in cui sei entrato nel sito: su Windows Chrome ed Edge proteggono i cookie, Firefox no. Oppure incolla la didascalia o scrivi i nomi delle skill che vedi nel video.`,
      `yt-dlp can’t read the ${cookies} cookies (${tail(err, 1).replace(/^ERROR:\s*/, '')}). In Settings › Skill evaluator choose an installed browser where you are signed in to the site: on Windows Chrome and Edge protect their cookies, Firefox doesn’t. Or paste the caption or write the names of the skills you see in the video.`
    )
  if (needsLogin(e))
    return cookies
      ? tr(
          `Il sito chiede l’accesso o limita le richieste, anche con i cookie di ${cookies}. Controlla di essere entrato nel sito con quel browser e riprova fra qualche minuto, oppure incolla la didascalia o scrivi i nomi delle skill che vedi nel video.`,
          `The site asks for a login or limits requests, even with the ${cookies} cookies. Check that you are signed in to the site in that browser and try again in a few minutes, or paste the caption or write the names of the skills you see in the video.`
        )
      : tr(
          'Il sito chiede l’accesso o limita le richieste (succede spesso con Instagram). In Impostazioni › Valutatore di skill puoi scegliere il browser in cui sei entrato nel sito: yt-dlp ne userà i cookie. Oppure incolla la didascalia o scrivi i nomi delle skill che vedi nel video.',
          'The site asks for a login or limits requests (common with Instagram). In Settings › Skill evaluator you can choose the browser where you are signed in to the site: yt-dlp will use its cookies. Or paste the caption or write the names of the skills you see in the video.'
        )
  if (/unsupported url/.test(e)) return tr('yt-dlp non sa leggere questo sito.', 'yt-dlp can’t read this site.')
  return tail(err, 4)
}

export async function analyzeVideo(
  url: string,
  dir: string,
  opts: { env: Record<string, string>; cookies: VideoCookieBrowser; whisper?: string | null; run?: typeof runTool; diagnostics?: Diagnostics }
): Promise<VideoResult> {
  const run = opts.run ?? runTool
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new Error(tr(`"${url}" non è un link`, `"${url}" is not a link`))
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(tr('Solo link http e https', 'Only http and https links'))
  const ytdlp = findYtDlp(opts.env)
  if (!ytdlp)
    throw new Error(
      tr(
        `Per guardare i video serve yt-dlp, che qui non c’è. Installalo (${process.platform === 'win32' ? '«winget install yt-dlp.yt-dlp»' : '«brew install yt-dlp»'} o «uv tool install yt-dlp»), poi riprova. Intanto puoi incollare la didascalia o i nomi delle skill.`,
        `Watching videos needs yt-dlp, which isn’t installed. Install it (${process.platform === 'win32' ? '“winget install yt-dlp.yt-dlp”' : '“brew install yt-dlp”'} or “uv tool install yt-dlp”), then try again. Meanwhile you can paste the caption or the skill names.`
      )
    )
  await fs.mkdir(dir, { recursive: true })
  const args = [
    '--no-playlist',
    '--no-progress',
    '--no-mtime',
    '--max-filesize',
    '300M',
    '-f',
    'best[height<=720]/bv*[height<=720]+ba/best',
    '--write-info-json',
    '--write-subs',
    '--write-auto-subs',
    '--sub-langs',
    'it.*,en.*',
    '--sub-format',
    'vtt',
    '--write-thumbnail',
    '--convert-thumbnails',
    'jpg',
    '-o',
    path.join(dir, 'video.%(ext)s'),
    '--',
    u.toString()
  ]
  // Prima senza cookie: molti video pubblici si leggono così, e i cookie di Chrome ed Edge su Windows non si leggono.
  // I cookie del browser scelto servono solo se il sito, senza, chiede l'accesso o limita le richieste.
  const attempt = async (cookies: VideoCookieBrowser) => {
    const r = await run(ytdlp, cookies ? ['--cookies-from-browser', cookies, ...args] : args, { timeoutMs: 4 * 60_000, env: opts.env, cwd: dir })
    const infoFile = (await fs.readdir(dir)).find((f) => f.endsWith('.info.json'))
    return { r, infoFile, fail: r.code !== 0 && !infoFile }
  }
  let a = await attempt('')
  if (a.fail && opts.cookies && !a.r.timedOut && needsLogin(a.r.err || a.r.out)) {
    opts.diagnostics?.record('video.retry', 'error', { error: a.r.err || a.r.out, exitCode: a.r.code })
    a = await attempt(opts.cookies)
  }
  const { r, infoFile } = a
  const files = await fs.readdir(dir)
  if (a.fail) throw new Error(r.timedOut ? tr('yt-dlp: tempo scaduto (4 minuti)', 'yt-dlp: timed out (4 minutes)') : explain(r.err || r.out, opts.cookies))
  const warnings: string[] = []
  let info: { title?: string; uploader?: string; channel?: string; duration?: number; description?: string } = {}
  if (infoFile) info = JSON.parse(await fs.readFile(path.join(dir, infoFile), 'utf8'))
  const subFile = files.find((f) => f.endsWith('.vtt'))
  const subtitles = subFile ? vttText(await fs.readFile(path.join(dir, subFile), 'utf8')).slice(0, 8000) : undefined
  const video = files.find((f) => /^video\.(mp4|webm|mkv|mov|m4v)$/i.test(f))
  const frames: string[] = []
  const ffmpeg = findFfmpeg(opts.env)
  if (video && ffmpeg) {
    const dur = info.duration && info.duration > 0 ? info.duration : 30
    const n = Math.min(MAX_FRAMES, Math.max(4, Math.round(dur / 4)))
    const step = Math.max(0.5, dur / n)
    const fr = await runTool(
      ffmpeg,
      ['-hide_banner', '-loglevel', 'error', '-i', path.join(dir, video), '-vf', `fps=1/${step.toFixed(2)},scale='min(768,iw)':-2`, '-frames:v', String(n), '-q:v', '5', path.join(dir, 'frame_%02d.jpg')],
      { timeoutMs: 2 * 60_000, env: opts.env, cwd: dir }
    )
    if (fr.code !== 0) {
      opts.diagnostics?.record('video.frames', 'error', { exitCode: fr.code, error: fr.timedOut ? 'timeout' : fr.err })
      warnings.push(tr(`ffmpeg non è riuscito a estrarre i fotogrammi: ${tail(fr.err, 2)}`, `ffmpeg couldn't extract the frames: ${tail(fr.err, 2)}`))
    }
    for (const f of (await fs.readdir(dir)).filter((x) => /^frame_\d+\.jpg$/.test(x)).sort()) frames.push(path.join(dir, f))
  } else if (video && !ffmpeg) warnings.push(tr('ffmpeg non c’è: niente fotogrammi, solo la copertina. Installalo per guardare il video.', 'ffmpeg isn’t installed: no frames, only the cover. Install it to watch the video.'))
  else if (!video) warnings.push(tr('Video non scaricato: solo didascalia e copertina.', 'Video not downloaded: caption and cover only.'))
  if (!frames.length) {
    const thumb = (await fs.readdir(dir)).find((f) => /^video\.jpg$/i.test(f))
    if (thumb) frames.push(path.join(dir, thumb))
  }
  let transcript: string | undefined
  let needsTranscriber = false
  if (video && !subtitles) {
    if (opts.whisper) {
      try {
        transcript = (await transcribe(opts.whisper, path.join(dir, video), dir, opts.env)).slice(0, 8000) || undefined
        if (!transcript) warnings.push(tr('Nel video non si sente parlare: niente trascrizione.', 'No speech in the video: no transcript.'))
      } catch (e) {
        opts.diagnostics?.record('video.transcribe', 'error', { error: e })
        warnings.push(tr(`Trascrizione non riuscita: ${(e as Error).message}`, `Transcription failed: ${(e as Error).message}`))
      }
    } else needsTranscriber = true
  }
  if (video) await fs.rm(path.join(dir, video), { force: true }).catch(() => undefined)
  const description = info.description?.trim() || undefined
  return {
    url: u.toString(),
    ...(info.title ? { title: info.title } : {}),
    ...(info.uploader || info.channel ? { uploader: info.uploader ?? info.channel } : {}),
    ...(info.duration ? { duration: Math.round(info.duration) } : {}),
    ...(description ? { description: description.slice(0, 6000) } : {}),
    ...(subtitles ? { subtitles } : {}),
    ...(transcript ? { transcript } : {}),
    ...(needsTranscriber ? { needsTranscriber } : {}),
    links: linksIn(`${description ?? ''} ${subtitles ?? ''} ${transcript ?? ''}`),
    frames,
    warnings
  }
}
