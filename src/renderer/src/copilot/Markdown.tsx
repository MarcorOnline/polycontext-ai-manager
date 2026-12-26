// Un renderer markdown piccolo e sicuro, che costruisce elementi React (niente HTML grezzo).
import { useState, type ReactNode } from 'react'
import { tr } from '@shared/i18n'
import type { ConsoleOrigin } from '@shared/console'
import { fenceCwd, fenceLang, scriptShell, SHELL_NAME, type ScriptRunResult, type ScriptShell } from '@shared/script'

/** Esegue uno script di un blocco: il main controlla, chiede conferma ed esegue. Assente: niente tasto Esegui. */
export type RunScript = (lang: string, code: string) => Promise<ScriptRunResult | { error: string }>

/** Porta un comando nella Console, senza eseguirlo. */
export interface OpenCommand {
  shell: ScriptShell
  command: string
  cwd?: string
  from?: ConsoleOrigin
}
type Open = (d: OpenCommand) => void

const platform = navigator.userAgent.includes('Windows') ? 'win32' : navigator.userAgent.includes('Mac') ? 'darwin' : 'linux'

function CodeBlock({ code, lang, cwd, run, open }: { code: string; lang: string; cwd?: string; run?: RunScript; open?: Open }) {
  const [copied, setCopied] = useState(false)
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<ScriptRunResult | { error: string } | null>(null)
  const shell = run || open ? scriptShell(lang, platform) : null
  const copy = () => {
    navigator.clipboard.writeText(code).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }, () => {})
  }
  const exec = async () => {
    if (!run) return
    setRunning(true)
    try {
      const r = await run(lang, code)
      if (!('cancelled' in r && r.cancelled)) setResult(r)
    } catch (e) {
      setResult({ error: (e as Error).message })
    } finally {
      setRunning(false)
    }
  }
  const output = result && !('error' in result) ? [result.out.trimEnd(), result.err.trimEnd()].filter(Boolean).join('\n') : ''
  return (
    <div className="cp-code-wrap">
      <div className="cp-code-bar">
        <span className="cp-code-lang" title={cwd}>{lang}{cwd && ` · ${cwd}`}</span>
        <span className="cp-code-actions">
          {shell && open && (
            <button type="button" className="btn small ghost" onClick={() => open({ shell, command: code, cwd })} disabled={!code.trim()} title={tr('Lo porta nella Console, senza eseguirlo', 'Takes it to the Console, without running it')}>
              {tr('Apri nella Console', 'Open in Console')}
            </button>
          )}
          {/* Esegui parte dalla home: un comando con una sua cartella si apre nella Console, che la mostra. */}
          {shell && run && !cwd && (
            <button type="button" className="btn small ghost" onClick={() => void exec()} disabled={running || !code.trim()} title={tr(`Esegui con ${SHELL_NAME[shell]}, dopo una conferma`, `Run with ${SHELL_NAME[shell]}, after a confirmation`)}>
              {running ? tr('In esecuzione…', 'Running…') : tr('Esegui', 'Run')}
            </button>
          )}
          <button type="button" className="btn small ghost" onClick={copy} disabled={!code}>
            {copied ? tr('Copiato', 'Copied') : tr('Copia', 'Copy')}
          </button>
        </span>
      </div>
      <pre className="cp-code"><code>{code}</code></pre>
      {result && 'error' in result && <div className="cp-code-out err">{result.error}</div>}
      {result && !('error' in result) && (
        <div className={`cp-code-out${result.code === 0 && !result.timedOut ? '' : ' err'}`}>
          <div className="cp-code-status">
            {result.timedOut
              ? tr('Fermato dopo 5 minuti', 'Stopped after 5 minutes')
              : result.code === 0
                ? tr('Eseguito', 'Done')
                : tr(`Uscito con codice ${result.code ?? '?'}`, `Exited with code ${result.code ?? '?'}`)}
          </div>
          {output && <pre>{output}</pre>}
        </div>
      )}
    </div>
  )
}

const INLINE = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\*[^*\s][^*]*\*|\[[^\]]+\]\([^)\s]+\))/

function inline(text: string): ReactNode[] {
  return text.split(INLINE).map((p, i) => {
    if (!p) return null
    if (p.startsWith('`') && p.length > 2) return <code key={i}>{p.slice(1, -1)}</code>
    if ((p.startsWith('**') || p.startsWith('__')) && p.length > 4) return <strong key={i}>{inline(p.slice(2, -2))}</strong>
    if (p.startsWith('*') && p.length > 2) return <em key={i}>{inline(p.slice(1, -1))}</em>
    const link = p.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/)
    if (link) {
      // solo http(s) e mailto: niente javascript:
      return /^(https?:|mailto:)/i.test(link[2])
        ? <a key={i} href={link[2]} target="_blank" rel="noreferrer noopener">{link[1]}</a>
        : link[1]
    }
    return p
  })
}

const isTableSep = (l: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l)
const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())
const BLOCK_START = /^(\s*```|#{1,6}\s|\s*[-*+]\s|\s*\d+[.)]\s|\s*\|)/

export function Markdown({ text, run, open }: { text: string; run?: RunScript; open?: Open }) {
  const lines = text.split('\n')
  const out: ReactNode[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const key = out.length
    if (!line.trim()) { i++; continue }

    if (/^\s*```/.test(line)) {
      const lang = fenceLang(line)
      const cwd = fenceCwd(line)
      const code: string[] = []
      i++
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++])
      i++ // la chiusura (può mancare mentre il testo arriva)
      out.push(<CodeBlock key={key} code={code.join('\n')} lang={lang} cwd={cwd} run={run} open={open} />)
      continue
    }

    const h = line.match(/^(#{1,6})\s+(.*)$/)
    if (h) {
      const Tag = (`h${Math.min(h[1].length + 2, 6)}`) as 'h3'
      out.push(<Tag key={key} className="cp-h">{inline(h[2])}</Tag>)
      i++
      continue
    }

    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = cells(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]))
      out.push(
        <div key={key} className="cp-table-wrap">
          <table className="cp-table">
            <thead><tr>{head.map((c, k) => <th key={k}>{inline(c)}</th>)}</tr></thead>
            <tbody>{rows.map((r, a) => <tr key={a}>{r.map((c, k) => <td key={k}>{inline(c)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      )
      continue
    }

    const bullet = /^\s*[-*+]\s+(.*)$/
    const numbered = /^\s*\d+[.)]\s+(.*)$/
    const kind = bullet.test(line) ? 'ul' : numbered.test(line) ? 'ol' : null
    if (kind) {
      const re = kind === 'ul' ? bullet : numbered
      const items: string[] = []
      while (i < lines.length) {
        const m = lines[i].match(re)
        if (m) items.push(m[1])
        else if (lines[i].trim() && /^\s+\S/.test(lines[i]) && items.length && !BLOCK_START.test(lines[i])) items[items.length - 1] += ' ' + lines[i].trim()
        else break
        i++
      }
      const Tag = kind
      out.push(<Tag key={key}>{items.map((t, k) => <li key={k}>{inline(t)}</li>)}</Tag>)
      continue
    }

    const para: string[] = []
    while (i < lines.length && lines[i].trim() && !(para.length && BLOCK_START.test(lines[i]))) para.push(lines[i++].trim())
    out.push(<p key={key}>{inline(para.join(' '))}</p>)
  }
  return <div className="cp-md">{out}</div>
}
