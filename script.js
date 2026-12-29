import { defaults, patterns, targets, usersAt, validate } from './model.js';
import { readObservation, modelVisits } from './insights.js';
const $ = (id) => document.getElementById(id);
const text = (id, value) => ($(id).textContent = value);
function element(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}
function message(value = '') {
  text('error', value);
  $('error').hidden = !value;
}
function read(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}
function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    text('notice', '');
    message(
      key === 'lab-preset'
        ? 'Preset could not be saved. Browser storage is unavailable.'
        : 'The theme will only apply in this tab.',
    );
    return false;
  }
}
const live = (r) => ['running', 'paused', 'stopping'].includes(r?.state);
const seconds = (ms) => (ms / 1000).toFixed(1) + ' s';
const countLabel = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
const latency = (n) => (n == null ? '—' : n + ' ms');
const amount = (n) =>
  n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
let run = null,
  online = false,
  busy = false,
  historyOpen = false,
  siteOpen = false,
  pinned = false,
  currentRun = null,
  lastId,
  revision = 0,
  localPort = null;
let preview = defaults;
const paths = {
  steady: 'M1 10H29',
  ramp: 'M1 17H8V13H15V9H22V5H29',
  burst: 'M1 16H6V4H12V16H18V4H24V16H29',
  random: 'M1 14L6 7L10 12L16 3L22 16L28 8',
};
for (const [id, label] of Object.entries(patterns)) {
  const wrapper = document.createElement('label');
  wrapper.innerHTML =
    '<input type="radio" name="pattern" value="' +
    id +
    '"><svg viewBox="0 0 30 20" aria-hidden="true"><path d="' +
    paths[id] +
    '"/></svg>' +
    label;
  $('patterns').append(wrapper);
}
function config() {
  const c = {};
  for (const key of Object.keys(defaults)) {
    if (key === 'pattern') c.pattern = $('config').elements.pattern.value;
    else if (typeof defaults[key] === 'boolean') c[key] = $(key).checked;
    else if (typeof defaults[key] === 'number') c[key] = $(key).valueAsNumber;
    else c[key] = $(key).value;
  }
  return validate(c);
}
function fill(c) {
  for (const [k, v] of Object.entries(c)) {
    if (k === 'pattern') $('config').elements.pattern.value = v;
    else if (typeof v === 'boolean') $(k).checked = v;
    else $(k).value = v;
  }
  update();
}
function update() {
  text('notice', '');
  const target = $('target').value;
  const app = target === 'app';
  $('method').disabled = app;
  if (app) $('method').value = 'GET';
  for (const key of ['assets', 'browse']) {
    $(key).disabled = app || $('method').value !== 'GET';
    if ($(key).disabled) $(key).checked = false;
  }
  text(
    'description',
    {
      store: 'Local shop with four linked pages.',
      mixed: 'Every fifth request returns 404 or 503.',
      slow: 'Responses exceed the 1 s timeout.',
      app: 'GET / on an opted-in local app.',
    }[target],
  );
  text('thinkLabel', $('think').value + ' ms');
  if (!run) {
    try {
      preview = config();
      message();
    } catch {
      message('Check the highlighted values. Preview shows the last valid settings.');
    }
    draw();
    summary();
  }
}
$('config').oninput = update;
$('config').addEventListener(
  'invalid',
  (e) => {
    if (e.target.closest('details')) $('advanced').open = true;
  },
  true,
);

function draw() {
  const svg = $('chart'),
    w = svg.clientWidth,
    h = svg.clientHeight;
  if (!w) return;
  const c = run?.config ?? preview,
    d = c.duration;
  const mode = run ? $('view').value : 'users';
  const plan = mode === 'users';
  let max,
    points = [],
    name;
  if (plan) {
    max = c.users;
    name = 'Virtual users';
    for (let i = 0; i <= 300; i++) points.push([i / 300, usersAt(c, i / 300)]);
  } else {
    name = mode === 'rate' ? 'Requests per second' : 'P95 latency (ms)';
    const bins = Array.from({ length: Math.min(d, Math.floor(run.elapsed / 1000) + 1) }, () => []);
    for (const s of run.samples)
      if (s.status !== 'cancelled') bins[Math.min(d - 1, Math.floor(s.at / 1000))].push(s.ms);
    bins.forEach((b, i) => {
      b.sort((a, b) => a - b);
      const value = mode === 'rate' ? b.length : (b[Math.ceil(b.length * 0.95) - 1] ?? null);
      points.push([i / d, value], [Math.min(i + 1, run.elapsed / 1000) / d, value]);
    });
    max = Math.max(4, ...points.map((p) => p[1]));
  }
  text('series', name);
  svg.setAttribute('aria-label', name + ' over ' + d + ' seconds, scale 0 to ' + max);
  const left = 38,
    right = w - 14,
    bottom = h - 26;
  const x = (f) => left + (right - left) * f,
    y = (v) => bottom - ((bottom - 12) * v) / max;
  let html =
    '<defs><linearGradient id="shade" x1="0" x2="0" y1="0" y2="1"><stop stop-color="#51e8b8" stop-opacity=".33"/><stop offset="1" stop-color="#51e8b8" stop-opacity=".02"/></linearGradient></defs>';
  const ticks = Math.min(4, max);
  for (let i = 0; i <= ticks; i++) {
    const value = Math.round((i * max) / ticks),
      pos = y(value);
    html +=
      '<path d="M' +
      left +
      ' ' +
      pos +
      'H' +
      right +
      '" stroke="#365052" stroke-dasharray="3 4"/><text fill="#b6cece" x="' +
      (left - 10) +
      '" y="' +
      (pos + 4) +
      '" text-anchor="end">' +
      value +
      '</text>';
  }
  const n = [6, 5, 4, 3, 2].find((n) => n <= (w < 450 ? 4 : 6) && d % n === 0) ?? (w < 450 ? 2 : 4);
  for (let i = 0; i <= n; i++) {
    const v = +((i * d) / n).toFixed(1);
    html +=
      '<text x="' +
      x(v / d) +
      '" y="' +
      (h - 4) +
      '" text-anchor="middle" fill="#b6cece">' +
      v +
      's</text>';
  }
  // Never draw through an interval with no latency samples.
  let segment = [];
  function plotSegment() {
    if (!segment.length) return;
    const first = x(segment[0][0]);
    const last = x(segment.at(-1)[0]);
    let line = 'M' + first + ' ' + y(segment[0][1]);
    for (let i = 1; i < segment.length; i++) {
      if (segment[i][1] !== segment[i - 1][1]) line += 'H' + x(segment[i][0]) + 'V' + y(segment[i][1]);
    }
    line += 'H' + last;
    html +=
      '<path fill="url(#shade)" d="' +
      line +
      ' V' +
      bottom +
      'H' +
      first +
      'Z"/>' +
      '<path class="trace" d="' +
      line +
      '" fill="none" stroke="#68efc1" stroke-linejoin="round" stroke-width="2.6"/>' +
      '<circle cx="' +
      last +
      '" cy="' +
      y(segment.at(-1)[1]) +
      '" r="4" fill="#68efc1"/>';
    segment = [];
  }
  for (const point of points) {
    if (point[1] == null) plotSegment();
    else segment.push(point);
  }
  plotSegment();
  if (mode === 'latency' && points.some((p) => p[1] == null)) {
    text('series', run.metrics.total ? 'P95 (ms) · Gaps mean no samples' : 'P95 (ms) · No samples');
    svg.setAttribute('aria-label', svg.getAttribute('aria-label') + '. Gaps mean no completed samples.');
  }
  svg.innerHTML = html;
  text('clock', run ? seconds(run.elapsed) + ' / ' + d + ' s' : d + ' seconds');
  text(
    'note',
    plan
      ? patterns[c.pattern] + ' · ' + countLabel(c.users, 'peak user')
      : live(run)
        ? run.users + ' scheduled · ' + run.pending + ' in flight'
        : patterns[c.pattern] + ' · ' + countLabel(run.metrics.total, 'request'),
  );
}
new ResizeObserver(() => requestAnimationFrame(draw)).observe($('chart'));
$('view').onchange = draw;

function summary() {
  const m = run?.metrics,
    c = run?.config ?? preview;
  const rows = [
    ['Scenario', targets[c.target] + ' · ' + c.method],
    ['Pass criteria', 'P95 ≤ ' + c.budget + ' ms · Errors ≤ ' + c.tolerance + '%'],
    ['Request limit', '20 starts/s across all users'],
  ];
  if (m) {
    rows.splice(1, 0, [
      'Workload',
      patterns[c.pattern] + ' · ' + countLabel(c.users, 'user') + ' · ' + c.duration + ' s',
    ]);
    rows.push(
      ['Started by', run.actor],
      ['Mean / P99', latency(m.avg) + ' / ' + latency(m.p99)],
      ['Mean page time', latency(m.pageAvg) + ' · ' + countLabel(m.pages, 'visit')],
      [
        'Errors',
        Object.entries(m.errors)
          .filter(([, n]) => n)
          .map(([k, n]) => k + ' × ' + n)
          .join(' · ') || 'None',
      ],
      ['Cancelled', m.cancelled + ' excluded from totals'],
    );
    if (m.pass != null) {
      const rate = (m.failed * 100) / m.total;
      rows.unshift(
        ['P95 ' + (m.p95 > c.budget ? 'failed' : 'passed'), latency(m.p95) + ' / ' + latency(c.budget)],
        [
          'Error rate ' + (rate > c.tolerance ? 'failed' : 'passed'),
          (rate > c.tolerance && Number(rate.toFixed(2)) === c.tolerance
            ? rate.toFixed(4)
            : rate.toFixed(2)) +
            '% / ' +
            c.tolerance +
            '%',
        ],
      );
    }
    if (run.reason) rows.unshift(['Run ended', run.reason]);
  } else rows.push(['Page journey', c.browse ? 'Home → Catalog → Product → Cart' : 'Home only']);
  $('summary').replaceChildren(
    ...rows.map(([k, v]) => {
      const div = element('div', '');
      div.className = k.endsWith('failed') ? 'row bad' : 'row';
      div.append(element('span', k), element('b', v));
      return div;
    }),
  );
  $('rows').replaceChildren(
    ...(run?.samples ?? [])
      .slice(-100)
      .reverse()
      .map((s) => {
        const tr = element('tr', '');
        for (const v of [seconds(s.at), s.path, s.status, latency(s.ms)]) tr.append(element('td', v));
        if (!(s.status >= 200 && s.status < 300)) tr.className = 'bad';
        return tr;
      }),
  );
  if (!$('rows').children.length) {
    const row = $('rows').insertRow(),
      td = row.insertCell();
    td.colSpan = 4;
    td.textContent = 'No requests yet.';
  }
}
function controls() {
  const active = live(run);
  const operator = identity?.role === 'operator';
  $('sites').disabled = busy;
  $('pause').hidden = $('stop').hidden = !active || !operator || siteOpen || historyOpen;
  $('settings').disabled = !!run || busy;
  $('start').hidden = !!run || historyOpen || siteOpen || !operator;
  $('start').disabled = !online || busy;
  $('presets').disabled = !!run || busy;
  $('reset').hidden = !run || active || historyOpen || siteOpen;
  $('export').hidden = !run || active || historyOpen || siteOpen;

  $('pause').disabled = $('stop').disabled = busy || !online || run?.state === 'stopping';
  text('pause', run?.state === 'paused' ? 'Resume' : 'Pause');
  $('history').disabled = busy || !online;
  text('workspace', live(currentRun) && (historyOpen || pinned || siteOpen) ? 'Live run' : 'Workspace');
  text('reset', live(currentRun) ? 'View live run' : operator ? 'New test' : 'Workspace');
  $('desk').classList.toggle('live', !!run);
  text(
    'title',
    siteOpen
      ? 'Site analysis'
      : historyOpen
        ? 'Run history'
        : active
          ? 'Test in progress'
          : run
            ? 'Test report'
            : 'Test workspace',
  );
}
function render(next) {
  const changed = run?.id !== next?.id;
  run = next;
  if (changed) {
    $('view').value = 'rate';
    fill(run?.config ?? preview);
    $('overview').click();
  }
  controls();
  $('view').hidden = !run;
  text('plotTitle', !run ? 'Workload preview' : live(run) ? 'Live performance' : 'Performance');
  text('state', run ? run.state[0].toUpperCase() + run.state.slice(1) : 'Ready');
  const m = run?.metrics;
  text('total', m ? m.total : '—');
  text('rps', m ? m.rps + ' req/s avg' : 'Avg. rate');
  text('p95', latency(m?.p95));
  text('p50', m ? 'P50 ' + latency(m.p50) : 'Median');
  text('success', m?.total ? ((100 * m.ok) / m.total).toFixed(1) + '%' : '—');
  text('failed', m ? m.failed + ' failed' : 'Failures');
  text('bytes', m ? amount(m.bytes) : '—');
  text('assetsCount', m ? countLabel(m.assets, 'asset') : 'Assets');
  text('verdict', m?.pass == null ? '' : m.pass ? 'Passed' : 'Failed');
  $('verdict').classList.toggle('bad', m?.pass === false);
  draw();
  summary();
}
for (const id of ['overview', 'requests'])
  $(id).onclick = () => {
    for (const k of ['overview', 'requests']) $(k).setAttribute('aria-pressed', String(id === k));
    $('summary').hidden = id !== 'overview';
    $('log').hidden = id !== 'requests';
  };
async function api(path, body) {
  const res = await fetch('/api/' + path, {
    headers: { authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(3500),
    ...(body
      ? {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
            'X-Load-Lab': 'dashboard',
          },
          body: JSON.stringify(body),
        }
      : {}),
  });
  const data = await res.json();
  if (res.status === 401) signOut('Access key rejected. Check your credential or request a fresh token.');
  if (!res.ok) throw Error(data.error);
  return data;
}
function page(history, site = false) {
  siteOpen = site;
  $('analysis').hidden = !site;
  historyOpen = history;
  $('desk').hidden = history || site;
  $('past').hidden = !history;
  for (const id of ['history', 'workspace', 'sites']) $(id).removeAttribute('aria-current');
  $(site ? 'sites' : history ? 'history' : 'workspace').setAttribute('aria-current', 'page');
  controls();
}
async function poll() {
  const ticket = revision;
  try {
    if (busy || !token) return;
    const data = await api('status');
    if (ticket !== revision) return;
    if (!online) message();
    identity = data.identity;
    $('gate').hidden = true;
    document.querySelector('header').hidden = document.querySelector('main').hidden = false;
    text('account', identity.role === 'operator' ? 'Operator' : 'Viewer');
    if (!data.storage)
      message('Report storage is unavailable. Stop the run and export any current report.');
    online = true;
    text('engine', 'Online');
    $('engine').className = 'online';
    localPort = data.appPort;
    const opt = $('target').options[3];
    opt.disabled = !localPort;
    opt.text = localPort ? 'Local app · 127.0.0.1:' + localPort : 'Local app · not connected';
    currentRun = data.run;
    if (!pinned && (live(data.run) || live(run) || (data.run && lastId !== data.run.id))) {
      lastId = data.run?.id;
      render(data.run);
      if (!data.run) message('The engine restarted. The active report is unavailable.');
    } else controls();
  } catch {
    if (ticket !== revision) return;
    if (!token) return;
    text('authError', 'Connection failed. Retrying…');
    online = false;
    text('engine', 'Offline');
    $('engine').className = '';
    message('Engine disconnected. Displayed results may be stale. Reconnecting…');
    controls();
  } finally {
    if (token) timer = setTimeout(poll, live(run) ? 400 : 1800);
  }
}
async function action(name) {
  if (busy) return;
  revision++;
  busy = true;
  message();
  try {
    const body = name === 'start' ? config() : {};
    controls();
    const current = await api(name === 'start' ? 'runs' : 'runs/' + run.id + '/' + name, body);
    currentRun = current;
    lastId = current.id;
    render(current);
    if (name === 'start') window.scrollTo(0, 0);
  } catch (err) {
    message(err.message);
  } finally {
    busy = false;
    controls();
  }
}
$('config').onsubmit = (e) => {
  e.preventDefault();
  if (!run) action('start');
};
$('pause').onclick = () => action(run.state === 'paused' ? 'resume' : 'pause');
$('stop').onclick = () => action('stop');
$('reset').onclick = () => {
  pinned = false;
  preview = run.config;
  lastId = currentRun?.id;
  render(live(currentRun) ? currentRun : null);
};
$('workspace').onclick = () => {
  if (pinned) {
    pinned = false;
    lastId = currentRun?.id;
    render(currentRun);
  }
  page(false);
  draw();
};
$('history').onclick = async () => {
  page(true);
  text('runs', 'Loading…');
  try {
    const records = await api('history');
    text('runs', records.length ? '' : 'No saved reports yet.');
    for (const r of records) {
      const b = element('button', targets[r.config.target] + ' · ' + patterns[r.config.pattern]);
      b.append(
        element('span', new Date(r.started).toLocaleString()),
        element(
          'span',
          countLabel(r.metrics.total, 'request') +
            ' · ' +
            (r.metrics.pass == null ? r.state : r.metrics.pass ? 'Passed' : 'Failed'),
        ),
      );
      b.onclick = () => {
        page(false);
        pinned = true;
        render(r);
      };
      $('runs').append(b);
    }
  } catch (err) {
    text('runs', err.message);
  }
};
function dialog(title) {
  text('modalTitle', title);
  $('content').replaceChildren();
  $('modal').showModal();
}
function choice(label, fn) {
  const b = element('button', label);
  b.onclick = () => {
    $('modal').close();
    fn();
  };
  $('content').append(b);
}
$('close').onclick = () => $('modal').close();
$('presets').onclick = () => {
  dialog('Test presets');
  choice('Restore defaults', () => fill(defaults));
  choice('Save current settings', () => {
    try {
      if (save('lab-preset', config())) text('notice', 'Preset saved in this browser.');
    } catch (err) {
      message(err.message);
    }
  });
  const saved = read('lab-preset', null);
  if (saved)
    choice('Load saved settings', () => {
      try {
        const c = validate(saved);
        if (c.target === 'app' && !localPort) throw Error('Local app is unavailable.');
        fill(c);
        text('notice', 'Saved settings loaded.');
      } catch (err) {
        message(err.message);
      }
    });
};
$('help').onclick = () => {
  dialog('Test guide');
  for (const line of [
    'Choose a local site, traffic pattern and duration. Think time is the delay between page visits for each user.',
    'The demo follows a fixed four-page journey. Assets add two requests per successful page. Other methods use disposable demo data.',
    'The engine allows 12 users and 20 request starts per second in total. Random uses a repeatable sequence. Pause lets pending requests settle.',
    'P95 is the time that 95% of completed requests took or beat. A test passes when P95 and the error rate both meet their limits.',
    'The log shows the latest 100 samples. Export JSON for a full report or CSV for all request timings. The last 20 reports are saved on the server.',
    'For an opted-in local application, see the setup instructions in README.md.',
  ])
    $('content').append(element('p', line));
};
$('export').onclick = () => {
  const report = run;
  dialog('Export report');
  for (const type of ['json', 'csv'])
    choice(type === 'json' ? 'Full report · JSON' : 'All requests · CSV', () => {
      const columns = ['seq', 'at', 'path', 'asset', 'status', 'ms', 'bytes', 'pageMs'];
      const body =
        type === 'json'
          ? JSON.stringify(report, null, 2)
          : [
              columns.join(','),
              ...report.samples.map((s) => columns.map((k) => s[k] ?? '').join(',')),
            ].join('\r\n');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(
        new Blob([body], { type: type === 'json' ? 'application/json' : 'text/csv' }),
      );
      a.download = 'load-lab-' + report.id + '.' + type;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    });
};
document.documentElement.classList.toggle('dark', read('lab-dark', false) === true);
$('theme').onclick = () => save('lab-dark', document.documentElement.classList.toggle('dark'));

let token = '',
  identity = null,
  timer,
  site,
  estimate,
  fileVersion = 0;
try {
  token = sessionStorage.getItem('lab-access') || '';
} catch {}
function signOut(reason = '') {
  clearTimeout(timer);
  token = '';
  try {
    sessionStorage.removeItem('lab-access');
  } catch {}
  if (identity) {
    location.reload();
    return;
  }
  text('authError', reason);
  $('login').querySelector('button').disabled = false;
  $('key').focus();
}
$('login').onsubmit = async (e) => {
  e.preventDefault();
  clearTimeout(timer);
  token = $('key').value.trim();
  $('key').value = '';
  text('authError', '');
  $('login').querySelector('button').disabled = true;
  await poll();
  $('login').querySelector('button').disabled = false;
  if (identity && token && !identity.tenant)
    try {
      sessionStorage.setItem('lab-access', token);
    } catch {}
};
function downloadJson(data, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
$('account').onclick = () => {
  dialog('Account');
  $('content').append(
    element('p', [identity.tenant, identity.name, identity.role].filter(Boolean).join(' · ')),
  );
  if (identity.role === 'operator')
    choice('Download audit log', async () => {
      try {
        downloadJson(await api('audit'), 'load-lab-audit.json');
      } catch (err) {
        message(err.message);
      }
    });
  choice('Domain verification', openRegistry);
  choice('Sign out', () => signOut());
};
$('sites').onclick = () => page(false, true);

function refreshEstimate() {
  estimate = null;
  $('downloadSite').disabled = true;
  $('bars').replaceChildren();
  $('secondsTable').hidden = true;
  $('values').replaceChildren();
  $('bars').setAttribute('aria-label', 'No model yet');
  text('estimate', 'Completed visits by second');
  text('modelError', '');
  if (!site) return;
  try {
    estimate = modelVisits(site, {
      pattern: $('shape').value,
      users: $('size').valueAsNumber,
      duration: $('span').valueAsNumber,
      think: $('delay').valueAsNumber,
    });
  } catch (err) {
    text('modelError', err.message);
    return;
  }
  const { completed, unfinished, perSecond } = estimate;
  text('estimate', countLabel(completed, 'completed visit') + ' · ' + unfinished + ' unfinished');
  const high = Math.max(...perSecond, 1),
    width = Math.max(200, $('bars').clientWidth - 20),
    step = width / perSecond.length;
  $('bars').setAttribute('aria-label', 'Modelled visit completions per second: ' + perSecond.join(', '));
  $('bars').setAttribute('viewBox', '0 0 ' + (width + 20) + ' 164');
  $('bars').innerHTML =
    '<text x="1" y="13" fill="currentColor">Peak · ' +
    Math.max(...perSecond) +
    ' visits/s</text>' +
    perSecond
      .map((n, i) => {
        const height = (n * 104) / high;
        const middle = 10 + step * (i + 0.5);
        return (
          '<rect fill="currentColor" x="' +
          (middle - step * 0.38) +
          '" width="' +
          step * 0.76 +
          '" y="' +
          (133 - height) +
          '" height="' +
          height +
          '"><title>Second ' +
          (i + 1) +
          ' · ' +
          n +
          ' visits</title></rect>' +
          (n && step >= 18
            ? '<text text-anchor="middle" x="' +
              middle +
              '" y="' +
              (127 - height) +
              '" fill="currentColor">' +
              n +
              '</text>'
            : '')
        );
      })
      .join('') +
    '<path stroke="currentColor" d="M10 134H' +
    (width + 10) +
    '"/><text x="10" y="156" fill="currentColor">0 s</text><text text-anchor="end" x="' +
    (width + 10) +
    '" y="156" fill="currentColor">' +
    perSecond.length +
    ' s</text>';
  $('secondsTable').hidden = false;
  for (const [i, value] of perSecond.entries()) {
    const row = $('values').insertRow();
    row.insertCell().textContent = i + 1;
    row.insertCell().textContent = value;
  }
  $('downloadSite').disabled = false;
}
let chartWidth = 0;
new ResizeObserver(([entry]) => {
  if (chartWidth !== entry.contentRect.width) {
    chartWidth = entry.contentRect.width;
    requestAnimationFrame(refreshEstimate);
  }
}).observe($('bars'));
for (const id of ['shape', 'size', 'span', 'delay']) $(id).oninput = refreshEstimate;
$('capture').onchange = () => importCapture($('capture').files[0]);
$('sample').onclick = () => {
  $('capture').value = '';
  importCapture(null, true);
};
async function importCapture(file, sample = false) {
  const version = ++fileVersion;
  site = null;
  setEvidence(null);
  refreshEstimate();
  text('fileError', '');
  text('observationKind', 'Single page visit');
  text('siteOrigin', 'Waiting for a capture');
  text('when', 'Choose a file to see the observed timings.');
  $('observedStats').replaceChildren();
  if (!file && !sample) return;
  try {
    if (file?.size > 10 * 1024 * 1024) throw Error('File exceeds 10 MiB.');
    const raw = sample ? await api('example') : JSON.parse(await file.text());
    if (version !== fileVersion) return;
    site = readObservation(raw);
    // Compare locally. No imported hostname or capture is sent to the API.
    api('domains')
      .then((records) => {
        if (version === fileVersion) matchEvidence(records);
      })
      .catch(() => {});
    text('siteOrigin', new URL(site.origin).host);
    text('observationKind', site.synthetic ? 'Synthetic sample' : 'Measured · single page visit');
    const source = site.synthetic ? 'Illustrative timings' : new Date(site.observed).toLocaleString();
    text('when', source + ' · HTTP ' + site.status);
    for (const [label, value] of [
      ['First byte', latency(site.ttfbMs)],
      ['DOM ready', latency(site.domMs)],
      ['Page load', latency(site.loadMs)],
      ['Resources', site.resources],
      ['Resource P95', latency(site.resourceP95)],
      ['Known transfer', site.knownSizes ? amount(site.knownBytes) : '—'],
    ]) {
      const node = element('div', label);
      node.append(element('strong', value));
      $('observedStats').append(node);
    }
    text(
      'when',
      $('when').textContent +
        ' · Sizes available for ' +
        site.knownSizes +
        ' of ' +
        site.resources +
        ' resources',
    );
    refreshEstimate();
    if (innerWidth <= 780) $('siteOrigin').closest('.plot').scrollIntoView({ block: 'start' });
  } catch (err) {
    if (version !== fileVersion) return;
    text(
      'fileError',
      err instanceof SyntaxError || err instanceof TypeError
        ? 'Invalid capture. Choose a single-page HAR or observation JSON.'
        : err.message,
    );
  }
}
$('downloadSite').onclick = () => {
  if (site && estimate)
    downloadJson(
      {
        observation: site,
        ...(evidence ? { dnsObservation: evidence } : {}),
        estimate,
        assumption: 'Constant page load time. No concurrent traffic was generated. No capacity claim.',
      },
      'site-analysis.json',
    );
};
fill(defaults);
render(null);
if (token) poll();
let evidence = null;
function setEvidence(record) {
  evidence = record;
  $('domainEvidence').hidden = !record;
  text(
    'domainEvidence',
    record
      ? 'DNS matched ' +
          new Date(record.checked).toLocaleString() +
          ' · ' +
          record.kind +
          ' record. Check the registry for current status.'
      : '',
  );
}
function matchEvidence(records) {
  if (!site || site.synthetic) return;
  const match = records.find(
    (row) => row.host === new URL(site.origin).hostname && row.state === 'verified',
  );
  setEvidence(
    match ? { host: match.host, kind: match.kind, checked: match.checked, expires: match.expires } : null,
  );
}
let loadingDomains = false,
  refreshTimer;
function openRegistry() {
  $('issue').hidden = identity.role !== 'operator';
  $('hostname').value = site ? new URL(site.origin).hostname : '';
  $('records').replaceChildren();
  $('registry').showModal();
  $('registry').scrollTop = 0;
  loadDomains();
}
$('domains').onclick = openRegistry;
$('dismiss').onclick = () => $('registry').close();
$('registry').onclose = () => clearTimeout(refreshTimer);
$('authority').onchange = () => {
  const delegated = $('authority').value === 'delegated';
  $('approval').hidden = !delegated;
  $('reference').required = delegated;
};
$('issue').onsubmit = (e) => {
  e.preventDefault();
  const kind = $('authority').value;
  loadDomains({
    action: 'issue',
    host: $('hostname').value.trim(),
    kind,
    reference: kind === 'delegated' ? $('reference').value.trim() : '',
  });
};
$('reloadDomains').onclick = () => loadDomains();

function recordCard(row) {
  const card = element('article', '');
  const line = element('div', '');
  line.className = 'row';
  const badge = element('span', row.state[0].toUpperCase() + row.state.slice(1));
  badge.className = row.state;
  line.append(element('strong', row.host), badge);
  card.append(
    line,
    element(
      'small',
      [row.kind === 'owner' ? 'Owner' : 'Delegated', row.reference, row.issuedBy]
        .filter(Boolean)
        .join(' · '),
    ),
  );
  const date = (ms) => new Date(ms).toLocaleString();
  if (row.checked) card.append(element('small', 'DNS matched ' + date(row.checked)));
  card.append(
    element('small', row.revoked ? 'Revoked ' + date(row.revoked) : 'Expiry · ' + date(row.expires)),
  );
  if (!row.value) return card;
  if (row.state === 'pending') {
    card.append(
      element(
        'p',
        'Publish both fields as a single TXT record, then check DNS. Use the copy buttons for each field.',
      ),
    );
    for (const [title, value] of [
      ['TXT name', row.name],
      ['TXT value', row.value],
    ]) {
      const label = element('div', title);
      label.className = 'label';
      const code = element('code', value);
      code.tabIndex = 0;
      const copy = element('button', 'Copy ' + title);
      copy.className = 'link';
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(value);
          copy.textContent = 'Copied';
        } catch {
          copy.textContent = 'Select the text above to copy';
        }
      };
      card.append(label, code, copy);
    }
  }
  const actions = element('div', '');
  actions.className = 'row';
  const check = element('button', row.state === 'verified' ? 'Recheck DNS' : 'Check DNS');
  check.className = 'primary';
  check.onclick = () => loadDomains({ action: 'check', id: row.id });
  const revoke = element('button', 'Revoke');
  revoke.onclick = () => {
    if (confirm('Revoke the record for ' + row.host + '? A new DNS challenge will be required.'))
      loadDomains({ action: 'revoke', id: row.id });
  };
  actions.append(check, revoke);
  card.append(actions);
  return card;
}
async function loadDomains(command) {
  if (loadingDomains) return;
  loadingDomains = true;
  clearTimeout(refreshTimer);
  const status = $('domainStatus');
  status.className = '';
  status.textContent = command?.action === 'check' ? 'Checking DNS…' : 'Loading records…';
  const buttons = () => document.querySelectorAll('#registry button:not(#dismiss)');
  buttons().forEach((b) => (b.disabled = true));
  try {
    const changed = command ? await api('domains', command) : null;
    const records = await api('domains');
    matchEvidence(records);
    records.sort(
      (a, b) => Number(b.id === changed?.id) - Number(a.id === changed?.id) || b.issued - a.issued,
    );
    $('records').replaceChildren(...records.map(recordCard));
    status.textContent = records.length ? '' : 'No domains registered.';
    if (changed) {
      status.textContent =
        command.action === 'issue'
          ? 'Challenge created. Publish the record within one hour.'
          : command.action === 'revoke'
            ? 'Record revoked. Remove its TXT value from DNS.'
            : changed.state === 'verified'
              ? 'Exact DNS match recorded for ' + changed.host + '.'
              : changed.state === 'revoked'
                ? 'Verification ended because DNS could not be confirmed. Create a new challenge and replace the old TXT value.'
                : 'No match or DNS unavailable. Check the TXT value and allow time for DNS changes.';
      if (command.action === 'issue') $('reference').value = '';
      status.scrollIntoView({ block: 'start' });
    }
  } catch (err) {
    status.className = 'bad';
    status.textContent = err.message + ' Refresh to see current records.';
  } finally {
    loadingDomains = false;
    buttons().forEach((b) => (b.disabled = false));
    if ($('registry').open) refreshTimer = setTimeout(() => loadDomains(), 60000);
  }
}
