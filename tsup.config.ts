import { defineConfig } from "tsup"

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  external: [
    "@medusajs/framework",
    "@medusajs/medusa",
    "@medusajs/admin-sdk",
    "@medusajs/types",
    "@medusajs/ui",
    "@tanstack/react-query",
    "react",
  ],
})
