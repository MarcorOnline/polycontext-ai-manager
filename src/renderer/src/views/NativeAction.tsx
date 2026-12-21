import { tr } from '@shared/i18n'
import type { Entity } from '@shared/types'
import type { Ctx } from '../App'

export function NativeAction({ ctx, entity }: { ctx: Ctx; entity?: Entity }) {
  if (!entity) return null
  const { native, key } = entity
  const toggle = () => {
    const rules = (ctx.settings.native ?? []).filter(r => r !== key && r !== '!' + key)
    return ctx.saveSettings({ native: [...rules, native ? '!' + key : key] })
  }
  return <div className="row">
    <button className="btn small" disabled={ctx.status.running} onClick={toggle} title={key}>
      {native ? tr('Togli da nativi', 'Remove from native items') : tr('Segna come nativo', 'Mark as native')}
    </button>
    {entity.nativeVariants && <span className="small muted">{tr('Versioni native diverse di Claude e Codex', 'Different native versions from Claude and Codex')}</span>}
  </div>
}
