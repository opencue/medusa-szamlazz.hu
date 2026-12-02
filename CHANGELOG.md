# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-02

### Added
- Core Számla Agent XML API client (`src/lib/szamlazz.ts`)
  - `buildSzamlazzInvoiceXml` — build invoice / pro-forma XML
  - `buildSzamlazzStornoXml` — build storno XML
  - `submitSzamlazzRequest` — POST to `https://www.szamlazz.hu/szamla/`
  - `downloadSzamlazzPdf` — fetch PDF bytes
  - `querySzamlazzDocument` — look up a document by number or external ID
  - `getSzamlazzConfig` — parse and validate environment variables
- Order integration (`src/lib/szamlazz-order.ts`)
  - `issueSzamlazzInvoice` — idempotent invoice / pro-forma issuance with locking
  - `reverseSzamlazzInvoice` — storno issuance
  - `reconcileSzamlazzDocument` — attach an existing document or clear a retry guard
  - `getSzamlazzStatus` — read document state for the admin widget
  - `findSzamlazzOrderForPayment` — resolve a payment to its order
- `szamlazz-document` MikroORM module (`src/modules/szamlazz-document/`)
  - Durable `szamlazz_document` table with composite `(order_id, kind)` unique index
  - `saveState` — atomic upsert via ID `order_id:kind`
- Admin REST routes (`src/api/admin/szamlazz/orders/[order_id]/`)
  - `POST /invoice` — issue invoice or pro-forma
  - `GET  /invoice` — download PDF
  - `POST /storno` — issue storno
  - `GET  /status` — document state
  - `POST /reconcile` — attach existing document or clear retry guard
- Admin widget (`src/admin/widgets/order-szamlazz-invoice.tsx`)
  - Issue / download / storno buttons
  - Retry controls for blocked issuances (duplicate-order-number reconciliation)
- Payment-capture subscriber (`src/subscribers/payment-captured.ts`)
  - Triggers on `payment.captured` and `order.placed`
  - `SZAMLAZZ_AUTO_ISSUE=true` required; default is **off**
- Hungarian VAT modes: K.AFA margin scheme (requires accountant approval),
  AAM, TAM, EU, EUK, MAA, F.AFA, ÁKK, TEHK, TAHK, EUT, EUKT, 0
- Idempotency: one invoice per order; a durable retry guard prevents resubmission
  after a lost response
- Unit tests with mocked HTTP + XML fixtures (Jest + ts-jest)
- README in English with Hungarian (Magyar) section
- MIT LICENSE

[0.1.0]: https://github.com/opencue/medusa-szamlazz/releases/tag/v0.1.0
