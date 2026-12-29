import { randomUUID } from 'node:crypto'
import type { CopilotItem } from '@shared/types'
import type { Diagnostics } from '../core/diagnostics'
import { engineOf, type Conversation } from './conversations'

/** Osserva le transizioni comuni a Claude e Codex, senza registrare i frammenti di testo. */
export class ChatDiagnostics {
  private turn?: string
  private startTime = 0
  private failed = false
  private partial = false
  private calls = new Map<string, { tool: string; start: number }>()

  constructor(private log: Diagnostics, private current: () => Conversation) {}

  private context() {
    const c = this.current()
    return { conversation: c.id, engine: engineOf(c), model: c.model, turn: this.turn }
  }

  start() {
    this.turn = randomUUID()
    this.startTime = Date.now()
    this.failed = this.partial = false
    this.log.record('chat.turn', 'start', this.context())
  }

  finish(cancelled = false) {
    if (!this.turn) return
    const context = this.context()
    for (const [call, { tool, start }] of this.calls) {
      this.log.record('chat.tool', cancelled ? 'cancelled' : 'error', { ...context, call, tool, durationMs: Date.now() - start })
    }
    const outcome = cancelled ? 'cancelled' : this.failed ? 'error' : this.partial || this.calls.size ? 'partial' : 'ok'
    this.log.record('chat.turn', outcome, { ...context, durationMs: Date.now() - this.startTime })
    this.calls.clear()
    this.turn = undefined
  }

  retry(restart: boolean, error: unknown, attempt?: number, http?: number) {
    this.log.record(restart ? 'chat.restart' : 'chat.retry', 'error', { ...this.context(), error, attempt, http })
  }

  item(item: CopilotItem, before?: CopilotItem) {
    if (item.kind === 'assistant' || item.kind === 'user' || item.kind === 'info') return
    const context = this.context()
    if (item.kind === 'error') {
      this.failed = true
      this.log.record('chat.error', 'error', { ...context, error: item.text })
    } else if (item.kind === 'tool') {
      const fields = { ...context, tool: item.name, call: item.id }
      if (!before) {
        this.calls.set(item.id, { tool: item.name, start: Date.now() })
        this.log.record('chat.tool', 'start', fields)
      } else if (item.result !== null && this.calls.has(item.id)) {
        const durationMs = Date.now() - this.calls.get(item.id)!.start
        this.calls.delete(item.id)
        this.partial ||= item.error
        this.log.record('chat.tool', item.error ? 'error' : 'ok', { ...fields, durationMs, error: item.error ? item.result : undefined })
      }
    } else if (item.kind === 'setup') {
      if (before?.kind !== 'setup' || before.status !== item.status)
        this.log.record('chat.setup', item.status, { ...context, tool: item.tool, error: item.status === 'error' ? item.text : undefined })
    } else if (item.kind === 'choice') {
      const prev = before?.kind === 'choice' ? before : undefined
      if (prev?.status !== item.status || (item.error && item.error !== prev.error))
        this.log.record('chat.choice', item.error ? 'error' : item.status, { ...context, error: item.error })
    } else if (item.kind === 'plan') {
      const prev = before?.kind === 'plan' ? before : undefined
      const fields = { ...context, plan: item.plan.id, kind: item.plan.kind }
      if (item.undo && item.undo.at !== prev?.undo?.at) {
        const { result, error } = item.undo
        this.log.record('chat.undo', error ? 'error' : result?.failed.length || result?.skipped.length ? 'partial' : 'ok', { ...fields, error })
      } else if (item.notAuto && !prev?.notAuto) {
        this.log.record('chat.plan', 'manual', fields)
      } else if (prev?.status !== item.status || prev.plan.id !== item.plan.id || item.error !== prev.error) {
        this.log.record('chat.plan', item.error && item.status === 'ready' ? 'error' : item.status, {
          ...fields, automatic: item.auto, error: item.error, applied: item.result?.applied, failed: item.result?.failed.length, skipped: item.result?.skipped.length
        })
      }
    }
  }
}
