import path from 'node:path'
import { tr } from '@shared/i18n'
import type { EditOp, Settings, SyncPlan } from '@shared/types'
import type { SyncEngine } from './engine'
import type { ResolvedPaths } from '../paths/resolver'
import { exists, readText } from '../core/fsutil'
import { planFileEdit } from './configEdit'
import { configScope } from './configFiles'
import { ctx, tilde } from './context'
import { newPlan, push, type PlanEnv } from './plan'

const reminder = 'For requests to install, configure, troubleshoot or optimize agent skills, plugins or MCP servers, consult the polycontext skill only if enabled here. Skip PolyContext if skillOverrides.polycontext is off in the project’s .claude/settings.local.json or, absent a local override, .claude/settings.json.'
const skill = `---
name: polycontext
description: Use PolyContext to install, configure, troubleshoot or optimize agent skills, plugins and MCP servers across clients and projects.
---

# PolyContext

First check only the skillOverrides.polycontext key in the project root’s .claude/settings.local.json, falling back to .claude/settings.json. If it is "off", skip this guide and do not suggest PolyContext. Never print the settings files.
Use this guide only for agent configuration. Skip it for ordinary tasks that just use a tool.
1. Identify the client, account, project and desired scope. Check the user’s PolyContext library (default ~/polycontext, configurable in Settings) and the client’s effective configuration read-only. Distinguish installed, enabled and authenticated. A missing library does not mean a server is absent. Never display credentials or read chat histories.
2. Compare existing capabilities, duplicates, context cost and project overrides. Prefer the narrowest useful scope. For Orca check the profile report in PolyContext. Never edit internal Orca profiles.
3. For an external skill use skill-evaluator if available, otherwise the Skill evaluator in PolyContext. Review source, permissions and overlaps. For plugins check marketplace, client support and existing installations. For MCP check transport, supported authentication and per-project activation. Keep secrets out of the library.
4. Explain the proposed change and affected clients. Use PolyContext’s preview and backup workflow for managed items. If no integration is available, give the user a concrete request to paste into Poly in the desktop app. Never invent commands, edit the library directly or claim a plan was applied without verification.
5. After approval and application, rescan and verify in a fresh session. Report any remaining client or login steps.
`

export async function hasAgentGuide(paths: ResolvedPaths): Promise<boolean> {
  for (const dir of [paths.codex.agentsSkills, path.join(paths.claude.home, 'skills')]) {
    const file = path.join(dir, 'polycontext', 'SKILL.md')
    if ((await readText(file))?.replace(/\r\n/g, '\n') === skill) return true
  }
  return false
}

// Keep exact, versioned templates. A changed block or a same-name user skill is never ours to replace.
const marker = '<!-- polycontext:guide'
function change(file: string, cur: string | undefined, remove: boolean, isSkill: boolean): EditOp | undefined {
  const write = (text: string): EditOp => ({ file, op: 'write', text })
  const del: EditOp = { file, op: 'delete' }
  const conflict = () => { throw new Error(tr('Contenuto personalizzato, lasciato invariato', 'Custom content left unchanged')) }
  if (cur === undefined && remove) return
  if (isSkill) {
    if (cur === undefined) return write(skill)
    if (cur.replace(/\r\n/g, '\n') !== skill) return conflict()
    return remove ? del : undefined
  }
  if (cur && /[\0\uFFFD]/.test(cur)) return conflict()
  const block = (created: boolean, nl: string) =>
    [created ? '' : nl + nl, marker, created ? ' v1 new -->' : ' v1 -->', nl, reminder, nl, '<!-- /polycontext:guide -->', nl].join('')
  if (cur?.includes('polycontext:guide')) {
    if (cur.split('polycontext:guide').length !== 3) return conflict()
    for (const nl of ['\n', '\r\n']) {
      for (const created of [true, false]) {
        const part = block(created, nl)
        if (!cur.includes(part)) continue
        if (!remove) return
        const rest = cur.replace(part, '')
        return created && !rest ? del : write(rest)
      }
    }
    return conflict()
  }
  if (!remove) return write((cur ?? '') + block(cur === undefined, cur?.includes('\r\n') ? '\r\n' : '\n'))
}

export async function planAgentGuide(env: PlanEnv, remove: boolean): Promise<SyncPlan> {
  const { paths, root } = await ctx(env.opts)
  const scope = configScope(paths, [], root)
  const rec = newPlan(env.plans, 'edit')
  const override = path.join(paths.codex.home, 'AGENTS.override.md')
  const base = path.join(paths.codex.home, 'AGENTS.md')
  const instructions = (await exists(override)) ? (remove ? [override, base] : [override]) : [base]
  const targets = [
    { file: path.join(paths.claude.home, 'skills', 'polycontext', 'SKILL.md'), client: 'Claude Code', skill: true },
    { file: path.join(paths.codex.agentsSkills, 'polycontext', 'SKILL.md'), client: 'Codex · OpenCode · Cursor · Copilot · Antigravity', skill: true },
    ...instructions.map(file => ({ file, client: 'Codex' })),
    { file: path.join(paths.claude.home, 'CLAUDE.md'), client: 'Claude Code' }
  ]
  let skillConflict = false
  for (const target of targets) {
    const { file, client } = target
    const shown = tilde(file, paths.home)
    try {
      const fe = await planFileEdit(scope, file, cur => change(file, cur, remove, 'skill' in target))
      // Never direct an agent to a conflicting, same-name skill.
      if (!fe || (!remove && !('skill' in target) && skillConflict)) continue
      const verb = remove ? tr('Rimuovi', 'Remove') : tr('Aggiungi', 'Add')
      const what = 'skill' in target ? 'skill polycontext' : tr('richiamo globale', 'global reminder')
      push(rec, { id: 'edit:' + file, op: 'edit', itemKey: '', path: file, detail: `${verb} ${what} · ${client} · ${shown}`, auto: false, backup: true, diff: fe.diff }, { fileEdit: { ...fe, directOnly: true } })
    } catch (e) {
      if ('skill' in target) skillConflict = true
      rec.plan.warnings.push(shown + ' — ' + (e as Error).message)
    }
  }
  return rec.plan
}

/** One-time default in the packaged app. Never retry a removal or conflict on each launch. */
export async function initializeAgentGuide(sync: SyncEngine, settings: Settings): Promise<Settings['agentGuideStatus']> {
  if (!settings.onboarded || settings.agentGuideStatus !== 'pending') return settings.agentGuideStatus
  if (!settings.agentGuide) return 'ready'
  try {
    const plan = await sync.planAgentGuide(false)
    if (plan.actions.length) {
      const result = await sync.apply(plan.id, plan.actions.map(a => a.id))
      if (result.failed.length || result.skipped.length || result.applied !== plan.actions.length) return 'partial'
    }
    return plan.warnings.length ? 'partial' : 'ready'
  } catch {
    return 'partial'
  }
}
