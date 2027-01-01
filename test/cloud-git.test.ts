import { execFileSync } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { CloudError, type GitConfig, gitError, type GitRun, networkConfig, redact, runGit } from '../src/main/cloud/git'
import { anonymousLsRemote, checkPrivate, createPageUrl, createRepo, ghCredentials, parseRepo, repoUrl, tools } from '../src/main/cloud/github'
import { blobSha, checkPaths, type CommitFile, GitStore, safePath } from '../src/main/cloud/gitStore'

// Git vero e repo bare su disco al posto di GitHub: nessuna rete e nessun gh vero.
const BG = { interactive: false }
let dir: string
let remote: string

/** git per preparare le prove, senza la configurazione di chi le esegue. */
const raw = (args: string[], input?: string | Buffer, cwd = remote) =>
  execFileSync('git', args, {
    cwd,
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' }
  })
    .toString('utf8')
    .trim()

const store = async (name: string, url = remote) => {
  const s = new GitStore(path.join(dir, name), { allowLocal: true })
  await s.open(url)
  return s
}
const files = (o: Record<string, string | Buffer>) => new Map<string, CommitFile>(Object.entries(o).map(([k, v]) => [k, { content: Buffer.from(v as string) }]))
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'nessun errore',
    (e: unknown) => (e instanceof CloudError ? e.code : String(e))
  )
const ran = (err: string, more: Partial<GitRun> = {}): GitRun => ({ code: 128, out: Buffer.alloc(0), err, ...more })

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-cloud-git-'))
  remote = path.join(dir, 'remoto.git')
  await fs.mkdir(remote)
  raw(['init', '--quiet', '--bare', '--initial-branch=main'])
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('GitStore', () => {
  it('andata e ritorno con byte esatti, permessi e nomi unicode', async () => {
    vi.stubEnv('GIT_DIR', path.join(dir, 'altrove')) // come da un hook di git: non deve contare
    vi.stubEnv('GIT_INDEX_FILE', path.join(dir, 'altro-indice'))
    const binary = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7) % 256))
    const input = files({ 'skills/a/SKILL.md': 'uno\r\ndue\r\n', 'skills/a/vuoto.txt': '', 'skills/a/dati.bin': binary, 'skills/perché 你好/🙂 "x\'.md': 'ciao\n' })
    input.set('skills/a/run.sh', { content: Buffer.from('#!/bin/sh\n'), exec: true })

    const a = await store('a')
    expect(await a.fetch(BG)).toBeNull()
    const c1 = await a.commit(input, null, 'Primo invio è qui')
    expect(await a.push(c1, BG)).toBe('ok')

    const b = await store('b')
    expect(await b.fetch(BG)).toBe(c1)
    const tree = await b.tree(c1)
    expect([...tree.keys()].sort()).toEqual([...input.keys()].sort())
    expect(tree.get('skills/a/run.sh')?.exec).toBe(true)
    expect(tree.get('skills/a/SKILL.md')).toEqual({ sha: blobSha(Buffer.from('uno\r\ndue\r\n')), exec: false, size: 10 })
    const blobs = await b.blobs([...tree.values()].map((e) => e.sha))
    for (const [p, f] of input) expect(blobs.get(tree.get(p)!.sha)!.equals((f as { content: Buffer }).content)).toBe(true)

    // Un blob già presente si riusa senza rimandarne il contenuto; i file non elencati spariscono.
    const c2 = await b.commit(new Map<string, CommitFile>([['skills/a/dati.bin', { sha: blobSha(binary) }], ['rules.yaml', { content: Buffer.from('x: 1\n') }]]), c1, 'Secondo')
    expect(await b.push(c2, BG)).toBe('ok')
    expect(await a.fetch(BG)).toBe(c2)
    expect([...(await a.tree(c2)).keys()].sort()).toEqual(['rules.yaml', 'skills/a/dati.bin'])
    vi.unstubAllEnvs()
    expect(raw(['rev-parse', 'main^'])).toBe(c1)

    // Identità fissa, ora UTC, solo main.
    expect(raw(['log', '-1', '--format=%an <%ae>|%cn <%ce>|%ad', '--date=format:%z', 'main'])).toBe('PolyContext <polycontext@localhost>|PolyContext <polycontext@localhost>|+0000')
    expect(raw(['log', '-1', '--format=%s', c1])).toBe('Primo invio è qui')
    expect(raw(['for-each-ref', '--format=%(refname)'])).toBe('refs/heads/main')
    expect((await fs.readdir(path.join(dir, 'b'))).filter((n) => n.startsWith('tmp-'))).toEqual([])
  })

  it('un commit senza file e una richiesta senza blob', async () => {
    const a = await store('a')
    const c = await a.commit(new Map(), null, 'vuoto')
    expect((await a.tree(c)).size).toBe(0)
    expect((await a.blobs([])).size).toBe(0)
  })

  it('un invio concorrente è respinto, poi passa dopo aver riscaricato', async () => {
    const a = await store('a')
    const b = await store('b')
    // Entrambi partono dal repo vuoto.
    const a1 = await a.commit(files({ 'a.md': 'a' }), null, 'a')
    const b1 = await b.commit(files({ 'b.md': 'b' }), null, 'b')
    expect(await a.push(a1, BG)).toBe('ok')
    expect(await b.push(b1, BG)).toBe('rejected')
    expect(await b.fetch(BG)).toBe(a1)
    // Anche con la versione nuova già scaricata, un commit sul padre vecchio non passa.
    expect(await b.push(b1, BG)).toBe('rejected')
    expect(raw(['rev-parse', 'main'])).toBe(a1)
    const b2 = await b.commit(files({ 'a.md': 'a', 'b.md': 'b' }), a1, 'b')
    expect(await b.push(b2, BG)).toBe('ok')
    expect(await b.push(b2, BG)).toBe('ok')
  })

  it('rifiuta gli alberi ostili', async () => {
    const blob = raw(['hash-object', '-w', '--stdin'], 'x')
    const tree = (rows: string[]) => raw(['mktree', '-z'], rows.map((r) => r + '\0').join(''))
    const sub = tree([`100644 blob ${blob}\tx`])
    const gitlink = '1'.repeat(40)
    const hostile: Record<string, string[]> = {
      symlink: [`120000 blob ${blob}\tlink`],
      sottomodulo: [`160000 commit ${gitlink}\tsub`],
      risalita: [`040000 tree ${sub}\t..`],
      git: [`040000 tree ${sub}\t.GiT`],
      barra: [`100644 blob ${blob}\ta\\b`],
      flusso: [`100644 blob ${blob}\ta:b`],
      controllo: [`100644 blob ${blob}\ta\nb`],
      riservato: [`100644 blob ${blob}\tCon.txt`],
      punto: [`100644 blob ${blob}\ta.`],
      maiuscole: [`100644 blob ${blob}\tA.md`, `100644 blob ${blob}\ta.md`],
      cartelle: [`040000 tree ${sub}\tDir`, `040000 tree ${tree([`100644 blob ${blob}\ty`])}\tdir`],
      unicode: [`100644 blob ${blob}\te\u0301.md`, `100644 blob ${blob}\t\u00e9.md`]
    }
    const s = await store('a')
    for (const [name, rows] of Object.entries(hostile)) {
      raw(['update-ref', 'refs/heads/main', raw(['commit-tree', tree(rows), '-m', name])])
      // «..» e «.git» li ferma già il controllo di git allo scaricamento, il resto tree.
      const read = async () => s.tree((await s.fetch(BG))!)
      expect(await code(read()), name).toBe('invalid')
      await s.open(remote)
      expect(await code(read()), name).toBe('invalid')
    }
  })

  it('un albero che si moltiplica si ferma prima di riempire la memoria', async () => {
    const blob = raw(['hash-object', '-w', '--stdin'], 'x')
    let t = raw(['mktree'], Array.from({ length: 50 }, (_, i) => `100644 blob ${blob}\t${'n'.repeat(60)}${i}\n`).join(''))
    for (let level = 0; level < 5; level++) t = raw(['mktree'], Array.from({ length: 30 }, (_, i) => `040000 tree ${t}\t${'d'.repeat(60)}${i}\n`).join(''))
    raw(['update-ref', 'refs/heads/main', raw(['commit-tree', t, '-m', 'x'])])
    const s = await store('a')
    expect(await code(s.tree((await s.fetch(BG))!))).toBe('invalid')
  })

  it('troppi file e file troppo grandi si rifiutano senza leggerli', async () => {
    const s = await store('a')
    const sha = blobSha(Buffer.from('x'))
    await s.commit(files({ x: 'x' }), null, 'x')
    const many = new Map<string, CommitFile>(Array.from({ length: 20_001 }, (_, i) => [`f${i}`, { sha }]))
    expect(await code(s.commit(many, null, 'x'))).toBe('invalid')
    expect(await code(s.commit(new Map([['grande', { content: Buffer.alloc(50 * 1024 * 1024 + 1) }]]), null, 'x'))).toBe('invalid')
  })

  it('non scrive percorsi che gli altri PC rifiuterebbero', async () => {
    const s = await store('a')
    for (const p of ['../x', '/x', 'a//b', 'a/.git/config', 'nul', 'a/COM1.txt', 'a ', 'c:/x']) expect(await code(s.commit(files({ [p]: 'x' }), null, 'x')), p).toBe('invalid')
    expect(safePath('.g\u200dit')).toBe(false)
    expect(safePath('GIT~1/x')).toBe(false)
    expect(['.gitignore', 'console.md', 'com10', 'a b/👩‍💻.md', '.github/x'].every(safePath)).toBe(true)
    expect(() => checkPaths(['a/b', 'a/c', 'b'])).not.toThrow()
    expect(() => checkPaths(['a', 'a/c'])).toThrow(CloudError)
  })

  it('hook, filtri e riscritture della configurazione globale non si applicano', async () => {
    const mark = path.join(dir, 'eseguito').replaceAll('\\', '/')
    const hooks = path.join(dir, 'hooks')
    await fs.mkdir(hooks)
    for (const h of ['pre-push', 'reference-transaction', 'post-index-change', 'pre-commit']) await fs.writeFile(path.join(hooks, h), `#!/bin/sh\necho ${h} >> '${mark}'\n`, { mode: 0o755 })
    const q = (s: string) => s.replaceAll('\\', '/')
    await fs.writeFile(path.join(dir, 'attributi'), '* filter=cattivo text=auto\n')
    await fs.writeFile(
      path.join(dir, 'gitconfig'),
      [
        `[core]\n\thooksPath = ${q(hooks)}\n\tautocrlf = true\n\tattributesFile = ${q(path.join(dir, 'attributi'))}`,
        `[hook "nuovo"]\n\tevent = pre-push\n\tcommand = "echo config >> '${mark}'"`,
        `[filter "cattivo"]\n\tclean = "echo clean >> '${mark}'; cat"\n\tsmudge = "echo smudge >> '${mark}'; cat"\n\trequired = true`,
        `[user]\n\tname = Persona Vera\n\temail = persona@example.com`,
        `[commit]\n\tgpgSign = true`,
        `[url "${q(path.join(dir, 'altrove'))}"]\n\tinsteadOf = ${q(remote)}`
      ].join('\n')
    )
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(dir, 'gitconfig'))

    const s = await store('a', q(remote))
    const text = 'a\r\nb\n'
    const c = await s.commit(files({ '.gitattributes': '* filter=cattivo text eol=crlf\n', 'a.txt': text }), null, 'x')
    expect(await s.push(c, BG)).toBe('ok')
    expect(await s.fetch(BG)).toBe(c)
    expect((await s.blobs([(await s.tree(c)).get('a.txt')!.sha])).get(blobSha(Buffer.from(text)))!.toString()).toBe(text)
    expect(raw(['cat-file', 'commit', c])).not.toMatch(/persona|gpgsig/i)
    expect(existsSync(mark)).toBe(false)
  })

  it('una copia rovinata, un lock rimasto o un altro indirizzo: open ricrea', async () => {
    const a = await store('a')
    const c = await a.commit(files({ 'x.md': 'x' }), null, 'x')
    await a.push(c, BG)
    const local = path.join(dir, 'a')

    // Lock di un processo chiuso: si toglie senza riscaricare.
    await fs.mkdir(path.join(local, 'refs/remotes/origin'), { recursive: true })
    for (const l of ['config.lock', 'shallow.lock', 'refs/remotes/origin/main.lock']) await fs.writeFile(path.join(local, l), '')
    await a.open(remote)
    expect((await a.tree(c)).size).toBe(1)
    expect(await a.fetch(BG)).toBe(c)

    // Un oggetto svuotato, come dopo uno spegnimento improvviso.
    const sha = blobSha(Buffer.from('x'))
    const obj = path.join(local, 'objects', sha.slice(0, 2), sha.slice(2))
    await fs.chmod(obj, 0o644)
    await fs.writeFile(obj, '')
    await a.open(remote)
    expect(await a.fetch(BG)).toBe(c)
    expect((await a.blobs([sha])).get(sha)!.toString()).toBe('x')

    await fs.writeFile(path.join(local, 'config'), '[[[')
    await a.open(remote)
    expect(await a.fetch(BG)).toBe(c)

    // Un blob che manca: errore, e la copia si cancella da sola.
    expect(await code(a.blobs(['2'.repeat(40)]))).toBe('git')
    expect(existsSync(local)).toBe(false)

    const other = path.join(dir, 'altro.git')
    await fs.mkdir(other)
    raw(['init', '--quiet', '--bare', '--initial-branch=main'], undefined, other)
    await a.open(remote)
    await a.fetch(BG)
    await a.open(other)
    expect(await a.fetch(BG)).toBeNull()
    expect(raw(['for-each-ref'], undefined, local)).toBe('')
    await a.clear()
    expect(existsSync(local)).toBe(false)
  })

  it('solo https, e mai credenziali nell’indirizzo', async () => {
    const s = new GitStore(path.join(dir, 'a'))
    for (const u of [remote, 'http://github.com/a/b.git', 'ssh://git@github.com/a/b', 'ext::sh -c x', 'https://tok@github.com/a/b.git']) expect(await code(s.open(u)), u).toBe('invalid')
    // Anche se l'indirizzo cambiasse dopo, git rifiuta il protocollo.
    await s.open(repoUrl('a/b'))
    raw(['config', 'remote.origin.url', remote], undefined, path.join(dir, 'a'))
    expect(await code(s.fetch(BG))).toBe('git')
  })

  it('un repo che non c’è più', async () => {
    const s = await store('a', path.join(dir, 'mai-esistito.git'))
    expect(await code(s.fetch(BG))).toBe('missing')
  })
})

describe('errori', () => {
  it('diventano codici e testi senza credenziali', () => {
    const cases: [string, string][] = [
      ["fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com", 'offline'],
      ["fatal: unable to access 'https://github.com/a/b.git/': Failed to connect to github.com port 443 after 21 ms: Couldn't connect to server", 'offline'],
      ["fatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 503", 'offline'],
      ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'auth'],
      ["remote: Permission to a/b.git denied to c.\nfatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 403", 'auth'],
      ["remote: Repository not found.\nfatal: repository 'https://github.com/a/b.git/' not found", 'missing'],
      ["fatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 301", 'missing'],
      ['remote: error: GH013: Repository rule violations found for refs/heads/main.', 'git'],
      ['error: object 1234: nullSha1: contains entries pointing to null sha1\nfatal: fsck error in packed object', 'invalid'],
      ["fatal: unable to access 'https://github.com/a/archived-redirection.git/': Could not resolve host: github.com", 'offline'],
      ['fatal: qualcosa di nuovo', 'git']
    ]
    for (const [text, want] of cases) expect(gitError(ran(text), false).code, text).toBe(want)
    expect(gitError(ran('', { code: null, failed: 'timeout' }), false).code).toBe('offline')
    expect(gitError(ran('', { code: null, failed: 'timeout' }), true).code).toBe('auth')
    const secret = redact("fatal: strano 'https://utente:parola@github.com/a/b' https://tok123@github.com ghu_abcdefghijklmnop github_pat_11ABCDEFG_xyz Authorization: Basic Zm9v")
    expect(secret).not.toMatch(/parola|tok123|abcdefgh|11ABC|Zm9v/)
  })

  it('senza git nel PATH: no-git', async () => {
    vi.stubEnv('PATH', dir)
    vi.stubEnv('ProgramFiles', dir)
    // Fuori da Windows findTool guarda anche cartelle fisse, dove git può esserci davvero.
    if (process.platform === 'win32') expect(await code(runGit(['--version']))).toBe('no-git')
  })

  it('allo scadere del tempo chiude il processo', async () => {
    const r = await runGit(['-c', 'alias.dormi=!sleep 20', 'dormi'], { timeoutMs: 700 })
    expect(r).toMatchObject({ code: null, failed: 'timeout' })
  })
})

describe('rete (server su 127.0.0.1)', () => {
  let server: http.Server
  let base: string
  const seen: http.IncomingMessage[] = []
  const allow: GitConfig = [['protocol.http.allow', 'always']]
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push(req)
      if (req.url!.startsWith('/privato')) res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' })
      else if (req.url!.startsWith('/spostato')) res.writeHead(301, { Location: req.url!.replace('spostato', 'nuovo') })
      else if (req.url!.startsWith('/pubblico')) {
        res.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement' })
        res.write(`001e# service=git-upload-pack\n0000`)
        const line = `${'1'.repeat(40)} refs/heads/main\0\n`
        res.write((line.length + 4).toString(16).padStart(4, '0') + line + '0000')
      } else res.writeHead(404)
      res.end()
    })
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => void server.close())
  beforeEach(() => void (seen.length = 0))

  it('accesso, repo che manca e reindirizzamento non seguito', async () => {
    const ask = async (p: string) => gitError(await runGit(['ls-remote', `${base}/${p}`], { config: allow }), false).code
    expect(await ask('privato/x.git')).toBe('auth')
    expect(await ask('manca/x.git')).toBe('missing')
    expect(await ask('spostato/x.git')).toBe('missing')
    expect(seen.some((r) => r.url!.startsWith('/nuovo'))).toBe(false)
    // Il protocollo http, senza il permesso della prova, non parte.
    seen.length = 0
    expect((await runGit(['ls-remote', `${base}/pubblico/x.git`])).code).not.toBe(0)
    expect(seen).toHaveLength(0)
  })

  it('la prova anonima non manda nulla dell’utente', async () => {
    const home = path.join(dir, 'home')
    await fs.mkdir(home)
    for (const n of ['.netrc', '_netrc']) await fs.writeFile(path.join(home, n), 'machine 127.0.0.1 login persona password segreta\n')
    await fs.writeFile(
      path.join(dir, 'gitconfig'),
      `[credential]\n\thelper = "!f() { echo username=persona; echo password=segreta; }; f"\n[http]\n\textraHeader = "Authorization: Basic Zm9v"\n\tproxyAuthMethod = basic\n\tfollowRedirects = true\n[http "${base}"]\n\tfollowRedirects = true\n`
    )
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(dir, 'gitconfig'))
    vi.stubEnv('GIT_ASKPASS', 'echo')

    const keys = (await networkConfig()).map(([k]) => k)
    expect(keys).toEqual(expect.arrayContaining(['credential.helper', 'http.extraheader', 'http.proxyauthmethod']))
    expect(keys.some((k) => /followredirects|^user\./.test(k))).toBe(false)

    const r = await anonymousLsRemote(`${base}/privato/x.git`, allow)
    expect(r.code).not.toBe(0)
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((q) => !q.headers.authorization)).toBe(true)
    expect(await checkPrivate('a/b', { fetch: async () => new Response(null, { status: 403 }), lsRemote: async () => r })).toBe('private')
    expect((await anonymousLsRemote(`${base}/pubblico/x.git`, allow)).code).toBe(0)

    // Con l'accesso dell'utente, invece, l'helper serve.
    seen.length = 0
    const config: GitConfig = [...(await networkConfig()).filter(([k]) => k !== 'http.extraheader'), ...allow]
    const auth = await runGit(['ls-remote', `${base}/privato/x.git`], { config })
    expect(seen.some((q) => q.headers.authorization === `Basic ${Buffer.from('persona:segreta').toString('base64')}`)).toBe(true)
    expect(gitError(auth, false).code).toBe('auth')
    expect(auth.err).not.toContain('segreta')
  })
})

describe('github', () => {
  it('riconosce i modi di scrivere un repo', () => {
    for (const t of ['a-b/c.d', ' https://github.com/a-b/c.d ', 'https://github.com/a-b/c.d.git', 'https://www.github.com/a-b/c.d/tree/main?x=1', 'github.com/a-b/c.d', 'git@github.com:a-b/c.d.git', 'ssh://git@github.com/a-b/c.d.git', 'https://tok@github.com/a-b/c.d']) expect(parseRepo(t), t).toBe('a-b/c.d')
    for (const t of ['', 'a', 'a/b/c', 'https://gitlab.com/a/b', 'https://github.com@evil.com/a/b', 'https://github.com.evil.com/a/b', 'https://github.com:8443/a/b', 'git@evil.com:a/b', '-a/b', 'a/..', 'https://github.com/a', 'a/b c', 'file:///a/b']) expect(parseRepo(t), t).toBeNull()
    expect(repoUrl('a/b')).toBe('https://github.com/a/b.git')
    expect(createPageUrl('a&b')).toBe('https://github.com/new?name=a%26b&visibility=private')
  })

  it('checkPrivate: API anonima, poi ls-remote, altrimenti unknown', async () => {
    const calls: [string, RequestInit][] = []
    const api = (status: number) => (async (u: string, i: RequestInit) => (calls.push([u, i]), new Response(null, { status }))) as unknown as typeof fetch
    const never = async () => {
      throw new Error('non serve')
    }
    expect(await checkPrivate('a/b', { fetch: api(200), lsRemote: never })).toBe('public')
    expect(await checkPrivate('a/b', { fetch: api(404), lsRemote: never })).toBe('private')
    expect(calls[0][0]).toBe('https://api.github.com/repos/a/b')
    expect(calls[0][1].headers).toEqual({ 'User-Agent': 'PolyContext', Accept: 'application/vnd.github+json' })
    const then = (r: GitRun) => checkPrivate('a/b', { fetch: api(429), lsRemote: async () => r })
    expect(await then(ran('', { code: 0 }))).toBe('public')
    expect(await then(ran("fatal: could not read Username for 'https://github.com': terminal prompts disabled"))).toBe('private')
    expect(await then(ran('fatal: Could not resolve host: github.com'))).toBe('unknown')
    expect(await then(ran('fatal: The requested URL returned error: 403'))).toBe('unknown')
    expect(await then(ran('', { code: null, failed: 'timeout' }))).toBe('unknown')
    expect(await checkPrivate('a/b', { fetch: never as unknown as typeof fetch, lsRemote: never })).toBe('unknown')
    expect(await checkPrivate('../x', { fetch: api(404) })).toBe('unknown')
  })

  it('gh: accesso, credenziali e creazione', async () => {
    const ok = (s: string) => ran('', { code: 0, out: Buffer.from(s) })
    const gh = (o: Record<string, GitRun>) => async (args: string[]) => o[args.slice(0, 2).join(' ')] ?? ran('?')
    expect(await tools({ gh: gh({ 'config get': ok('tizio\n') }) })).toEqual({ git: true, ghLogin: 'tizio' })
    expect(await tools({ gh: async () => null })).toEqual({ git: true })
    const creds = await ghCredentials({ gh: gh({ 'config get': ok('tizio\n') }), ghExe: () => '/opt/Git $Hub/gh' })
    expect(creds).toEqual([
      ['credential.https://github.com.helper', ''],
      ['credential.https://github.com.helper', '!"/opt/Git \\$Hub/gh" auth git-credential']
    ])
    expect(await ghCredentials({ gh: gh({ 'config get': ok('\n') }), ghExe: () => '/gh' })).toEqual([])

    await createRepo('a/b', { gh: gh({ 'repo create': ok(''), 'repo view': ok('PRIVATE\n') }) })
    expect(await code(createRepo('a/b', { gh: gh({ 'repo create': ok(''), 'repo view': ok('INTERNAL\n') }) }))).toBe('public')
    expect(await code(createRepo('a/b', { gh: gh({ 'repo create': ok('') }) }))).toBe('unverified')
    const taken = ran('GraphQL: Name already exists on this account (createRepository)')
    await createRepo('a/b', { gh: gh({ 'repo create': taken, 'repo view': ok('PRIVATE\n') }) })
    expect(await code(createRepo('a/b', { gh: gh({ 'repo create': taken, 'repo view': ok('PUBLIC\n') }) }))).toBe('public')
    expect(await code(createRepo('a/b', { gh: gh({ 'repo create': ran('error connecting to api.github.com') }) }))).toBe('offline')
    expect(await code(createRepo('a/b', { gh: async () => null }))).toBe('auth')
    expect(await code(createRepo('--public', { gh: async () => null }))).toBe('invalid')
  })
})
