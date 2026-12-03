import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"

import { getSzamlazzConfig } from "../lib/szamlazz.js"
import {
  findSzamlazzOrderForPayment,
  issueSzamlazzInvoice,
} from "../lib/szamlazz-order.js"

/**
 * Automatically issue a Számlázz.hu invoice when a payment is captured
 * or an order is placed (cash-on-delivery / manual).
 *
 * Active only when `SZAMLAZZ_AUTO_ISSUE=true` and `SZAMLAZZ_AGENT_KEY` is set.
 */
export default async function paymentCapturedSzamlazz({
  event,
  container,
}: SubscriberArgs<{ id: string }>) {
  const options = getSzamlazzConfig()
  const id = event.data?.id
  if (!options?.autoIssue || !id) return

  try {
    const order =
      event.name === "payment.captured"
        ? await findSzamlazzOrderForPayment(container, id)
        : { orderId: id, providerId: undefined }
    if (!order) return
    await issueSzamlazzInvoice(container, order.orderId, options, {
      automatic: true,
      providerId: order.providerId,
    })
  } catch (error) {
    console.error(
      `[Számlázz.hu] Invoicing failed for ${event.name} (${id})`,
      error,
    )
  }
}

export const config: SubscriberConfig = {
  event: ["payment.captured", "order.placed"],
}
