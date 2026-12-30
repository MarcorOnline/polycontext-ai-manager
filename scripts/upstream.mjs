// Le repo da cui PolyContext ha preso idee sono cambiate dall'ultima revisione? Confronto deterministico: hash Git dei
// percorsi in docs/upstream.json e ultima release, dall'API di GitHub. Nessun modello, nessun codice scaricato o eseguito.
//   node scripts/upstream.mjs            stampa il rapporto
//   node scripts/upstream.mjs --issue    in CI: apre o aggiorna una issue in GITHUB_REPOSITORY (serve gh con GH_TOKEN)
//   node scripts/upstream.mjs --accept   dopo la revisione: salva lo stato di adesso come rivisto
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'upstream.json')

/**
 * Stato attuale: commit del ramo principale, ultima release e hash di ogni percorso osservato (null se non c'è più).
 * Senza `release` in `reviewed` contano solo i percorsi: serve per le repo che ne pubblicano di continuo (Orca).
 */
export async function current(entry, get = api) {
  const { default_branch } = await get(`/repos/${entry.repo}`)
  const { sha: commit } = await get(`/repos/${entry.repo}/commits/${encodeURIComponent(default_branch)}`)
  const [tree, release] = await Promise.all([get(`/repos/${entry.repo}/git/trees/${commit}?recursive=1`), get(`/repos/${entry.repo}/releases/latest`, true)])
  const shas = new Map(tree.tree.map((t) => [t.path, t.sha]))
  // Un elenco incompleto farebbe sembrare spariti dei percorsi: meglio fermarsi.
  if (tree.truncated && entry.watch.some((w) => !shas.has(w.path))) throw new Error(`${entry.repo}: elenco dei file incompleto`)
  return { commit, release: 'release' in entry.reviewed ? (release?.tag_name ?? null) : undefined, shas: Object.fromEntries(entry.watch.map((w) => [w.path, shas.get(w.path) ?? null])) }
}

export function changes(entry, now) {
  const paths = entry.watch.filter((w) => w.sha !== now.shas[w.path]).map((w) => ({ ...w, gone: now.shas[w.path] === null }))
  return { paths, release: entry.reviewed.release !== now.release, any: paths.length > 0 || entry.reviewed.release !== now.release }
}

/** Uguale finché non cambia altro: serve a non riaprire una issue già vista. */
export const fingerprint = (now) => createHash('sha256').update(JSON.stringify([now.release, Object.entries(now.shas).sort()])).digest('hex').slice(0, 8)

export function report(entry, now) {
  const d = changes(entry, now)
  const { commit, date, release } = entry.reviewed
  if (!d.any) return `${entry.repo}: niente di nuovo nei percorsi osservati dal ${date} (${commit.slice(0, 7)}).`
  const url = `https://github.com/${entry.repo}`
  const row = (w) => `- \`${w.path}\`${w.gone ? ' (**spostato o eliminato**)' : ` ([cronologia](${url}/commits/${now.commit}/${w.path}))`}: ${w.why}${w.ours.length ? `\n  Da noi: ${w.ours.map((o) => `\`${o}\``).join(', ')}` : ''}`
  const part = (title, list) => (list.length ? [`### ${title}`, ...list.map(row), ''] : [])
  return [
    `[${entry.repo}](${url}) è cambiata dall'ultima revisione del ${date}: [confronto completo](${url}/compare/${commit}...${now.commit}).`,
    '',
    ...(d.release ? [`Release: ${release ?? 'nessuna'} → **${now.release ?? 'nessuna'}**`, ''] : []),
    ...part('Idee che usiamo', d.paths.filter((w) => w.taken)),
    ...part('Idee scartate, da riconsiderare', d.paths.filter((w) => !w.taken)),
    'Dopo la revisione: `npm run upstream -- --accept`, poi il commit di `docs/upstream.json`. Se non c’è niente da fare basta chiudere questa issue: non si riapre finché non cambia altro.'
  ].join('\n')
}

export function accept(entry, now, date = new Date().toISOString().slice(0, 10)) {
  const gone = entry.watch.filter((w) => now.shas[w.path] === null).map((w) => w.path)
  // Salvarlo lo stesso lascerebbe un percorso che non controlla più niente.
  if (gone.length) throw new Error(`${entry.repo}: correggi in docs/upstream.json i percorsi che non esistono più: ${gone.join(', ')}`)
  return { ...entry, reviewed: { date, commit: now.commit, release: now.release }, watch: entry.watch.map((w) => ({ ...w, sha: now.shas[w.path] })) }
}

/** Una issue per repo: già vista (anche chiusa) non si tocca, una aperta si aggiorna, altrimenti si apre. */
export function publish(entry, now, gh = (args, input) => execFileSync('gh', args, { encoding: 'utf8', input })) {
  const prefix = `Upstream: ${entry.repo}`
  const title = `${prefix} è cambiata (${fingerprint(now)})`
  const issues = JSON.parse(gh(['issue', 'list', '--state', 'all', '--limit', '200', '--search', `"${prefix}" in:title`, '--json', 'number,title,state'])).filter((i) => i.title.startsWith(prefix + ' '))
  if (issues.some((i) => i.title === title)) return 'già segnalata'
  const open = issues.find((i) => i.state === 'OPEN')
  gh(open ? ['issue', 'edit', String(open.number), '--title', title, '--body-file', '-'] : ['issue', 'create', '--title', title, '--body-file', '-'], report(entry, now))
  return open ? `aggiornata la issue ${open.number}` : 'aperta una issue'
}

async function api(route, optional = false) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  const r = await fetch('https://api.github.com' + route, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'upstream-check', ...(token && { authorization: `Bearer ${token}` }) },
    signal: AbortSignal.timeout(20_000)
  })
  if (r.status === 404 && optional) return null
  if (!r.ok) throw new Error(`GitHub ${r.status} su ${route}`)
  return r.json()
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const entries = JSON.parse(readFileSync(FILE, 'utf8'))
  const states = []
  for (const entry of entries) {
    const now = await current(entry)
    states.push(now)
    console.log(report(entry, now))
    if (process.argv.includes('--issue') && changes(entry, now).any) console.log(publish(entry, now))
  }
  if (process.argv.includes('--accept')) {
    writeFileSync(FILE, JSON.stringify(entries.map((e, i) => accept(e, states[i])), null, 2) + '\n')
    console.log('Salvato come rivisto in docs/upstream.json')
  }
}
