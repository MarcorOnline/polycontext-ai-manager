import { useState } from 'react'
import type { Inventory } from '@shared/types'
import type { Ctx } from '../App'
import { InventorySets } from './InventorySets'
import { useInventoryPlan } from './useInventoryPlan'
import './inventory.css'

export function AgentsView({ ctx, inv }: { ctx: Ctx; inv: Inventory }) {
  const [repo, setRepo] = useState<string>()
  const action = useInventoryPlan()
  return (
    <div className="inventory">
      {action.ui}
      <InventorySets inv={inv} ctx={ctx} repo={repo} setRepo={setRepo} busy={action.busy} preview={action.preview} />
    </div>
  )
}
