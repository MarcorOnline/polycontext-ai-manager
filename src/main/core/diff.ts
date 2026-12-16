import { tr } from '@shared/i18n'

/**
 * Diff unificato fra due testi, per l'anteprima dei piani: righe tolte (-), aggiunte (+) e qualche riga
 * di contesto, con le intestazioni @@ come git. Fra le parti comuni in testa e in coda si allinea con la
 * sottosequenza comune più lunga; oltre una certa dimensione si mostra tutto il tratto diverso.
 */
export function unifiedDiff(a: string, b: string, opts: { context?: number; maxLines?: number } = {}): string {
  const context = opts.context ?? 3
  const maxLines = opts.maxLines ?? 400
  const A = a.replace(/\r\n/g, '\n').split('\n')
  const B = b.replace(/\r\n/g, '\n').split('\n')
  if (A.length && A[A.length - 1] === '') A.pop()
  if (B.length && B[B.length - 1] === '') B.pop()
  let pre = 0
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++
  let suf = 0
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++
  const midA = A.slice(pre, A.length - suf)
  const midB = B.slice(pre, B.length - suf)
  if (!midA.length && !midB.length) return ''

  // Righe in ordine: ' ' uguale, '-' tolta, '+' aggiunta, con il numero di riga nei due testi.
  type Row = { t: ' ' | '-' | '+'; s: string }
  const rows: Row[] = A.slice(0, pre).map((s) => ({ t: ' ', s }))
  const n = midA.length
  const m = midB.length
  if (n * m <= 2_000_000) {
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    let i = 0
    let j = 0
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        rows.push({ t: ' ', s: midA[i++] })
        j++
      } else if (j >= m || (i < n && dp[i + 1][j] >= dp[i][j + 1])) rows.push({ t: '-', s: midA[i++] })
      else rows.push({ t: '+', s: midB[j++] })
    }
  } else {
    for (const s of midA) rows.push({ t: '-', s })
    for (const s of midB) rows.push({ t: '+', s })
  }
  for (const s of A.slice(A.length - suf)) rows.push({ t: ' ', s })

  // Blocchi: le righe cambiate con il loro contesto, uniti se vicini.
  const out: string[] = []
  let k = 0
  let lineA = 1
  let lineB = 1
  const counted: { a: number; b: number }[] = []
  for (const r of rows) {
    counted.push({ a: lineA, b: lineB })
    if (r.t !== '+') lineA++
    if (r.t !== '-') lineB++
  }
  while (k < rows.length) {
    if (rows[k].t === ' ') {
      k++
      continue
    }
    const start = Math.max(0, k - context)
    let end = k
    while (end < rows.length) {
      if (rows[end].t !== ' ') {
        end++
        continue
      }
      let run = 0
      while (end + run < rows.length && rows[end + run].t === ' ') run++
      if (end + run >= rows.length || run > context * 2) {
        end = Math.min(rows.length, end + context)
        break
      }
      end += run
    }
    const part = rows.slice(start, end)
    const lenA = part.filter((r) => r.t !== '+').length
    const lenB = part.filter((r) => r.t !== '-').length
    out.push(`@@ -${lenA ? counted[start].a : counted[start].a - 1},${lenA} +${lenB ? counted[start].b : counted[start].b - 1},${lenB} @@`)
    for (const r of part) out.push(`${r.t}${r.s}`)
    k = end
  }
  if (out.length > maxLines) return [...out.slice(0, maxLines), tr(`… (${out.length - maxLines} righe in più)`, `… (${out.length - maxLines} more lines)`)].join('\n')
  return out.join('\n')
}
