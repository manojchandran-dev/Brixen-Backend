-- Multi-company integrity (matches prisma/schema.prisma).
--
-- 1. Every company-owned table: company_id required, a foreign key to
--    companies, and an index that starts with company_id.
-- 2. A row can only point at rows of its OWN company: links between company
--    tables are composite foreign keys (company_id, x) -> parent
--    (company_id, id), backed by a UNIQUE (company_id, id) on the parent.
--    e.g. a sale can't name another company's customer, a sale line another
--    company's product, a payslip another company's employee.
--
-- Safe for the current data and safe to run more than once. It runs in one
-- transaction: the preflight below stops it, changing nothing, if any row
-- would break a new rule (and says which). Only data change: company_id is
-- filled on sale_items / support_ticket_messages / chat_messages rows that
-- lack it, from their parent row (the app already sets it on new rows).
--
-- ON DELETE SET NULL on seven links (expense/product unit, product category,
-- employee department and manager, sale customer, piece pay product) becomes
-- NO ACTION: setting the composite key to NULL would also null company_id.
-- Those parents are soft-deleted by the app (src/prisma/client.js), so they
-- are never hard-deleted and nothing changes in practice.

BEGIN;

-- ── 1. Preflight ────────────────────────────────────────────────────────────
DO $$
DECLARE
  problems text := '';
  n int;
  link record;
BEGIN
  -- Child -> parent links that become composite: no row may point at a
  -- parent of another company.
  FOR link IN
    SELECT * FROM (VALUES
      ('users', 'employee_id', 'employees'),
      ('expenses', 'category_id', 'expense_categories'),
      ('expenses', 'unit_id', 'units'),
      ('products', 'category_id', 'product_categories'),
      ('products', 'unit_id', 'units'),
      ('product_variants', 'product_id', 'products'),
      ('employees', 'department_id', 'departments'),
      ('employees', 'manager_id', 'employees'),
      ('attendance', 'employee_id', 'employees'),
      ('sales', 'customer_id', 'customers'),
      ('sale_items', 'sale_id', 'sales'),
      ('sale_items', 'product_id', 'products'),
      ('sale_items', 'variant_id', 'product_variants'),
      ('purchase_items', 'purchase_id', 'purchases'),
      ('purchase_items', 'purchase_category_id', 'purchase_categories'),
      ('purchase_items', 'product_id', 'products'),
      ('stock_movements', 'product_id', 'products'),
      ('stock_movements', 'variant_id', 'product_variants'),
      ('employee_permissions', 'employee_id', 'employees'),
      ('payslips', 'run_id', 'payroll_runs'),
      ('payslips', 'employee_id', 'employees'),
      ('piece_pays', 'employee_id', 'employees'),
      ('piece_pays', 'work_type_id', 'work_types'),
      ('piece_pays', 'product_id', 'products'),
      ('support_ticket_messages', 'ticket_id', 'support_tickets'),
      ('chat_messages', 'conversation_id', 'chat_conversations')
    ) AS t(child, col, parent)
  LOOP
    EXECUTE format(
      'SELECT count(*) FROM %I c JOIN %I p ON p.id = c.%I
        WHERE c.company_id IS NOT NULL AND p.company_id IS DISTINCT FROM c.company_id',
      link.child, link.parent, link.col
    ) INTO n;
    IF n > 0 THEN
      problems := problems || format(E'\n  %s rows of %s.%s point at another company''s %s', n, link.child, link.col, link.parent);
    END IF;
  END LOOP;

  -- Rows whose company_id is filled from the parent below need a parent.
  SELECT count(*) INTO n FROM sale_items c WHERE c.company_id IS NULL AND NOT EXISTS (SELECT 1 FROM sales p WHERE p.id = c.sale_id);
  IF n > 0 THEN problems := problems || format(E'\n  %s sale_items without company_id or sale', n); END IF;
  SELECT count(*) INTO n FROM support_ticket_messages c WHERE c.company_id IS NULL AND NOT EXISTS (SELECT 1 FROM support_tickets p WHERE p.id = c.ticket_id);
  IF n > 0 THEN problems := problems || format(E'\n  %s support_ticket_messages without company_id or ticket', n); END IF;
  SELECT count(*) INTO n FROM chat_messages c WHERE c.company_id IS NULL AND NOT EXISTS (SELECT 1 FROM chat_conversations p WHERE p.id = c.conversation_id);
  IF n > 0 THEN problems := problems || format(E'\n  %s chat_messages without company_id or conversation', n); END IF;

  -- New plain company foreign keys: no row may name a missing company.
  FOR link IN SELECT * FROM (VALUES ('product_variants'), ('purchase_items'), ('stock_movements')) AS t(child) LOOP
    EXECUTE format('SELECT count(*) FROM %I c WHERE NOT EXISTS (SELECT 1 FROM companies p WHERE p.id = c.company_id)', link.child) INTO n;
    IF n > 0 THEN problems := problems || format(E'\n  %s rows of %s name a missing company', n, link.child); END IF;
  END LOOP;

  IF problems <> '' THEN
    RAISE EXCEPTION 'Company integrity preflight failed; nothing was changed:%', problems;
  END IF;
END $$;

-- ── 2. Backfill company_id, then require it ──────────────────────────────────
UPDATE sale_items c SET company_id = p.company_id FROM sales p WHERE p.id = c.sale_id AND c.company_id IS NULL;
UPDATE support_ticket_messages c SET company_id = p.company_id FROM support_tickets p WHERE p.id = c.ticket_id AND c.company_id IS NULL;
UPDATE chat_messages c SET company_id = p.company_id FROM chat_conversations p WHERE p.id = c.conversation_id AND c.company_id IS NULL;

ALTER TABLE sale_items ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE support_ticket_messages ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE chat_messages ALTER COLUMN company_id SET NOT NULL;

-- ── 3. Indexes: company first, then what lists sort / filter by ─────────────
CREATE INDEX IF NOT EXISTS expenses_company_date_idx        ON expenses (company_id, expense_date);
CREATE INDEX IF NOT EXISTS sales_company_date_idx           ON sales (company_id, bill_date);
CREATE INDEX IF NOT EXISTS customers_company_idx            ON customers (company_id);
CREATE INDEX IF NOT EXISTS users_company_idx                ON users (company_id);
CREATE INDEX IF NOT EXISTS departments_company_idx          ON departments (company_id);
CREATE INDEX IF NOT EXISTS work_types_company_idx           ON work_types (company_id);
CREATE INDEX IF NOT EXISTS payslips_company_idx             ON payslips (company_id);
CREATE INDEX IF NOT EXISTS support_tickets_company_idx      ON support_tickets (company_id);
CREATE INDEX IF NOT EXISTS notifications_company_idx        ON notifications (company_id);
CREATE INDEX IF NOT EXISTS device_tokens_company_idx        ON device_tokens (company_id);
CREATE INDEX IF NOT EXISTS employee_permissions_company_idx ON employee_permissions (company_id);
CREATE INDEX IF NOT EXISTS purchase_items_company_idx       ON purchase_items (company_id);
CREATE INDEX IF NOT EXISTS activity_logs_company_date_idx   ON activity_logs (company_id, created_at);
CREATE INDEX IF NOT EXISTS expense_categories_company_idx   ON expense_categories (company_id);
CREATE INDEX IF NOT EXISTS product_categories_company_idx   ON product_categories (company_id);
CREATE INDEX IF NOT EXISTS purchase_categories_company_idx  ON purchase_categories (company_id);
CREATE INDEX IF NOT EXISTS company_categories_company_idx   ON company_categories (company_id);
CREATE INDEX IF NOT EXISTS push_notification_recipients_company_idx ON push_notification_recipients (company_id);
CREATE INDEX IF NOT EXISTS announcement_views_company_idx   ON announcement_views (company_id);

-- (company_id, id) on each parent: what the composite foreign keys point at.
CREATE UNIQUE INDEX IF NOT EXISTS customers_company_id_id_key           ON customers (company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS sales_company_id_id_key               ON sales (company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS products_company_id_id_key            ON products (company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS product_variants_company_id_id_key    ON product_variants (company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS expense_categories_company_id_id_key  ON expense_categories (company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS units_company_id_id_key               ON units (company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS product_categories_company_id_id_key  ON product_categories (company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS purchase_categories_company_id_id_key ON purchase_categories (company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS purchases_company_id_id_key           ON purchases (company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS departments_company_id_id_key         ON departments (company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS work_types_company_id_id_key          ON work_types (company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS employees_company_id_id_key           ON employees (company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS payroll_runs_company_id_id_key        ON payroll_runs (company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS support_tickets_company_id_id_key     ON support_tickets (company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS chat_conversations_company_id_id_key  ON chat_conversations (company_id, id);
-- employee_id is already unique alone; Prisma's 1:1 composite link needs this.
CREATE UNIQUE INDEX IF NOT EXISTS users_company_id_employee_id_key      ON users (company_id, employee_id);

-- ── 4. Foreign keys ─────────────────────────────────────────────────────────
-- Helpers for this session only: add a constraint unless it exists; drop
-- every single-column foreign key on table.column (whatever it is named).
CREATE OR REPLACE FUNCTION pg_temp.add_fk(tbl text, name text, def text) RETURNS void AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = name AND conrelid = tbl::regclass) THEN
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I %s', tbl, name, def);
  END IF;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION pg_temp.drop_single_fk(tbl text, col text) RETURNS void AS $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT con.conname FROM pg_constraint con
      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
     WHERE con.contype = 'f' AND con.conrelid = tbl::regclass
       AND array_length(con.conkey, 1) = 1 AND a.attname = col
  LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', tbl, c.conname);
  END LOOP;
END $$ LANGUAGE plpgsql;

-- Company foreign keys that were missing.
SELECT pg_temp.add_fk('product_variants', 'product_variants_company_id_fkey', 'FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE NO ACTION');
SELECT pg_temp.add_fk('purchase_items',   'purchase_items_company_id_fkey',   'FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE NO ACTION');
SELECT pg_temp.add_fk('stock_movements',  'stock_movements_company_id_fkey',  'FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE RESTRICT ON UPDATE NO ACTION');

-- Single-column links replaced by (company_id, x) links.
SELECT pg_temp.drop_single_fk(t, c) FROM (VALUES
  ('users', 'employee_id'),
  ('expenses', 'category_id'), ('expenses', 'unit_id'),
  ('products', 'category_id'), ('products', 'unit_id'),
  ('product_variants', 'product_id'),
  ('employees', 'department_id'), ('employees', 'manager_id'),
  ('attendance', 'employee_id'),
  ('sales', 'customer_id'),
  ('sale_items', 'sale_id'), ('sale_items', 'product_id'), ('sale_items', 'variant_id'),
  ('purchase_items', 'purchase_id'), ('purchase_items', 'purchase_category_id'), ('purchase_items', 'product_id'),
  ('stock_movements', 'product_id'), ('stock_movements', 'variant_id'),
  ('employee_permissions', 'employee_id'),
  ('payslips', 'run_id'), ('payslips', 'employee_id'),
  ('piece_pays', 'employee_id'), ('piece_pays', 'work_type_id'), ('piece_pays', 'product_id'),
  ('support_ticket_messages', 'ticket_id'),
  ('chat_messages', 'conversation_id')
) AS t(t, c);

SELECT pg_temp.add_fk(t, n, d) FROM (VALUES
  ('users', 'users_company_id_employee_id_fkey', 'FOREIGN KEY (company_id, employee_id) REFERENCES employees(company_id, id) ON DELETE CASCADE ON UPDATE NO ACTION'),
  ('expenses', 'expenses_company_id_category_id_fkey', 'FOREIGN KEY (company_id, category_id) REFERENCES expense_categories(company_id, id) ON DELETE RESTRICT ON UPDATE NO ACTION'),
  ('expenses', 'expenses_company_id_unit_id_fkey', 'FOREIGN KEY (company_id, unit_id) REFERENCES units(company_id, id) ON DELETE NO ACTION ON UPDATE NO ACTION'),
  ('products', 'products_company_id_category_id_fkey', 'FOREIGN KEY (company_id, category_id) REFERENCES product_categories(company_id, id) ON DELETE NO ACTION ON UPDATE NO ACTION'),
  ('products', 'products_company_id_unit_id_fkey', 'FOREIGN KEY (company_id, unit_id) REFERENCES units(company_id, id) ON DELETE NO ACTION ON UPDATE NO ACTION'),
  ('product_variants', 'product_variants_company_id_product_id_fkey', 'FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id) ON DELETE CASCADE ON UPDATE NO ACTION'),
  ('employees', 'employees_company_id_department_id_fkey', 'FOREIGN KEY (company_id, department_id) REFERENCES departments(company_id, id) ON DELETE NO ACTION ON UPDATE NO ACTION'),
  ('employees', 'employees_company_id_manager_id_fkey', 'FOREIGN KEY (company_id, manager_id) REFERENCES employees(company_id, id) ON DELETE NO ACTION ON UPDATE NO ACTION'),
  ('attendance', 'attendance_company_id_employee_id_fkey', 'FOREIGN KEY (company_id, employee_id) REFERENCES employees(company_id, id) ON DELETE RESTRICT ON UPDATE NO ACTION'),
  ('sales', 'sales_company_id_customer_id_fkey', 'FOREIGN KEY (company_id, customer_id) REFERENCES customers(company_id, id) ON DELETE NO ACTION ON UPDATE NO ACTION'),
  ('sale_items', 'sale_items_company_id_sale_id_fkey', 'FOREIGN KEY (company_id, sale_id) REFERENCES sales(company_id, id) ON DELETE CASCADE ON UPDATE NO ACTION'),
  ('sale_items', 'sale_items_company_id_product_id_fkey', 'FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id) ON DELETE RESTRICT ON UPDATE NO ACTION'),
  ('sale_items', 'sale_items_company_id_variant_id_fkey', 'FOREIGN KEY (company_id, variant_id) REFERENCES product_variants(company_id, id) ON DELETE RESTRICT ON UPDATE NO ACTION'),
  ('purchase_items', 'purchase_items_company_id_purchase_id_fkey', 'FOREIGN KEY (company_id, purchase_id) REFERENCES purchases(company_id, id) ON DELETE CASCADE ON UPDATE NO ACTION'),
  ('purchase_items', 'purchase_items_company_id_purchase_category_id_fkey', 'FOREIGN KEY (company_id, purchase_category_id) REFERENCES purchase_categories(company_id, id) ON DELETE RESTRICT ON UPDATE NO ACTION'),
  ('purchase_items', 'purchase_items_company_id_product_id_fkey', 'FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id) ON DELETE RESTRICT ON UPDATE NO ACTION'),
  ('stock_movements', 'stock_movements_company_id_product_id_fkey', 'FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id) ON DELETE CASCADE ON UPDATE NO ACTION'),
  ('stock_movements', 'stock_movements_company_id_variant_id_fkey', 'FOREIGN KEY (company_id, variant_id) REFERENCES product_variants(company_id, id) ON DELETE CASCADE ON UPDATE NO ACTION'),
  ('employee_permissions', 'employee_permissions_company_id_employee_id_fkey', 'FOREIGN KEY (company_id, employee_id) REFERENCES employees(company_id, id) ON DELETE CASCADE ON UPDATE NO ACTION'),
  ('payslips', 'payslips_company_id_run_id_fkey', 'FOREIGN KEY (company_id, run_id) REFERENCES payroll_runs(company_id, id) ON DELETE CASCADE ON UPDATE NO ACTION'),
  ('payslips', 'payslips_company_id_employee_id_fkey', 'FOREIGN KEY (company_id, employee_id) REFERENCES employees(company_id, id) ON DELETE RESTRICT ON UPDATE NO ACTION'),
  ('piece_pays', 'piece_pays_company_id_employee_id_fkey', 'FOREIGN KEY (company_id, employee_id) REFERENCES employees(company_id, id) ON DELETE RESTRICT ON UPDATE NO ACTION'),
  ('piece_pays', 'piece_pays_company_id_work_type_id_fkey', 'FOREIGN KEY (company_id, work_type_id) REFERENCES work_types(company_id, id) ON DELETE RESTRICT ON UPDATE NO ACTION'),
  ('piece_pays', 'piece_pays_company_id_product_id_fkey', 'FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id) ON DELETE NO ACTION ON UPDATE NO ACTION'),
  ('support_ticket_messages', 'support_ticket_messages_company_id_ticket_id_fkey', 'FOREIGN KEY (company_id, ticket_id) REFERENCES support_tickets(company_id, id) ON DELETE CASCADE ON UPDATE NO ACTION'),
  ('chat_messages', 'chat_messages_company_id_conversation_id_fkey', 'FOREIGN KEY (company_id, conversation_id) REFERENCES chat_conversations(company_id, id) ON DELETE CASCADE ON UPDATE NO ACTION')
) AS t(t, n, d);

COMMIT;
