import type { EntityManager } from "@medusajs/framework/mikro-orm/postgresql"
import type { Context } from "@medusajs/framework/types"
import { InjectManager, MedusaContext, MedusaService } from "@medusajs/framework/utils"

import SzamlazzDocument from "./models/szamlazz-document.js"

export type SzamlazzDocumentState = {
  order_id: string
  kind: "invoice" | "proforma" | "storno"
  document: Record<string, unknown> | null
  error: Record<string, unknown> | null
}

class SzamlazzDocumentModuleService extends MedusaService({
  SzamlazzDocument,
}) {
  /**
   * Atomically upsert the document state for a given order + kind.
   * Uses the composite key `order_id:kind` as the row ID so concurrent
   * callers cannot create duplicate rows.
   */
  @InjectManager()
  async saveState(
    state: SzamlazzDocumentState,
    @MedusaContext() context: Context<EntityManager> = {},
  ) {
    const manager = context.transactionManager ?? context.manager!
    await manager.upsert(
      SzamlazzDocument.parse().name,
      {
        id: `${state.order_id}:${state.kind}`,
        ...state,
        updated_at: new Date(),
      },
      { disableIdentityMap: true },
    )
  }
}

export default SzamlazzDocumentModuleService
