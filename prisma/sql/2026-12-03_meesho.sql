-- Online sales channels: Meesho orders, payments, ad charges and an upload
-- log (new tables only; nothing existing changes). Run once in the Neon SQL
-- Editor.

-- CreateTable
CREATE TABLE "meesho_orders" (
    "company_id" INTEGER NOT NULL,
    "sub_order_no" VARCHAR(40) NOT NULL,
    "order_date" DATE NOT NULL,
    "status_raw" VARCHAR(40) NOT NULL,
    "is_ad" BOOLEAN NOT NULL DEFAULT false,
    "catalog_id" VARCHAR(30),
    "customer_state" VARCHAR(60),
    "product_name" TEXT,
    "sku" VARCHAR(60),
    "size" VARCHAR(40),
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "listed_price" DECIMAL(12,2),
    "sale_price" DECIMAL(12,2),
    "packet_id" VARCHAR(40),
    "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meesho_orders_pkey" PRIMARY KEY ("company_id","sub_order_no")
);

-- CreateTable
CREATE TABLE "meesho_order_payments" (
    "company_id" INTEGER NOT NULL,
    "sub_order_no" VARCHAR(40) NOT NULL,
    "order_date" DATE,
    "product_name" TEXT,
    "sku" VARCHAR(60),
    "is_ad" BOOLEAN NOT NULL DEFAULT false,
    "live_status" VARCHAR(40),
    "listing_price" DECIMAL(12,2),
    "is_paid" BOOLEAN NOT NULL DEFAULT false,
    "payment_date" DATE,
    "settlement" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "sale_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "return_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "shipping_charge" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "return_shipping_charge" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "tcs" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "tds" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meesho_order_payments_pkey" PRIMARY KEY ("company_id","sub_order_no")
);

-- CreateTable
CREATE TABLE "meesho_ad_charges" (
    "company_id" INTEGER NOT NULL,
    "ad_date" DATE NOT NULL,
    "campaign_id" VARCHAR(30) NOT NULL,
    "deduction_date" DATE NOT NULL,
    "ad_cost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "credits" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "cost_after_credits" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "gst" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "total_cost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "is_deducted" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meesho_ad_charges_pkey" PRIMARY KEY ("company_id","ad_date","campaign_id","deduction_date")
);

-- CreateTable
CREATE TABLE "meesho_uploads" (
    "id" SERIAL NOT NULL,
    "company_id" INTEGER NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "file_name" VARCHAR(255) NOT NULL,
    "rows_saved" INTEGER NOT NULL,
    "rows_skipped" INTEGER NOT NULL,
    "uploaded_by" INTEGER,
    "uploaded_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meesho_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "meesho_orders_company_id_order_date_idx" ON "meesho_orders"("company_id", "order_date");

-- CreateIndex
CREATE INDEX "meesho_order_payments_company_id_payment_date_idx" ON "meesho_order_payments"("company_id", "payment_date");

-- CreateIndex
CREATE INDEX "meesho_ad_charges_company_id_deduction_date_idx" ON "meesho_ad_charges"("company_id", "deduction_date");

-- CreateIndex
CREATE INDEX "meesho_uploads_company_id_kind_uploaded_at_idx" ON "meesho_uploads"("company_id", "kind", "uploaded_at");

-- AddForeignKey
ALTER TABLE "meesho_orders" ADD CONSTRAINT "meesho_orders_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "meesho_order_payments" ADD CONSTRAINT "meesho_order_payments_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "meesho_ad_charges" ADD CONSTRAINT "meesho_ad_charges_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "meesho_uploads" ADD CONSTRAINT "meesho_uploads_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

