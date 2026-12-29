import { chromium, firefox, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { serve } from './proxy-server.js';
import http from 'node:http';
import { once } from 'node:events';

const target = http
  .createServer((req, res) => {
    res.setHeader('X-Load-Lab', 'allow');
    res.end('Local integration page');
  })
  .listen(0, '127.0.0.1');
await once(target, 'listening');
const app = await serve({ appPort: target.address().port });
const dir = process.env.EVIDENCE_DIR || 'test-results';
const evidence = [];
await mkdir(dir, { recursive: true });
try {
  for (const name of (process.env.BROWSERS || 'chromium').split(',')) {
    const browser = await { chromium, firefox, webkit }[name].launch({
      headless: true,
      ...(name === 'chromium' ? { args: ['--mute-audio'] } : {}),
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, acceptDownloads: true });
      page.setDefaultTimeout(8500);
      const errors = [];
      page.on('pageerror', (err) => errors.push(err.message));
      page.on('request', (req) => {
        if (!req.url().startsWith(app.origin + '/') && !req.url().startsWith('blob:'))
          errors.push(req.url());
      });
      const id = (k) => page.locator('#' + k);
      const click = (k) => id(k).click();
      const button = (label) => page.getByRole('button', { name: label, exact: true }).click();
      const state = (value) =>
        page.waitForFunction((v) => document.getElementById('state').textContent === v, value);
      const shot = async (label) => {
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          'overflow at ' + label,
        );
        await page.screenshot({ path: dir + '/' + name + '-' + label + '.png', fullPage: true });
      };
      async function download(type) {
        await click('export');
        const pending = page.waitForEvent('download');
        await button(type === 'json' ? 'Full report · JSON' : 'All requests · CSV');
        const file = await pending;
        assert.ok(file.suggestedFilename().endsWith('.' + type));
        return readFile(await file.path(), 'utf8');
      }
      await page.goto(app.origin);
      await id('key').fill(app.accessKey);
      await click('login button');
      await page.waitForFunction(() => !document.getElementById('start').disabled);
      await shot('workspace');
      await click('help');
      await page.keyboard.press('Escape');
      await click('history');
      await page
        .getByText('No saved reports yet.')
        .or(page.locator('#runs button').first())
        .first()
        .waitFor();
      await click('workspace');
      if (await id('reset').isVisible()) await click('reset');
      await click('theme');
      await page.reload();
      await page.locator('html.dark').waitFor();
      await click('theme');
      await page.getByText('Online', { exact: true }).waitFor();
      if (await id('reset').isVisible()) await click('reset');
      await click('presets');
      await button('Restore defaults');
      await page.locator('#advanced summary').click();
      await id('method').selectOption('PATCH');
      assert.ok(await id('browse').isDisabled());
      await id('method').selectOption('GET');
      await click('browse');
      await id('budget').fill('1');
      await id('tolerance').fill('0');
      await id('duration').fill('2');
      await click('start');
      await state('Completed');
      assert.equal(await id('verdict').textContent(), 'Failed');
      assert.match(await id('summary').textContent(), /P95 failed/);
      await click('reset');
      await click('presets');
      await button('Restore defaults');
      await page.locator('#advanced summary').click();
      await id('users').fill('13');
      await click('start');
      assert.ok(await id('users').evaluate((e) => !e.validity.valid));
      await id('users').fill('12');
      await id('duration').fill('3');
      await id('think').press('Home');
      await click('presets');
      await button('Save current settings');
      assert.match(await id('notice').textContent(), /Preset saved/);
      await id('users').fill('2');
      await click('presets');
      await button('Load saved settings');
      assert.equal(await id('users').inputValue(), '12');
      for (const [pattern, scenario] of [
        ['steady', 'store'],
        ['ramp', 'mixed'],
        ['burst', 'slow'],
        ['random', 'store'],
        ['steady', 'app'],
      ]) {
        await id('target').selectOption(scenario);
        await page
          .locator('#patterns label')
          .filter({ has: page.locator('[value="' + pattern + '"]') })
          .click();
        if (pattern === 'random') await click('assets');
        if (scenario === 'slow') await page.setViewportSize({ width: 360, height: 740 });
        if (scenario === 'app') await page.setViewportSize({ width: 1440, height: 960 });
        await click('start');
        await state('Running');
        if (scenario === 'mixed') {
          await click('pause');
          await state('Paused');
          await page.reload();
          await state('Paused');
          await click('pause');
          await state('Running');
          await id('view').selectOption('users');
          await id('view').selectOption('latency');
        }
        await state('Completed');
        if (scenario === 'slow') {
          await id('view').selectOption('latency');
          assert.match(await id('series').textContent(), /Gaps mean no samples/);
          const firstX = await page
            .locator('#chart .trace')
            .first()
            .evaluate((el) => el.getPointAtLength(0).x);
          assert.ok(firstX > 38, 'The first second has no samples and must have no latency trace');
          assert.match(await id('summary').textContent(), /Error rate failed100.00%/);
        }
        const report = JSON.parse(await download('json'));
        const csv = (await download('csv')).trim().split(/\r?\n/);
        const { metrics: m, samples, config } = report;
        assert.equal(config.pattern, pattern);
        assert.equal(config.target, scenario);
        assert.equal(report.pending, 0);
        assert.equal(csv.length - 1, samples.length);
        assert.deepEqual(
          csv.slice(1),
          samples.map((s) => [s.seq, s.at, s.path, s.asset, s.status, s.ms, s.bytes, s.pageMs].join(',')),
        );
        const finished = samples.filter((s) => s.status !== 'cancelled');
        assert.equal(m.total, finished.length);
        assert.equal(m.ok, finished.filter((s) => s.status === 200).length);
        assert.equal(m.failed, m.total - m.ok);
        assert.equal(
          m.bytes,
          finished.reduce((sum, s) => sum + s.bytes, 0),
        );
        assert.ok(m.total > 0 && samples.length <= 60);
        const p95 = finished.map((s) => s.ms).sort((a, b) => a - b)[Math.ceil(m.total * 0.95) - 1];
        assert.equal(await id('p95').textContent(), p95 + ' ms');
        assert.equal(await id('total').textContent(), String(m.total));
        assert.equal(m.pass, scenario === 'store' || scenario === 'app');
        assert.equal(await id('verdict').textContent(), m.pass ? 'Passed' : 'Failed');
        if (scenario === 'slow') assert.equal(m.errors.timeout, m.total);
        if (scenario === 'mixed') assert.ok(m.errors['4xx'] > 0 && m.errors['5xx'] > 0);
        if (pattern === 'random') assert.ok(m.assets > 0 && m.pages > 0);
        if (scenario === 'store' && pattern === 'steady')
          assert.ok(samples.some((s) => s.path === '/cart'));
        await shot(pattern + '-' + scenario);
        await click('requests');
        assert.equal(await page.locator('#rows tr').count(), samples.length);
        await shot(pattern + '-' + scenario + '-log');
        await writeFile(
          dir + '/' + name + '-' + pattern + '-' + scenario + '.json',
          JSON.stringify(report, null, 2),
        );
        evidence.push({
          browser: name,
          pattern,
          scenario,
          total: m.total,
          failed: m.failed,
          cancelled: m.cancelled,
          p95,
          pass: m.pass,
        });
        console.log(evidence.at(-1));
        await click('reset');
      }
      await id('target').selectOption('slow');
      await id('duration').fill('3');
      await id('users').fill('1');
      await id('think').press('End');
      await page.setViewportSize({ width: 320, height: 568 });
      await click('start');
      await state('Completed');
      await id('view').selectOption('latency');
      const extent = await page.locator('#chart .trace').evaluate((el) => {
        const box = el.getBBox();
        const width = el.ownerSVGElement.clientWidth;
        return [box.x, box.x + box.width, width];
      });
      assert.ok(extent[0] > 38 && extent[1] < extent[2] - 14, 'P95 leaves both empty seconds blank');
      await shot('sparse');
      await click('reset');
      await id('duration').fill('15');
      await click('start');
      await state('Running');
      await click('stop');
      await state('Stopped');
      await id('view').selectOption('latency');
      assert.match(await id('series').textContent(), /No samples/);
      assert.equal(await page.locator('#chart .trace').count(), 0);
      const ended = JSON.parse(await download('json'));
      assert.equal(ended.metrics.pass, null);
      assert.equal(ended.pending, 0);
      assert.equal(ended.samples.length, ended.metrics.total + ended.metrics.cancelled);
      await click('history');
      await page.locator('#runs button').nth(1).click();
      assert.equal(await id('state').textContent(), 'Completed');
      await click('reset');
      await page.context().setOffline(true);
      await page.getByText('Offline', { exact: true }).waitFor();
      assert.ok(await id('start').isDisabled());
      await page.context().setOffline(false);
      await page.getByText('Online', { exact: true }).waitFor();
      assert.ok(await id('start').isEnabled());
      await page.evaluate(() => {
        Storage.prototype.setItem = () => {
          throw Error('Simulated unavailable storage');
        };
      });
      await click('presets');
      await button('Save current settings');
      assert.match(await id('error').textContent(), /Preset could not be saved/);
      assert.deepEqual(errors, []);
      console.log(name + ' lifecycle, reports and reconnect passed');
    } finally {
      await browser.close();
    }
  }
  await writeFile(dir + '/summary.json', JSON.stringify(evidence, null, 2));
} finally {
  await app.close();
  target.close();
}
