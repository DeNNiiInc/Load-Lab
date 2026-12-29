import { chromium, firefox, webkit } from 'playwright';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { createSocket } from 'node:dgram';
import { Resolver } from 'node:dns/promises';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { serve } from './proxy-server.js';
import { enterprise } from './enterprise.js';
import { dnsTxt } from './domains.js';
const dir = process.env.EVIDENCE_DIR || 'test-results/registry';
await mkdir(dir, { recursive: true });
const temp = await mkdtemp(join(tmpdir(), 'lab-registry-'));
const file = join(temp, 'policy.json'),
  seal = join(temp, 'secret');
const { privateKey, publicKey } = await generateKeyPair('RS256');
const policy = {
  issuer: 'https://id.example.org',
  audience: 'lab-test',
  tenant: 'qa',
  subjects: [{ name: 'casey', role: 'operator', sub: 'test' }],
  jwks: { keys: [await exportJWK(publicKey)] },
};
await writeFile(file, JSON.stringify(policy));
await writeFile(seal, randomBytes(32).toString('hex'));
const token = await new SignJWT({ tid: 'qa', sub: 'test', iss: policy.issuer, aud: policy.audience })
  .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt' })
  .setIssuedAt()
  .setExpirationTime('5m')
  .sign(privateKey);
const socket = createSocket('udp4');
let value,
  queries = 0;
// Controlled TXT responder. The test resolver has no other nameservers.
socket.on('message', (q, from) => {
  const question = q.subarray(12);
  assert.equal(
    question.toString('ascii').toLowerCase(),
    '\x09_load-lab\x07example\x03org\x00\x00\x10\x00\x01',
  );
  queries++;
  socket.send(
    Buffer.concat([
      q.subarray(0, 2),
      Buffer.from('81800001000100000000', 'hex'),
      question,
      Buffer.from('c00c001000010000000000', 'hex'),
      Buffer.from([value.length + 1, value.length]),
      Buffer.from(value),
    ]),
    from.port,
    '127.0.0.1',
  );
});
socket.bind(0, '127.0.0.1');
await once(socket, 'listening');
const resolver = new Resolver({ timeout: 1100, tries: 1 });
resolver.setServers(['127.0.0.1:' + socket.address().port]);
try {
  for (const name of (process.env.BROWSERS || 'chromium').split(',')) {
    const app = await serve({
      access: enterprise(file, seal),
      dns: { lookup: (host) => dnsTxt(host, resolver) },
    });
    const browser = await { chromium, firefox, webkit }[name].launch();
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(9000);
      const errors = [];
      page.on('pageerror', (err) => errors.push(err.message));
      page.on('request', (r) => {
        if (!r.url().startsWith(app.origin + '/')) errors.push(r.url());
      });
      await page.goto(app.origin);
      await page.fill('#key', token);
      await page.click('#login button');
      await page.click('#sites');
      await page.click('#domains');
      assert.equal(await page.evaluate(() => sessionStorage.getItem('lab-access')), null);
      await page.fill('#hostname', 'www.example.org/path');
      await page.click('#issue button');
      await page.getByText(/Enter an exact DNS/).waitFor();
      await page.fill('#hostname', 'Example.org');
      await page.selectOption('#authority', 'delegated');
      await page.fill('#reference', 'OPS-12');
      await page.click('#issue button');
      await page.getByText('Pending', { exact: true }).waitFor();
      value = await page.locator('#records code').last().textContent();
      const before = queries;
      await page.getByText('Check DNS', { exact: true }).click();
      await page.getByText('Verified', { exact: true }).waitFor();
      assert.equal(queries, before + 1);
      for (const [width, height] of [
        [1280, 840],
        [320, 680],
      ]) {
        await page.setViewportSize({ width, height });
        await page.locator('#records').scrollIntoViewIfNeeded();
        assert.ok(await page.locator('#registry').evaluate((el) => el.scrollWidth <= el.clientWidth));
        await page.screenshot({ path: dir + '/' + name + '-domains-' + width + '.png' });
      }
      await page.click('#dismiss');
      const capture = {
        origin: 'https://example.org',
        observed: new Date().toISOString(),
        status: 200,
        ttfbMs: 50,
        loadMs: 300,
        domMs: 200,
        resources: [],
      };
      await page
        .locator('#capture')
        .setInputFiles({
          name: 'example.json',
          mimeType: 'application/json',
          buffer: Buffer.from(JSON.stringify(capture)),
        });
      await page.locator('#domainEvidence').waitFor();
      await page.click('#domains');
      await page.getByText('Verified', { exact: true }).waitFor();
      page.once('dialog', (d) => d.accept());
      await page.getByText('Revoke', { exact: true }).click();
      await page.getByText('Revoked', { exact: true }).waitFor();
      assert.equal(await page.locator('#domainEvidence').isHidden(), true);
      const audit = await fetch(app.origin + '/api/audit', {
        headers: { authorization: 'Bearer ' + token },
      }).then((r) => r.json());
      assert.deepEqual(
        audit.slice(0, 3).map((e) => e.action.split(' ')[0]),
        ['domain.revoked', 'domain.verified', 'domain.issued'],
      );
      assert.equal(JSON.stringify(audit).includes(value), false);
      assert.deepEqual(errors, []);
      console.log(
        name + ' enterprise token, delegated challenge, DNS TXT, mobile, revoke and audit passed',
      );
    } finally {
      await browser.close();
      await app.close();
    }
  }
} finally {
  socket.close();
  await rm(temp, { recursive: true, force: true });
}
