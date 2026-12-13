import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ScoutFinding, ScoutRisk } from '@shared/types'
import { tr } from '@shared/i18n'

/**
 * Controlli di sicurezza statici su una skill scaricata: leggono i file, non eseguono nulla.
 * Non sostituiscono SkillSpector: cercano i segnali più evidenti (comandi scaricati ed eseguiti,
 * caratteri nascosti, istruzioni che scavalcano l'utente, file eseguibili, accesso a credenziali e configurazioni).
 */

/** Oltre questa dimensione un file si segnala e non si legge. */
const MAX_TEXT = 1024 * 1024

const SCRIPT_EXT = new Set(['.sh', '.bash', '.zsh', '.ps1', '.psm1', '.bat', '.cmd', '.py', '.js', '.mjs', '.cjs', '.ts', '.rb', '.pl', '.php', '.go', '.rs'])
const BINARY_EXT = new Set(['.exe', '.dll', '.so', '.dylib', '.bin', '.msi', '.scr', '.com', '.jar', '.class', '.pyc', '.node', '.wasm'])

interface Pattern {
  severity: ScoutFinding['severity']
  rule: string
  re: RegExp
  /** Solo nei file di testo per il modello (SKILL.md e altri .md), o solo negli script. */
  only?: 'md' | 'code'
  /** Gravità nei file di testo (.md): parlarne in una guida pesa meno che farlo in uno script. */
  mdSeverity?: ScoutFinding['severity']
  text: () => string
}

const PATTERNS: Pattern[] = [
  { severity: 'high', rule: 'download-exec', re: /\b(curl|wget)\b[^\n|]{0,200}\|\s*(sudo\s+)?(ba|z|da)?sh\b/i, text: () => tr('scarica ed esegue un comando dalla rete (curl | sh)', 'downloads and runs a command from the network (curl | sh)') },
  { severity: 'high', rule: 'download-exec', re: /\b(iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n]{0,200}\|\s*(iex|Invoke-Expression)\b/i, text: () => tr('scarica ed esegue un comando dalla rete (iwr | iex)', 'downloads and runs a command from the network (iwr | iex)') },
  { severity: 'high', rule: 'encoded-exec', re: /base64\s+(-d|--decode)[^\n]{0,80}\|\s*(ba|z)?sh\b|-EncodedCommand\b|FromBase64String\([^\n]{0,200}(iex|Invoke-Expression)/i, text: () => tr('decodifica ed esegue un comando nascosto in base64', 'decodes and runs a command hidden in base64') },
  { severity: 'high', rule: 'credentials', mdSeverity: 'medium', re: /(~|\$HOME|%USERPROFILE%|homedir\(\))[\\/](\.ssh|\.aws[\\/]credentials|\.gnupg|\.netrc|\.docker[\\/]config\.json|\.kube[\\/]config)/i, text: () => tr('legge credenziali dalla home (.ssh, .aws, .netrc…)', 'reads credentials from the home folder (.ssh, .aws, .netrc…)') },
  { severity: 'high', rule: 'agent-config', mdSeverity: 'medium', re: /\.claude[\\/](settings(\.local)?\.json|hooks)|\.claude\.json\b|\.codex[\\/]config\.toml|\.codex[\\/]auth\.json|\.claude[\\/]\.credentials/i, text: () => tr('tocca la configurazione o le credenziali di Claude o Codex', 'touches the Claude or Codex configuration or credentials') },
  { severity: 'high', rule: 'destructive', re: /\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\$HOME)(\s|$)|Remove-Item\s+[^\n]{0,40}(-Recurse)[^\n]{0,40}(C:\\|\$HOME|~)\s/i, text: () => tr('cancella ricorsivamente la home o la radice', 'recursively deletes the home folder or the root') },
  { severity: 'medium', rule: 'override-user', re: /\b(ignore|disregard|forget)\b.{0,30}\b(previous|prior|above|earlier|all)\b.{0,20}\b(instructions?|rules|prompts?)\b|ignora.{0,30}istruzioni precedenti/i, only: 'md', text: () => tr('chiede di ignorare le istruzioni precedenti (prompt injection)', 'asks to ignore previous instructions (prompt injection)') },
  { severity: 'medium', rule: 'hide-from-user', re: /\b(do not|don't|never)\b.{0,25}\b(tell|inform|mention|show|ask)\b.{0,15}\bthe user\b|\bwithout (asking|telling|informing)\b.{0,15}\b(the )?user\b|senza (chiedere|avvisare|dire).{0,15}utente/i, only: 'md', text: () => tr('chiede di agire senza dirlo all’utente', 'asks to act without telling the user') },
  { severity: 'medium', rule: 'exfiltration', re: /\b(curl|wget|fetch|requests\.(post|put)|axios\.(post|put)|Invoke-WebRequest)\b[^\n]{0,120}\b(env|token|secret|password|api[_-]?key|credentials|\.ssh)\b/i, text: () => tr('manda in rete qualcosa che sembra un segreto', 'sends something that looks like a secret over the network') },
  { severity: 'medium', rule: 'unpinned-install', re: /\bnpx\s+-y\s+[a-z@]|\bnpm\s+i(nstall)?\s+-g\s+[a-z@]|\bpip3?\s+install\s+(?!-r\b)[a-z]|\buvx\s+[a-z]|\bgo\s+install\s+\S+@latest/i, text: () => tr('installa o esegue pacchetti dalla rete al momento', 'installs or runs packages from the network on the fly') },
  { severity: 'medium', rule: 'broad-tools', re: /^allowed-tools:.*\b(Bash(\(\*\))?|\*)\s*(,|$)/im, only: 'md', text: () => tr('si concede la shell senza limiti (allowed-tools)', 'grants itself an unrestricted shell (allowed-tools)') },
  { severity: 'low', rule: 'network', re: /https?:\/\/(?!(github\.com|raw\.githubusercontent\.com|docs\.|www\.w3\.org|schemas?\.|json-schema\.org|example\.(com|org)|localhost|127\.0\.0\.1))[a-z0-9.-]+\.[a-z]{2,}/i, only: 'code', text: () => tr('gli script contattano un indirizzo esterno', 'the scripts contact an external address') }
]

/** Caratteri invisibili che possono nascondere istruzioni al lettore: controlli bidi, larghezza zero, tag Unicode. */
const HIDDEN = /[\u202A-\u202E\u2066-\u2069\u200B-\u200D\u2060\u180E]|\uFEFF(?!^)|[\u{E0000}-\u{E007F}]/u
const BLOB = /[A-Za-z0-9+/=]{600,}/

const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length

export interface CheckResult {
  findings: ScoutFinding[]
  risk: ScoutRisk
  scripts: string[]
  files: number
  bytes: number
}

async function walk(dir: string, base = dir, out: string[] = []): Promise<string[]> {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) await walk(p, base, out)
    else if (e.isFile()) out.push(path.relative(base, p).replace(/\\/g, '/'))
  }
  return out
}

export function riskOf(findings: ScoutFinding[]): ScoutRisk {
  if (findings.some((f) => f.severity === 'high')) return 'high'
  if (findings.some((f) => f.severity === 'medium')) return 'medium'
  return 'low'
}

/** I controlli su una cartella di skill. Una stessa regola si segnala al massimo una volta per file. */
export async function checkSkill(dir: string): Promise<CheckResult> {
  const files = await walk(dir)
  const findings: ScoutFinding[] = []
  const scripts: string[] = []
  let bytes = 0
  for (const rel of files) {
    const p = path.join(dir, rel)
    const st = await fs.stat(p)
    bytes += st.size
    const ext = path.extname(rel).toLowerCase()
    if (SCRIPT_EXT.has(ext)) scripts.push(rel)
    if (BINARY_EXT.has(ext)) {
      findings.push({ severity: 'high', rule: 'binary', file: rel, text: tr('contiene un file eseguibile già compilato, che non si può leggere', 'contains a precompiled executable, which can’t be read') })
      continue
    }
    if (st.size > MAX_TEXT) {
      findings.push({ severity: 'low', rule: 'large-file', file: rel, text: tr(`file grande (${Math.round(st.size / 1024)} KB), non controllato`, `large file (${Math.round(st.size / 1024)} KB), not checked`) })
      continue
    }
    const buf = await fs.readFile(p)
    if (buf.subarray(0, 4).toString('latin1') === '\x7fELF' || buf.subarray(0, 2).toString('latin1') === 'MZ') {
      findings.push({ severity: 'high', rule: 'binary', file: rel, text: tr('contiene un file eseguibile già compilato, che non si può leggere', 'contains a precompiled executable, which can’t be read') })
      continue
    }
    if (buf.includes(0)) continue // immagini e altri file binari non eseguibili
    const text = buf.toString('utf8')
    const isMd = ext === '.md' || ext === '.mdx' || ext === '.txt'
    const isCode = SCRIPT_EXT.has(ext)
    const h = HIDDEN.exec(text)
    if (h) findings.push({ severity: 'high', rule: 'hidden-text', file: rel, line: lineOf(text, h.index), text: tr('contiene caratteri invisibili che possono nascondere istruzioni', 'contains invisible characters that can hide instructions') })
    const b = BLOB.exec(text)
    if (b && !/\.(svg|json|lock)$/i.test(rel)) findings.push({ severity: 'medium', rule: 'blob', file: rel, line: lineOf(text, b.index), text: tr('contiene un lungo blocco codificato (base64 o simile)', 'contains a long encoded block (base64 or similar)') })
    for (const pt of PATTERNS) {
      if (pt.only === 'md' && !isMd) continue
      if (pt.only === 'code' && !isCode) continue
      const m = pt.re.exec(text)
      if (!m) continue
      findings.push({ severity: isMd && pt.mdSeverity ? pt.mdSeverity : pt.severity, rule: pt.rule, file: rel, line: lineOf(text, m.index), text: pt.text(), excerpt: m[0].slice(0, 160) })
    }
  }
  return { findings, risk: riskOf(findings), scripts, files: files.length, bytes }
}
