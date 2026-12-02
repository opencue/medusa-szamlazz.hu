import { defineWidgetConfig } from "@medusajs/admin-sdk"
import type { DetailWidgetProps } from "@medusajs/framework/types"
import type { HttpTypes } from "@medusajs/types"
import {
  Button,
  Container,
  Input,
  Label,
  Text,
  toast,
  usePrompt,
} from "@medusajs/ui"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useId, useState } from "react"

// The admin SDK is loaded from the shop's medusa instance; use a local fetch wrapper.
declare const __medusa_admin_sdk: { client: { fetch: <T>(path: string, opts?: Record<string, unknown>) => Promise<T> } }
const sdk = typeof __medusa_admin_sdk !== "undefined" ? __medusa_admin_sdk : null

type IssuableKind = "invoice" | "proforma"
type Kind = IssuableKind | "storno"
type Action =
  | { action: "issue"; kind: IssuableKind; forceReissue: boolean }
  | { action: "reverse" }
  | { action: "download"; kind: IssuableKind }
  | { action: "clear"; kind: Kind }
  | { action: "attach"; kind: Kind; number: string }

type Document = { order_id: string; number: string; kind: Kind }
type DocumentError = {
  message?: string
  retry_blocked?: boolean
  requires_attachment: boolean
}
type Status = {
  documents: Partial<Record<Kind, Document>>
  errors: Partial<Record<Kind, DocumentError>>
  kind: IssuableKind | null
  invoice_block?: string
  proforma_block?: string
}

const labels: Record<Kind, string> = {
  invoice: "Invoice",
  proforma: "Pro-forma",
  storno: "Cancellation",
}

function RetryControls({
  kind,
  busy,
  requiresAttachment,
  run,
}: {
  kind: Kind
  busy: boolean
  requiresAttachment: boolean
  run: (action: Action) => void
}) {
  const prompt = usePrompt()
  const numberId = useId()
  const [number, setNumber] = useState("")

  return (
    <div className="flex flex-col items-start gap-2">
      <form
        className="flex w-full flex-col items-start gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          if (!busy && number.trim()) run({ action: "attach", kind, number: number.trim() })
        }}
      >
        <Label htmlFor={numberId}>{labels[kind]} number</Label>
        <Input
          id={numberId}
          value={number}
          onChange={(event) => setNumber(event.target.value)}
          required
          maxLength={128}
          disabled={busy}
        />
        <Button
          type="submit"
          size="small"
          variant="secondary"
          disabled={busy || !number.trim()}
        >
          Attach existing document
        </Button>
      </form>
      {!requiresAttachment && (
        <Button
          size="small"
          variant="danger"
          disabled={busy}
          onClick={async () => {
            if (
              await prompt({
                title: `Unlock ${labels[kind]} retry`,
                description:
                  "Only unlock if you have confirmed in your Számlázz.hu account that no document was created. Unlocking and retrying on an existing document causes a duplicate.",
                confirmText: "Unlock retry",
                cancelText: "Cancel",
              })
            )
              run({ action: "clear", kind })
          }}
        >
          Enable retry
        </Button>
      )}
    </div>
  )
}

function OrderSzamlazzInvoiceWidget({
  data: order,
}: DetailWidgetProps<HttpTypes.AdminOrder>) {
  const path = `/admin/szamlazz/orders/${encodeURIComponent(order.id)}`
  const queryKey = ["szamlazz-order", order.id]
  const queryClient = useQueryClient()
  const prompt = usePrompt()
  const blockId = useId()

  const { data, isError, isPending } = useQuery({
    queryKey,
    queryFn: () => sdk!.client.fetch<Status>(`${path}/status`),
    enabled: Boolean(sdk),
  })
  const documents = data?.documents ?? {}

  const mutation = useMutation({
    mutationFn: async (operation: Action) => {
      if (operation.action === "clear") {
        await sdk!.client.fetch(`${path}/reconcile`, {
          method: "POST",
          body: { action: operation.action, kind: operation.kind, confirm: true },
        })
        return "Retry unlocked."
      }
      if (operation.action === "attach") {
        const body = {
          action: operation.action,
          kind: operation.kind,
          invoice_number: operation.number,
        }
        try {
          await sdk!.client.fetch(`${path}/reconcile`, { method: "POST", body })
        } catch (error) {
          if ((error as { status?: number }).status !== 428) throw error
          if (
            !(await prompt({
              title: "Attach legacy document",
              description:
                "The external ID cannot be verified. Only confirm if you have checked in Számlázz.hu that this document belongs to this order.",
              confirmText: "Confirm attachment",
              cancelText: "Cancel",
            }))
          )
            return
          await sdk!.client.fetch(`${path}/reconcile`, {
            method: "POST",
            body: { ...body, confirm_legacy: true },
          })
        }
        return `${labels[operation.kind]} attached.`
      }
      if (operation.action === "issue" || operation.action === "reverse") {
        const { document } =
          operation.action === "issue"
            ? await sdk!.client.fetch<{ document: Document }>(
                `${path}/invoice`,
                {
                  method: "POST",
                  body: {
                    ...(operation.kind === "proforma" ? { kind: "proforma" } : {}),
                    ...(operation.forceReissue ? { force_reissue: true } : {}),
                  },
                },
              )
            : await sdk!.client.fetch<{ document: Document }>(
                `${path}/storno`,
                { method: "POST" },
              )
        return `${labels[document.kind]} issued.`
      }
      // Download
      const isProforma = operation.kind === "proforma"
      const response = await sdk!.client.fetch<Response>(
        `${path}/invoice${isProforma ? "?kind=proforma" : ""}`,
        { headers: { accept: "application/pdf" } },
      )
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement("a")
      link.href = url
      link.download = isProforma ? "dijbekero.pdf" : "szamla.pdf"
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 0)
    },
    onSuccess: (message) => {
      if (message) toast.success(message)
    },
    onError: (error) => toast.error("Számlázz.hu", { description: error.message }),
    onSettled: (_, __, operation) => {
      if (operation.action !== "download")
        return queryClient.invalidateQueries({ queryKey })
    },
  })

  const busy = mutation.isPending || isPending || isError
  const enabled = !!data?.kind
  const block = data?.kind === "proforma" ? data.proforma_block : data?.invoice_block

  const issue = async (kind: IssuableKind) => {
    mutation.mutate({ action: "issue", kind, forceReissue: false })
  }

  const reverse = async () => {
    if (
      await prompt({
        title: "Cancel invoice",
        description: `Issue a storno for invoice ${documents.invoice?.number}?`,
        confirmText: "Storno",
        cancelText: "Cancel",
      })
    )
      mutation.mutate({ action: "reverse" })
  }

  return (
    <Container className="flex flex-col gap-y-3">
      <Text size="small" weight="plus">
        Számlázz.hu
      </Text>
      {isError && (
        <Text size="small" role="alert">
          Could not load document state.
        </Text>
      )}
      {block && !documents[data?.kind ?? "invoice"] && (
        <Text id={blockId} size="small">
          {block}
        </Text>
      )}
      {(["invoice", "proforma", "storno"] as const).map((kind) => {
        const doc = documents[kind]
        const error = data?.errors[kind]
        const disabled = busy || !enabled || !!error?.retry_blocked
        const issueBlock =
          kind === "invoice" ? data?.invoice_block : data?.proforma_block
        const showIssue =
          kind === "invoice"
            ? data?.kind !== "proforma"
            : kind === "proforma" &&
              enabled &&
              (!documents.invoice || data?.kind === "proforma")
        const showReverse =
          kind === "storno" && !!documents.invoice?.number && !doc?.number
        if (!doc?.number && !error && !showIssue && !showReverse) return null
        return (
          <div key={kind} className="flex flex-col items-start gap-2">
            {doc?.number && (
              <Text size="small">
                {labels[kind]} {doc.number}
              </Text>
            )}
            {error?.message && (
              <Text size="small" role="alert">
                {labels[kind]} – {error.message}
              </Text>
            )}
            {kind !== "storno" && !doc?.number && showIssue && (
              <Button
                size="small"
                variant={kind === "proforma" ? "secondary" : "primary"}
                aria-describedby={
                  issueBlock && issueBlock === block ? blockId : undefined
                }
                disabled={disabled || !!issueBlock}
                onClick={() => issue(kind)}
              >
                Issue {labels[kind].toLowerCase()}
              </Button>
            )}
            {kind !== "storno" && doc?.number && (
              <Button
                size="small"
                variant="secondary"
                disabled={busy || !enabled}
                onClick={() => mutation.mutate({ action: "download", kind })}
              >
                Download {labels[kind].toLowerCase()} PDF
              </Button>
            )}
            {showReverse && (
              <Button
                size="small"
                variant="danger"
                disabled={disabled}
                onClick={reverse}
              >
                Cancel invoice
              </Button>
            )}
            {!doc?.number && error?.retry_blocked && (
              <RetryControls
                kind={kind}
                busy={busy || !enabled}
                requiresAttachment={error.requires_attachment}
                run={mutation.mutate}
              />
            )}
          </div>
        )
      })}
    </Container>
  )
}

export const config = defineWidgetConfig({ zone: "order.details.side.after" })

export default OrderSzamlazzInvoiceWidget
