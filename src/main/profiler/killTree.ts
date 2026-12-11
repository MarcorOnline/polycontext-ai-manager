import { execFile } from 'node:child_process'

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 5000 }, (_err, stdout) => resolve(String(stdout ?? '')))
  })
}

/**
 * Chiude un processo e tutti i suoi discendenti.
 * Windows: `taskkill /T /F` (cross-spawn avvolge npx/.cmd in cmd.exe, quindi il server reale è un nipote).
 * POSIX: raccoglie i discendenti con `pgrep -P` e invia SIGKILL dalle foglie alla radice.
 */
export async function killTree(pid: number | null | undefined): Promise<void> {
  if (!pid) return
  if (process.platform === 'win32') {
    await run('taskkill', ['/PID', String(pid), '/T', '/F'])
    return
  }
  const all: number[] = []
  const collect = async (p: number) => {
    const out = await run('pgrep', ['-P', String(p)])
    for (const line of out.split('\n')) {
      const child = Number(line.trim())
      if (child) await collect(child)
    }
    all.push(p)
  }
  await collect(pid)
  for (const p of all) {
    try {
      process.kill(p, 'SIGKILL')
    } catch {
      // già terminato
    }
  }
}

/** True se il processo esiste ancora (usato dai test per verificare l'assenza di orfani). */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}
