import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { z } from "@medusajs/framework/zod"

import { getSzamlazzConfig } from "../../../../../../lib/szamlazz.js"
import {
  reconcileSzamlazzDocument,
  SzamlazzOrderError,
} from "../../../../../../lib/szamlazz-order.js"

const kind = z.enum(["invoice", "proforma", "storno"]).default("invoice")

const reconciliation = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("attach"),
    kind,
    invoice_number: z.string().trim().min(1).max(128),
    confirm_legacy: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("clear"),
    kind,
    confirm: z.literal(true),
  }),
])

/**
 * POST /admin/szamlazz/orders/:order_id/reconcile
 *
 * Resolve a blocked issuance:
 * - `action: "attach"` — bind an existing document number to the order.
 * - `action: "clear"` — remove the retry guard so issuance can be retried.
 */
export async function POST(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const options = getSzamlazzConfig()
  if (!options) {
    res.status(503).json({ message: "Számlázz.hu integration is disabled." })
    return
  }

  const parsed = reconciliation.safeParse(req.body)
  if (!parsed.success) {
    res
      .status(400)
      .json({ message: "Provide a document number or confirm the retry unlock." })
    return
  }

  try {
    const { data } = parsed
    const outcome = await reconcileSzamlazzDocument(
      req.scope,
      req.params.order_id,
      options,
      data.kind,
      data.action === "attach" ? data.invoice_number : undefined,
      data.action === "attach" ? data.confirm_legacy : undefined,
    )
    res.json(outcome)
  } catch (error) {
    if (!(error instanceof SzamlazzOrderError)) throw error
    res.status(error.status).json({ message: error.message })
  }
}
