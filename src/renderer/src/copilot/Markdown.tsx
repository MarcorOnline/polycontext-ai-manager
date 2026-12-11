// Un renderer markdown piccolo e sicuro, che costruisce elementi React (niente HTML grezzo).
import type { ReactNode } from 'react'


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

export function Markdown({ text }: { text: string }) {
  const lines = text.split('\n')
  const out: ReactNode[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const key = out.length
    if (!line.trim()) { i++; continue }

    if (/^\s*```/.test(line)) {
      const code: string[] = []
      i++
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++])
      i++ // la chiusura (può mancare mentre il testo arriva)
      out.push(<pre key={key} className="cp-code"><code>{code.join('\n')}</code></pre>)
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
