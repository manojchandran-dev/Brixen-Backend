const multer = require('multer');
const { Prisma } = require('@prisma/client');

// Database refusals that are the caller's fault, not the server's.
//  P2025: the row to change isn't there (or isn't this company's).
//  P2003: a link points at a row that doesn't exist or belongs to another
//         company (the (company_id, id) foreign keys refuse cross-company
//         links). The message never names the other company's data.
const PRISMA_STATUS = {
  P2025: [404, 'Not found'],
  P2003: [400, 'A linked record was not found in your company'],
};

function errorHandler(err, req, res, next) {
  let status = err instanceof multer.MulterError ? 400 : err.status || 500;
  let message = err.message || 'Internal Server Error';
  if (err instanceof Prisma.PrismaClientKnownRequestError && PRISMA_STATUS[err.code] && !err.status) {
    [status, message] = PRISMA_STATUS[err.code];
  }
  // Only real server errors get a stack trace; 4xx are expected (bad input).
  if (status >= 500) console.error(err.stack);
  res.status(status).json({ success: false, message });
}

module.exports = errorHandler;
