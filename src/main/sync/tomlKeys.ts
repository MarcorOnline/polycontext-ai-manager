/** Divide l'intestazione di una tabella TOML ("mcp_servers.\"a b\".env") nelle sue chiavi. */
export function headerKeys(s: string): string[] | undefined {
  const keys: string[] = []
  let i = 0
  const src = s.trim()
  while (i < src.length) {
    while (src[i] === ' ' || src[i] === '\t') i++
    if (src[i] === '"' || src[i] === "'") {
      const q = src[i]
      let j = i + 1
      let v = ''
      while (j < src.length && src[j] !== q) {
        if (q === '"' && src[j] === '\\') {
          v += src[j + 1]
          j += 2
        } else v += src[j++]
      }
      if (j >= src.length) return undefined
      keys.push(v)
      i = j + 1
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i))
      if (!m) return undefined
      keys.push(m[0])
      i += m[0].length
    }
    while (src[i] === ' ' || src[i] === '\t') i++
    if (i < src.length) {
      if (src[i] !== '.') return undefined
      i++
    }
  }
  return keys
}

export const HEADER = /^\s*(\[\[?)\s*(.+?)\s*\]\]?\s*(#.*)?$/
