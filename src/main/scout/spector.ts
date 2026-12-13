import os from 'node:os'
import path from 'node:path'
import type { SpectorResult } from '@shared/types'
import { tr } from '@shared/i18n'
import { findTool, runTool, tail } from './proc'

/**
 * SkillSpector (NVIDIA, Apache 2.0): analisi di sicurezza statica delle skill, più un'analisi semantica con un modello.
 * Si installa al primo uso, su clic dell'utente, con `uv tool install` (Python 3.13, perché yara-python ha le wheel solo
 * per 3.12 e 3.13). L'analisi semantica usa il Claude Code installato (provider claude_cli: testo della skill solo su stdin,
 * permessi negati, nessun MCP), con il login dell'utente: niente chiavi. Senza Claude Code gira solo la parte statica.
 * Su Windows SkillSpector non scrive i report su file (--output): il JSON arriva su stdout.
 */

export const SPECTOR_SOURCE = 'git+https://github.com/NVIDIA/SkillSpector'

export const findSpector = (env: NodeJS.ProcessEnv = process.env) => findTool(['skillspector'], { envVar: 'POLYCONTEXT_SKILLSPECTOR', env })
export const findUv = (env: NodeJS.ProcessEnv = process.env) => findTool(['uv'], { envVar: 'POLYCONTEXT_UV', env, dirs: [path.join(os.homedir(), '.cargo', 'bin')] })

export function uvMissing(what = 'SkillSpector'): string {
  return process.platform === 'win32'
    ? tr(
        `Per installare ${what} serve uv, il gestore di pacchetti Python di Astral. Installalo con «winget install astral-sh.uv» in un terminale, poi premi Riprova.`,
        `Installing ${what} needs uv, Astral’s Python package manager. Install it with “winget install astral-sh.uv” in a terminal, then press Retry.`
      )
    : tr(
        `Per installare ${what} serve uv, il gestore di pacchetti Python di Astral. Installalo con «brew install uv» o «curl -LsSf https://astral.sh/uv/install.sh | sh», poi premi Riprova.`,
        `Installing ${what} needs uv, Astral’s Python package manager. Install it with “brew install uv” or “curl -LsSf https://astral.sh/uv/install.sh | sh”, then press Retry.`
      )
}

/** `uv tool install`: scarica Python 3.13 se manca e mette skillspector in ~/.local/bin. Al massimo 10 minuti. */
export async function installSpector(env: Record<string, string>): Promise<string> {
  const uv = findUv(env)
  if (!uv) throw new Error(uvMissing())
  const r = await runTool(uv, ['tool', 'install', '--python', '3.13', SPECTOR_SOURCE], { timeoutMs: 10 * 60_000, env })
  const bin = findSpector(env)
  if (!bin) throw new Error(tr(`Installazione di SkillSpector non riuscita${r.timedOut ? ' (tempo scaduto)' : ''}:\n${tail(r.err || r.out)}`, `SkillSpector installation failed${r.timedOut ? ' (timed out)' : ''}:\n${tail(r.err || r.out)}`))
  return bin
}

interface Report {
  risk_assessment?: { score?: number; severity?: string; recommendation?: string }
  issues?: { id?: string; category?: string; pattern?: string; severity?: string; finding?: string; explanation?: string; location?: { file?: string; start_line?: number } }[]
  metadata?: { llm_requested?: boolean; llm_available?: boolean; skillspector_version?: string }
}

const SEV = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO']

/** Il report JSON di SkillSpector ridotto a quello che serve: punteggio, fascia, raccomandazione, problemi principali. */
export function parseReport(stdout: string, at = new Date().toISOString()): SpectorResult {
  const start = stdout.indexOf('{')
  const r = JSON.parse(start > 0 ? stdout.slice(start) : stdout) as Report
  const ra = r.risk_assessment ?? {}
  const issues = [...(r.issues ?? [])]
    .sort((a, b) => SEV.indexOf((a.severity ?? 'INFO').toUpperCase()) - SEV.indexOf((b.severity ?? 'INFO').toUpperCase()))
    .slice(0, 12)
    .map((i) => {
      const what = [i.category, i.pattern].filter(Boolean).join(' · ')
      const text = `${what}${i.finding ? `: ${i.finding.replace(/\s+/g, ' ').slice(0, 160)}` : ''}`
      const file = i.location?.file ? `${i.location.file}${i.location.start_line ? `:${i.location.start_line}` : ''}` : undefined
      return { severity: (i.severity ?? 'INFO').toUpperCase(), title: text || (i.id ?? '?'), ...(file ? { file } : {}) }
    })
  return {
    at,
    ...(typeof ra.score === 'number' ? { score: ra.score } : {}),
    ...(ra.severity ? { band: ra.severity } : {}),
    ...(ra.recommendation ? { verdict: ra.recommendation } : {}),
    llm: !!(r.metadata?.llm_requested && r.metadata?.llm_available),
    issues
  }
}

/**
 * Una scansione su una cartella in quarantena. Con claude (percorso del Claude Code installato) anche l'analisi semantica;
 * se quella non riesce (accesso scaduto, limite raggiunto) si ripete senza, e il risultato lo dice.
 */
export async function runSpector(bin: string, dir: string, opts: { env: Record<string, string>; claude?: string | null }): Promise<SpectorResult> {
  const base: Record<string, string> = { ...opts.env, NO_COLOR: '1', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
  const scan = async (llm: boolean) => {
    const env: Record<string, string> = llm
      ? { ...base, SKILLSPECTOR_PROVIDER: 'claude_cli', PATH: [path.dirname(opts.claude!), base.PATH ?? base.Path ?? ''].filter(Boolean).join(path.delimiter) }
      : base
    if (llm && base.Path !== undefined) delete env.Path
    const r = await runTool(bin, ['scan', dir, '--format', 'json', ...(llm ? [] : ['--no-llm'])], { timeoutMs: (llm ? 10 : 3) * 60_000, env })
    // 0: completata con rischio basso, 1: rischio sopra 50 (o una soglia), 2: errore.
    if ((r.code === 0 || r.code === 1) && r.out.includes('{')) return parseReport(r.out)
    throw new Error(r.timedOut ? tr('tempo scaduto', 'timed out') : tail(r.err || r.out) || `exit ${r.code}`)
  }
  const useLlm = !!opts.claude
  try {
    return await scan(useLlm)
  } catch (e) {
    if (!useLlm) return { at: new Date().toISOString(), llm: false, issues: [], error: (e as Error).message }
    try {
      const r = await scan(false)
      return { ...r, error: tr(`analisi semantica non riuscita, fatta solo quella statica: ${(e as Error).message}`, `semantic analysis failed, static only: ${(e as Error).message}`) }
    } catch (e2) {
      return { at: new Date().toISOString(), llm: false, issues: [], error: (e2 as Error).message }
    }
  }
}
