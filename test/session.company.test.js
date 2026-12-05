// Multi-company: who the caller is, and which company, comes from the
// access token only. A company user can never point a request at another
// company; the company_id every controller reads is the token user's.
const test = require('node:test');
const assert = require('node:assert/strict');
const { signAccessToken } = require('../src/utils/jwt');
const repo = require('../src/modules/auth/repository');
const session = require('../src/middleware/session.middleware');

const USERS = {
  1: { id: 1, user_type: 'company', company_id: 7 },
  2: { id: 2, user_type: 'company', company_id: 8 },
  3: { id: 3, user_type: 'superadmin', company_id: null },
  4: { id: 4, user_type: 'company', company_id: null },
};
repo.users.findById = async (id) => USERS[id] ?? null;

async function run(userId, { query = {}, body = {}, path = '/sales/channels/meesho/report' } = {}) {
  const req = {
    headers: { authorization: `Bearer ${signAccessToken({ id: userId, email: 'x@y.z' })}` },
    query: { ...query },
    body: { ...body },
    path,
    method: 'GET',
  };
  const out = { status: 200, nextCalled: false };
  const res = {
    status(code) {
      out.status = code;
      return this;
    },
    json(b) {
      out.body = b;
      return this;
    },
  };
  await session(req, res, () => {
    out.nextCalled = true;
  });
  return { ...out, req };
}

test("a company user gets their own company, whatever the request says", async () => {
  const r = await run(1);
  assert.equal(r.nextCalled, true);
  assert.equal(r.req.query.company_id, '7');
  assert.equal(r.req.auth.companyId, 7);
});

test("asking for another company's data is refused (query or body)", async () => {
  const q = await run(1, { query: { company_id: '8' } });
  assert.equal(q.nextCalled, false);
  assert.equal(q.status, 403);
  const b = await run(2, { body: { company_id: 7 } });
  assert.equal(b.nextCalled, false);
  assert.equal(b.status, 403);
  // Its own id is fine.
  assert.equal((await run(2, { query: { company_id: '8' } })).nextCalled, true);
});

test('a user without a company, a missing user, or no token gets nothing', async () => {
  assert.equal((await run(4)).status, 403);
  assert.equal((await run(99)).status, 401);
  const res = { status(c) { this.code = c; return this; }, json() { return this; } };
  let called = false;
  await session({ headers: {}, query: {}, body: {} }, res, () => (called = true));
  assert.equal(called, false);
  assert.equal(res.code, 401);
});

test('a superadmin may pick a company (to support any of them)', async () => {
  const r = await run(3, { query: { company_id: '8' } });
  assert.equal(r.nextCalled, true);
  assert.equal(r.req.query.company_id, '8');
  assert.equal(r.req.auth.isSuperadmin, true);
});

test("a company_id in the body is always the caller's own company", async () => {
  const blank = await run(1, { body: { company_id: '' } });
  assert.equal(blank.nextCalled, true);
  assert.equal(blank.req.body.company_id, 7);
  const own = await run(1, { body: { company_id: '7', name: 'x' } });
  assert.equal(own.req.body.company_id, 7);
  // Not added where the request didn't send one.
  assert.equal('company_id' in (await run(1, { body: { name: 'x' } })).req.body, false);
});
