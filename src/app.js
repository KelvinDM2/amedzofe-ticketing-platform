require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');

const ordersRouter = require('./routes/orders');
const redemptionRouter = require('./routes/redemption');
const ratesRouter = require('./routes/rates');
const paymentsRouter = require('./routes/payments');
const momoWebhookRouter = require('./routes/momoWebhook');
const reconciliationRouter = require('./routes/reconciliation');
const retailRouter = require('./routes/retail');
const bundlesRouter = require('./routes/bundles');
const reportsRouter = require('./routes/reports');
const authRouter = require('./routes/auth');
const staffRouter = require('./routes/staff');
const catalogRouter = require('./routes/catalog');
const shiftRouter = require('./routes/shift');
const rolePermissionsRouter = require('./routes/rolePermissions');

const app = express();
app.use(express.json());

// Cashier and admin static front-ends -- plain HTML/JS, no build step.
app.use('/cashier', express.static(path.join(__dirname, '..', 'public', 'cashier')));
app.use('/admin', express.static(path.join(__dirname, '..', 'public', 'admin')));
// Shared images/fonts referenced by both UIs (e.g. /assets/login-bg.jpg).
app.use('/assets', express.static(path.join(__dirname, '..', 'public', 'assets')));
// Role-selector landing page (public/index.html) and anything else placed
// directly under public/ -- mounted after the more specific prefixes above,
// so it only ever serves what those didn't already handle.
app.use(express.static(path.join(__dirname, '..', 'public')));

app.use(authRouter);
app.use(staffRouter);
app.use(catalogRouter);
app.use(shiftRouter);
app.use(rolePermissionsRouter);
app.use(ordersRouter);
app.use(redemptionRouter);
app.use(ratesRouter);
app.use(paymentsRouter);
app.use(momoWebhookRouter);
app.use(reconciliationRouter);
app.use(retailRouter);
app.use(bundlesRouter);
app.use(reportsRouter);

// Lets ops fetch the current signing public key to provision a new scanning
// device without touching the database.
app.get('/public-key', (req, res) => {
  const pubPath = process.env.TICKET_SIGNING_PUBLIC_KEY_PATH || path.join(__dirname, '..', 'keys', 'public.pem');
  res.type('text/plain').send(fs.readFileSync(pubPath, 'utf8'));
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message });
});

const port = process.env.PORT || 3000;
if (require.main === module) {
  app.listen(port, () => console.log(`Amedzofe ticketing API listening on :${port}`));
}

module.exports = app;
