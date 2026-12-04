-- Meesho GST report rows (see meesho_gst_sales in schema.prisma).
CREATE TABLE "meesho_gst_sales" (
    "company_id" INTEGER NOT NULL,
    "sub_order_no" VARCHAR(40) NOT NULL,
    "gst_kind" VARCHAR(10) NOT NULL,
    "order_date" DATE,
    "hsn_code" VARCHAR(20),
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "gst_rate" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "taxable_value" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "tax_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "invoice_value" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "taxable_shipping" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "customer_state" VARCHAR(60),
    "cancel_return_date" DATE,
    "financial_year" INTEGER,
    "month_number" INTEGER,
    "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meesho_gst_sales_pkey" PRIMARY KEY ("company_id","sub_order_no","gst_kind")
);
CREATE INDEX "meesho_gst_sales_company_id_order_date_idx" ON "meesho_gst_sales"("company_id", "order_date");
ALTER TABLE "meesho_gst_sales" ADD CONSTRAINT "meesho_gst_sales_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
