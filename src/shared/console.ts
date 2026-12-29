// I comandi che Poly scrive in un blocco di codice e l'utente esegue dalla chat, uno alla volta e sempre con una conferma.
import { tr } from './i18n'
import { OUTPUT_NOTE, SHELL_NAME, type ScriptShell } from './script'

/** Tempo massimo di un comando. */
export const RUN_MINUTES = 5

/** 'poly-outside' se la chat che ha scritto il comando ha letto contenuti da fuori. */
export type ConsoleOrigin = 'poly' | 'poly-outside'

export interface ConsoleRequest {
  shell: ScriptShell
  command: string
  cwd: string
  from: ConsoleOrigin
}

export interface ConsoleRun {
  id: string
  /** La risposta della chat che contiene il blocco. */
  chatItem: string
  shell: ScriptShell
  /** Con i segreti mascherati, come l'uscita. */
  command: string
  cwd: string
  startedAt: string
  endedAt?: string
  status: 'running' | 'done' | 'stopped' | 'timeout' | 'error'
  code: number | null
  /** stdout e stderr insieme, a righe intere: la riga incompleta arriva quando finisce. */
  out: string
  /** Le prime righe sono state tolte: si tiene la fine. */
  cut: boolean
}

/** I caratteri invisibili o che cambiano il verso del testo, resi visibili: un comando non deve sembrare un altro. */
export function visibleText(s: string): string {
  return s
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00a0\u00ad\u061c\u115f\u1160\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\u3164\ufeff\uffa0]/g, (c) => `⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`)
}

const TAIL = 8000

/** Il messaggio per Poly dopo un comando finito, con la fine dell'uscita già mascherata. */
export function consolePrompt(run: ConsoleRun): string {
  const text = run.out.trimEnd()
  const out = (text.length > TAIL ? `…\n${text.slice(text.indexOf('\n', text.length - TAIL) + 1 || text.length - TAIL)}` : text).replace(/```/g, "'''")
  const how =
    run.status === 'stopped' ? tr('l’ho fermato io', 'I stopped it')
      : run.status === 'timeout' ? tr(`fermato dopo ${RUN_MINUTES} minuti`, `stopped after ${RUN_MINUTES} minutes`)
        : run.status === 'error' ? tr('non è partito', 'it didn’t start')
          : tr(`codice di uscita ${run.code ?? '?'}`, `exit code ${run.code ?? '?'}`)
  return [
    tr(`Ho eseguito questo comando (${SHELL_NAME[run.shell]}, ${how}). Cosa dice l’uscita, e cosa faccio adesso?`, `I ran this command (${SHELL_NAME[run.shell]}, ${how}). What does the output say, and what should I do next?`),
    `\`\`\`${run.shell} cwd=${run.cwd}\n${run.command.replace(/```/g, "'''")}\n\`\`\``,
    `${OUTPUT_NOTE()}\n\`\`\`\n${out || tr('(nessuna uscita)', '(no output)')}\n\`\`\``
  ].join('\n\n')
}
