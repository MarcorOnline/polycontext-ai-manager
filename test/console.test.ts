import { existsSync, promises as fs, readdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CommandConsole, confirmText, type ConsoleDeps } from '../src/main/console/console'
import { knownSecrets, LineMasker, maskLine, maskOutput } from '../src/main/console/mask'
import { claudeEnv } from '../src/main/copilot/claudeCode'
import { findShell } from '../src/main/copilot/script'
import { isAlive } from '../src/main/profiler/killTree'
import { consolePrompt, visibleText, type ConsoleRequest, type ConsoleRun } from '../src/shared/console'
import { codeBlocks, hasExternalContent, scriptShell, type ScriptShell } from '../src/shared/script'
import type { CopilotItem, McpServerDef } from '../src/shared/types'

const win = process.platform === 'win32'
const main: ScriptShell = win ? 'powershell' : 'bash'
const has = (s: ScriptShell) => !!findShell(s, claudeEnv())
let dir: string
let cwd: string
let open: CommandConsole[] = []

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'poly-console-'))
  cwd = path.join(dir, 'progetto è')
  await fs.mkdir(cwd)
})
afterEach(async () => {
  for (const c of open) c.dispose()
  open = []
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

function make(extra: Partial<ConsoleDeps> = {}) {
  const asked: ConsoleRequest[] = []
  const events: ConsoleRun[] = []
  const c = new CommandConsole({
    dir: path.join(dir, 'scripts'),
    env: () => claudeEnv(),
    secrets: () => [],
    confirm: async (r) => (asked.push(r), true),
    onChange: (r) => events.push(r),
    ...extra
  })
  open.push(c)
  const until = async (ok: (r: ConsoleRun) => boolean, ms = 20_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      const r = events.at(-1)
      if (r && ok(r)) return r
      await new Promise((f) => setTimeout(f, 25))
    }
    throw new Error('mai arrivato: ' + JSON.stringify(events.at(-1)))
  }
  const run = async (command: string, shell = main) => {
    const r = await c.run({ shell, command, cwd, from: 'poly' }, 'chat')
    if (!r) throw new Error('non confermato')
    return r
  }
  return { c, asked, events, run, until }
}

describe('comandi della chat: conferma e controlli', () => {
  it('la chat attende la fine e riceve solo l’uscita mascherata', async () => {
    const { c, events, run } = make({ secrets: () => ['valore-noto-1'] })
    const done = await run('echo valore-noto-1')
    expect(c.running()).toBeNull()
    expect(done).toMatchObject({ status: 'done', code: 0, chatItem: 'chat', out: '***\n' })
    expect(JSON.stringify(events)).not.toContain('valore-noto-1')
  })

  it('senza conferma, o senza la finestra, non parte niente', async () => {
    for (const confirm of [async () => false, undefined]) {
      const { c, events } = make({ confirm })
      expect(await c.run({ shell: main, command: 'echo ciao > creato.txt', cwd, from: 'poly' }, 'chat')).toBe(false)
      expect(events).toEqual([])
      expect(existsSync(path.join(cwd, 'creato.txt'))).toBe(false)
      expect(existsSync(path.join(dir, 'scripts'))).toBe(false)
    }
  })

  it('rifiuta comando e cartella non validi prima di chiedere', async () => {
    const { c, asked } = make()
    const base: ConsoleRequest = { shell: main, command: 'echo 1', cwd, from: 'poly' }
    const run = (more: Partial<ConsoleRequest>) => c.run({ ...base, ...more }, 'chat')
    await expect(run({ command: '  ' })).rejects.toThrow(/è vuoto/)
    await expect(run({ command: 'x'.repeat(20_001) })).rejects.toThrow(/troppo lungo/)
    await expect(run({ cwd: 'relativa' })).rejects.toThrow(/percorso completo/)
    await expect(run({ cwd: path.join(dir, 'manca') })).rejects.toThrow(/non esiste/)
    for (const net of ['\\\\server\\share', '//server/share', '\\\\?\\C:\\']) await expect(run({ cwd: net })).rejects.toThrow(/cartelle di rete/)
    expect(asked).toEqual([])
    // Un errore non blocca il comando dopo.
    expect(await run({})).toMatchObject({ status: 'done' })
  })

  it('un comando alla volta, anche mentre la conferma è aperta', async () => {
    let answer!: (ok: boolean) => void
    const { c } = make({ confirm: () => new Promise((r) => (answer = r)) })
    const first = c.run({ shell: main, command: 'echo 1', cwd, from: 'poly' }, 'chat')
    await expect(c.run({ shell: main, command: 'echo 2', cwd, from: 'poly' }, 'chat')).rejects.toThrow(/già un comando/)
    while (!answer) await new Promise((r) => setTimeout(r, 5))
    answer(false)
    expect(await first).toBe(false)
  })

  it('la conferma mostra comando, cartella, tempo, provenienza e caratteri nascosti', () => {
    const req: ConsoleRequest = { shell: 'powershell', command: 'git status', cwd: 'C:\\sito', from: 'poly' }
    const t = confirmText(req)
    expect(t.message).toMatch(/PowerShell/)
    expect(t.detail).toContain('Cartella: C:\\sito')
    expect(t.detail).toContain('git status')
    expect(t.detail).toContain('al massimo 5 minuti.')
    expect(t.detail).toMatch(/Poly riceverà nella chat/)
    expect(t.detail).toMatch(/assistente AI/)
    expect(t.detail).not.toMatch(/testi di terzi|invisibili/)
    expect(confirmText({ ...req, from: 'poly-outside' }).detail).toMatch(/testi di terzi/)
    expect(confirmText({ ...req, command: 'echo a\u202eb\u200b' }).detail).toContain('echo a⟨U+202E⟩b⟨U+200B⟩')
    // Nascosti oltre la parte mostrata: la conferma lo dice lo stesso.
    expect(confirmText({ ...req, command: Array(60).fill('x').join('\n') + '\u202e' }).detail).toMatch(/caratteri invisibili/)
    expect(confirmText({ ...req, command: Array(60).fill('x').join('\n') }).detail).toContain('altre 20 righe')
    expect(confirmText({ ...req, command: 'x'.repeat(5000) }).detail).toContain('altri 2000 caratteri')
    expect(visibleText('perché\r\n\tsì')).toBe('perché\n\tsì')
  })
})

describe('comandi della chat: esecuzione vera', () => {
  it.each((['powershell', 'cmd', 'bash', 'zsh'] as ScriptShell[]).filter(has))('%s: cartella, accenti, codice di uscita, file temporaneo cancellato', async (shell) => {
    const { run, events } = make()
    const where = { powershell: '(Get-Location).Path', cmd: 'cd', bash: 'basename "$PWD"', zsh: 'basename "$PWD"' }[shell]
    const r = await run(`echo "perché sì"\n${where}\nnode -e "process.exit(3)"`, shell)
    expect(r.out).toContain('perché sì')
    expect(r.out).toContain('progetto è')
    expect(r).toMatchObject({ status: 'done', code: 3, cut: false })
    expect(events.at(-1)).toMatchObject({ id: r.id, status: 'done' })
    await new Promise((f) => setTimeout(f, 200))
    expect(readdirSync(path.join(dir, 'scripts'))).toEqual([])
  })

  it('un comando riuscito esce con 0; un cmdlet fallito no', async () => {
    const { run } = make()
    expect(await run('node -e "process.exit(3)"\necho ok')).toMatchObject({ code: 0 })
    if (win) expect((await run('Get-Item C:\\non-esiste-davvero')).code).toBe(1)
  })

  it('chi aspetta una risposta non resta appeso: l’input è vuoto', async () => {
    const { run } = make()
    const r = await run(`node -e "process.stdin.on('end',()=>console.log('fine input')).resume()"`)
    expect(r.out).toContain('fine input')
  })

  it('Ferma chiude tutti i processi; il tempo massimo anche', async () => {
    const script = path.join(cwd, 'padre.cjs')
    await fs.writeFile(script, `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});console.log('pid '+process.pid+' '+c.pid);setInterval(()=>{},1000)`)
    const pids = (r: ConsoleRun) => /pid (\d+) (\d+)/.exec(r.out)!.slice(1).map(Number)
    const dead = async (r: ConsoleRun) => {
      for (let i = 0; i < 40 && pids(r).some(isAlive); i++) await new Promise((f) => setTimeout(f, 50))
      expect(pids(r).map(isAlive)).toEqual([false, false])
    }
    const a = make()
    const first = a.run('node padre.cjs')
    expect(pids(await a.until((r) => /pid \d+ \d+/.test(r.out))).every(isAlive)).toBe(true)
    a.c.stop('altro-comando')
    expect(a.c.running()).toMatchObject({ status: 'running', chatItem: 'chat' })
    a.c.stop(a.c.running()!.id)
    const stopped = await first
    expect(a.c.running()).toBeNull()
    expect(stopped.status).toBe('stopped')
    await dead(stopped)
    // Fermato quello, se ne può lanciare un altro.
    expect((await a.run('echo ancora')).out).toContain('ancora')

    const b = make({ minuteMs: 800 })
    const timed = await b.run('node padre.cjs')
    expect(timed.status).toBe('timeout')
    await dead(timed)
  })

  it('l’uscita lunga tiene la fine', async () => {
    const { run } = make()
    const r = await run(`node -e "for(let i=0;i<40000;i++)console.log('riga '+i)"`)
    expect(r.cut).toBe(true)
    expect(r.out.length).toBeLessThanOrEqual(200_000)
    expect(r.out).toMatch(/^riga \d+\n/)
    expect(r.out.trimEnd()).toMatch(/riga 39999$/)
  })

  it('segreti mascherati nell’uscita, negli eventi e nel comando mostrato', async () => {
    const { run, events } = make({ secrets: () => ['valore-noto-123'] })
    const r = await run(`echo "valore-noto-123 e ghp_${'a'.repeat(30)}"`)
    expect(r.out.trim()).toBe('*** e ghp_***')
    expect(r.command).toBe('echo "*** e ghp_***"')
    expect(JSON.stringify(events)).not.toMatch(/valore-noto|ghp_a/)
  })
})

describe('comandi della chat: segreti', () => {
  const SECRET = 'Zx9kQ2mL7pR4tV8w'
  it.each([
    `API_KEY=${SECRET}`,
    `export GITHUB_TOKEN="${SECRET}"`,
    `  "apiKey": "${SECRET}",`,
    `{\\"token\\":\\"${SECRET}\\"}`,
    `Authorization: Basic ${SECRET}==`,
    `> authorization: Token ${SECRET}`,
    `Set-Cookie: sid=${SECRET}; Path=/`,
    `password : ${SECRET}`,
    `AccessToken              : ${SECRET}`,
    `MY_SECRET                      ${SECRET}`,
    `info: token=${SECRET}`,
    `tool --token ${SECRET} --verbose`,
    `tool --api-key=${SECRET}`,
    `https://utente:${SECRET}@host/x`,
    `https://host/x?access_token=${SECRET}&y=1`,
    `Bearer ${SECRET}`,
    `\u001b[31mTOKEN\u001b[0m=\u001b[32m${SECRET}\u001b[0m`,
    `aws AKIAIOSFODNN7EXAMPLE`,
    `sk_live_${SECRET}`
  ])('maschera %s', (line) => {
    const out = maskLine(line, [])
    expect(out).toContain('***')
    expect(out).not.toMatch(/Zx9k|AKIAIOS/)
  })

  it.each([
    'Author: Marco Rinaldi <a@b.it>',
    'figma: Unauthorized: missing approval',
    'HTTP 401 Unauthorized',
    'tokens: 1234',
    'token: ${FIGMA_TOKEN}',
    'needs authentication: run the login',
    'key: value',
    'C:\\Users\\x\\progetto>',
    'figma: https://mcp.figma.com/mcp (HTTP) - ! Needs authentication'
  ])('lascia leggibile %s', (line) => expect(maskLine(line, [])).toBe(line))

  it('un segreto spezzato fra due pezzi, un carattere a metà, \\r\\n a metà', () => {
    const out: string[] = []
    const m = new LineMasker(['segreto-lungo'], (l) => out.push(l))
    const b = Buffer.from('a segreto-lungo è\r\nb\r\n')
    for (const x of b) m.push(Buffer.from([x]))
    m.end()
    expect(out).toEqual(['a *** è', 'b'])
  })

  it('chiavi private su più righe, barre di avanzamento, righe enormi', () => {
    const pem = ['prima', '-----BEGIN OPENSSH PRIVATE KEY-----', 'b3BlbnNzaC1rZXk', 'AAAA', '-----END OPENSSH PRIVATE KEY-----', 'dopo'].join('\n')
    expect(maskOutput(pem, [])).toBe('prima\n[private key ***]\ndopo')
    expect(maskOutput('-----BEGIN PRIVATE KEY-----\nMIIabc', [])).toBe('[private key ***]')
    expect(maskOutput('10%\r50%\r100%\nfatto', [])).toBe('100%\nfatto')
    const t = Date.now()
    const long = maskOutput(`${'a.b-'.repeat(200_000)} token=${SECRET}\npoi`, [])
    expect(long.endsWith('…\npoi')).toBe(true)
    expect(long.length).toBeLessThan(21_000)
    expect(Date.now() - t).toBeLessThan(3000)
  })

  it('valori noti: header, env segrete e variabili d’ambiente, non i valori comuni', () => {
    const def = { env: { NODE_ENV: 'production', FIGMA_API_KEY: 'chiave-figma-1' }, headers: { Authorization: 'Bearer abcdefgh-1' } } as unknown as McpServerDef
    const s = knownSecrets([def], { OPENAI_API_KEY: 'openai-valore', SESSIONNAME: 'Console-lunga', SSH_AUTH_SOCK: '/tmp/ssh/agent', PATH: '/usr/bin:/bin' })
    expect(s.sort()).toEqual(['abcdefgh-1', 'chiave-figma-1', 'openai-valore'])
  })
})

describe('comandi della chat: dal blocco e verso Poly', () => {
  it('la cartella sta nella riga di apertura del blocco', () => {
    expect(codeBlocks('```powershell cwd=C:\\miei progetti\\sito\ngit status\n```')).toEqual([{ lang: 'powershell', code: 'git status', cwd: 'C:\\miei progetti\\sito' }])
    expect(codeBlocks('```zsh cwd="/a b"\nls\n```')[0].cwd).toBe('/a b')
    expect(codeBlocks('```bash\nls cwd=/x\n```')[0]).toEqual({ lang: 'bash', code: 'ls cwd=/x' })
    expect([scriptShell('zsh', 'darwin'), scriptShell('zsh', 'win32')]).toEqual(['zsh', null])
  })

  it('l’uscita mandata a Poly segna la conversazione come contenuto da fuori', () => {
    const run: ConsoleRun = { id: '1', chatItem: 'chat', shell: 'bash', command: 'cat x', cwd: '/x', startedAt: '', status: 'done', code: 1, out: 'inizio\n' + 'riga\n'.repeat(4000) + '```\nfine\n', cut: false }
    const text = consolePrompt(run)
    expect(text).toContain('codice di uscita 1')
    expect(text).toContain("'''\nfine")
    expect(text).not.toContain('inizio')
    expect(text.length).toBeLessThan(9000)
    const user = (t: string) => [{ id: 'u', kind: 'user', text: t, at: '' }] as unknown as CopilotItem[]
    expect(hasExternalContent(user(text))).toBe(true)
    expect(hasExternalContent(user('ciao'))).toBe(false)
  })

  it('le istruzioni di Poly non danno uno strumento per eseguire', () => {
    const tools = readFileSync(path.join(__dirname, '../src/main/copilot/tools.ts'), 'utf8')
    expect(tools).not.toMatch(/console\/console|service\.console/)
  })
})
