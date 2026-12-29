import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { RUN_MINUTES, visibleText, type ConsoleRequest, type ConsoleRun } from '@shared/console'
import { tr } from '@shared/i18n'
import { SHELL_NAME } from '@shared/script'
import { findShell, writeScript } from '../copilot/script'
import type { Diagnostics } from '../core/diagnostics'
import { killTree } from '../profiler/killTree'
import { LineMasker, maskOutput } from './mask'

/**
 * I comandi dei blocchi di codice della chat: uno alla volta, su clic dell'utente, sempre dopo la finestra di conferma del main.
 * Il modello non ha uno strumento per arrivarci: può solo scrivere un blocco di codice con il tasto Esegui.
 * L'uscita esce da qui mascherata; la manda a Poly chat.ts, perché la conferma lo dice.
 */

const OUT_MAX = 200_000
const OUT_KEEP = 150_000
const MAX_COMMAND = 20_000

export interface ConsoleDeps {
  /** Dove scrivere il file temporaneo dello script. */
  dir: string
  env: () => Record<string, string>
  /** I valori da non mostrare mai, letti a ogni comando. */
  secrets: () => string[] | Promise<string[]>
  /** La finestra di conferma. Senza, non parte niente. */
  confirm?: (req: ConsoleRequest) => Promise<boolean>
  onChange?: (run: ConsoleRun) => void
  diagnostics?: Diagnostics
  /** Quanto dura un minuto: i test lo accorciano. */
  minuteMs?: number
}

/** Il testo della conferma: cosa riceve Poly, comando, cartella e tempo massimo, con i caratteri invisibili resi visibili. */
export function confirmText(req: ConsoleRequest): { message: string; detail: string } {
  let shown = visibleText(req.command)
  const hidden = shown !== req.command.replace(/\r\n/g, '\n')
  const lines = shown.split('\n')
  const more: string[] = []
  if (lines.length > 40) {
    shown = lines.slice(0, 40).join('\n')
    more.push(tr(`… altre ${lines.length - 40} righe: leggile nella chat prima di eseguire`, `… ${lines.length - 40} more lines: read them in the chat before running`))
  }
  if (shown.length > 3000) {
    more.unshift(tr(`… altri ${shown.length - 3000} caratteri: leggili nella chat prima di eseguire`, `… ${shown.length - 3000} more characters: read them in the chat before running`))
    shown = shown.slice(0, 3000)
  }
  return {
    message: tr(`Eseguire questo comando ${SHELL_NAME[req.shell]} sul tuo PC?`, `Run this ${SHELL_NAME[req.shell]} command on your computer?`),
    detail: [
      tr(
        'Poly riceverà nella chat il comando, la cartella e gli ultimi 8.000 caratteri dell’uscita. I segreti non riconosciuti possono restare visibili.',
        'Poly will receive the command, folder and last 8,000 characters of output in this chat. Unrecognized secrets may remain visible.'
      ),
      tr(`Cartella: ${visibleText(req.cwd)}`, `Folder: ${visibleText(req.cwd)}`),
      [shown, ...more].join('\n'),
      ...(hidden ? [tr('Attenzione: il comando contiene caratteri invisibili, segnati qui con ⟨U+…⟩.', 'Careful: the command contains invisible characters, marked here with ⟨U+…⟩.')] : []),
      req.from === 'poly-outside'
        ? tr('Attenzione: viene da una chat in cui Poly ha letto testi di terzi, che potrebbero averlo suggerito. Eseguilo solo se sai cosa fa.', 'Careful: it comes from a chat where Poly read third-party text, which may have suggested it. Run it only if you know what it does.')
        : tr('L’ha scritto l’assistente AI: eseguilo solo se sai cosa fa.', 'The AI assistant wrote it: run it only if you know what it does.'),
      tr(`Parte con i tuoi permessi, per al massimo ${RUN_MINUTES} minuti.`, `It runs with your permissions, for at most ${RUN_MINUTES} minutes.`)
    ].join('\n\n')
  }
}

export class CommandConsole {
  private live: ConsoleRun | undefined
  private busy = false
  private child: ChildProcess | undefined
  private halt: ((why: 'stopped' | 'timeout') => void) | undefined

  constructor(private deps: ConsoleDeps) {}

  /** Il comando in corso: il pannello della chat lo ritrova quando si riapre. */
  running(): ConsoleRun | null {
    return this.live ?? null
  }

  /** Controlla la richiesta, chiede conferma, esegue e aspetta la fine. false: l'utente ha detto no. L'uscita arriva via via con onChange. */
  async run(input: ConsoleRequest, chatItem: string): Promise<ConsoleRun | false> {
    if (this.busy) throw new Error(tr('C’è già un comando in corso: aspetta che finisca o fermalo.', 'A command is already running: wait for it to finish or stop it.'))
    this.busy = true
    let started = false
    try {
      const req = await this.check(input)
      const sh = findShell(req.shell, this.deps.env())
      if (!sh) throw new Error(tr(`${SHELL_NAME[req.shell]} non è installato su questo PC.`, `${SHELL_NAME[req.shell]} is not installed on this PC.`))
      const secrets = await this.deps.secrets()
      if (!this.deps.confirm || !(await this.deps.confirm(req))) return false
      const file = await writeScript(sh, req.command, this.deps.dir)
      started = true
      return await this.exec(req, sh.cmd, sh.args(file), secrets, chatItem).finally(() => {
        this.busy = false
        void fs.rm(file, { force: true }).catch(() => undefined)
      })
    } finally {
      if (!started) this.busy = false
    }
  }

  stop(id?: string): void {
    if (id && this.live?.id !== id) return
    this.halt?.('stopped')
  }

  dispose(): void {
    this.stop()
  }

  private async check(r: ConsoleRequest): Promise<ConsoleRequest> {
    const command = r.command.trim()
    if (!command) throw new Error(tr('Il comando è vuoto.', 'The command is empty.'))
    if (command.length > MAX_COMMAND) throw new Error(tr('Il comando è troppo lungo.', 'The command is too long.'))
    const raw = r.cwd.trim()
    const cwd = /^~(?=$|[\\/])/.test(raw) ? path.join(os.homedir(), raw.slice(1)) : raw
    // Una cartella di rete proposta da un testo di terzi farebbe partire l'accesso a quel server già al controllo.
    if (/^[\\/]{2}/.test(cwd)) throw new Error(tr('Le cartelle di rete non sono supportate: usa un’unità collegata.', 'Network folders are not supported: use a mapped drive.'))
    if (!path.isAbsolute(cwd)) throw new Error(tr('La cartella del comando deve avere il percorso completo.', 'The command folder must be a full path.'))
    const dir = path.normalize(cwd)
    if (!(await fs.stat(dir).then((s) => s.isDirectory(), () => false))) throw new Error(tr(`La cartella non esiste: ${dir}`, `The folder doesn’t exist: ${dir}`))
    return { shell: r.shell, command, cwd: dir, from: r.from }
  }

  private exec(req: ConsoleRequest, cmd: string, args: string[], secrets: string[], chatItem: string): Promise<ConsoleRun> {
    const started = Date.now()
    const run: ConsoleRun = {
      id: randomUUID(), chatItem, shell: req.shell, command: maskOutput(req.command, secrets), cwd: req.cwd,
      startedAt: new Date(started).toISOString(), status: 'running', code: null, out: '', cut: false
    }
    this.live = run
    let timer: NodeJS.Timeout | undefined
    const changed = (now = false) => {
      if (now) clearTimeout(timer)
      else if (timer) return
      timer = now ? undefined : setTimeout(() => ((timer = undefined), this.deps.onChange?.({ ...run })), 200)
      if (now) this.deps.onChange?.({ ...run })
    }
    const line = (l: string) => {
      run.out += l + '\n'
      if (run.out.length > OUT_MAX) {
        run.out = run.out.slice(run.out.indexOf('\n', run.out.length - OUT_KEEP) + 1)
        run.cut = true
      }
      changed()
    }
    changed(true)
    return new Promise((resolve) => {
      const win = process.platform === 'win32'
      let why: 'stopped' | 'timeout' | undefined
      let ended = false
      let limit: NodeJS.Timeout | undefined
      let grace: NodeJS.Timeout | undefined
      const outs = [new LineMasker(secrets, line), new LineMasker(secrets, line)]
      const finish = (code: number | null, error?: string) => {
        if (ended) return
        ended = true
        clearTimeout(limit)
        clearTimeout(grace)
        this.child?.stdout?.destroy()
        this.child?.stderr?.destroy()
        this.child = this.halt = this.live = undefined
        for (const o of outs) o.end()
        if (error) line(maskOutput(error, secrets))
        run.status = why ?? (error ? 'error' : 'done')
        run.code = code
        run.endedAt = new Date().toISOString()
        this.deps.diagnostics?.record('console', why === 'stopped' ? 'cancelled' : run.status === 'done' && code === 0 ? 'ok' : 'error', {
          exitCode: code, durationMs: Date.now() - started, error: why === 'timeout' ? 'timeout' : undefined
        })
        changed(true)
        resolve(run)
      }
      let child: ChildProcess
      try {
        // Niente input: un comando che fa domande finisce o si ferma, non resta in attesa. Su macOS e Linux un gruppo
        // di processi suo, così Ferma chiude anche quelli lasciati in background.
        child = spawn(cmd, args, { cwd: req.cwd, env: this.deps.env(), windowsHide: true, detached: !win, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (e) {
        finish(null, (e as Error).message)
        return
      }
      this.child = child
      this.halt = (reason) => {
        if (why) return
        why = reason
        if (!win && child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch {
            // gruppo già chiuso
          }
        }
        // Se qualcosa tiene aperta l'uscita, si finisce lo stesso.
        void (child.exitCode === null ? killTree(child.pid) : Promise.resolve()).finally(() => (grace ??= setTimeout(() => finish(child.exitCode), 2000)))
      }
      limit = setTimeout(() => this.halt?.('timeout'), RUN_MINUTES * (this.deps.minuteMs ?? 60_000))
      child.stdout?.on('data', (d: Buffer) => outs[0].push(d))
      child.stderr?.on('data', (d: Buffer) => outs[1].push(d))
      child.on('error', (e) => finish(null, e.message))
      // Un programma lasciato aperto (una finestra, un server) può tenere l'uscita dopo la fine della shell.
      child.on('exit', (code) => (grace ??= setTimeout(() => finish(code), 2000)))
      child.on('close', (code) => finish(code))
    })
  }
}
