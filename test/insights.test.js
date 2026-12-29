import test from 'node:test';
import assert from 'node:assert/strict';
import { readObservation, modelVisits } from '../insights.js';

const date = '2026-12-29T00:00:00Z';
const doc = {
  _resourceType: 'document',
  startedDateTime: date,
  request: { url: 'https://demo.invalid/private?token=secret' },
  response: { status: 200 },
};
const har = {
  log: {
    pages: [{ id: 'p', startedDateTime: date, pageTimings: { onLoad: 1000 } }],
    entries: [
      doc,
      { startedDateTime: date, time: 42, response: { _transferSize: 1024, headers: ['secret'] } },
      { startedDateTime: date, time: 2000 },
    ],
  },
};
test('HAR import retains only the origin and timing aggregates', () => {
  const site = readObservation(har);
  assert.equal(site.origin, 'https://demo.invalid');
  assert.equal(site.resources, 1);
  assert.equal(site.resourceP95, 42);
  assert.equal(site.knownBytes, 1024);
  assert.equal(site.ttfbMs, null);
  assert.equal(JSON.stringify(site).includes('secret'), false);
  for (const obj of [
    null,
    {},
    { log: { ...har.log, pages: [] } },
    { origin: 'file:///etc', observed: date, status: 200, loadMs: 1000, resources: [] },
  ])
    assert.throws(() => readObservation(obj));
});
test('offline visits respect completion boundaries, think time and limits', () => {
  const site = readObservation(har);
  const m = modelVisits(site, { users: 2, think: 500, duration: 3, pattern: 'steady' });
  assert.deepEqual([m.started, m.completed, m.unfinished], [4, 4, 0]);
  assert.equal(
    m.perSecond.reduce((a, b) => a + b, 0),
    4,
  );
  assert.throws(() => modelVisits(site, { users: 13 }));
  for (const pattern of ['random', 'ramp', 'burst', 'steady']) {
    const model = modelVisits({ ...site, loadMs: 2500 }, { pattern, duration: 2 });
    assert.equal(model.completed, 0);
    assert.equal(model.started, model.unfinished);
  }
});
test('an iframe cannot replace the top-level document, regardless of entry order', () => {
  const page = { ...har.log.pages[0], title: doc.request.url };
  const frame = {
    ...doc,
    request: { url: 'https://frame.invalid/' },
    startedDateTime: '2026-12-29T00:00:00.200Z',
    time: 120,
  };
  const parse = (entries, p = page) => readObservation({ log: { pages: [p], entries } });
  assert.equal(parse([frame, doc]).origin, 'https://demo.invalid');
  assert.throws(() => parse([frame]), /main page/);
  assert.throws(() => parse([{ ...doc, response: { status: 503 } }, frame]), /successful/);
  assert.throws(() => parse([{ ...frame, startedDateTime: date }, doc]), /main page/);
  const redirect = { ...doc, response: { status: 302, redirectURL: frame.request.url } };
  assert.equal(parse([frame, redirect]).origin, 'https://frame.invalid');
});
