import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '@shared/i18n'
import { jobProjects, probeKey, type Job, type ProbeResults } from './probe'

/** Come il main: pochi server MCP alla volta. A gruppi, così «Interrompi» ferma quelli non ancora partiti. */
const SERVERS_AT_ONCE = 3

export interface ProbeOutcome {
  end: 'done' | 'stopped' | 'failed'
  /** Letture di skill finite con un errore. */
  errors: number
}

export interface Probes {
  /** undefined finché non sono caricati. */
  results?: ProbeResults
  progress?: { job: Job; index: number; total: number }
  /** Progetti e server che mancano al giro in corso; undefined se è fermo. */
  left?: number
  stopping: boolean
  notice: string
  /** undefined se un giro è già in corso. */
  run: (jobs: Job[], servers?: string[]) => Promise<ProbeOutcome | undefined>
  stop: () => void
}

/** La coda della Sonda vive in App: continua anche cambiando scheda. Il main legge una CLI alla volta. */
export function useProbes(platform: string, measure: (hashes: string[]) => Promise<void>): Probes {
  const [results, setResults] = useState<ProbeResults>()
  const [progress, setProgress] = useState<Probes['progress']>()
  const [jobsLeft, setJobsLeft] = useState(0)
  const [serversLeft, setServersLeft] = useState(0)
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [notice, setNotice] = useState('')
  const state = useRef<'idle' | 'running' | 'stopping'>('idle')

  useEffect(() => {
    if (!platform) return
    const loaded = (items: ProbeResults) => setResults((prev) => new Map([...items, ...(prev ?? [])]))
    window.api.getSkillProbes().then(
      (items) => loaded(new Map(items.map((r) => [probeKey(r.cwd, r.family, platform), r]))),
      () => {
        loaded(new Map())
        setNotice(tr('Ultime letture non disponibili.', 'Previous results unavailable.'))
      }
    )
  }, [platform])

  const skills = useCallback(async (jobs: Job[]) => {
    let completed = 0
    let errors = 0
    let failed = false
    try {
      for (const [i, job] of jobs.entries()) {
        if (state.current !== 'running') break
        setProgress({ job, index: i + 1, total: jobs.length })
        const result = await window.api.probeSkills(job.project.path, job.family)
        if (result.error === 'cancelled') break
        setResults((prev) => new Map(prev).set(probeKey(job.project.path, job.family, platform), result))
        completed++
        if (result.error && result.error !== 'partial') errors++
        setJobsLeft(jobProjects(jobs.slice(i + 1)))
      }
      const count = `${completed}/${jobs.length}`
      setNotice(completed < jobs.length ? tr(`Sonda interrotta · ${count}`, `Probe stopped · ${count}`) : tr(`Sonda conclusa · ${count}`, `Probe finished · ${count}`))
    } catch {
      failed = true
      setNotice(tr('Avvio non riuscito. Aggiorna la scansione e riprova.', 'Could not start. Refresh the scan and try again.'))
    } finally {
      setProgress(undefined)
      setJobsLeft(0)
    }
    return { errors, failed }
  }, [platform])

  /** true se una misura non è partita. */
  const servers = useCallback(async (hashes: string[]) => {
    try {
      for (let i = 0; i < hashes.length; i += SERVERS_AT_ONCE) {
        if (state.current !== 'running') break
        await measure(hashes.slice(i, i + SERVERS_AT_ONCE))
        setServersLeft(Math.max(0, hashes.length - i - SERVERS_AT_ONCE))
      }
      return false
    } catch {
      return true
    } finally {
      setServersLeft(0)
    }
  }, [measure])

  const run = useCallback(async (jobs: Job[], hashes: string[] = []) => {
    if (state.current !== 'idle') return undefined
    state.current = 'running'
    setBusy(true)
    setNotice('')
    setJobsLeft(jobProjects(jobs))
    setServersLeft(hashes.length)
    const [read, broken] = await Promise.all([jobs.length ? skills(jobs) : { errors: 0, failed: false }, servers(hashes)])
    const stopped = (state.current as string) === 'stopping'
    state.current = 'idle'
    setBusy(false)
    setStopping(false)
    return { end: stopped ? 'stopped' : read.failed || broken ? 'failed' : 'done', errors: read.errors } satisfies ProbeOutcome
  }, [skills, servers])

  const stop = useCallback(() => {
    if (state.current !== 'running') return
    state.current = 'stopping'
    setStopping(true)
    void window.api.cancelSkillProbe().catch(() => setNotice(tr('Interruzione non riuscita. Attendo la fine della lettura in corso.', 'Could not stop. Waiting for the current step to finish.')))
  }, [])

  const left = busy ? jobsLeft + serversLeft : undefined
  return useMemo(() => ({ results, progress, left, stopping, notice, run, stop }), [results, progress, left, stopping, notice, run, stop])
}
