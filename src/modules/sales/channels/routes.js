const { Router } = require('express');
const multer = require('multer');
const asyncHandler = require('../../../middleware/asyncHandler');
const { success } = require('../../../core/responses/apiResponse');
const { parseCompanyId } = require('../../../utils/companyScope');
const { ChannelError } = require('./errors');
const meesho = require('./meesho/service');

// Online sales channels (Meesho now; Flipkart and Amazon later). Mounted at
// /sales/channels with the Sales permission. A channel is a service with
// uploadOrders, uploadPayments, report and lastUploads: adding one means
// adding its parser and service here, not new routes.
//   POST /:channel/orders                 multipart "file"; ?preview=1 parses only
//   POST /:channel/payments?kind=paid|upcoming   same
//   POST /:channel/ads                    the Ads cost file, same
//   POST /:channel/files                  multipart "files" (up to 20, .xlsx/.csv):
//                                         any of the above and the GST report,
//                                         each file's kind found from its contents
//   GET  /:channel/report
//   GET  /:channel/orders?offset=&limit=&search=&status=&payment=&type=&from=&to=&today=
//                                         one page of orders (10 by default)
//   GET  /:channel/uploads                last upload of each kind
const CHANNELS = { meesho };
const COMING_SOON = { flipkart: 'Flipkart', amazon: 'Amazon' };

const MAX_BYTES = 10 * 1024 * 1024;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter(req, file, cb) {
    if (!/\.(csv|xlsx)$/i.test(file.originalname)) {
      return cb(new ChannelError('Only .csv or .xlsx files can be uploaded'));
    }
    cb(null, true);
  },
});

// Several files at once: .xlsx or .csv only (a .zip is refused: upload the
// files inside it).
const MAX_FILES = 20;
const uploadMany = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: MAX_FILES },
  fileFilter(req, file, cb) {
    if (/\.zip$/i.test(file.originalname)) {
      return cb(
        new ChannelError(`${file.originalname}: zip files are not accepted. Open it and upload the .xlsx or .csv files inside.`)
      );
    }
    if (!/\.(csv|xlsx)$/i.test(file.originalname)) {
      return cb(new ChannelError(`${file.originalname}: only .xlsx or .csv files can be uploaded`));
    }
    cb(null, true);
  },
});

function manyFiles(req, res, next) {
  uploadMany.array('files', MAX_FILES)(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      const msg = {
        LIMIT_FILE_SIZE: 'A file is over 10 MB',
        LIMIT_FILE_COUNT: `At most ${MAX_FILES} files at once`,
        LIMIT_UNEXPECTED_FILE: `At most ${MAX_FILES} files at once`,
      }[err.code];
      return next(new ChannelError(msg ?? err.message));
    }
    if (err) return next(err);
    if (!req.files?.length) return next(new ChannelError('Choose at least one file (form field "files")'));
    next();
  });
}

// The one uploaded file, with multer's errors in plain words.
function singleFile(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      return next(new ChannelError(err.code === 'LIMIT_FILE_SIZE' ? 'The file is over 10 MB' : err.message));
    }
    if (err) return next(err);
    if (!req.file) return next(new ChannelError('Choose a file to upload (form field "file")'));
    next();
  });
}

function channelOf(req) {
  const name = String(req.params.channel).toLowerCase();
  if (CHANNELS[name]) return CHANNELS[name];
  if (COMING_SOON[name]) throw new ChannelError(`${COMING_SOON[name]} upload support will be added soon`);
  throw new ChannelError(`Unknown sales channel: ${req.params.channel}`, 404);
}

function companyOf(req) {
  const company_id = parseCompanyId(req.query.company_id);
  if (!company_id) throw new ChannelError('company_id is required and must be a positive integer');
  return company_id;
}

const preview = (req) => ['1', 'true'].includes(String(req.query.preview));

const router = Router();

router.post(
  '/:channel/orders',
  asyncHandler(async (req, res, next) => {
    channelOf(req); // before reading the upload
    companyOf(req);
    next();
  }),
  singleFile,
  asyncHandler(async (req, res) =>
    success(res, await channelOf(req).uploadOrders(companyOf(req), req.auth?.userId, req.file, { preview: preview(req) }))
  )
);

router.post(
  '/:channel/payments',
  asyncHandler(async (req, res, next) => {
    channelOf(req);
    companyOf(req);
    next();
  }),
  singleFile,
  asyncHandler(async (req, res) =>
    success(
      res,
      await channelOf(req).uploadPayments(companyOf(req), req.auth?.userId, req.file, {
        kind: String(req.query.kind ?? ''),
        preview: preview(req),
      })
    )
  )
);

router.post(
  '/:channel/ads',
  asyncHandler(async (req, res, next) => {
    channelOf(req);
    companyOf(req);
    next();
  }),
  singleFile,
  asyncHandler(async (req, res) =>
    success(res, await channelOf(req).uploadAds(companyOf(req), req.auth?.userId, req.file, { preview: preview(req) }))
  )
);

router.post(
  '/:channel/files',
  asyncHandler(async (req, res, next) => {
    channelOf(req);
    companyOf(req);
    next();
  }),
  manyFiles,
  asyncHandler(async (req, res) =>
    success(res, await channelOf(req).uploadFiles(companyOf(req), req.auth?.userId, req.files, { preview: preview(req) }))
  )
);

router.get(
  '/:channel/report',
  asyncHandler(async (req, res) => success(res, await channelOf(req).report(companyOf(req), req.query)))
);

router.get(
  '/:channel/orders',
  asyncHandler(async (req, res) => success(res, await channelOf(req).orders(companyOf(req), req.query)))
);

router.get(
  '/:channel/suggestions',
  asyncHandler(async (req, res) => success(res, await channelOf(req).suggestions(companyOf(req), req.query.today)))
);

router.get(
  '/:channel/uploads',
  asyncHandler(async (req, res) => success(res, await channelOf(req).lastUploads(companyOf(req))))
);

module.exports = router;
