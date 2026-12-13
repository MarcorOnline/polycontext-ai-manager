import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tr } from '@shared/i18n'
import { findTool, runTool, tail } from './proc'
import { findUv, uvMissing } from './spector'

/**
 * Trascrizione dell'audio dei video, in locale: whisper-ctranslate2 (faster-whisper, licenza MIT), con il modello small
 * quantizzato int8 su CPU. Si installa al primo uso, su clic dell'utente, con `uv tool install` (Python 3.12);
 * il modello (circa 480 MB) si scarica da Hugging Face alla prima trascrizione e resta nella sua cache.
 * L'audio non lascia il computer. Verificato il 13/12/2026: 12 secondi di parlato in italiano, circa 3 secondi dopo il download.
 */

export const WHISPER_PACKAGE = 'whisper-ctranslate2'
export const WHISPER_MODEL = 'small'
/** Parole che nei video sulle skill tornano spesso: senza, «Claude Code» diventa «Cloud Code» e «commit» «Comet». */
const VOCABULARY = 'Claude Code, Codex, skill, plugin, MCP, GitHub, repository, commit, agent, prompt.'

export const findWhisper = (env: NodeJS.ProcessEnv = process.env) => findTool([WHISPER_PACKAGE], { envVar: 'POLYCONTEXT_WHISPER', env })

/** `uv tool install`: scarica Python 3.12 se manca e mette whisper-ctranslate2 in ~/.local/bin. Al massimo 10 minuti. */
export async function installWhisper(env: Record<string, string>): Promise<string> {
  const uv = findUv(env)
  if (!uv) throw new Error(uvMissing(tr('la trascrizione', 'transcription')))
  const r = await runTool(uv, ['tool', 'install', '--python', '3.12', WHISPER_PACKAGE], { timeoutMs: 10 * 60_000, env })
  const bin = findWhisper(env)
  if (!bin) throw new Error(tr(`Installazione della trascrizione non riuscita${r.timedOut ? ' (tempo scaduto)' : ''}:\n${tail(r.err || r.out)}`, `Transcription install failed${r.timedOut ? ' (timed out)' : ''}:\n${tail(r.err || r.out)}`))
  return bin
}

/** Gli argomenti fissi di una trascrizione: testo semplice in dir, lingua riconosciuta da sola, pause tolte. */
export const whisperArgs = (file: string, dir: string) => [
  file,
  '--model',
  WHISPER_MODEL,
  '--device',
  'cpu',
  '--compute_type',
  'int8',
  '--vad_filter',
  'True',
  '--output_format',
  'txt',
  '--output_dir',
  dir,
  '--verbose',
  'False',
  '--initial_prompt',
  VOCABULARY
]

/** Il testo di un file (video o audio). Al massimo 15 minuti: la prima volta comprende il download del modello. */
export async function transcribe(bin: string, file: string, dir: string, env: Record<string, string>): Promise<string> {
  const r = await runTool(bin, whisperArgs(file, dir), {
    timeoutMs: 15 * 60_000,
    env: { ...env, NO_COLOR: '1', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
    cwd: dir
  })
  const out = path.join(dir, `${path.basename(file, path.extname(file))}.txt`)
  const text = await fs.readFile(out, 'utf8').catch(() => null)
  if (text === null) throw new Error(r.timedOut ? tr('tempo scaduto', 'timed out') : tail(r.err || r.out, 3) || `exit ${r.code}`)
  return text.replace(/\s+/g, ' ').trim()
}
