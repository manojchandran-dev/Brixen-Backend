// Database refusals reach the app as 4xx with a message that never leaks
// another company's data; anything else keeps its status (or 500).
const test = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const errorHandler = require('../src/middleware/error.middleware');

function send(err) {
  const out = {};
  const res = {
    status(c) {
      out.status = c;
      return this;
    },
    json(b) {
      out.body = b;
      return this;
    },
  };
  const log = console.error;
  console.error = () => {};
  try {
    errorHandler(err, {}, res, () => {});
  } finally {
    console.error = log;
  }
  return out;
}

const prismaError = (code, message) => new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: Prisma.prismaVersion.client });

test('a cross-company or missing link is a 400 with a safe message', () => {
  const r = send(prismaError('P2003', 'Foreign key constraint failed on the field: `sales_company_id_customer_id_fkey (index)`'));
  assert.equal(r.status, 400);
  assert.equal(r.body.message, 'A linked record was not found in your company');
});

test('a missing row is a 404', () => {
  assert.equal(send(prismaError('P2025', 'Record to update not found.')).status, 404);
});

test('other errors keep their status, or 500', () => {
  assert.equal(send(Object.assign(new Error('bad'), { status: 422 })).status, 422);
  assert.equal(send(new Error('boom')).status, 500);
  assert.equal(send(prismaError('P2002', 'Unique constraint failed')).status, 500);
});
