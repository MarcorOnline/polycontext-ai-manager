// La Console generale: un comando alla volta, scritto dall'utente o preparato da Poly, sempre con una conferma.
import { tr } from './i18n'
import { OUTPUT_NOTE, SHELL_NAME, type ScriptShell } from './script'

export const CONSOLE_MINUTES = [1, 5, 15, 30] as const

/** Da dove arriva il testo: 'poly' da un blocco di codice della chat, 'poly-outside' se quella chat ha letto contenuti da fuori. */
export type ConsoleOrigin = 'poly' | 'poly-outside'

export interface ConsoleRequest {
  shell: ScriptShell
  command: string
  cwd: string
  minutes: number
  from?: ConsoleOrigin
}

export interface ConsoleRun {
  id: string
  shell: ScriptShell
  /** Con i segreti mascherati, come l'uscita. */
  command: string
  cwd: string
  minutes: number
  startedAt: string
  endedAt?: string
  status: 'running' | 'done' | 'stopped' | 'timeout' | 'error'
  code: number | null
  /** stdout e stderr insieme, a righe intere: la riga incompleta arriva quando finisce. */
  out: string
  /** Le prime righe sono state tolte: si tiene la fine. */
  cut: boolean
}

export interface ConsoleState {
  /** Le shell trovate su questo computer. */
  shells: ScriptShell[]
  home: string
  /** Dal più recente. Solo in memoria: chiusa l'app non restano. */
  runs: ConsoleRun[]
}

/** I caratteri invisibili o che cambiano il verso del testo, resi visibili: un comando non deve sembrare un altro. */
export function visibleText(s: string): string {
  return s
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00a0\u00ad\u061c\u115f\u1160\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\u3164\ufeff\uffa0]/g, (c) => `⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`)
}

const TAIL = 8000

/** «Chiedi a Poly» su un comando finito: la richiesta con la fine dell'uscita, già mascherata. */
export function consolePrompt(run: ConsoleRun): string {
  const text = run.out.trimEnd()
  const out = (text.length > TAIL ? `…\n${text.slice(text.indexOf('\n', text.length - TAIL) + 1 || text.length - TAIL)}` : text).replace(/```/g, "'''")
  const how =
    run.status === 'stopped' ? tr('l’ho fermato io', 'I stopped it')
      : run.status === 'timeout' ? tr(`fermato dopo ${run.minutes} minuti`, `stopped after ${run.minutes} minutes`)
        : run.status === 'error' ? tr('non è partito', 'it didn’t start')
          : tr(`codice di uscita ${run.code ?? '?'}`, `exit code ${run.code ?? '?'}`)
  return [
    tr(`Ho eseguito questo comando nella Console (${SHELL_NAME[run.shell]}, ${how}). Cosa dice l’uscita, e cosa faccio adesso?`, `I ran this command in the Console (${SHELL_NAME[run.shell]}, ${how}). What does the output say, and what should I do next?`),
    `\`\`\`${run.shell} cwd=${run.cwd}\n${run.command.replace(/```/g, "'''")}\n\`\`\``,
    `${OUTPUT_NOTE()}\n\`\`\`\n${out || tr('(nessuna uscita)', '(no output)')}\n\`\`\``
  ].join('\n\n')
}
