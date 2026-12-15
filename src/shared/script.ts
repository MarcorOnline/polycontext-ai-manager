// Script nei blocchi di codice del copilota: quale shell li esegue e quando il tasto Esegui non c'è.
import type { CopilotItem } from './types'

export type ScriptShell = 'powershell' | 'bash' | 'cmd'

/** La shell dal linguaggio del blocco (```powershell, ```bash…); null se il blocco non è uno script eseguibile qui. */
export function scriptShell(lang: string, platform: string): ScriptShell | null {
  const l = lang.trim().toLowerCase()
  if (['powershell', 'pwsh', 'ps1', 'ps'].includes(l)) return 'powershell'
  if (['bash', 'sh', 'shell'].includes(l)) return 'bash'
  if (['cmd', 'bat', 'batch'].includes(l)) return platform === 'win32' ? 'cmd' : null
  return null
}

export const SHELL_NAME: Record<ScriptShell, string> = { powershell: 'PowerShell', bash: 'Bash', cmd: 'cmd' }

/** I blocchi di codice di un testo markdown, con le stesse regole del renderer della chat. */
export function codeBlocks(text: string): { lang: string; code: string }[] {
  const lines = text.split('\n')
  const out: { lang: string; code: string }[] = []
  let i = 0
  while (i < lines.length) {
    if (!/^\s*```/.test(lines[i])) {
      i++
      continue
    }
    const lang = fenceLang(lines[i])
    const code: string[] = []
    i++
    while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++])
    i++
    out.push({ lang, code: code.join('\n') })
  }
  return out
}

export const fenceLang = (line: string) => line.trim().slice(3).trim().split(/\s/)[0] ?? ''

/** Strumenti che portano nella conversazione testo di terzi: pagine, skill scaricate, video. */
const EXTERNAL_TOOLS = ['WebSearch', 'WebFetch', 'scarica_skill', 'valuta_candidato', 'leggi_candidato', 'controllo_sicurezza', 'analizza_video']

/**
 * La conversazione ha letto contenuti da fuori (web, skill scaricate, video, screenshot incollati, piani arrivati da altri agenti):
 * un testo scritto apposta potrebbe aver suggerito lo script, quindi niente tasto Esegui.
 */
export function hasExternalContent(items: CopilotItem[]): boolean {
  return items.some(
    (i) =>
      (i.kind === 'tool' && EXTERNAL_TOOLS.some((t) => i.name === t || i.name.endsWith(`__${t}`))) ||
      (i.kind === 'user' && !!i.images?.length) ||
      (i.kind === 'plan' && !!i.from)
  )
}

export interface ScriptRunResult {
  /** L'utente ha detto no alla conferma: non è partito niente. */
  cancelled?: boolean
  shell: ScriptShell
  code: number | null
  out: string
  err: string
  timedOut: boolean
}
