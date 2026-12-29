import { chromium, firefox, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { serve } from './proxy-server.js';

const dir = process.env.EVIDENCE_DIR || 'test-results/enterprise';
await mkdir(dir, { recursive: true });

for (const name of (process.env.BROWSERS || 'chromium').split(',')) {
  const app = await serve();
  const browser = await { chromium, firefox, webkit }[name].launch({
    headless: true,
    ...(name === 'chromium' ? { args: ['--mute-audio'] } : {}),
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, acceptDownloads: true });
    page.setDefaultTimeout(9000);
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('request', (req) => {
      if (!req.url().startsWith(app.origin + '/') && !req.url().startsWith('blob:')) {
        errors.push('External request: ' + req.url());
      }
    });

    const id = (k) => page.locator('#' + k);
    const shot = async (label) => {
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
      assert.ok(overflow, `Horizontal overflow at ${name} ${label}`);
      await page.screenshot({ path: `${dir}/${name}-${label}.png`, fullPage: true });
    };

    await page.goto(app.origin);
    await id('key').fill(app.accessKey);
    await page.locator('#login button').click();
    await page.waitForFunction(() => !document.getElementById('start').disabled);

    // Run two short tests so Overview trend and Compare work with real data
    for (const target of ['store', 'mixed']) {
      await id('target').selectOption(target);
      await id('duration').fill('2');
      await id('start').click();
      await page.waitForFunction(() => document.getElementById('state').textContent === 'Completed');
      if (target === 'mixed') {
        // Check Distribution tab
        await id('distribution').click();
        await page.getByText('Response Time Distribution').waitFor();
        await shot('workspace-distribution');
        // Executive HTML export
        await id('export').click();
        const dl = page.waitForEvent('download');
        await page.getByRole('button', { name: 'Executive report · HTML / Print PDF', exact: true }).click();
        const file = await dl;
        assert.ok(file.suggestedFilename().endsWith('.html'));
      }
      await id('reset').click();
    }

    // Overview page
    await id('navOverview').click();
    await page.getByText('P50 / P95 / P99 Latency Across Runs').waitFor();
    await page.waitForFunction(() => document.getElementById('ovTotalRuns').textContent === '2');
    await shot('overview');

    // Compare page
    await id('navCompare').click();
    await page.waitForFunction(() => document.getElementById('compareBaseline').options.length >= 2);
    await id('runCompareBtn').click();
    await id('compareResult').waitFor();
    await shot('compare');

    // Site analysis waterfall on synthetic sample
    await id('sites').click();
    await id('sample').click();
    await id('waterfallPanel').waitFor();
    await shot('site-waterfall');

    // Monitoring & server telemetry import
    await id('navMonitoring').click();
    await page.waitForFunction(() =>
      document.getElementById('promPreview').textContent.includes('loadlab_storage_healthy 1'),
    );
    await id('telData').fill(
      JSON.stringify([{ timestamp: '2026-12-29T00:00:00Z', cpuPct: 68, memoryPct: 54, dbLatencyMs: 32 }]),
    );
    await page.locator('#telemetryForm button').click();
    await page.getByText(/app-server/).waitFor();
    await shot('monitoring');

    // Admin tabs: Orgs/Projects, Audit & Integrity, Schedules
    await id('navAdmin').click();
    await id('projSlug').fill('portal-qa');
    await id('projName').fill('Portal QA');
    await page.locator('#projectCreateForm button').click();
    await page.getByText('Portal QA').waitFor();
    await id('admTabAudit').click();
    await id('verifyIntegrityBtn').click();
    await page.getByText(/Integrity OK/).waitFor();
    await shot('admin-audit');
    await id('admTabSchedules').click();
    await id('schedName').fill('Weekly Exec Digest');
    await page.locator('#scheduleCreateForm button').click();
    await page.getByText('Weekly Exec Digest').waitFor();

    // Run history search & metadata
    await id('history').click();
    await id('metaReleaseTag').fill('v2.3.0-rc1');
    await page.locator('#reportMetaForm button[type="submit"]').click();
    await page.getByText('Metadata saved.').waitFor();

    // Dark mode + mobile viewports (360x740 and 320x680)
    await id('theme').click();
    await id('navOverview').click();
    await page.setViewportSize({ width: 360, height: 740 });
    await shot('mobile-360-dark');
    await page.setViewportSize({ width: 320, height: 680 });
    await shot('mobile-320-dark');
    await id('theme').click();

    assert.deepEqual(errors, []);
    console.log(name, 'enterprise-e2e passed');
  } finally {
    await browser.close();
    await app.close();
  }
}
