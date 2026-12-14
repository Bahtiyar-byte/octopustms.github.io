// Read-only production smoke test. Prints one line per check: PASS/FAIL name: detail.
const { chromium, request } = require('playwright');
const fs = require('fs');

const API = process.env.API || 'https://api.octopustms.com';
const APP = process.env.APP || 'https://app.octopustms.com';
const SITE = 'https://octopustms.com';
const TAG = process.env.TAG || 'prod';
const apiHost = new URL(API).host;
const fake = `smoke-${Date.now()}@example.invalid`;
const results = [];
const log = (ok, name, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${String(detail).replace(/\s+/g, ' ').slice(0, 300)}`);
};

(async () => {
  fs.mkdirSync('shots', { recursive: true });
  const http = await request.newContext({ ignoreHTTPSErrors: false, timeout: 20000 });

  // 1. API health
  try {
    const r = await http.get(`${API}/actuator/health`);
    const body = await r.text();
    log(r.status() === 200 && body.includes('UP'), 'api health', `${r.status()} ${body}`);
  } catch (e) { log(false, 'api health', e.message); }

  // 2. Database read through the API
  try {
    const r = await http.post(`${API}/api/auth/check-unique`, { data: { field: 'email', value: fake } });
    const body = await r.text();
    log(r.status() === 200 && body.includes('"available":true'), 'api check-unique (db read)', `${r.status()} ${body}`);
  } catch (e) { log(false, 'api check-unique (db read)', e.message); }

  // 3. Login with a made-up account must be rejected cleanly (4xx, not 5xx)
  try {
    const r = await http.post(`${API}/api/auth/login`, { data: { email: fake, password: 'not-a-real-password-1A!' } });
    const body = await r.text();
    log(r.status() >= 400 && r.status() < 500, 'api bad login rejected', `${r.status()} ${body}`);
  } catch (e) { log(false, 'api bad login rejected', e.message); }

  // 4. CORS from the app origin
  try {
    const r = await http.fetch(`${API}/api/auth/login`, {
      method: 'OPTIONS',
      headers: { Origin: APP, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
    });
    const allow = r.headers()['access-control-allow-origin'] || '';
    log(allow === APP || allow === '*', 'api cors for app origin', `${r.status()} allow-origin=${allow}`);
  } catch (e) { log(false, 'api cors for app origin', e.message); }

  // 5. Website links to signup
  try {
    const r = await http.get(`${SITE}/`);
    const html = await r.text();
    const n = (html.match(/app\.octopustms\.com\/register/g) || []).length;
    log(r.status() === 200 && n > 0, 'website up + signup links', `${r.status()} links=${n}`);
  } catch (e) { log(false, 'website up + signup links', e.message); }

  // 6. Browser: register + login pages render, bad login shows an error (proves app -> api works)
  const browser = await chromium.launch();
  for (const [label, viewport] of [['phone', { width: 390, height: 844 }], ['desktop', { width: 1440, height: 900 }]]) {
    const page = await browser.newPage({ viewport });
    const consoleErrors = [];
    const failed = [];
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('response', (r) => { if (r.url().includes(apiHost) && r.status() >= 500) failed.push(`${r.status()} ${r.url()}`); });
    const notFound = [];
    page.on('response', (r) => { if (r.status() === 404) notFound.push(r.url()); });
    page.on('requestfailed', (r) => { if (r.url().includes(apiHost)) failed.push(`failed ${r.url()} ${r.failure()?.errorText}`); });
    try {
      await page.goto(`${APP}/register`, { waitUntil: 'networkidle', timeout: 45000 });
      await page.screenshot({ path: `shots/${TAG}-${label}-register.png`, fullPage: true });
      const inputs = await page.locator('input').count();
      log(inputs > 0, `${label} register page renders`, `inputs=${inputs} title=${await page.title()}`);

      await page.goto(`${APP}/login`, { waitUntil: 'networkidle', timeout: 45000 });
      await page.locator('input[type="email"], input[name="email"], input[autocomplete="username"]').first().fill(fake);
      await page.locator('input[type="password"]').first().fill('not-a-real-password-1A!');
      const [resp] = await Promise.all([
        page.waitForResponse((r) => r.url().includes('/api/auth/login'), { timeout: 20000 }).catch(() => null),
        page.locator('button[type="submit"]').first().click(),
      ]);
      await page.waitForTimeout(2500);
      await page.screenshot({ path: `shots/${TAG}-${label}-login-bad.png`, fullPage: true });
      const status = resp ? resp.status() : 'no response';
      log(resp && status >= 400 && status < 500, `${label} login form reaches api`, `login status=${status}`);
    } catch (e) {
      await page.screenshot({ path: `shots/${TAG}-${label}-error.png`, fullPage: true }).catch(() => {});
      log(false, `${label} browser flow`, e.message);
    }
    try {
      await page.goto(`${APP}/admin`, { waitUntil: 'networkidle', timeout: 45000 });
      await page.waitForTimeout(1500);
      await page.screenshot({ path: `shots/${TAG}-${label}-admin.png`, fullPage: true });
      log(true, `${label} admin url opens`, `landed on ${page.url()}`);
    } catch (e) { log(false, `${label} admin url opens`, e.message); }
    if (notFound.length) console.log(`INFO ${label} 404s: ${[...new Set(notFound)].slice(0, 6).join(' | ')}`);
    log(failed.length === 0, `${label} no api 5xx/network failures`, failed.join(' | ') || 'none');
    if (consoleErrors.length) console.log(`INFO ${label} console errors: ${consoleErrors.slice(0, 5).join(' | ').slice(0, 500)}`);
    await page.close();
  }
  await browser.close();

  const passed = results.filter(Boolean).length;
  console.log(`SUMMARY ${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
})();
