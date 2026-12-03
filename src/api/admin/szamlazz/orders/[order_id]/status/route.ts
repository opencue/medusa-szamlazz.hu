import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import {
  getSzamlazzConfig,
  szamlazzIssuanceBlock,
} from "../../../../../../lib/szamlazz.js"
import {
  getSzamlazzStatus,
  SzamlazzOrderError,
} from "../../../../../../lib/szamlazz-order.js"

/** GET /admin/szamlazz/orders/:order_id/status — document state for the admin widget */
export async function GET(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const orderId = req.params.order_id
  try {
    const { documents, errors, currency } = await getSzamlazzStatus(
      req.scope,
      orderId,
    )
    const config = getSzamlazzConfig()
    const disabled = "Számlázz.hu integration is disabled."
    res.setHeader("Cache-Control", "private, no-store")
    res.json({
      documents,
      errors,
      kind: config?.kind ?? null,
      invoice_block: config
        ? szamlazzIssuanceBlock(currency, { ...config, kind: "invoice" })
        : disabled,
      proforma_block: config
        ? szamlazzIssuanceBlock(currency, { ...config, kind: "proforma" })
        : disabled,
    })
  } catch (error) {
    if (!(error instanceof SzamlazzOrderError)) throw error
    res.status(error.status).json({ message: error.message })
  }
}
