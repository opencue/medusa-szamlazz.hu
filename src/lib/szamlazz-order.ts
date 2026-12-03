/**
 * Order-level integration: issue, storno, reconcile, and status for
 * Számlázz.hu documents. Coordinates the szamlazz-document module (durable
 * state), the locking module (idempotency), and the Medusa query API.
 *
 * All live HTTP calls to Számlázz.hu go through `../lib/szamlazz.ts`.
 */
import type {
  ILockingModule,
  MedusaContainer,
  OrderDTO,
  PaymentCollectionDTO,
  Query,
} from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createStep, createWorkflow } from "@medusajs/framework/workflows-sdk"

import { SZAMLAZZ_DOCUMENT_MODULE } from "../modules/szamlazz-document/index.js"
import type SzamlazzDocumentModuleService from "../modules/szamlazz-document/service.js"
import type { SzamlazzDocumentState } from "../modules/szamlazz-document/service.js"
import {
  buildSzamlazzInvoiceXml,
  buildSzamlazzStornoXml,
  isDuplicateSzamlazzOrderNumber,
  querySzamlazzDocument,
  submitSzamlazzRequest,
  szamlazzExternalId,
  szamlazzIssuanceBlock,
  SzamlazzRejection,
  type SzamlazzConfig,
  type SzamlazzKind,
  type SzamlazzOrder,
} from "./szamlazz.js"

type Collection = Pick<PaymentCollectionDTO, "captured_amount" | "payments">
type InvoiceOrder = SzamlazzOrder &
  Pick<OrderDTO, "id" | "status"> & {
    payment_collections?: Collection[]
  }

type DocumentKind = SzamlazzDocumentState["kind"]
type DocumentKey = `szamlazz_${DocumentKind}`
type DocumentError = {
  order_id: string
  retry_blocked?: boolean
  message?: string
  at?: string
  vendor_code?: string
}
type IssuanceOptions = {
  providerId?: string
  paymentMethodMap?: Record<string, string>
  automatic?: boolean
  forceReissue?: boolean
}
type OrderSummary = Pick<OrderDTO, "id" | "metadata" | "currency_code"> & {
  display_id?: number | string | null
  cart?: {
    id: string
    completed_at?: string | Date | null
    metadata?: OrderDTO["metadata"]
  } | null
}

export type SzamlazzDocument = {
  number: string
  issued_at?: string
  reconciled_at?: string
  kind: DocumentKind
  order_id: string
  external_id?: string
}

export class SzamlazzOrderError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
    this.name = "SzamlazzOrderError"
  }
}

// ── DI helpers ───────────────────────────────────────────────────────────────

const query = (container: MedusaContainer) =>
  container.resolve<Query>(ContainerRegistrationKeys.QUERY)

const documentService = (container: MedusaContainer) =>
  container.resolve<SzamlazzDocumentModuleService>(SZAMLAZZ_DOCUMENT_MODULE)

const withOrderLock = <T>(
  container: MedusaContainer,
  orderId: string,
  task: () => Promise<T>,
) =>
  container
    .resolve<ILockingModule>(Modules.LOCKING)
    .execute(`szamlazz:${orderId}`, task)

// ── Order lookups ─────────────────────────────────────────────────────────────

/**
 * Given a payment ID, resolve the associated order ID and payment-provider ID.
 * Returns `undefined` when no matching order is found.
 */
export async function findSzamlazzOrderForPayment(
  container: MedusaContainer,
  paymentId: string,
) {
  const {
    data: [payment],
  } = await query(container).graph({
    entity: "payment",
    fields: ["payment_collection_id", "provider_id"],
    filters: { id: paymentId },
  })
  if (!payment?.payment_collection_id) return

  const {
    data: [link],
  } = await query(container).graph({
    entity: "order_payment_collection",
    fields: ["order_id"],
    filters: { payment_collection_id: payment.payment_collection_id },
  })
  if (link?.order_id) return { orderId: link.order_id, providerId: payment.provider_id }
}

async function fetchSzamlazzOrderSummary(
  container: MedusaContainer,
  orderId: string,
): Promise<OrderSummary> {
  const {
    data: [order],
  } = await query(container).graph({
    entity: "order",
    fields: [
      "id",
      "metadata",
      "display_id",
      "currency_code",
      "cart.id",
      "cart.completed_at",
      "cart.metadata",
    ],
    filters: { id: orderId },
  })
  if (!order) throw new SzamlazzOrderError(404, "Order not found.")
  return order as OrderSummary
}

export async function fetchSzamlazzOrder(
  container: MedusaContainer,
  orderId: string,
): Promise<InvoiceOrder> {
  const {
    data: [order],
  } = await query(container).graph({
    entity: "order",
    fields: [
      "id",
      "status",
      "display_id",
      "currency_code",
      "email",
      "metadata",
      "total",
      "discount_total",
      "items.*",
      "items.detail.*",
      "items.tax_lines.*",
      "items.adjustments.*",
      "shipping_total",
      "shipping_methods.*",
      "shipping_methods.tax_lines.*",
      "shipping_methods.adjustments.*",
      "billing_address.*",
      "customer.metadata",
      "payment_collections.captured_amount",
      "payment_collections.payments.provider_id",
      "payment_collections.payments.captured_at",
      "payment_collections.payments.canceled_at",
    ],
    filters: { id: orderId },
  })
  if (!order) throw new SzamlazzOrderError(404, "Order not found.")
  return order as unknown as InvoiceOrder
}

function capturedPayments(order: InvoiceOrder) {
  return (order.payment_collections ?? [])
    .flatMap((collection) => collection.payments ?? [])
    .filter((payment) => payment.captured_at && !payment.canceled_at)
}

export function szamlazzPaymentProvider(order: InvoiceOrder) {
  const payments = capturedPayments(order)
  return (
    payments.find((p) => p.provider_id === "pp_barion_barion") ?? payments[0]
  )?.provider_id
}

// ── Document state ─────────────────────────────────────────────────────────

function readStoredDocument(
  metadata: OrderDTO["metadata"],
  key: DocumentKey,
  orderId: string,
): SzamlazzDocument | undefined {
  // Medusa copies cart metadata at checkout. Only act on records bound to
  // the newly-generated order ID.
  const doc = metadata?.[key] as Partial<SzamlazzDocument> | undefined
  return doc?.order_id === orderId &&
    typeof doc.number === "string" &&
    doc.number
    ? (doc as SzamlazzDocument)
    : undefined
}

function readDocument(
  metadata: OrderDTO["metadata"],
  key: DocumentKey,
  orderId: string,
): SzamlazzDocument | undefined {
  const document = readStoredDocument(metadata, key, orderId)
  if (key === "szamlazz_invoice") return document?.kind === "invoice" ? document : undefined
  if (key === "szamlazz_proforma") {
    if (document?.kind === "proforma") return document
    // Legacy: proforma was stored under the invoice key
    const legacy = readStoredDocument(metadata, "szamlazz_invoice", orderId)
    return legacy?.kind === "proforma" ? legacy : undefined
  }
  return document?.kind === "storno" ? document : undefined
}

function requireInvoice(invoice?: SzamlazzDocument): SzamlazzDocument {
  if (!invoice) throw new SzamlazzOrderError(404, "No invoice found for this order.")
  return invoice
}

export async function getOrderSzamlazzInvoice(
  container: MedusaContainer,
  orderId: string,
  kind: SzamlazzKind = "invoice",
) {
  const { documents } = await getSzamlazzOrderState(container, orderId)
  if (kind === "invoice") return requireInvoice(documents.invoice)
  const proforma = documents.proforma
  if (!proforma) throw new SzamlazzOrderError(404, "No pro-forma found for this order.")
  return proforma
}

async function getSzamlazzOrderState(container: MedusaContainer, orderId: string) {
  const order = await fetchSzamlazzOrderSummary(container, orderId)
  const rows = await documentService(container).listSzamlazzDocuments({
    order_id: orderId,
  })
  const documents: Partial<Record<DocumentKind, SzamlazzDocument>> = {}
  const errors: Partial<
    Record<DocumentKind, DocumentError & { requires_attachment: boolean }>
  > = {}
  for (const kind of ["invoice", "proforma", "storno"] as const) {
    const key = `szamlazz_${kind}` as const
    const row = rows.find((r) => r.kind === kind)
    const document = row
      ? (row.document as SzamlazzDocument | null)
      : readDocument(order.metadata, key, orderId)
    const error = (
      row ? row.error : order.metadata?.[`${key}_error`]
    ) as DocumentError | undefined
    if (document) documents[kind] = document
    if (error?.order_id === orderId) {
      errors[kind] = {
        ...error,
        requires_attachment: isDuplicateSzamlazzOrderNumber(error.vendor_code),
      }
    }
  }
  return { order, documents, errors }
}

// ── Workflow helpers ──────────────────────────────────────────────────────────

const saveStateStep = createStep(
  "save-szamlazz-document-state",
  async (state: SzamlazzDocumentState, { container }) => {
    await documentService(container).saveState(state)
  },
)

const saveStateWorkflow = createWorkflow(
  "save-szamlazz-document-state",
  function (state: SzamlazzDocumentState) {
    saveStateStep(state)
  },
)

function saveState(
  container: MedusaContainer,
  orderId: string,
  kind: DocumentKind,
  document: SzamlazzDocument | null,
  error: DocumentError | null,
) {
  return saveStateWorkflow(container).run({
    input: { order_id: orderId, kind, document, error },
  })
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function getSzamlazzStatus(container: MedusaContainer, orderId: string) {
  const { order, documents, errors } = await getSzamlazzOrderState(container, orderId)
  return { currency: order.currency_code, documents, errors }
}

const agentDocumentTypes = {
  invoice: ["SZ", "VS"],
  proforma: ["D"],
  storno: ["SS"],
}

async function verifyExternalId(
  number: string,
  externalId: string,
  kind: SzamlazzKind,
  config: SzamlazzConfig,
) {
  try {
    const remote = await querySzamlazzDocument({ externalId }, config)
    if (
      remote.number !== number ||
      !agentDocumentTypes[kind].includes(remote.type ?? "") ||
      (remote.externalId && remote.externalId !== externalId)
    ) {
      throw new SzamlazzOrderError(
        409,
        "The external ID belongs to a different document.",
      )
    }
    return true
  } catch (error) {
    // Error code 7 = "document not found by external ID" (OK for legacy documents)
    if (error instanceof SzamlazzRejection && error.definitive && error.code === "7")
      return false
    throw error
  }
}

/**
 * Reconcile a blocked issuance attempt by either attaching an existing
 * document number or clearing the retry guard (after manual verification).
 */
export function reconcileSzamlazzDocument(
  container: MedusaContainer,
  orderId: string,
  config: SzamlazzConfig,
  kind: DocumentKind,
  invoiceNumber?: string,
  confirmLegacy?: boolean,
) {
  return withOrderLock(container, orderId, async () => {
    const { order, documents, errors } = await getSzamlazzOrderState(container, orderId)
    const error = errors[kind]
    if (documents[kind] || !error?.retry_blocked) {
      throw new SzamlazzOrderError(
        409,
        "No blocked document of this type found for this order.",
      )
    }

    if (invoiceNumber === undefined) {
      if (error.requires_attachment) {
        throw new SzamlazzOrderError(
          409,
          "The order number is already in use on Számlázz.hu. Attach the existing document.",
        )
      }
      await saveState(container, orderId, kind, null, null)
      return { document: null }
    }

    const original = kind === "storno" ? requireInvoice(documents.invoice) : undefined
    const externalKind = kind === "storno" ? "invoice" : kind
    const externalId = szamlazzExternalId(orderId, externalKind)

    let verified: boolean
    try {
      const remote = await querySzamlazzDocument({ number: invoiceNumber }, config)
      const matchesOrder = remote.orderNumber
        ? order.display_id != null && remote.orderNumber === String(order.display_id)
        : Boolean(original)
      if (
        remote.number !== invoiceNumber ||
        !agentDocumentTypes[kind].includes(remote.type ?? "") ||
        !matchesOrder ||
        (original && remote.originalNumber !== original.number)
      ) {
        throw new SzamlazzOrderError(
          409,
          "The document number, type, or order reference does not match.",
        )
      }
      if (remote.externalId && remote.externalId !== externalId) {
        throw new SzamlazzOrderError(
          409,
          "The document's external ID does not belong to this order.",
        )
      }
      verified =
        (!original && remote.externalId === externalId) ||
        (await verifyExternalId(
          original?.number ?? invoiceNumber,
          externalId,
          externalKind,
          config,
        ))
    } catch (error) {
      if (error instanceof SzamlazzOrderError) throw error
      console.error(
        `[Számlázz.hu] Document verification failed for order ${orderId}`,
        error,
      )
      throw new SzamlazzOrderError(
        502,
        "Could not verify the document. Check the number in your Számlázz.hu account.",
      )
    }

    if (!verified && original?.external_id) {
      throw new SzamlazzOrderError(
        409,
        "The original invoice's external ID cannot be verified.",
      )
    }
    if (!verified && confirmLegacy !== true) {
      throw new SzamlazzOrderError(
        428,
        "External ID not verifiable. Attach a legacy document only with explicit confirmation.",
      )
    }

    const document: SzamlazzDocument = {
      number: invoiceNumber,
      kind,
      order_id: orderId,
      reconciled_at: new Date().toISOString(),
      ...(verified && !original ? { external_id: externalId } : {}),
    }
    await saveState(container, orderId, kind, document, null)
    return { document }
  })
}

async function writeDocument(
  container: MedusaContainer,
  orderId: string,
  config: SzamlazzConfig,
  kind: DocumentKind,
  { providerId, paymentMethodMap, automatic, forceReissue }: IssuanceOptions = {},
) {
  return withOrderLock(container, orderId, async () => {
    const { documents, errors } = await getSzamlazzOrderState(container, orderId)
    const existing = documents[kind]
    if (existing) return { document: existing, created: false }

    if (automatic && kind === "proforma" && documents.invoice) return undefined

    const previousError = errors[kind]
    if (previousError?.retry_blocked) {
      if (automatic) return undefined
      throw new SzamlazzOrderError(
        409,
        previousError.message || "Check the document in your Számlázz.hu account.",
      )
    }

    let submissionStarted = false
    try {
      let request: string
      const date = new Date()
      const isStorno = kind === "storno"

      if (isStorno) {
        const original = requireInvoice(documents.invoice)
        request = buildSzamlazzStornoXml(
          original.number,
          config,
          original.external_id,
        )
      } else {
        const order = await fetchSzamlazzOrder(container, orderId)
        const block = szamlazzIssuanceBlock(order.currency_code, config)
        if (block) {
          if (automatic) return undefined
          throw new SzamlazzOrderError(409, block)
        }
        const captured = (order.payment_collections ?? []).reduce(
          (amount, collection) => amount + Number(collection.captured_amount ?? 0),
          0,
        )
        const total = Number(order.total)
        const paid =
          Number.isFinite(captured) &&
          captured >= Math.min(total, Math.round(total)) &&
          (captured > 0 || capturedPayments(order).length > 0)
        if (order.status === "canceled" || !paid) {
          if (automatic) return undefined
          throw new SzamlazzOrderError(
            409,
            "An invoice can only be issued for a fully paid order.",
          )
        }
        request = buildSzamlazzInvoiceXml(order, config, {
          providerId: providerId ?? szamlazzPaymentProvider(order),
          paymentMethodMap,
          date,
        })
      }

      // Write the retry guard before calling the API so a lost response is
      // never silently resubmitted.
      await saveState(container, orderId, kind, null, {
        order_id: orderId,
        at: date.toISOString(),
        message:
          "Document state is uncertain. Check your Számlázz.hu account.",
        retry_blocked: true,
      })
      submissionStarted = true
      const { number } = await submitSzamlazzRequest(
        isStorno ? "action-szamla_agent_st" : "action-xmlagentxmlfile",
        request,
      )
      if (!number) throw new Error("Számlázz.hu did not return a document number.")

      const document: SzamlazzDocument = {
        number,
        issued_at: date.toISOString(),
        kind,
        order_id: orderId,
        ...(!isStorno
          ? { external_id: szamlazzExternalId(orderId, kind) }
          : {}),
      }
      await saveState(container, orderId, kind, document, null)
      return { document, created: true }
    } catch (error) {
      if (error instanceof SzamlazzOrderError) throw error
      const message =
        error instanceof Error ? error.message : "Document issuance failed."
      const rejection =
        error instanceof SzamlazzRejection ? error : undefined
      const duplicate = isDuplicateSzamlazzOrderNumber(rejection?.code)
      const retryBlocked =
        submissionStarted && (duplicate || !rejection?.definitive)
      const detail = duplicate
        ? `${message} Attach the existing document.`
        : retryBlocked
          ? `${message} Check your Számlázz.hu account.`
          : message
      await saveState(container, orderId, kind, null, {
        message: detail,
        at: new Date().toISOString(),
        retry_blocked: retryBlocked,
        order_id: orderId,
        ...(rejection?.code ? { vendor_code: rejection.code } : {}),
      })
      throw new SzamlazzOrderError(submissionStarted ? 502 : 422, detail)
    }
  })
}

/** Issue a new invoice or pro-forma for an order. Idempotent. */
export function issueSzamlazzInvoice(
  container: MedusaContainer,
  orderId: string,
  config: SzamlazzConfig,
  options?: IssuanceOptions,
) {
  return writeDocument(container, orderId, config, config.kind, options)
}

/** Issue a storno (cancellation) for an existing invoice. Idempotent. */
export function reverseSzamlazzInvoice(
  container: MedusaContainer,
  orderId: string,
  config: SzamlazzConfig,
) {
  return writeDocument(container, orderId, config, "storno")
}
