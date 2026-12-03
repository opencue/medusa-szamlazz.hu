import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

import { getSzamlazzConfig } from "../../../../../../lib/szamlazz.js"
import {
  reverseSzamlazzInvoice,
  SzamlazzOrderError,
} from "../../../../../../lib/szamlazz-order.js"

/** POST /admin/szamlazz/orders/:order_id/storno — issue a storno (cancellation) */
export async function POST(
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse,
) {
  const options = getSzamlazzConfig()
  if (!options) {
    res.status(503).json({ message: "Számlázz.hu integration is disabled." })
    return
  }

  try {
    const outcome = await reverseSzamlazzInvoice(
      req.scope,
      req.params.order_id,
      options,
    )
    res.status(outcome?.created ? 201 : 200).json(outcome)
  } catch (error) {
    if (!(error instanceof SzamlazzOrderError)) throw error
    res.status(error.status).json({ message: error.message })
  }
}
