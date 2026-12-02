import { model } from "@medusajs/framework/utils"

const SzamlazzDocument = model
  .define("szamlazz_document", {
    id: model.id().primaryKey(),
    order_id: model.text(),
    kind: model.enum(["invoice", "proforma", "storno"]),
    document: model.json().nullable(),
    error: model.json().nullable(),
  })
  .indexes([
    {
      name: "IDX_szamlazz_document_order_kind",
      on: ["order_id", "kind"],
      unique: true,
    },
  ])

export default SzamlazzDocument
