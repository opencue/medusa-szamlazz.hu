import { Readable } from "node:stream"

import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { z } from "@medusajs/framework/zod"

import {
  downloadSzamlazzPdf,
  getSzamlazzConfig,
} from "../../../../../../lib/szamlazz.js"
import {
  getOrderSzamlazzInvoice,
  issueSzamlazzInvoice,
  SzamlazzOrderError,
} from "../../../../../../lib/szamlazz-order.js"

const issuance = z.object({
  kind: z.literal("proforma").optional(),
  force_reissue: z.boolean().optional(),
})

/** POST /admin/szamlazz/orders/:order_id/invoice — issue invoice or pro-forma */
export async function POST(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const options = getSzamlazzConfig()
  if (!options) {
    res.status(503).json({ message: "Számlázz.hu integration is disabled." })
    return
  }

  const parsed = issuance.safeParse(req.body ?? {})
  if (!parsed.success) {
    res.status(400).json({ message: "Invalid issuance request." })
    return
  }

  try {
    const { kind = options.kind, force_reissue: forceReissue } = parsed.data
    const outcome = await issueSzamlazzInvoice(
      req.scope,
      req.params.order_id,
      { ...options, kind },
      { forceReissue },
    )
    res.status(outcome?.created ? 201 : 200).json(outcome)
  } catch (error) {
    if (!(error instanceof SzamlazzOrderError)) throw error
    res.status(error.status).json({ message: error.message })
  }
}

/** GET /admin/szamlazz/orders/:order_id/invoice — download PDF */
export async function GET(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const options = getSzamlazzConfig()
  if (!options) {
    res.status(503).json({ message: "Számlázz.hu integration is disabled." })
    return
  }

  const orderId = req.params.order_id
  try {
    const kind = req.query.kind === "proforma" ? "proforma" : "invoice"
    const invoice = await getOrderSzamlazzInvoice(req.scope, orderId, kind)
    const pdf = await downloadSzamlazzPdf(invoice.number, options)
    res.attachment(invoice.kind === "proforma" ? "dijbekero.pdf" : "szamla.pdf")
    res.setHeader("Content-Length", pdf.length)
    res.setHeader("Cache-Control", "private, no-store")
    Readable.from([pdf]).pipe(res)
  } catch (error) {
    if (error instanceof SzamlazzOrderError) {
      res.status(error.status).json({ message: error.message })
      return
    }
    console.error(`[Számlázz.hu] PDF download failed for order ${orderId}`, error)
    res.status(502).json({ message: "PDF download failed." })
  }
}
