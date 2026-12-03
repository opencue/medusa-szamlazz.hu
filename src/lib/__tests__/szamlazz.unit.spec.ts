/**
 * Unit tests for medusa-szamlazz.
 *
 * All HTTP calls are mocked — no real Számlázz.hu requests are made.
 * Creating a real document on Számlázz.hu generates a NAV-reported invoice;
 * never call the live API in tests.
 */
import { ContainerRegistrationKeys, createMedusaContainer, Modules } from "@medusajs/framework/utils"

import { POST as postInvoice } from "../../api/admin/szamlazz/orders/[order_id]/invoice/route.js"
import { POST as postReconciliation } from "../../api/admin/szamlazz/orders/[order_id]/reconcile/route.js"
import { GET as getStatus } from "../../api/admin/szamlazz/orders/[order_id]/status/route.js"
import { SZAMLAZZ_DOCUMENT_MODULE } from "../../modules/szamlazz-document/index.js"
import type { SzamlazzDocumentState } from "../../modules/szamlazz-document/service.js"
import autoIssue from "../../subscribers/payment-captured.js"
import {
  buildSzamlazzInvoiceXml,
  buildSzamlazzStornoXml,
  downloadSzamlazzPdf,
  getSzamlazzConfig,
  submitSzamlazzRequest,
  SzamlazzRejection,
  ZERO_VAT_KEYS,
  type SzamlazzOrder,
} from "../szamlazz.js"
import {
  getOrderSzamlazzInvoice,
  issueSzamlazzInvoice,
  reverseSzamlazzInvoice,
} from "../szamlazz-order.js"

// ── Test fixtures ─────────────────────────────────────────────────────────────

const approvedEnv = {
  SZAMLAZZ_AGENT_KEY: "test-agent-key",
  SZAMLAZZ_KAFA_SINGLE_LINE_APPROVED: "true",
}
const config = getSzamlazzConfig({ ...approvedEnv, SZAMLAZZ_AGENT_KEY: 'key<&"' })!

const order: SzamlazzOrder = {
  id: "order_1",
  display_id: 42,
  currency_code: "huf",
  total: 2350,
  discount_total: 200,
  email: "buyer@example.com",
  metadata: { payment_method: "Készpénz" },
  billing_address: {
    company: `Minta & Társa <"Kft.">'`,
    first_name: "Egyéni",
    postal_code: "1011",
    city: "Budapest",
    address_1: "Fő utca 1.",
    address_2: "2/A & 3/B",
    country_code: "hu",
    phone: "+36201234567",
  } as never,
  customer: { metadata: { vat_id: "12345678-1-42" } },
  items: [{ title: "Coin <2000>", unit_price: 1000, quantity: 2 } as never],
  shipping_methods: [{ name: "Courier", amount: 500 } as never],
  shipping_total: 500,
}

const pdf = Buffer.from("%PDF-1.4\n%%EOF")

beforeEach(() =>
  jest.spyOn(global, "fetch").mockRejectedValue(new Error("Unexpected HTTP call")),
)
afterEach(() => jest.restoreAllMocks())

// ── XML structure ─────────────────────────────────────────────────────────────

const children = (xml: string, parent: string) => {
  const contents =
    xml.match(new RegExp(`<${parent}(?: [^>]*)?>([\\s\\S]*?)</${parent}>`))?.[1] ?? ""
  return Array.from(contents.matchAll(/<([a-zA-Z]+)(?:\/>|>[^<]*<\/\1>)/g), (m) => m[1])
}

describe("getSzamlazzConfig", () => {
  it.each(ZERO_VAT_KEYS)("accepts zero-VAT code %s", (vatKey) => {
    expect(
      getSzamlazzConfig({ SZAMLAZZ_AGENT_KEY: "k", SZAMLAZZ_VAT_KEY: ` ${vatKey} ` })
        ?.vatKey,
    ).toBe(vatKey)
  })

  it.each(["27", "unknown"])("rejects unsupported VAT code %s", (vatKey) => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(
      getSzamlazzConfig({ SZAMLAZZ_AGENT_KEY: "k", SZAMLAZZ_VAT_KEY: vatKey }),
    ).toBeNull()
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/zero VAT/))
  })

  it("returns null when SZAMLAZZ_ENABLED=false", () => {
    expect(
      getSzamlazzConfig({ SZAMLAZZ_AGENT_KEY: "k", SZAMLAZZ_ENABLED: "false" }),
    ).toBeNull()
  })
})

describe("buildSzamlazzInvoiceXml", () => {
  it("produces the correct XSD element sequence", () => {
    const xml = buildSzamlazzInvoiceXml(order, config, {
      date: new Date("2026-06-20T22:30:00Z"), // 2026-06-21 Budapest (UTC+2)
      providerId: "pp_barion_barion",
    })

    expect(xml).toContain('<xmlszamla xmlns="http://www.szamlazz.hu/xmlszamla">')
    expect(xml).toMatch(
      /<\/beallitasok><fejlec>.*<\/fejlec><elado\/><vevo>.*<\/vevo><tetelek>/,
    )
    expect(children(xml, "beallitasok")).toEqual([
      "szamlaagentkulcs",
      "eszamla",
      "szamlaLetoltes",
      "valaszVerzio",
      "szamlaKulsoAzon",
    ])
    expect(children(xml, "fejlec")).toEqual([
      "keltDatum",
      "teljesitesDatum",
      "fizetesiHataridoDatum",
      "fizmod",
      "penznem",
      "szamlaNyelve",
      "rendelesSzam",
      "fizetve",
    ])
    expect(children(xml, "vevo")).toEqual([
      "nev",
      "orszag",
      "irsz",
      "telepules",
      "cim",
      "email",
      "sendEmail",
      "adoszam",
      "telefonszam",
    ])
  })

  it("writes Budapest date, XML-escaped billing fields, and correct external ID", () => {
    const xml = buildSzamlazzInvoiceXml(order, config, {
      date: new Date("2026-06-20T22:30:00Z"),
    })
    expect(xml.match(/2026-06-21/g)).toHaveLength(3)
    expect(xml).toContain("<szamlaagentkulcs>key&lt;&amp;&quot;</szamlaagentkulcs>")
    expect(xml).toContain(
      "<nev>Minta &amp; Társa &lt;&quot;Kft.&quot;&gt;&apos;</nev>",
    )
    expect(xml).toContain("<cim>Fő utca 1., 2/A &amp; 3/B</cim>")
    expect(xml).toContain("<megnevezes>Coin &lt;2000&gt;</megnevezes>")
    expect(xml).toContain("<adoszam>12345678-1-42</adoszam>")
    expect(xml).toContain("<szamlaKulsoAzon>order_1</szamlaKulsoAzon>")
    expect(xml).toContain("<rendelesSzam>42</rendelesSzam><fizetve>true</fizetve>")
  })

  it("matches the order total — products + shipping + fee − discount", () => {
    const xml = buildSzamlazzInvoiceXml(order, config)
    const vals = (tag: string) =>
      Array.from(
        xml.matchAll(new RegExp(`<${tag}>(-?\\d+)</${tag}>`, "g")),
        (m) => Number(m[1]),
      )

    expect(vals("bruttoErtek")).toEqual([2000, 500, 50, -200])
    expect(vals("bruttoErtek").reduce((a, b) => a + b, 0)).toBe(order.total)
    expect(vals("nettoErtek")).toEqual(vals("bruttoErtek"))
    expect(vals("afaErtek")).toEqual([0, 0, 0, 0])
    expect(xml.match(/<afakulcs>K\.AFA<\/afakulcs>/g)).toHaveLength(4)
  })

  it("sets the pro-forma flag and applies the custom VAT key and note", () => {
    const custom = getSzamlazzConfig({
      SZAMLAZZ_AGENT_KEY: "k",
      SZAMLAZZ_DOCUMENT: "proforma",
      SZAMLAZZ_SEND_EMAIL: "false",
      SZAMLAZZ_VAT_KEY: "AAM",
      SZAMLAZZ_NOTE: "Test <note>",
    })!
    const xml = buildSzamlazzInvoiceXml({ ...order, metadata: null }, custom)
    expect(xml).toContain("<szamlaKulsoAzon>order_1:proforma</szamlaKulsoAzon>")
    expect(xml).toContain(
      "</rendelesSzam><dijbekero>true</dijbekero><fizetve>true</fizetve>",
    )
    expect(xml).toContain("<afakulcs>AAM</afakulcs>")
    expect(xml).toContain("<megjegyzes>Test &lt;note&gt;</megjegyzes>")
    expect(xml).toContain("<sendEmail>false</sendEmail>")
  })

  it("uses the EU VAT field for a country-prefixed VAT ID", () => {
    const xml = buildSzamlazzInvoiceXml(
      { ...order, customer: { metadata: { vat_id: "sk 2020317068" } } },
      config,
    )
    expect(xml).toContain("<adoszamEU>SK2020317068</adoszamEU>")
  })

  it.each([
    ["pp_barion_barion", order.metadata, "Bankkártya (Barion)"],
    ["pp_stripe_stripe", order.metadata, "Bankkártya"],
    ["pp_system_default", order.metadata, "Utánvét"],
    ["pp_system_default", null, "Utánvét"],
    ["unknown_provider", order.metadata, "Készpénz"],
    ["unknown_provider", null, "Átutalás"],
  ] as const)(
    "maps payment provider %s to payment method",
    (providerId, metadata, method) => {
      const xml = buildSzamlazzInvoiceXml({ ...order, metadata }, config, { providerId })
      expect(xml).toContain(`<fizmod>${method}</fizmod>`)
    },
  )

  it("rounds HUF lines and reconciles the sum to the rounded payable total", () => {
    const xml = buildSzamlazzInvoiceXml(
      {
        ...order,
        total: 200.8,
        discount_total: 0,
        shipping_total: 0,
        shipping_methods: [],
        items: [
          { ...order.items![0], original_total: 100.4, quantity: 3 } as never,
          { ...order.items![0], original_total: 100.4, quantity: 1 } as never,
        ],
      },
      config,
    )
    const gross = [...xml.matchAll(/<bruttoErtek>([^<]+)<\/bruttoErtek>/g)].map((m) =>
      Number(m[1]),
    )
    expect(gross).toEqual([100, 100, 1])
    expect(xml).toContain("<megnevezes>Kerekítés</megnevezes>")
  })

  it("uses a negative rounding line when lines round up", () => {
    const xml = buildSzamlazzInvoiceXml(
      {
        ...order,
        total: 201.2,
        discount_total: 0,
        shipping_total: 0,
        shipping_methods: [],
        items: [
          { ...order.items![0], original_total: 100.6 } as never,
          { ...order.items![0], original_total: 100.6 } as never,
        ],
      },
      config,
    )
    const gross = [...xml.matchAll(/<bruttoErtek>([^<]+)<\/bruttoErtek>/g)].map((m) =>
      Number(m[1]),
    )
    expect(gross).toEqual([101, 101, -1])
  })

  it("throws when K.AFA invoice is requested without accountant approval", () => {
    const cfg = getSzamlazzConfig({ SZAMLAZZ_AGENT_KEY: "k" })!
    expect(() => buildSzamlazzInvoiceXml(order, cfg)).toThrow(/SZAMLAZZ_KAFA_SINGLE_LINE_APPROVED/)
  })

  it("throws when billing address is incomplete", () => {
    expect(() =>
      buildSzamlazzInvoiceXml({ ...order, billing_address: null as never }, config),
    ).toThrow(/billing address/)
  })
})

// ── Transport layer ───────────────────────────────────────────────────────────

describe("submitSzamlazzRequest", () => {
  it("uploads XML as multipart and reads the invoice number from the header", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(
      new Response(
        `<xmlszamlavalasz><sikeres>true</sikeres><szamlaszam>fallback</szamlaszam><pdf>${pdf.toString("base64")}</pdf></xmlszamlavalasz>`,
        { headers: { szlahu_szamlaszam: "GT%2F1" } },
      ),
    )
    const xml = buildSzamlazzInvoiceXml(order, config)
    const result = await submitSzamlazzRequest("action-xmlagentxmlfile", xml)
    expect(result).toEqual({ number: "GT/1", pdf })
    const [[url, request]] = fetchMock.mock.calls
    expect(url).toBe("https://www.szamlazz.hu/szamla/")
    expect(request?.method).toBe("POST")
    const file = (request?.body as FormData).get("action-xmlagentxmlfile") as File
    expect(file.name).toBe("request.xml")
    expect(await file.text()).toBe(xml)
  })

  it("throws SzamlazzRejection on a vendor error header", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(
      new Response("", {
        headers: { szlahu_error: "Hib%C3%A1s+kulcs", szlahu_error_code: "57" },
      }),
    )
    await expect(
      submitSzamlazzRequest("action-xmlagentxmlfile", "<test/>"),
    ).rejects.toMatchObject({ message: "Számlázz.hu (57): Hibás kulcs", code: "57" })
  })

  it("throws SzamlazzRejection on an XML error body", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(
      new Response(
        "<xmlszamlavalasz><sikeres>false</sikeres><hibakod>3</hibakod><hibauzenet>Hiányzó mező</hibauzenet></xmlszamlavalasz>",
      ),
    )
    await expect(
      submitSzamlazzRequest("action-xmlagentxmlfile", "<test/>"),
    ).rejects.toMatchObject({ code: "3" })
  })

  it("marks a 5xx response as non-definitive (retryable)", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(
      new Response("", { status: 503, headers: { szlahu_error_code: "99" } }),
    )
    await expect(
      submitSzamlazzRequest("action-xmlagentxmlfile", "<test/>"),
    ).rejects.toMatchObject({ definitive: false })
  })
})

describe("downloadSzamlazzPdf", () => {
  it("fetches the PDF and returns the bytes", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(
      new Response(
        `<xmlszamlavalasz><sikeres>true</sikeres><pdf>${pdf.toString("base64")}</pdf></xmlszamlavalasz>`,
      ),
    )
    const result = await downloadSzamlazzPdf("GT-1", config)
    expect(result.subarray(0, 5).toString("ascii")).toBe("%PDF-")
  })

  it("throws when the response is not a valid PDF", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(
      new Response(
        `<xmlszamlavalasz><sikeres>true</sikeres><pdf>${Buffer.from("not-pdf").toString("base64")}</pdf></xmlszamlavalasz>`,
      ),
    )
    await expect(downloadSzamlazzPdf("GT-1", config)).rejects.toThrow(/PDF/)
  })
})

// ── Order integration (mocked container) ─────────────────────────────────────

type SavedRow = { document: unknown; error: unknown; kind: string }

function orderContainer(opts: {
  metadata?: Record<string, unknown>
  status?: string
  currency?: string
} = {}) {
  const rows = new Map<string, SavedRow>()
  let metadata = { ...opts.metadata }
  const saveState = jest.fn(async (state: SzamlazzDocumentState) => {
    rows.set(state.kind, { document: state.document, error: state.error, kind: state.kind })
  })
  const graph = jest.fn().mockImplementation(({ entity }: { entity: string }) => {
    if (entity === "payment")
      return Promise.resolve({ data: [{ payment_collection_id: "pc_1", provider_id: "pp_barion_barion" }] })
    if (entity === "order_payment_collection")
      return Promise.resolve({ data: [{ order_id: "order_1" }] })
    return Promise.resolve({
      data: [
        {
          id: "order_1",
          status: opts.status ?? "pending",
          display_id: 42,
          currency_code: opts.currency ?? "huf",
          email: "buyer@example.com",
          total: 2350,
          discount_total: 0,
          shipping_total: 0,
          shipping_methods: [],
          items: [{ title: "Item", unit_price: 2350, quantity: 1 }],
          billing_address: {
            first_name: "Test", last_name: "Buyer",
            postal_code: "1011", city: "Budapest",
            address_1: "Fő utca 1.", country_code: "hu",
          },
          metadata,
          payment_collections: [
            {
              captured_amount: 2350,
              payments: [{ provider_id: "pp_barion_barion", captured_at: new Date(), canceled_at: null }],
            },
          ],
          cart: { id: "cart_1", completed_at: new Date(), metadata: {} },
        },
      ],
    })
  })
  const container = createMedusaContainer()
  container.register(ContainerRegistrationKeys.QUERY, { resolve: () => ({ graph }) })
  container.register(Modules.LOCKING, {
    resolve: () => ({ execute: (_key: string, fn: () => unknown) => fn() }),
  })
  container.register(SZAMLAZZ_DOCUMENT_MODULE, {
    resolve: () => ({
      listSzamlazzDocuments: () =>
        Promise.resolve([...rows.values()].map((r) => ({ ...r, error: r.error ?? null }))),
      saveState,
    }),
  })
  return {
    container,
    saveState,
    rows,
    get metadata() { return metadata },
    replaceMetadata(m: Record<string, unknown>) { metadata = m },
  }
}

function mockRequest(container: ReturnType<typeof orderContainer>["container"], body?: unknown) {
  return { scope: container, params: { order_id: "order_1" }, body, query: {} } as never
}
function mockResponse() {
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    setHeader: jest.fn().mockReturnThis(),
    attachment: jest.fn().mockReturnThis(),
    pipe: jest.fn().mockReturnThis(),
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return res as any
}

function issued(number: string) {
  return new Response(
    `<xmlszamlavalasz><sikeres>true</sikeres><szamlaszam>${number}</szamlaszam></xmlszamlavalasz>`,
  )
}

const document = { number: "GT-1", kind: "invoice", order_id: "order_1", external_id: "order_1" }
const blocked = { order_id: "order_1", retry_blocked: true, message: "Check Számlázz.hu." }

describe("issueSzamlazzInvoice", () => {
  it("skips when a document is already recorded", async () => {
    const fetch = jest.spyOn(global, "fetch")
    const state = orderContainer({
      metadata: { szamlazz_invoice: document },
    })
    await expect(
      issueSzamlazzInvoice(state.container, "order_1", config),
    ).resolves.toEqual({ document, created: false })
    expect(fetch).not.toHaveBeenCalled()
  })

  it("writes a retry guard before calling the Agent and survives a lost response", async () => {
    const state = orderContainer()
    const fetch = jest.spyOn(global, "fetch").mockImplementationOnce(async () => {
      expect(state.rows.get("invoice")?.error).toMatchObject({ retry_blocked: true })
      state.replaceMetadata({ unrelated: true })
      throw new Error("Connection lost")
    })
    await expect(
      issueSzamlazzInvoice(state.container, "order_1", config),
    ).rejects.toMatchObject({ status: 502, message: expect.stringContaining("Connection lost") })
    // second call must be blocked
    await expect(
      issueSzamlazzInvoice(state.container, "order_1", config),
    ).rejects.toMatchObject({ status: 409 })
    expect(state.metadata).toEqual({ unrelated: true })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("issues invoice and storno idempotently, never touches order metadata", async () => {
    jest.spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response("<sikeres>false</sikeres><hibakod>57</hibakod><hibauzenet>Bad key</hibauzenet>"))
      .mockResolvedValueOnce(issued("GT-1"))
      .mockResolvedValueOnce(issued("ST-1"))
    const state = orderContainer()

    await expect(
      issueSzamlazzInvoice(state.container, "order_1", config),
    ).rejects.toMatchObject({ status: 502 })
    expect(state.rows.get("invoice")?.error).toMatchObject({ vendor_code: "57", retry_blocked: false })

    await expect(
      issueSzamlazzInvoice(state.container, "order_1", config),
    ).resolves.toMatchObject({ created: true })
    state.replaceMetadata({ unrelated: true })
    await expect(
      issueSzamlazzInvoice(state.container, "order_1", config),
    ).resolves.toMatchObject({ created: false })
    await expect(
      reverseSzamlazzInvoice(state.container, "order_1", config),
    ).resolves.toMatchObject({ created: true })
    await expect(
      reverseSzamlazzInvoice(state.container, "order_1", config),
    ).resolves.toMatchObject({ created: false })

    expect(state.metadata).toEqual({ unrelated: true })
    expect(state.saveState).toHaveBeenCalledTimes(6)
  })

  it("skips automatic issuance for a non-HUF order", async () => {
    const fetch = jest.spyOn(global, "fetch")
    const state = orderContainer({ currency: "eur" })
    const result = await issueSzamlazzInvoice(state.container, "order_1", config, {
      automatic: true,
    })
    expect(result).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
  })

  it("rejects issuing for a non-paid order when called manually", async () => {
    const state = orderContainer({ status: "canceled" })
    await expect(
      issueSzamlazzInvoice(state.container, "order_1", config),
    ).rejects.toMatchObject({ status: 409 })
  })

  it("does not read another order's invoice from copied metadata", async () => {
    const fetch = jest.spyOn(global, "fetch")
    const graph = jest.fn().mockResolvedValue({
      data: [{ metadata: { szamlazz_invoice: document }, id: "order_2" }],
    })
    const container = createMedusaContainer()
    container.register(ContainerRegistrationKeys.QUERY, { resolve: () => ({ graph }) })
    container.register(Modules.LOCKING, {
      resolve: () => ({ execute: (_: string, fn: () => unknown) => fn() }),
    })
    container.register(SZAMLAZZ_DOCUMENT_MODULE, {
      resolve: () => ({ listSzamlazzDocuments: () => Promise.resolve([]), saveState: jest.fn() }),
    })
    await expect(
      getOrderSzamlazzInvoice(container, "order_2"),
    ).rejects.toMatchObject({ status: 404 })
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe("auto-issue subscriber", () => {
  it("resolves a captured payment to its order and skips when already invoiced", async () => {
    jest.replaceProperty(process, "env", { SZAMLAZZ_AGENT_KEY: "k", SZAMLAZZ_AUTO_ISSUE: "true" })
    const fetch = jest.spyOn(global, "fetch")
    const state = orderContainer({ metadata: { szamlazz_invoice: document } })
    await autoIssue({
      container: state.container,
      event: { name: "payment.captured", data: { id: "pay_1" } },
      pluginOptions: {},
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it("does nothing when SZAMLAZZ_AUTO_ISSUE is not set", async () => {
    jest.replaceProperty(process, "env", { SZAMLAZZ_AGENT_KEY: "k" })
    const fetch = jest.spyOn(global, "fetch")
    const state = orderContainer()
    await autoIssue({
      container: state.container,
      event: { name: "payment.captured", data: { id: "pay_1" } },
      pluginOptions: {},
    })
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe("admin API routes", () => {
  it("POST /invoice returns 503 when disabled", async () => {
    jest.replaceProperty(process, "env", {})
    const state = orderContainer()
    const res = mockResponse()
    await postInvoice(mockRequest(state.container), res)
    expect(res.status).toHaveBeenCalledWith(503)
  })

  it("POST /invoice issues a document and returns 201", async () => {
    jest.replaceProperty(process, "env", approvedEnv)
    jest.spyOn(global, "fetch").mockResolvedValue(issued("GT-1"))
    const state = orderContainer()
    const res = mockResponse()
    await postInvoice(mockRequest(state.container, {}), res)
    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ document: expect.objectContaining({ number: "GT-1" }) }),
    )
  })

  it("GET /status returns kind, blocks and document state", async () => {
    jest.replaceProperty(process, "env", approvedEnv)
    const state = orderContainer({ metadata: { szamlazz_invoice: document } })
    const res = mockResponse()
    await getStatus(mockRequest(state.container), res)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "invoice",
        documents: { invoice: expect.objectContaining({ number: "GT-1" }) },
      }),
    )
  })

  it("POST /reconcile clears a blocked retry guard", async () => {
    jest.replaceProperty(process, "env", approvedEnv)
    const state = orderContainer({
      metadata: { szamlazz_invoice_error: blocked },
    })
    const res = mockResponse()
    await postReconciliation(
      mockRequest(state.container, { action: "clear", confirm: true }),
      res,
    )
    expect(res.json).toHaveBeenCalledWith({ document: null })
  })
})
