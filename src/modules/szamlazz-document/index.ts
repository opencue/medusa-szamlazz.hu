import { Module } from "@medusajs/framework/utils"

import SzamlazzDocumentModuleService from "./service.js"

export const SZAMLAZZ_DOCUMENT_MODULE = "szamlazzDocument"

export default Module(SZAMLAZZ_DOCUMENT_MODULE, {
  service: SzamlazzDocumentModuleService,
})
