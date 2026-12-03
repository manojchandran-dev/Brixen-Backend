const express = require('express');
const cors = require('cors');
const routes = require('./routes');
const errorHandler = require('./middleware/error.middleware');
const rejectNullBytes = require('./middleware/rejectNullBytes.middleware');

const app = express();

// When the app last made a request (keep-alive pings don't count): the
// scheduler in index.js runs often only while the app is in use.
app.locals.lastUsedAt = Date.now();
app.use((req, res, next) => {
  if (req.path !== '/api/ping') app.locals.lastUsedAt = Date.now();
  next();
});

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(rejectNullBytes);

app.use('/api', routes);
app.use(errorHandler);

module.exports = app;
