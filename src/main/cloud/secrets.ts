import { createHash } from 'node:crypto'
import { tr } from '@shared/i18n'

/**
 * Controllo dei segreti prima di ogni invio (docs/CLOUD.md › Principi). Dice dove sono, mai il valore.
 * Le espressioni partono da un testo fisso o da un confine e non tornano indietro su tratti senza limite: i file possono essere grandi.
 */

export interface SecretHit {
  file: string
  /** 0: è il file stesso. */
  line: number
  rule: string
}

/** I formati noti. Il gruppo 1, se c'è, è la parte da controllare contro i segnaposto. */
const FORMATS: [rule: string, re: RegExp][] = [
  ['github', /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{50,})/g],
  ['anthropic', /(?<![\w-])sk-ant-[\w-]{24,}/g],
  ['openai', /(?<![\w-])sk-(?!ant-)(?:(?:proj|svcacct|admin)-[\w-]{32,}|[A-Za-z0-9]{32,})/g],
  ['slack', /(?<![\w-])(?:xox[abeoprs]-[A-Za-z0-9-]{20,}|xapp-\d-[A-Za-z0-9-]{20,})/g],
  ['slack', /hooks\.slack\.com\/services\/(T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{20,})/g],
  ['aws', /(?<![\w-])(?:AKIA|ASIA)[A-Z0-9]{16}(?![\w-])/g],
  ['google', /(?<![\w-])(?:AIza[\w-]{35}|GOCSPX-[\w-]{24,}|ya29\.[\w-]{40,})/g],
  ['stripe', /(?<![\w-])(?:[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/=]{24,})/g],
  ['npm', /(?<![\w-])npm_[A-Za-z0-9]{36}(?![\w-])/g],
  ['huggingface', /(?<![\w-])hf_[A-Za-z0-9]{30,}/g],
  ['gitlab', /(?<![\w-])glpat-[\w-]{20,}/g],
  ['jwt', /(?<![\w-])eyJ[\w-]{8,}\.(eyJ[\w-]{8,}\.[\w-]{16,})/g]
]

const names = (): Record<string, string> => ({
  github: tr('token GitHub', 'GitHub token'),
  anthropic: tr('chiave Anthropic', 'Anthropic key'),
  openai: tr('chiave OpenAI', 'OpenAI key'),
  slack: tr('token Slack', 'Slack token'),
  aws: tr('chiave AWS', 'AWS key'),
  google: tr('chiave Google', 'Google key'),
  stripe: tr('chiave Stripe', 'Stripe key'),
  npm: tr('token npm', 'npm token'),
  huggingface: tr('token Hugging Face', 'Hugging Face token'),
  gitlab: tr('token GitLab', 'GitLab token'),
  basic: tr('credenziali in un’intestazione', 'credentials in a header'),
  azure: tr('chiave Azure', 'Azure key'),
  jwt: tr('token JWT', 'JWT token'),
  'private-key': tr('chiave privata', 'private key'),
  url: tr('credenziali in un indirizzo', 'credentials in an address'),
  value: tr('valore che sembra un segreto', 'value that looks like a secret'),
  file: tr('di solito contiene credenziali', 'usually contains credentials')
})

/** Dove e cosa, per l'utente: «SKILL.md, riga 12: token GitHub». */
export function secretText(h: SecretHit): string {
  const what = names()[h.rule] ?? h.rule
  return h.line ? tr(`${h.file}, riga ${h.line}: ${what}`, `${h.file}, line ${h.line}: ${what}`) : `${h.file}: ${what}`
}

/** File che esistono per contenere credenziali, qualunque cosa ci sia dentro. */
export function secretFile(p: string): boolean {
  const name = p.slice(p.lastIndexOf('/') + 1).toLowerCase()
  if (/^\.env(\.|$)/.test(name)) return !/\.(example|sample|template)$/.test(name)
  return (
    /^(id_(rsa|dsa|ecdsa|ed25519)(_sk)?|[._]netrc|\.pypirc|\.git-credentials|\.?credentials(\.json)?|auth\.json|(client_secret|service[-_]?account)[\w.-]*\.json)$/.test(name) ||
    /\.(key|p12|pfx|ppk|jks|keystore|kdbx)$/.test(name)
  )
}

/** Hash e id casuali sono il loro mestiere. */
const LOCK = /(^|\/)([^/]*[.-]lock(\.\w+)?|package-lock\.json|npm-shrinkwrap\.json|go\.sum)$/i

const PLACEHOLDER = /example|esempio|sample|placeholder|changeme|redacted|dummy|your[-_ ]?|x{4,}|\*{3}|\.{3}|…|<|\$\{|\{\{|%[A-Za-z_]+%|0{6,}|1234567|abcdefg/i
/** Il contenuto dell'esempio di jwt.io, copiato in molte guide. */
const SAMPLE_JWT = 'eyJzdWIiOiIxMjM0NTY3ODkwI'

function entropy(s: string): number {
  const n = new Map<string, number>()
  for (const c of s) n.set(c, (n.get(c) ?? 0) + 1)
  let h = 0
  for (const k of n.values()) h -= (k / s.length) * Math.log2(k / s.length)
  return h
}

const fake = (v: string) => PLACEHOLDER.test(v) || v.includes(SAMPLE_JWT) || entropy(v.slice(0, 200)) < 2.8

/** Lungo e casuale: lettere, cifre e maiuscole si alternano più di quanto facciano nei nomi. */
function random(v: string): boolean {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) || !/[A-Za-z]/.test(v) || !/\d/.test(v) || entropy(v) < 3.3) return false
  const kind = (c: string) => (/[0-9]/.test(c) ? 'd' : /[a-z]/.test(c) ? 'l' : /[A-Z]/.test(c) ? 'u' : '')
  let digits = 0
  let turns = 0
  for (let i = 1; i < v.length; i++) {
    const [a, b] = [kind(v[i - 1]), kind(v[i])]
    if (!a || !b || a === b) continue
    turns++
    if (a === 'd' || b === 'd') digits++
  }
  return digits >= 4 || turns / v.length >= 0.45
}

/** Un nome di chiave prima del valore: si cerca all'indietro dal segno, in un tratto breve. */
const ASSIGN = /["'`]?[ \t]{0,4}(?:=>|:=|[:=])[ \t]{0,4}(?:(["'`])([^\s"'`]{16,512})\1|([\w+/.~=-]{16,512}))/g
const KEY = /([\w.-]+)$/
const SECRET_KEY = /token|secret|passw|pwd|api[-_.]?key|access[-_.]?key|private[-_.]?key|encryption[-_.]?key|credential|auth/i
const NOT_SECRET = /hash|sha\d|digest|checksum|integrity|fingerprint|public|author/i

interface Found {
  at: number
  end: number
  rule: string
  value: string
}

function search(text: string, lock: boolean): Found[] {
  const out: Found[] = []
  const add = (at: number, match: string, rule: string, value = match) => out.push({ at, end: at + match.length, rule, value })
  for (const [rule, re] of FORMATS) for (const m of text.matchAll(re)) if (!fake(m[1] ?? m[0].replace(/^[a-z]+[-_]/i, ''))) add(m.index, m[0], rule)
  for (const m of text.matchAll(/-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----/g)) {
    // L'intestazione da sola è documentazione: serve anche la chiave.
    const body = text.slice(m.index + m[0].length, m.index + m[0].length + 600)
    const key = /[A-Za-z0-9+/=]{40,}/.exec(body)
    if (key && !fake(key[0])) add(m.index, m[0], 'private-key', key[0])
  }
  for (const m of text.matchAll(/authorization["']?[ \t]{0,4}[:=][ \t]{0,4}["']?Basic[ \t]{1,4}([A-Za-z0-9+/]{8,512}={0,2})/gi)) {
    const pair = Buffer.from(m[1], 'base64').toString('utf8')
    if (pair.includes(':') && !PLACEHOLDER.test(pair) && !/^user(name)?:pass(word)?$/i.test(pair)) add(m.index, m[0], 'basic', m[1])
  }
  for (const m of text.matchAll(/(?<!\w)(?:AccountKey|SharedAccessKey)=([A-Za-z0-9+/]{32,128}={0,2})/g)) if (!fake(m[1])) add(m.index, m[0], 'azure', m[1])
  for (const m of text.matchAll(/:\/\/([^\s:@/"'`<>]{0,256}):([^\s@/"'`<>]{3,256})@(?=[\w[])/g))
    // Una password vera può essere breve: qui contano solo i segnaposto.
    if (!PLACEHOLDER.test(m[2]) && !/^([$%{[(].*|pass(word|wd)?|secret|token|pwd|user(name)?)$/i.test(m[2]) && m[1] !== m[2]) add(m.index, m[0], 'url')
  for (const m of text.matchAll(/:\/\/([\w-]{20,256})@(?=[\w[])/g)) if (!fake(m[1]) && random(m[1])) add(m.index, m[0], 'url')
  if (!lock)
    for (const m of text.matchAll(ASSIGN)) {
      const value = m[2] ?? m[3]
      const key = KEY.exec(text.slice(Math.max(0, m.index - 80), m.index))?.[1]
      if (!key || !SECRET_KEY.test(key) || NOT_SECRET.test(key) || fake(value) || !random(value)) continue
      const end = m.index + m[0].length
      // Senza virgolette può essere codice: una chiamata, un indice, un percorso.
      if (m[3] && (/[(\[\w]/.test(text[end] ?? '') || /^[./~]|\.\w+\.|\/.*\//.test(value))) continue
      if (!out.some((o) => o.at < end && o.end > m.index)) add(m.index, m[0], 'value', value)
    }
  return out.sort((a, b) => a.at - b.at)
}

/**
 * Il testo con i soli valori riconosciuti come segreti coperti. Per le anteprime di ciò che arriva: coprire di più, come
 * maskSecrets, nasconderebbe all'utente proprio il comando che sta approvando.
 */
export function maskFound(text: string): string {
  let out = ''
  let at = 0
  for (const x of search(text, false)) {
    const i = text.indexOf(x.value, x.at)
    // Con altri caratteri può essere codice: si mostra.
    if (i < at || i < 0 || !/^[\w+/.~=:-]+$/.test(x.value)) continue
    out += `${text.slice(at, i)}***`
    at = i + x.value.length
  }
  return out + text.slice(at)
}

function textOf(content: Uint8Array): string | undefined {
  const b = Buffer.from(content.buffer, content.byteOffset, content.byteLength)
  // PowerShell e il Blocco note di Windows scrivono anche in UTF-16: ha byte nulli, ma è testo.
  if (b[0] === 0xff && b[1] === 0xfe) return b.toString('utf16le')
  return b.subarray(0, 8000).includes(0) ? undefined : b.toString('utf8')
}

const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex')

/**
 * print: l'impronta di ciò che è stato trovato e dove, vuota se non c'è nulla. Con settings.cloud.allowed uguale
 * l'utente ha già detto che si può mandare; un segreto nuovo o diverso la cambia.
 */
export function scanSecrets(files: { path: string; content: Uint8Array }[]): { hits: SecretHit[]; print: string } {
  const hits: SecretHit[] = []
  const seen: string[] = []
  for (const f of files) {
    if (secretFile(f.path)) {
      hits.push({ file: f.path, line: 0, rule: 'file' })
      seen.push(JSON.stringify([f.path, 'file', sha(f.content)]))
      continue
    }
    const text = textOf(f.content)
    if (text === undefined) continue
    let line = 1
    let at = 0
    for (const x of search(text, LOCK.test(f.path))) {
      for (; at < x.at; at++) if (text.charCodeAt(at) === 10) line++
      hits.push({ file: f.path, line, rule: x.rule })
      seen.push(JSON.stringify([f.path, x.rule, sha(x.value)]))
    }
  }
  return { hits, print: seen.length ? sha(seen.sort().join('\n')) : '' }
}
