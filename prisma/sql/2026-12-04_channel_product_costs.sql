-- Per-product costs per sales channel (see channel_product_costs in schema.prisma).
CREATE TABLE "channel_product_costs" (
    "company_id" INTEGER NOT NULL,
    "channel" VARCHAR(20) NOT NULL,
    "product_key" VARCHAR(120) NOT NULL,
    "product_name" TEXT,
    "items" JSONB NOT NULL,
    "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_product_costs_pkey" PRIMARY KEY ("company_id","channel","product_key")
);
ALTER TABLE "channel_product_costs" ADD CONSTRAINT "channel_product_costs_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
