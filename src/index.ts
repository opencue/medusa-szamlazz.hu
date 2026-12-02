/**
 * medusa-szamlazz — Számlázz.hu invoicing plugin for Medusa v2
 *
 * Installation (medusa-config.ts):
 *
 * ```ts
 * import { defineConfig } from "@medusajs/framework/utils"
 *
 * export default defineConfig({
 *   plugins: ["medusa-szamlazz"],
 *   modules: {
 *     szamlazzDocument: {
 *       resolve: "medusa-szamlazz/modules/szamlazz-document",
 *     },
 *   },
 * })
 * ```
 *
 * Environment variables (`.env`):
 *
 * ```
 * SZAMLAZZ_AGENT_KEY=     # Számla Agent API key — required
 * SZAMLAZZ_ENABLED=true
 * SZAMLAZZ_AUTO_ISSUE=false   # auto-issue on payment capture / order placed
 * SZAMLAZZ_DOCUMENT=invoice   # invoice | proforma
 * SZAMLAZZ_VAT_KEY=K.AFA      # zero-VAT code (K.AFA, AAM, TAM, EU, …)
 * SZAMLAZZ_NOTE=              # free-text note on each document
 * SZAMLAZZ_SEND_EMAIL=true    # let Számlázz.hu send the PDF e-mail
 * SZAMLAZZ_KAFA_SINGLE_LINE_APPROVED=false  # accountant must set true for K.AFA final invoices
 * ```
 */

// Re-export the public API so consumers can use typed helpers.
export { getSzamlazzConfig, szamlazzIssuanceBlock, ZERO_VAT_KEYS, DEFAULT_PAYMENT_METHOD_MAP } from "./lib/szamlazz"
export type { SzamlazzConfig, SzamlazzKind, SzamlazzOrder } from "./lib/szamlazz"
export {
  SzamlazzOrderError,
  issueSzamlazzInvoice,
  reverseSzamlazzInvoice,
  getSzamlazzStatus,
  reconcileSzamlazzDocument,
  findSzamlazzOrderForPayment,
} from "./lib/szamlazz-order"
export type { SzamlazzDocument } from "./lib/szamlazz-order"
export { SZAMLAZZ_DOCUMENT_MODULE } from "./modules/szamlazz-document"
