const { Router } = require('express');
const asyncHandler = require('../../../middleware/asyncHandler');
const { success } = require('../../../core/responses/apiResponse');
const { parseCompanyId } = require('../../../utils/companyScope');
const { CostError } = require('./costs');
const service = require('./service');

// Expenses per sales channel, mounted at /expenses/channels with the
// Expenses permission:
//   GET    /:channel/products         products with their saved costs
//   PUT    /:channel/products/:key    { name, items: [{ name, amount, on_return }] }
//   DELETE /:channel/products/:key
//   GET    /:channel/expenses?from=&to=&product=&search=&offset=&limit=
const router = Router();

function companyOf(req) {
  const company_id = parseCompanyId(req.query.company_id);
  if (!company_id) throw new CostError('company_id is required and must be a positive integer');
  return company_id;
}

router.get(
  '/:channel/products',
  asyncHandler(async (req, res) => success(res, await service.products(companyOf(req), req.params.channel)))
);

router.put(
  '/:channel/products/:key',
  asyncHandler(async (req, res) =>
    success(res, await service.saveProduct(companyOf(req), req.params.channel, req.params.key, req.body))
  )
);

router.delete(
  '/:channel/products/:key',
  asyncHandler(async (req, res) =>
    success(res, await service.removeProduct(companyOf(req), req.params.channel, req.params.key))
  )
);

router.get(
  '/:channel/expenses',
  asyncHandler(async (req, res) => success(res, await service.expenses(companyOf(req), req.params.channel, req.query)))
);

module.exports = router;
