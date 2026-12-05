# Database: how companies are kept apart

Brixen is one Postgres database (Neon) shared by every company. Each row a
company owns carries `company_id`. The app and the database both keep one
company's data away from another's.

## The rules

1. **Every company-owned table has `company_id`**:
   - a foreign key to `companies`
   - an index that starts with `company_id`, since every query filters on it first
   - required (`NOT NULL`), except where null means something:

     | Table | What a null `company_id` means |
     |---|---|
     | `users` | a superadmin login |
     | `notifications` | a superadmin notice |
     | `company_categories` | a global category |
     | `activity_logs` | a superadmin action |

2. **A row can only point at rows of its own company.** Links between company
   tables are composite foreign keys: `(company_id, customer_id)` points at
   `customers (company_id, id)`, backed by `UNIQUE (company_id, id)` on the
   parent. The database itself refuses, for example:
   - a sale for one company's customer under another company
   - a sale line with another company's product
   - a payslip for another company's employee

   The app turns that refusal (Prisma `P2003`) into a 400 that names nothing
   from the other company ([error.middleware.js](../src/middleware/error.middleware.js)).

3. **The company comes from the access token, never from the request.**
   [session.middleware.js](../src/middleware/session.middleware.js) loads the
   token's user and then:
   - A company or employee user always gets their own company:
     - `req.query.company_id` and any `req.body.company_id` are overwritten with it.
     - A request naming another company gets a 403.
   - Only a superadmin may pick a company, to support any of them.

   Handlers that load by id also filter by `company_id`.

[test/schema.tenancy.test.js](../test/schema.tenancy.test.js) checks rules 1
and 2 on `schema.prisma`. A new model or relation that skips them fails the
tests. [test/session.company.test.js](../test/session.company.test.js) covers
rule 3.

### Writing to child rows in Prisma

Because the link is `(company_id, x)`, Prisma fills a child's `company_id`
from its parent in a nested create. Don't pass it there, or Prisma rejects
the call:

```js
// support ticket + first message
messages: { create: [{ id, sender_name, text }] } // company_id comes from the ticket
```

A top-level create (`prisma.sale_items.create({ data: { company_id, sale_id, ... } })`)
still sets it explicitly.

Deleting a referenced parent is `NO ACTION` (before this change it was
`SET NULL`): setting a composite key to null would also null `company_id`.
Those parents (units, categories, departments, employees, customers, products)
are soft-deleted by [src/prisma/client.js](../src/prisma/client.js), so they
never actually go away.

## Decisions

- **Users and companies.** A user belongs to exactly one company
  (`users.company_id`), and emails are unique across Brixen. There are no
  memberships, because no feature needs one login across companies. If that
  is ever needed, add a `company_members (user_id, company_id, role)` table
  and choose the company per session.
- **Billing.** Out of scope. `companies.subscription_plan` is only a label;
  there are no payments or invoices to Brixen.
- **Money.** Every amount is `Decimal(12,2)` rupees (never a float), and the
  only currency is INR, so there is no currency column. Code that sums many
  amounts (for example the Meesho report) works in paise internally and turns
  the result back into rupees. Moving to integer paise columns would change
  every table and API for no gain while INR is the only currency.
- **Soft deletes.** These models get `deleted_at` instead of a delete, so
  history (sales, payslips, reports) keeps working:
  - companies, users, employees, customers, products and variants
  - departments, work types, units
  - every category model
  - announcements, chats and support tickets

  Finance rows (sales, purchases, payroll, expenses, Meesho data) are kept.
- **Audit.** `activity_logs` records who did what and in which company. It
  has no foreign keys on purpose: history outlives the rows and companies it
  describes.
- **Imports (Meesho).** Re-uploading a file is safe. Each row's primary key
  starts with `company_id` and Meesho's own id, and imports upsert on it:

  | Table | Key |
  |---|---|
  | orders | `(company_id, sub_order_no)` |
  | payments | `(company_id, sub_order_no)` |
  | GST | `(company_id, sub_order_no, gst_kind)` |
  | ads | `(company_id, ad_date, campaign_id, deduction_date)` |
  | product costs | `(company_id, channel, product_key)` |

  The same Meesho order number can belong to two companies without clashing.
  `meesho_uploads` is a log of which files were uploaded; the files
  themselves are not stored.

## Changing the schema

There is no `prisma/migrations`. Changes ship as hand-written SQL in
`prisma/sql/` and are mirrored in `schema.prisma`, so that `prisma db push`
and the SQL produce the same database. Write the SQL to be safe to run twice
and to stop with a clear message if existing data would break it.

### 2026-12-05_company_scoping.sql

This migration applies rules 1 and 2 to the existing database.

1. **Preflight.** If any existing row already points across companies, or
   can't be given a company, the migration stops with a list of those rows
   and changes nothing.
2. **Backfill.** It fills a missing `company_id` on `sale_items`,
   `support_ticket_messages` and `chat_messages` from each row's parent,
   then makes the column required.
3. **Indexes and keys.** It adds the missing `company_id` indexes and the
   `(company_id, id)` unique keys.
4. **Foreign keys.** It swaps 26 single-column foreign keys for composite
   ones.

There is no downtime. It runs in one transaction. The new indexes are built
without `CONCURRENTLY` (not allowed inside a transaction), which takes
seconds at the current table sizes.

**Rollout**

1. Back up the database first; a Neon branch is the quickest way.
2. Run the SQL on that branch, then on production:
   `psql "$DIRECT_URL" -f prisma/sql/2026-12-05_company_scoping.sql`.
   If the preflight reports rows, fix them and run it again.
3. Deploy the backend. Render regenerates the Prisma client from
   `schema.prisma`.

The order of steps 2 and 3 doesn't matter: the old code already sets
`company_id` everywhere, and the new code doesn't rely on the new keys.
Running the SQL first is the safer order.
