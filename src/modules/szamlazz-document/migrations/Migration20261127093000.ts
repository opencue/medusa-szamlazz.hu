import { Migration } from "@medusajs/framework/mikro-orm/migrations"

export class Migration20261127093000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(
      `create table if not exists "szamlazz_document" (` +
        `"id" text not null, ` +
        `"order_id" text not null, ` +
        `"kind" text check ("kind" in ('invoice', 'proforma', 'storno')) not null, ` +
        `"document" jsonb null, ` +
        `"error" jsonb null, ` +
        `"created_at" timestamptz not null default now(), ` +
        `"updated_at" timestamptz not null default now(), ` +
        `"deleted_at" timestamptz null, ` +
        `constraint "szamlazz_document_pkey" primary key ("id")` +
        `);`,
    )
    this.addSql(
      `CREATE INDEX IF NOT EXISTS "IDX_szamlazz_document_deleted_at" ` +
        `ON "szamlazz_document" ("deleted_at") WHERE deleted_at IS NULL;`,
    )
    this.addSql(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_szamlazz_document_order_kind" ` +
        `ON "szamlazz_document" ("order_id", "kind") WHERE deleted_at IS NULL;`,
    )
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "szamlazz_document";`)
  }
}
