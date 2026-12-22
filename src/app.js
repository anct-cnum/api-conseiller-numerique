const compress = require('compression');
const helmet = require('helmet');
const cors = require('cors');
const logger = require('./logger');
const Sentry = require('@sentry/node');

const feathers = require('@feathersjs/feathers');
const configuration = require('@feathersjs/configuration');
const config = configuration();
const express = require('@feathersjs/express');

const favicon = require('serve-favicon');
const path = require('path');

const middleware = require('./middleware');
const services = require('./services');
const appHooks = require('./app.hooks');
const channels = require('./channels');

const authentication = require('./authentication');

const mongodb = require('./mongodb');

if (config().sentry.enabled === 'true') {
  Sentry.init({
    dsn: config().sentry.dsn,
    environment: config().sentry.environment,
    tracesSampleRate: parseFloat(config().sentry.traceSampleRate),
    beforeSend(event, hint) {
      const error = hint.originalException;
      if (error?.code === 401 || error?.code === 404 || error?.code === 403) {
        return null;
      }
      return event;
    },
  });
}

const app = express(feathers());

app.configure(config);

if (config().sentry.enabled === 'true') {
  app.set('sentry', Sentry);
} else {
  app.set('sentry', { captureException: () => { } });
}

app.use(helmet({
  contentSecurityPolicy: false
}));

const corsOptions = {
  origin: app.get('cors').whitelist,
  optionsSuccessStatus: 200 // some legacy browsers (IE11, various SmartTVs) choke on 204
};

app.use(cors(corsOptions));
app.use(compress());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(favicon(path.join(__dirname, '../public', 'favicon.ico')));

app.get('/.well-known/security.txt', (req, res) => {
  res.type('text/plain').sendFile(path.join(__dirname, '../public/.well-known/security.txt'));
});

app.configure(express.rest());

app.use((req, res, next) => {
  req.feathers.ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  next();
});


app.configure(mongodb);

app.configure(middleware);
app.configure(authentication);
app.configure(services);
app.configure(channels);

if (config().sentry.enabled === 'true') {
  Sentry.setupExpressErrorHandler(app);
}

app.use(express.notFound());
app.use(express.errorHandler({ logger }));

app.hooks(appHooks);

module.exports = app;
