import { chromium, firefox, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { newOperator } from './store.js';
import { defaults } from './model.js';
import { serve } from './proxy-server.js';
import { readObservation, modelVisits } from './insights.js';
const dir = process.env.EVIDENCE_DIR || 'test-results/managed';
await mkdir(dir, { recursive: true });
const users = [newOperator(), { ...newOperator(), name: 'analyst', role: 'viewer' }];
const capture = 'examples/example.com-observation.json';
const site = readObservation(JSON.parse(await readFile(capture)));
assert.equal(site.origin, 'https://example.com');
assert.equal(site.synthetic, true);
const app = await serve({ users });
async function operate(route, body = {}) {
  const res = await fetch(app.origin + '/api/' + route, {
    method: 'POST',
    headers: {
      origin: app.origin,
      'x-load-lab': 'dashboard',
      'content-type': 'application/json',
      authorization: 'Bearer ' + users[0].key,
    },
    body: JSON.stringify(body),
  });
  assert.equal(res.ok, true);
  return res.json();
}
try {
  for (const name of (process.env.BROWSERS || 'chromium').split(',')) {
    const browser = await { chromium, firefox, webkit }[name].launch({
      headless: true,
      ...(name === 'chromium' ? { args: ['--mute-audio'] } : {}),
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(7000);
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('request', (r) => {
        if (!r.url().startsWith(app.origin + '/') && !r.url().startsWith('blob:')) errors.push(r.url());
      });
      const id = (n) => page.locator('#' + n);
      const click = (n) => id(n).click();
      const shot = async (label) => {
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), label);
        await page.screenshot({ path: dir + '/' + name + '-' + label + '.png', fullPage: true });
      };
      const login = async (key) => {
        await id('key').fill(key);
        await page.getByText('Open workspace', { exact: true }).click();
      };
      await page.goto(app.origin);
      await login('invalid');
      await page.getByText(/Access key rejected/).waitFor();
      await login(users[1].key);
      await id('sites').waitFor();
      assert.ok(await id('start').isHidden());
      await click('sites');
      await click('sample');
      await page.getByText(new URL(site.origin).host, { exact: true }).waitFor();
      assert.equal(await id('observationKind').textContent(), 'Synthetic sample');
      await shot('observation');
      await id('capture').setInputFiles({
        name: 'visit.json',
        mimeType: 'application/json',
        buffer: await readFile(capture),
      });
      await page.waitForFunction(() => !document.getElementById('downloadSite').disabled);
      await page.getByText(new URL(site.origin).host, { exact: true }).waitFor();
      assert.equal(await id('observationKind').textContent(), 'Synthetic sample');
      for (const pattern of ['random', 'ramp', 'burst', 'steady']) {
        await id('shape').selectOption(pattern);
        const pending = page.waitForEvent('download');
        await click('downloadSite');
        const raw = await readFile(await (await pending).path(), 'utf8');
        const report = JSON.parse(raw);
        assert.deepEqual(report.observation, site);
        assert.deepEqual(
          report.estimate,
          modelVisits(site, { pattern, users: 8, duration: 30, think: 600 }),
        );
        assert.equal(raw.includes(users[1].key), false);
        if (name === 'chromium') await writeFile(dir + '/' + pattern + '.json', raw);
      }
      await page.setViewportSize({ width: 320, height: 680 });
      await click('sample');
      await page.waitForFunction(() => !document.getElementById('downloadSite').disabled);
      await page.waitForFunction(
        () => document.getElementById('siteOrigin').getBoundingClientRect().top < 500,
      );
      await shot('mobile');
      await page.locator('#secondsTable summary').click();
      assert.equal(await page.locator('#values tr').count(), 30);
      assert.equal(await page.locator('#values tr').nth(5).locator('td').last().textContent(), '8');
      await id('capture').setInputFiles({
        name: 'bad.har',
        mimeType: 'application/json',
        buffer: Buffer.from('{"secret":"hidden"}'),
      });
      await id('fileError').waitFor();
      assert.ok(await id('downloadSite').isDisabled());
      await page.setViewportSize({ width: 1440, height: 900 });
      const previous = await operate('runs', defaults);
      await operate('runs/' + previous.id + '/stop');
      await click('history');
      await page.locator('#runs button').first().waitFor();
      const live = await operate('runs', { ...defaults, duration: 30 });
      await page.getByText('Live run', { exact: true }).waitFor();
      assert.equal(await id('title').textContent(), 'Run history');
      await page.locator('#runs button').first().click();
      await page.waitForResponse((r) => r.url().endsWith('/api/status'));
      assert.equal(await id('title').textContent(), 'Test report');
      await click('workspace');
      await page.getByText('Running', { exact: true }).waitFor();
      assert.ok(await id('stop').isHidden());
      await operate('runs/' + live.id + '/stop');
      await click('account');
      assert.equal(await page.getByText('Download audit log').count(), 0);
      await page.getByText('Sign out', { exact: true }).click();
      await id('key').waitFor();
      await login(users[0].key);
      await page.getByText('Operator', { exact: true }).waitFor();
      if (await id('reset').isVisible()) await click('reset');
      await id('start').waitFor();
      await click('start');
      await page.getByText('Running', { exact: true }).waitFor();
      await click('stop');
      await page.getByText('Stopped', { exact: true }).waitFor();
      await click('account');
      const audit = page.waitForEvent('download');
      await page.getByText('Download audit log', { exact: true }).click();
      const record = JSON.parse(await readFile(await (await audit).path(), 'utf8'));
      assert.ok(record.some((e) => e.action === 'stopped' && e.actor === 'operator'));
      assert.deepEqual(errors, []);
      console.log(
        name,
        'passed: sign-in, denial, viewer, offline import, 4 models, export, logout, operator, audit',
      );
    } finally {
      await browser.close();
    }
  }
} finally {
  await app.close();
}
