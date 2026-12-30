// Il testo di una release: la sezione «## <versione>» di CHANGELOG.md. Uso: node scripts/release-notes.mjs <versione o tag>
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** La sezione della versione, senza il titolo; null se manca o è vuota. */
export function section(changelog, version) {
  const lines = changelog.split(/\r?\n/)
  const wanted = version.replace(/^v/, '')
  const start = lines.findIndex((l) => l.startsWith('## ') && l.slice(3).trim() === wanted)
  if (start < 0) return null
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '))
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim() || null
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const text = section(readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8'), process.argv[2] ?? '')
  if (!text) process.exit(1)
  console.log(text)
}
