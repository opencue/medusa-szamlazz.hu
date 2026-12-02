import type { OrderDTO } from "@medusajs/framework/types"

/**
 * Metadata keys that may hold a customer's VAT / tax-number.
 * The builder checks each in order and uses the first non-empty value found.
 */
export const VAT_ID_METADATA_KEYS: ReadonlyArray<string> = [
  "vat_id",
  "tax_number",
  "vatId",
  "taxId",
]

export type SzamlazzKind = "invoice" | "proforma"

export type SzamlazzConfig = {
  /** Számla Agent API key (from SZAMLAZZ_AGENT_KEY). Never log. */
  agentKey: string
  /** Automatically issue an invoice on payment capture / order completion. Default false. */
  autoIssue: boolean
  /** Allow K.AFA (margin-scheme) invoices. The accountant must approve this explicitly. */
  kafaSingleLineApproved: boolean
  /** Issue an invoice or a pro-forma. Default "invoice". */
  kind: SzamlazzKind
  /** Free-text note printed on each document. */
  note: string
  /** Let Számlázz.hu send the PDF e-mail. When false the shop sends its own. */
  sendEmail: boolean
  /** VAT key / ÁFA kód. Must be a zero-VAT code. Default "K.AFA". */
  vatKey: string
}

export type SzamlazzOrder = Pick<
  OrderDTO,
  | "display_id" | "currency_code" | "total" | "discount_total" | "email"
  | "metadata" | "billing_address" | "shipping_total" | "items" | "shipping_methods"
> & { id?: string; customer?: { metadata?: Record<string, unknown> | null } | null }

/**
 * VAT codes accepted by the Számla Agent XML API.
 * All produce zero-VAT invoices (net = gross). Normal percentage codes
 * (27, 5, etc.) are not supported by this plugin because the K.AFA margin
 * scheme requires a single-line gross presentation.
 */
export const ZERO_VAT_KEYS: ReadonlyArray<string> = [
  "K.AFA", "AAM", "TAM", "EU", "EUK", "MAA", "F.AFA",
  "ÁKK", "TEHK", "TAHK", "EUT", "EUKT", "0",
]

/**
 * Parse and validate the plugin's environment variables.
 * Returns `null` when the integration is disabled or misconfigured.
 */
export function getSzamlazzConfig(env = process.env): SzamlazzConfig | null {
  const enabled = (value?: string) => !/^(false|0|no|off)$/i.test(value?.trim() ?? "")
  const vatKey = env.SZAMLAZZ_VAT_KEY?.trim() || "K.AFA"
  if (!ZERO_VAT_KEYS.includes(vatKey)) {
    console.error(
      `[Számlázz.hu] Unsupported SZAMLAZZ_VAT_KEY ${JSON.stringify(vatKey)}. ` +
      `Invoice lines use zero VAT. Allowed codes: ${ZERO_VAT_KEYS.join(", ")}.`,
    )
    return null
  }
  const agentKey = env.SZAMLAZZ_AGENT_KEY?.trim()
  if (!agentKey || !enabled(env.SZAMLAZZ_ENABLED)) return null
  const kind = env.SZAMLAZZ_DOCUMENT?.trim().toLowerCase() || "invoice"
  if (kind !== "invoice" && kind !== "proforma") return null

  return {
    agentKey,
    autoIssue: enabled(env.SZAMLAZZ_AUTO_ISSUE),
    kafaSingleLineApproved: env.SZAMLAZZ_KAFA_SINGLE_LINE_APPROVED === "true",
    kind: kind as SzamlazzKind,
    note: env.SZAMLAZZ_NOTE?.trim() || "",
    sendEmail: enabled(env.SZAMLAZZ_SEND_EMAIL),
    vatKey,
  }
}

/**
 * Returns a human-readable reason why an invoice cannot be issued for the
 * given currency / config combination, or `undefined` when issuance is allowed.
 */
export function szamlazzIssuanceBlock(
  currency: string,
  config: SzamlazzConfig,
): string | undefined {
  if (currency.toLowerCase() !== "huf") {
    return "Számlázz.hu documents can only be issued in HUF (Hungarian Forint)."
  }
  if (
    config.kind === "invoice" &&
    config.vatKey === "K.AFA" &&
    !config.kafaSingleLineApproved
  ) {
    return (
      "Issuing a final K.AFA (margin-scheme) invoice requires accountant approval " +
      "for the single-line presentation. Set SZAMLAZZ_KAFA_SINGLE_LINE_APPROVED=true after approval."
    )
  }
}

// ── XML helpers ──────────────────────────────────────────────────────────────

const entities: Record<string, string> = {
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;",
}

const tag = (name: string, value: string | number | boolean) =>
  `<${name}>${String(value).replace(/[&<>"']/g, (c) => entities[c])}</${name}>`

const xml = (root: string, contents: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><${root} xmlns="http://www.szamlazz.hu/${root}">${contents}</${root}>`

const responseVersion = tag("valaszVerzio", 2)
const externalIdSetting = (externalId?: string) =>
  externalId ? tag("szamlaKulsoAzon", externalId) : ""

function settings(agentKey: string, download: boolean, requestOptions: string) {
  return (
    `<beallitasok>` +
    tag("szamlaagentkulcs", agentKey) +
    tag("eszamla", true) +
    tag("szamlaLetoltes", download) +
    requestOptions +
    `</beallitasok>`
  )
}

export const szamlazzExternalId = (orderId: string, kind: SzamlazzKind) =>
  kind === "invoice" ? orderId : `${orderId}:proforma`

const str = (value: unknown) =>
  typeof value === "string" ? value.trim() : ""

const hungarianDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Budapest",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
})

type InvoiceLine = { name: string; quantity: number; gross: number }

function invoiceLines(order: SzamlazzOrder): InvoiceLine[] {
  const payable = Number(order.total)
  const total = Math.round(payable)
  if (order.total == null || payable < 0 || !Number.isSafeInteger(total)) {
    throw new Error("A valid order total is required to build an invoice.")
  }

  const lines: InvoiceLine[] = (order.items ?? []).map((item) => ({
    name: item.title,
    quantity: Number(item.quantity),
    gross: Number(item.original_total ?? Number(item.unit_price) * Number(item.quantity)),
  }))

  if (order.shipping_methods?.length) {
    for (const shipping of order.shipping_methods) {
      lines.push({
        name: shipping.name,
        quantity: 1,
        gross: Number(shipping.original_total ?? shipping.amount),
      })
    }
  } else if (Number(order.shipping_total) > 0) {
    lines.push({ name: "Szállítás", quantity: 1, gross: Number(order.shipping_total) })
  }

  const gross = lines.reduce((sum, line) => sum + line.gross, 0)
  const recordedDiscount = Number(order.discount_total ?? 0)
  const remainder = payable - (gross - recordedDiscount)
  const discount = recordedDiscount - Math.min(remainder, 0)
  if (Math.round(remainder) > 0) lines.push({ name: "Egyéb díj", quantity: 1, gross: remainder })
  if (Math.round(discount) > 0) lines.push({ name: "Kedvezmény", quantity: 1, gross: -discount })

  const rounded = lines.map((line) => ({
    ...line,
    gross: Math.sign(line.gross) * Math.round(Math.abs(line.gross)),
  }))
  const adjustment = total - rounded.reduce((sum, line) => sum + line.gross, 0)
  if (
    !Number.isFinite(discount) ||
    !Number.isSafeInteger(adjustment) ||
    !rounded.length ||
    rounded.some(
      ({ quantity, gross }) =>
        !Number.isFinite(quantity) || quantity <= 0 || !Number.isSafeInteger(gross),
    )
  ) {
    throw new Error("Invoice line totals do not match the order total.")
  }
  if (adjustment) rounded.push({ name: "Kerekítés", quantity: 1, gross: adjustment })
  return rounded
}

// ── Payment method mapping ───────────────────────────────────────────────────

/**
 * Map a Medusa payment-provider ID to a Számlázz.hu payment-method label.
 * Override `paymentMethodMap` in plugin options to customise.
 */
export const DEFAULT_PAYMENT_METHOD_MAP: Record<string, string> = {
  pp_barion_barion: "Bankkártya (Barion)",
  pp_stripe_stripe: "Bankkártya",
  pp_system_default: "Utánvét",
}

export function resolvePaymentMethod(
  providerId: string | undefined,
  orderMetadata: Record<string, unknown> | null | undefined,
  map: Record<string, string> = DEFAULT_PAYMENT_METHOD_MAP,
): string {
  if (providerId) {
    if (map[providerId]) return map[providerId]
    // Stripe provider IDs follow the pattern pp_stripe_*
    if (providerId.startsWith("pp_stripe_")) return "Bankkártya"
  }
  const fromMeta = str(orderMetadata?.payment_method)
  return fromMeta || (providerId ? "Átutalás" : "Átutalás")
}

// ── XML builders ─────────────────────────────────────────────────────────────

/**
 * Build the `xmlszamla` XML for a new invoice or pro-forma.
 * Does NOT call the API — use `submitSzamlazzRequest` for that.
 */
export function buildSzamlazzInvoiceXml(
  order: SzamlazzOrder,
  config: SzamlazzConfig,
  {
    providerId,
    paymentMethodMap,
    date = new Date(),
    download = false,
  }: {
    providerId?: string
    paymentMethodMap?: Record<string, string>
    date?: Date
    download?: boolean
  } = {},
) {
  const block = szamlazzIssuanceBlock(order.currency_code, config)
  if (block) throw new Error(block)

  const address = order.billing_address
  const name =
    str(address?.company) ||
    [address?.first_name, address?.last_name].map(str).filter(Boolean).join(" ")
  const street = [address?.address_1, address?.address_2]
    .map(str)
    .filter(Boolean)
    .join(", ")
  const city = str(address?.city)
  const zip = str(address?.postal_code)
  if (!address || !name || !street || !city || !zip) {
    throw new Error("The order's billing address is incomplete.")
  }

  const taxNumber = [address.metadata, order.metadata, order.customer?.metadata]
    .map((meta) => {
      for (const key of VAT_ID_METADATA_KEYS) {
        const val = str((meta as Record<string, unknown> | null | undefined)?.[key])
        if (val) return val
      }
      return undefined
    })
    .find(Boolean)
  const euVatId = taxNumber?.replace(/[\s-]/g, "").toUpperCase()
  const taxTag =
    euVatId && /^[A-Z]{2}(?=.*\d)[A-Z\d]+$/.test(euVatId)
      ? tag("adoszamEU", euVatId)
      : taxNumber
        ? tag("adoszam", taxNumber)
        : ""

  const country = str(address.country_code).toUpperCase()
  const paymentMethod = resolvePaymentMethod(providerId, order.metadata, paymentMethodMap)
  const issueDate = hungarianDate.format(date)
  const email = str(order.email)

  const header =
    `<fejlec>` +
    [
      tag("keltDatum", issueDate),
      tag("teljesitesDatum", issueDate),
      tag("fizetesiHataridoDatum", issueDate),
      tag("fizmod", paymentMethod),
      tag("penznem", "HUF"),
      tag("szamlaNyelve", "hu"),
      config.note ? tag("megjegyzes", config.note) : "",
      order.display_id == null ? "" : tag("rendelesSzam", order.display_id),
      config.kind === "proforma" ? tag("dijbekero", true) : "",
      tag("fizetve", true),
    ].join("") +
    `</fejlec>`

  const buyer =
    `<vevo>` +
    [
      tag("nev", name),
      country ? tag("orszag", country) : "",
      tag("irsz", zip),
      tag("telepules", city),
      tag("cim", street),
      tag("email", email),
      tag("sendEmail", config.sendEmail && Boolean(email)),
      taxTag,
      address.phone ? tag("telefonszam", address.phone) : "",
    ].join("") +
    `</vevo>`

  const lineXml = invoiceLines(order)
    .map(
      ({ name, quantity, gross }) =>
        `<tetel>` +
        [
          tag("megnevezes", name),
          tag("mennyiseg", quantity),
          tag("mennyisegiEgyseg", "db"),
          tag("nettoEgysegar", gross / quantity),
          tag("afakulcs", config.vatKey),
          tag("nettoErtek", gross),
          tag("afaErtek", 0),
          tag("bruttoErtek", gross),
        ].join("") +
        `</tetel>`,
    )
    .join("")

  const externalId = order.id ? szamlazzExternalId(order.id, config.kind) : undefined
  const opts = settings(config.agentKey, download, responseVersion + externalIdSetting(externalId))
  return xml("xmlszamla", `${opts}${header}<elado/>${buyer}<tetelek>${lineXml}</tetelek>`)
}

/**
 * Build the `xmlszamlast` XML for a storno (cancellation) of an existing invoice.
 */
export function buildSzamlazzStornoXml(
  invoiceNumber: string,
  config: SzamlazzConfig,
  originalExternalId?: string,
) {
  const opts = settings(config.agentKey, false, externalIdSetting(originalExternalId))
  return xml("xmlszamlast", `${opts}<fejlec>${tag("szamlaszam", invoiceNumber)}</fejlec>`)
}

// ── Response parsing helpers ─────────────────────────────────────────────────

const xmlContent = (body: string, name: string) =>
  body.match(new RegExp(`<${name}>\\s*([\\s\\S]*?)\\s*</${name}>`))?.[1]

const xmlValue = (body: string, name: string) =>
  xmlContent(body, name)?.replace(
    /&(amp|lt|gt|quot|apos);/g,
    (entity) =>
      Object.keys(entities).find((char) => entities[char] === entity) ?? entity,
  )

function decodeHeader(value: string | null) {
  if (!value) return undefined
  try {
    return decodeURIComponent(value.replace(/\+/g, " "))
  } catch {
    return value
  }
}

export class SzamlazzRejection extends Error {
  constructor(
    message: string,
    public code?: string,
    /** true = definitive error (do not retry), false = transient */
    public definitive = true,
  ) {
    super(message)
    this.name = "SzamlazzRejection"
  }
}

/** Returns true when the error code means "order number already exists". */
export const isDuplicateSzamlazzOrderNumber = (code?: string) =>
  code === "71" || code === "152"

type SubmitAction =
  | "action-xmlagentxmlfile"
  | "action-szamla_agent_st"
  | "action-szamla_agent_pdf"

async function requestSzamlazz(
  action: SubmitAction | "action-szamla_agent_xml",
  requestXml: string,
) {
  const body = new FormData()
  body.set(action, new Blob([requestXml], { type: "application/xml" }), "request.xml")
  const response = await fetch("https://www.szamlazz.hu/szamla/", {
    method: "POST",
    body,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  })
  const headerError = decodeHeader(response.headers.get("szlahu_error"))
  const headerCode = response.headers.get("szlahu_error_code")?.trim() || undefined
  const parseError = (code: string | undefined, message: string | undefined) =>
    `${code ? `Számlázz.hu (${code})` : "Számlázz.hu"}: ${message || "The request was rejected."}`

  if (headerError || headerCode) {
    const message = parseError(headerCode, headerError)
    throw new SzamlazzRejection(message, headerCode, response.status < 500)
  }

  const contents = await response.text()
  const succeeded = xmlValue(contents, "sikeres")
  if (succeeded === "false" || succeeded === "0") {
    const code = xmlValue(contents, "hibakod")
    throw new SzamlazzRejection(
      parseError(code, xmlValue(contents, "hibauzenet")),
      code,
      response.status < 500,
    )
  }
  if (!response.ok) throw new Error(`Számlázz.hu HTTP ${response.status}`)
  return { headers: response.headers, contents }
}

/** Submit an invoice / storno issuance request. Returns the document number and optional PDF bytes. */
export async function submitSzamlazzRequest(action: SubmitAction, requestXml: string) {
  const { headers, contents } = await requestSzamlazz(action, requestXml)
  const number =
    decodeHeader(headers.get("szlahu_szamlaszam")) || xmlValue(contents, "szamlaszam")
  const pdf = xmlValue(contents, "pdf")
  return { number, pdf: pdf ? Buffer.from(pdf, "base64") : undefined }
}

/** Fetch document metadata from Számlázz.hu by invoice number or external ID. */
export async function querySzamlazzDocument(
  reference: { number: string } | { externalId: string },
  config: SzamlazzConfig,
) {
  const lookup =
    "number" in reference
      ? tag("szamlaszam", reference.number)
      : tag("szamlaKulsoAzon", reference.externalId)
  const request = xml(
    "xmlszamlaxml",
    `${tag("szamlaagentkulcs", config.agentKey)}${lookup}`,
  )
  const { contents } = await requestSzamlazz("action-szamla_agent_xml", request)
  const body = contents.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, "")
  const document = body.match(
    /^\s*(?:<\?xml\s[^?]*\?>\s*)?<szamla(?:\s[^>]*)?>([\s\S]*)<\/szamla>\s*$/,
  )?.[1]
  const header = document && xmlContent(document, "alap")
  if (!header) throw new Error("Számlázz.hu did not return a verifiable document.")

  return {
    number: xmlValue(header, "szamlaszam"),
    type: xmlValue(header, "tipus"),
    orderNumber: xmlValue(header, "rendelesszam") || xmlValue(header, "rendelesSzam"),
    originalNumber: xmlValue(header, "hivszamlaszam"),
    externalId: xmlValue(header, "szamlaKulsoAzon"),
  }
}

/** Download a document PDF from Számlázz.hu by invoice number. */
export async function downloadSzamlazzPdf(invoiceNumber: string, config: SzamlazzConfig) {
  const request = xml(
    "xmlszamlapdf",
    `${tag("szamlaagentkulcs", config.agentKey)}${tag("szamlaszam", invoiceNumber)}${responseVersion}`,
  )
  const { pdf } = await submitSzamlazzRequest("action-szamla_agent_pdf", request)
  if (pdf?.subarray(0, 5).toString("ascii") !== "%PDF-")
    throw new Error("Számlázz.hu did not return a PDF.")
  return pdf
}
