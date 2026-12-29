import test from 'node:test';
import assert from 'node:assert/strict';
import { readObservation, modelVisits } from '../insights.js';
import { usersAt } from '../model.js';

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
  assert.throws(() => modelVisits(site, { users: 2001 }));
  assert.throws(() => modelVisits(site, { duration: 3601 }));
  for (const pattern of ['random', 'ramp', 'burst', 'steady']) {
    const model = modelVisits({ ...site, loadMs: 2500 }, { pattern, duration: 2 });
    assert.equal(model.completed, 0);
    assert.equal(model.started, model.unfinished);
  }
});

test('slot-grouped offline model matches naive simulation and scales to 2000 users x 3600s', () => {
  const site = readObservation(har);
  function naive(obs, { pattern, users, think, duration }) {
    const ms = obs.loadMs;
    const end = duration * 1000;
    const ready = Array(users).fill(0);
    let started = 0;
    let completed = 0;
    const perSecond = Array(duration).fill(0);
    for (let t = 0; t < end; t += 100) {
      const scheduled = usersAt({ pattern, users }, t / end);
      for (let i = 0; i < scheduled; i++) {
        if (t >= ready[i]) {
          started++;
          ready[i] = t + ms + think;
          if (t + ms <= end) {
            completed++;
            perSecond[Math.min(duration - 1, Math.floor((t + ms) / 1000))]++;
          }
        }
      }
    }
    return { started, completed, unfinished: started - completed, perSecond };
  }
  for (const pattern of ['steady', 'ramp', 'burst', 'random']) {
    const cfg = { pattern, users: 11, think: 450, duration: 17 };
    const actual = modelVisits(site, cfg);
    const expected = naive(site, cfg);
    assert.equal(actual.started, expected.started, pattern + ' started');
    assert.equal(actual.completed, expected.completed, pattern + ' completed');
    assert.deepEqual(actual.perSecond, expected.perSecond, pattern + ' perSecond');
  }
  const big = modelVisits({ ...site, loadMs: 400 }, { pattern: 'ramp', users: 2000, think: 600, duration: 3600 });
  assert.equal(big.perSecond.length, 3600);
  assert.equal(
    big.perSecond.reduce((a, b) => a + b, 0),
    big.completed,
  );
  assert.ok(big.completed > 0);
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
