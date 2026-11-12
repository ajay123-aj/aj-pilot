import path from 'node:path';
import express from 'express';
import { config, ROOT } from './config.js';
import { initDb, scalar, all, logActivity } from './db/index.js';
import { confirmEmail } from './lib/verification.js';
import { handleWebhook as handleRazorpayWebhook, PaymentError } from './lib/razorpay.js';
import { importSqliteIfPresent } from './db/importSqlite.js';
import { serversRouter } from './routes/servers.js';
import { credentialsRouter } from './routes/credentials.js';
import { dbEnginesRouter } from './routes/dbEngines.js';
import { gitOauthRouter } from './routes/gitOauth.js';
import { runnersRouter } from './routes/runners.js';
import { installsRouter } from './routes/installs.js';
import { appsRouter, deployNow } from './routes/apps.js';
import { configureAutoDeploy, startAutoDeployPoller, handleAppWebhook } from './lib/autoDeploy.js';
import { environmentsRouter } from './routes/environments.js';
import { authRouter } from './routes/auth.js';
import { teamRouter } from './routes/team.js';
import { platformRouter, publicPlan } from './routes/platform.js';
import { billingRouter } from './routes/billing.js';
import { requirePlan, enforceLimits, DB_PROVIDERS, FREE_TRIAL_DAYS, blockIfExpired, trialState, currentSubscription } from './lib/plans.js';
import { submitLead } from './routes/leads.js';
import { renderLanding, robotsTxt, sitemapXml } from './lib/landing.js';
import { renderDocsHome, renderDoc } from './lib/docsPage.js';
import { setupOptionsFrom, buildSetupScript } from './lib/setupScript.js';
import { markInterruptedInstalls } from './lib/installJobs.js';
import { renderTerms } from './lib/terms.js';
import { docsFor } from './lib/docs.js';
import { ensureSuperAdmin } from './lib/superAdmin.js';
import { attachUser, requireAuth, requireOrg, guardMutations } from './lib/authGuard.js';
import { startHealthMonitor } from './lib/healthMonitor.js';
import { startMetricsRecorder } from './lib/metrics.js';
import { connectorsRouter } from './routes/connectors.js';
import { attachConnectorHub } from './lib/connectorHub.js';
import { TERMINAL_PATH, handleTerminalUpgrade } from './lib/terminal.js';
import { securityHeaders, sameOriginOnly } from './lib/security.js';

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', true);
app.use(securityHeaders);

// File uploads to a server arrive base64-encoded (a 50 MB file is ~67 MB of JSON);
// everything else keeps the small limit.
const smallJson = express.json({
  limit: '2mb',
  // Webhook deliveries keep their exact bytes: GitHub's signature is over those.
  verify: (req, res, buf) => { if (req.url.startsWith('/api/hooks/')) req.rawBody = buf; },
});
const uploadJson = express.json({ limit: '70mb' });
const isUpload = (req) => /^\/api\/servers\/\d+\/files\/upload$/.test(req.path);
// The big parser waits until the session is known (below), so strangers cannot make the panel chew 70 MB.
app.use((req, res, next) => (isUpload(req) ? next() : smallJson(req, res, next)));
// The public page is rendered on the server so search engines see prices, answers and structured data.
app.get(['/', '/index.html'], async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(await renderLanding(req));
  } catch (err) { next(err); }
});
// The documentation, public and server-rendered like the home page.
app.get(['/docs', '/docs/'], (req, res) => res.set('Cache-Control', 'no-cache').type('html').send(renderDocsHome(req)));
app.get('/docs/:slug', (req, res) => {
  const html = renderDoc(req, req.params.slug);
  if (!html) return res.redirect(302, '/docs');
  res.set('Cache-Control', 'no-cache').type('html').send(html);
});
// The link in the "verify your email" message: confirm, then back to the sign-in card saying how it went.
app.get('/verify-email', async (req, res, next) => {
  try {
    const { result, user } = await confirmEmail(String(req.query.token || ''));
    if (result === 'verified') await logActivity('user', user.id, 'email_verified', `${user.name} verified ${user.email}`);
    const params = new URLSearchParams({ verify: result });
    if (user && result !== 'invalid') params.set('email', user.email);
    res.set('Cache-Control', 'no-store').redirect(302, `/?${params}#signin`);
  } catch (err) { next(err); }
});
app.get('/terms', (req, res) => res.set('Cache-Control', 'no-cache').type('html').send(renderTerms(req)));
// The machine setup file, public: the home page and docs link it, and a new machine fetches it with curl.
// It holds no secrets — only the options in the query, checked the same way as the signed-in download.
app.get('/setup/aj-pilot-setup.sh', (req, res) => {
  const opts = setupOptionsFrom(req.query);
  if (opts.error) return res.status(400).type('text/plain').send(`${opts.error}\n`);
  res.set({
    'Content-Type': 'text/x-shellscript; charset=utf-8',
    'Content-Disposition': 'attachment; filename="aj-pilot-setup.sh"',
    'Cache-Control': 'no-cache',
  }).send(buildSetupScript(opts.value));
});
app.get('/robots.txt', (req, res) => res.type('text/plain').send(robotsTxt(req)));
app.get('/sitemap.xml', (req, res) => res.type('application/xml').send(sitemapXml(req)));

// no-cache: the browser keeps its copy but asks every time whether it changed
// (a cheap 304 when not). Without it, an updated app.js can go unseen for hours.
app.use(express.static(path.join(ROOT, 'public'), {
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
}));

// The browser terminal (xterm.js), served from node_modules so it needs no outside CDN.
for (const pkg of ['xterm', 'addon-fit']) {
  app.use(`/vendor/${pkg}`, express.static(path.join(ROOT, 'node_modules', '@xterm', pkg), { maxAge: '7d' }));
}

// Everything under /api knows who is asking; most of it then insists on it.
// GitHub, GitLab and Bitbucket call this when a branch changes — no session; the token in the address is the key.
app.post('/api/hooks/apps/:token', handleAppWebhook);
// Razorpay tells us about payments here; the signature over the raw body is the key.
app.post('/api/hooks/razorpay', async (req, res) => {
  try {
    if (!req.rawBody) return res.status(400).json({ error: 'No body' });
    const result = await handleRazorpayWebhook(req.rawBody, req.headers['x-razorpay-signature']);
    res.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof PaymentError) return res.status(err.status).json({ error: err.message });
    console.error('[razorpay] webhook failed:', err.message);
    // A 5xx makes Razorpay retry later, which is what we want if the database blinked.
    res.status(500).json({ error: 'Could not process the event' });
  }
});

app.use('/api', sameOriginOnly, attachUser);
app.use('/api/auth', authRouter);

/** The plans shown on the pricing section of the landing page — public, no sign-in. */
app.get('/api/public/plans', async (req, res, next) => {
  try {
    const rows = await all("SELECT * FROM plans WHERE status = 'active' AND is_public = 1 ORDER BY sort_order, price_monthly");
    res.json({ plans: rows.map(publicPlan), trialDays: FREE_TRIAL_DAYS });
  } catch (err) { next(err); }
});

/** The landing page's "Get started" form — public, rate-limited. */
app.post('/api/public/leads', submitLead);

/** The guides for the Docs page inside the app; super-admin guides come from /api/platform/docs. */
app.get('/api/public/docs', (req, res) => res.json({ docs: docsFor() }));

app.get('/api/health', async (req, res, next) => {
  try {
    if (!req.user) return res.json({ ok: true, signedIn: false });
    // An organisation whose plan has ended sees no counts either — only that it must renew.
    if (req.user.role !== 'super_admin' && req.orgId && trialState(await currentSubscription(req.orgId))?.expired) {
      return res.json({ ok: true, signedIn: true, planExpired: true, organisation: req.organisation?.name || null });
    }
    res.json({
      ok: true,
      signedIn: true,
      servers: Number(await scalar('SELECT COUNT(*) FROM servers WHERE org_id = ?', [req.orgId])),
      credentials: Number(await scalar('SELECT COUNT(*) FROM credentials WHERE org_id = ?', [req.orgId])),
      runners: Number(await scalar('SELECT COUNT(*) FROM runners WHERE org_id = ?', [req.orgId])),
      organisation: req.organisation?.name || null,
      // Where the panel's own database lives is for the platform owner only.
      ...(req.user.role === 'super_admin' ? { database: `${config.db.user}@${config.db.host}:${config.db.port}/${config.db.database}` } : {}),
      uptimeSeconds: Math.round(process.uptime()),
    });
  } catch (err) { next(err); }
});

// From here on a session is required, and a role decides what may be changed.
app.use('/api', requireAuth, guardMutations);
app.use((req, res, next) => (isUpload(req) ? uploadJson(req, res, next) : next()));

app.get('/api/activity', blockIfExpired, async (req, res, next) => {
  try {
    // On the platform a super admin sees what happened everywhere.
    if (!req.orgId && req.user.role === 'super_admin') {
      return res.json(await all(
        `SELECT a.*, u.name AS user_name, o.name AS org_name FROM activity_log a
           LEFT JOIN users u ON u.id = a.user_id LEFT JOIN organisations o ON o.id = a.org_id
          ORDER BY a.id DESC LIMIT 100`
      ));
    }
    res.json(await all(
      `SELECT a.*, u.name AS user_name FROM activity_log a
         LEFT JOIN users u ON u.id = a.user_id
        WHERE a.org_id = ?
        ORDER BY a.id DESC LIMIT 50`,
      [req.orgId]
    ));
  } catch (err) { next(err); }
});

// One more of any of these counts against the plan's limits.
app.use('/api', enforceLimits([
  ['POST', /^\/servers$/, 'servers'],
  ['POST', /^\/apps$/, 'apps'],
  ['POST', /^\/apps$/, 'domains', (req) => ['true', 'on', true].includes(req.body?.domain_enabled)],
  ['POST', /^\/apps\/\d+\/domains$/, 'domains'],
  ['POST', /^\/credentials$/, 'databases', (req) => DB_PROVIDERS.includes(String(req.body?.provider || '').trim())],
  ['POST', /^\/team\/members$/, 'users'],
]));
app.use('/api/team', blockIfExpired, teamRouter);
app.use('/api/platform', platformRouter);
app.use('/api/billing', billingRouter);

// Everything below belongs to a client organisation: it has to be open, and on a plan.
const inOrg = [requireOrg, requirePlan];
app.use('/api/servers', inOrg, serversRouter);
app.use('/api/connectors', inOrg, connectorsRouter);
app.use('/api/credentials', inOrg, dbEnginesRouter);
app.use('/api/credentials', inOrg, credentialsRouter);
app.use('/api/runners', inOrg, runnersRouter);
app.use('/api/installs', inOrg, installsRouter);
app.use('/api/apps', inOrg, appsRouter);
app.use('/api/environments', inOrg, environmentsRouter);
app.use('/api/git/oauth', inOrg, gitOauthRouter);

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.use((err, req, res, next) => {
  // A body that is too big or not JSON is the caller's mistake, not ours.
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'The request is too large' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request body is not valid JSON' });
  console.error('[error]', err);
  // The panel's own database errors (SQL text, table names) stay in the log, not in the browser.
  const internal = err.code && /^(ER_|PROTOCOL_)/.test(String(err.code));
  res.status(500).json({ error: internal ? 'Internal server error' : (err.message || 'Internal server error') });
});

async function start() {
  try {
    await initDb();
  } catch (err) {
    console.error(`\n  Cannot start: ${err.message}\n`);
    console.error('  Set DB_HOST, DB_PORT, DB_USER, DB_PASSWORD and DB_NAME in your .env file.');
    console.error('  A throwaway MySQL for testing:');
    console.error('    docker run -d --name aj-pilot-db -e MYSQL_ROOT_PASSWORD=secret -p 3306:3306 mysql:8\n');
    process.exit(1);
  }

  await importSqliteIfPresent();
  await ensureSuperAdmin().catch((err) => console.error('[super admin] could not apply SUPER_ADMIN_* from .env:', err.message));
  // An install that was running when the panel stopped can no longer be followed.
  await markInterruptedInstalls().catch((err) => console.error('[installs] could not mark interrupted installs:', err.message));

  const server = app.listen(config.port, config.host, () => {
    console.log(`\n  AJ Pilot — autopilot for your servers`);
    console.log(`  → http://localhost:${config.port}`);
    console.log(`  DB: ${config.db.user}@${config.db.host}:${config.db.port}/${config.db.database}`);
    startHealthMonitor();
    startMetricsRecorder();
    configureAutoDeploy({ deploy: deployNow });
    startAutoDeployPoller();
    console.log('');
  });
  // Connectors on people's PCs dial in here over a WebSocket, and so does the server page's terminal.
  attachConnectorHub(server, { [TERMINAL_PATH]: handleTerminalUpgrade });
}

start();
