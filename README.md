# medusa-szamlazz

Számlázz.hu invoicing plugin for [Medusa v2](https://medusajs.com/).

Issues invoices, pro-formas and storno documents via the **Számla Agent XML API**
when an order is paid. All documents are HUF-only. Supports the K.AFA Hungarian
margin scheme and other zero-VAT codes.

> **Warning — real fiscal documents**  
> Every call to the live Számlázz.hu API creates a document that is reported to
> the Hungarian NAV (tax authority). **Never call the live API in tests or staging.**
> Use the mock / staging agent key provided by Számlázz.hu, or mock the HTTP client
> entirely (see the unit tests in `src/lib/__tests__/`).

---

## Features

- Issue **invoice** (`xmlszamla`) or **pro-forma** (`dijbekero`) on `payment.captured`
  or `order.placed` (configurable; default **off**)
- **Storno** (cancellation invoice) from the admin order page
- **PDF download** streamed directly from the Agent API
- **Idempotency**: one document per order; a durable `szamlazz_document` table
  prevents duplicate issuances after a lost response
- **Retry reconciliation**: if the Agent response is lost the order is locked and
  an admin can either attach the existing document number or clear the guard after
  manual verification
- **VAT modes**: K.AFA (margin scheme), AAM, TAM, EU/EUK, MAA, F.AFA, ÁKK, TEHK,
  TAHK, EUT/EUKT, and literal `0` — all zero-VAT; normal-rate codes are not supported
- **K.AFA gate**: final K.AFA invoices require `SZAMLAZZ_KAFA_SINGLE_LINE_APPROVED=true`
  (accountant must approve the single-line gross presentation)
- **EU VAT ID detection**: country-prefixed VAT IDs (`SK2020317068`) route to the
  `adoszamEU` XML field automatically
- **Admin widget** on the order detail page: issue, download, storno, reconcile
- **Unit tests** — 100% mocked HTTP, no live API calls

---

## Installation

```bash
pnpm add medusa-szamlazz
```

### 1. Register the module in `medusa-config.ts`

```ts
import { defineConfig } from "@medusajs/framework/utils"

export default defineConfig({
  plugins: ["medusa-szamlazz"],
  modules: {
    szamlazzDocument: {
      resolve: "medusa-szamlazz/modules/szamlazz-document",
    },
  },
})
```

### 2. Run migrations

```bash
npx medusa db:generate szamlazzDocument
npx medusa db:migrate
```

### 3. Set environment variables

```dotenv
# Required
SZAMLAZZ_AGENT_KEY=YOUR_AGENT_KEY_HERE

# Optional — defaults shown
SZAMLAZZ_ENABLED=true
SZAMLAZZ_AUTO_ISSUE=false        # set true to issue on payment capture / order placed
SZAMLAZZ_DOCUMENT=invoice        # invoice | proforma
SZAMLAZZ_VAT_KEY=K.AFA           # see VAT modes below
SZAMLAZZ_NOTE=                   # printed on every document
SZAMLAZZ_SEND_EMAIL=true         # let Számlázz.hu send the PDF e-mail to the buyer
SZAMLAZZ_KAFA_SINGLE_LINE_APPROVED=false   # set true after accountant approval
```

---

## Configuration reference

| Variable | Required | Default | Description |
|---|---|---|---|
| `SZAMLAZZ_AGENT_KEY` | Yes | — | Számla Agent API key from your Számlázz.hu account |
| `SZAMLAZZ_ENABLED` | No | `true` | Set `false` to disable the integration without removing the key |
| `SZAMLAZZ_AUTO_ISSUE` | No | `false` | Auto-issue on `payment.captured` / `order.placed` |
| `SZAMLAZZ_DOCUMENT` | No | `invoice` | `invoice` for a final invoice, `proforma` for a pro-forma |
| `SZAMLAZZ_VAT_KEY` | No | `K.AFA` | Zero-VAT code — see table below |
| `SZAMLAZZ_NOTE` | No | _(empty)_ | Free-text note printed on every document |
| `SZAMLAZZ_SEND_EMAIL` | No | `true` | Let Számlázz.hu e-mail the PDF to the buyer |
| `SZAMLAZZ_KAFA_SINGLE_LINE_APPROVED` | No | `false` | Required `true` before K.AFA final invoices are issued |

### Supported VAT codes (`SZAMLAZZ_VAT_KEY`)

All produce zero-VAT lines (net = gross). Normal percentage codes (27 %, 5 %, …)
are not supported.

| Code | Use case |
|---|---|
| `K.AFA` | Margin scheme (különbözet szerinti adózás) — requires accountant approval |
| `AAM` | VAT-exempt (alanyi adómentes) |
| `TAM` | Tax-subsidised (tárgyi adómentes) |
| `EU` | Intra-EU B2B supply (zero-rated, reverse charge) |
| `EUK` | Intra-EU distance selling (küszöb alatti) |
| `MAA` | Outside-scope (mentes az adó alól) |
| `F.AFA` | Domestic reverse charge |
| `ÁKK`, `TEHK`, `TAHK` | Specific Hungarian exemption categories |
| `EUT`, `EUKT` | Triangulation variants |
| `0` | Explicit zero-rate |

---

## Admin API routes

All routes are under `/admin/szamlazz/orders/:order_id/` and require
Medusa admin authentication.

| Method | Path | Description |
|---|---|---|
| `POST` | `/invoice` | Issue an invoice (or pro-forma with `{ kind: "proforma" }`) |
| `GET`  | `/invoice` | Download the PDF (`?kind=proforma` for pro-forma) |
| `POST` | `/storno` | Issue a storno for the existing invoice |
| `GET`  | `/status` | Document state for the admin widget |
| `POST` | `/reconcile` | Attach an existing document or clear a retry guard |

### Reconcile actions

```jsonc
// Attach an existing document number
{ "action": "attach", "kind": "invoice", "invoice_number": "GT/2026/1" }

// Clear a retry guard after manual verification in Számlázz.hu
{ "action": "clear", "kind": "invoice", "confirm": true }
```

---

## VAT / customer metadata

The plugin reads the buyer's VAT / tax number from the following metadata keys
(checked in order, first non-empty value wins):

- `vat_id`
- `tax_number`
- `vatId`
- `taxId`

These keys are checked on `billing_address.metadata`, `order.metadata`, and
`customer.metadata`.

A value that matches `^[A-Z]{2}(?=.*\d)[A-Z\d]+$` (EU VAT ID format) is written
to the `adoszamEU` XML field; all other values go to `adoszam`.

---

## Payment method mapping

Provider IDs are mapped to the `fizmod` XML field:

| Provider ID | Label |
|---|---|
| `pp_barion_barion` | `Bankkártya (Barion)` |
| `pp_stripe_*` | `Bankkártya` |
| `pp_system_default` | `Utánvét` |
| _(any)_ | Falls back to `order.metadata.payment_method`, then `Átutalás` |

Customise by passing `paymentMethodMap` to `buildSzamlazzInvoiceXml`.

---

## Development

```bash
pnpm install
pnpm test          # run unit tests (all HTTP mocked)
pnpm run lint      # TypeScript type check
pnpm run build     # compile to dist/
```

---

## License

MIT © opencue

---

---

## Magyar (Hungarian)

### Áttekintés

A `medusa-szamlazz` egy nyílt forrású Medusa v2 plugin, amely a **Számla Agent XML
API**-n keresztül automatikusan állít ki számlákat, díjbekérőket és sztornókat a
Számlázz.hu rendszerben. A dokumentumok kizárólag HUF-ban állíthatók ki.

> **Figyelem — valódi bizonylatok**  
> Minden éles Számlázz.hu API-hívás egy NAV-felé bejelentett bizonylatot hoz létre.
> **Teszt- vagy staging-környezetben soha ne hívja az éles API-t.** Használja a
> Számlázz.hu tesztelési ügynökkulcsát, vagy a kódban lévő HTTP-mockot (lásd
> `src/lib/__tests__/`).

### Főbb funkciók

- **Automatikus számlázás** `payment.captured` és `order.placed` eseményre
  (`SZAMLAZZ_AUTO_ISSUE=true` szükséges; alapértelmezetten **ki van kapcsolva**)
- **Sztornó** az admin rendelési oldalról
- **PDF letöltés** közvetlenül az Agent API-ból
- **Idempotencia**: rendelésenként egy bizonylat; az `szamlazz_document` tábla véd az
  elveszett válasz miatti dupla kiállítástól
- **Egyeztetési folyamat**: ha az Agent válasza elvész, az admin csatolhatja a meglévő
  bizonylatszámot, vagy feloldhatja az újrapróbálkozást kézi ellenőrzés után
- **K.AFA támogatás**: a különbözet szerinti áfa-kulcs könyvelői jóváhagyáshoz kötött
  (`SZAMLAZZ_KAFA_SINGLE_LINE_APPROVED=true`)
- **Admin widget** a rendelés részletoldalán

### Telepítés

```bash
pnpm add medusa-szamlazz
```

Regisztrálja a modult a `medusa-config.ts`-ben (lásd az angol szakaszt), futtassa a
migrációkat, majd állítsa be a környezeti változókat.

### Legfontosabb környezeti változók

| Változó | Alapért. | Leírás |
|---|---|---|
| `SZAMLAZZ_AGENT_KEY` | — | Számla Agent API kulcs (kötelező) |
| `SZAMLAZZ_AUTO_ISSUE` | `false` | Automatikus számlázás fizetés rögzítésekor |
| `SZAMLAZZ_DOCUMENT` | `invoice` | `invoice` = végszámla, `proforma` = díjbekérő |
| `SZAMLAZZ_VAT_KEY` | `K.AFA` | ÁFA-kulcs (lásd a teljes listát fent) |
| `SZAMLAZZ_KAFA_SINGLE_LINE_APPROVED` | `false` | K.AFA végszámlához `true` kell |
| `SZAMLAZZ_SEND_EMAIL` | `true` | Számlázz.hu küldje el a PDF-et a vevőnek |
| `SZAMLAZZ_NOTE` | _(üres)_ | Megjegyzés minden bizonylaton |

### Vevői adószám / közösségi adószám

A plugin a következő metaadat-kulcsokból olvassa ki az adószámot (sorrendben, az
első nem üres értéket használja): `vat_id`, `tax_number`, `vatId`, `taxId`.
Az EU-s adószám-formátumnak megfelelő értékek (`SK2020317068`) az `adoszamEU`
mezőbe kerülnek, a többi az `adoszam` mezőbe.

### Fejlesztés

```bash
pnpm install
pnpm test          # egységtesztek (minden HTTP mockolva van)
pnpm run build     # fordítás
```

### Licenc

MIT © opencue
