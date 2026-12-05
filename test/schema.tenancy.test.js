// Multi-company rules, checked on prisma/schema.prisma itself so a new model
// or relation can't quietly skip them:
//  1. Every model with a company_id is linked to companies and has an index
//     (or unique) that starts with company_id.
//  2. A link between two company-owned models goes through
//     (company_id, x) -> (company_id, id), so the database refuses a row that
//     points at another company's data.
//  3. company_id is required, except where null has a meaning (listed below).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const schema = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8').replace(/\r\n/g, '\n');
const models = {};
for (const m of schema.matchAll(/^model (\w+) \{\n([\s\S]*?)\n\}/gm)) {
  const lines = m[2].split('\n').map((l) => l.replace(/\/\/.*$/, '').trim()).filter(Boolean);
  const fields = {};
  for (const l of lines.filter((l) => !l.startsWith('@@'))) {
    const [name, type] = l.split(/\s+/);
    fields[name] = { type, line: l };
  }
  models[m[1]] = { fields, blocks: lines.filter((l) => l.startsWith('@@')) };
}
const owned = Object.keys(models).filter((n) => models[n].fields.company_id && n !== 'companies');

// company_id may be null here, on purpose.
const NULLABLE = {
  notifications: 'a superadmin notice has no company',
  company_categories: 'null = a global category every company sees',
  activity_logs: 'superadmin actions have no company',
  users: 'a superadmin login belongs to no company',
};
// Company-owned models with no database link to companies, on purpose.
const NO_COMPANY_FK = {
  activity_logs: 'audit history outlives the rows (and companies) it describes',
};

test('the schema has company-owned models to check', () => {
  assert.ok(owned.length > 30, `found ${owned.length}`);
});

test('every company-owned model is linked to companies and indexed by company_id', () => {
  const problems = [];
  for (const n of owned) {
    const { fields, blocks } = models[n];
    const linked = Object.values(fields).some((f) => /@relation\([^)]*fields: \[company_id\]/.test(f.line));
    if (!linked && !NO_COMPANY_FK[n]) problems.push(`${n}: no relation to companies`);
    const indexed =
      /@unique|@id/.test(fields.company_id.line) || blocks.some((b) => /^@@(index|unique|id)\(\[company_id\b/.test(b));
    if (!indexed) problems.push(`${n}: no index starting with company_id`);
  }
  assert.deepEqual(problems, []);
});

test('company_id is required except where null means something', () => {
  const problems = owned.filter((n) => models[n].fields.company_id.type.endsWith('?') && !NULLABLE[n]);
  assert.deepEqual(problems, []);
});

test('links between company-owned models carry company_id on both sides', () => {
  const problems = [];
  for (const n of owned) {
    for (const [name, f] of Object.entries(models[n].fields)) {
      const rel = f.line.match(/@relation\([^)]*fields: \[([^\]]+)\], references: \[([^\]]+)\]/);
      if (!rel) continue;
      const target = f.type.replace(/[?[\]]/g, '');
      if (target === 'companies' || !models[target]?.fields.company_id) continue;
      if (rel[1].split(',')[0].trim() !== 'company_id' || rel[2].split(',')[0].trim() !== 'company_id') {
        problems.push(`${n}.${name} -> ${target} (fields: [${rel[1]}])`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('a parent that children link to has a (company_id, id) unique key', () => {
  const problems = [];
  for (const n of owned) {
    for (const f of Object.values(models[n].fields)) {
      if (!/references: \[company_id, id\]/.test(f.line)) continue;
      const target = f.type.replace(/[?[\]]/g, '');
      if (!models[target].blocks.some((b) => /^@@unique\(\[company_id, id\]/.test(b))) problems.push(target);
    }
  }
  assert.deepEqual([...new Set(problems)], []);
});
