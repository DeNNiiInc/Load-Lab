import { defaults, patterns, targets, usersAt, validate } from './model.js';
import { readObservation, readWaterfall, analyzeObservationBottlenecks, modelVisits } from './insights.js';
import {
  buildTrend,
  classifyProvenance,
  generateRecommendations,
  latencyHistogram,
  pathBreakdown,
} from './analytics.js';

const $ = (id) => document.getElementById(id);
const text = (id, value) => {
  const el = $(id);
  if (el) el.textContent = value;
};
function element(tag, value) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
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
  activePage = 'workspace',
  pinned = false,
  currentRun = null,
  lastId,
  revision = 0,
  localPort = null,
  cachedReports = [],
  cachedPromText = '',
  activeOrg = null,
  openAccess = false,
  domainVerificationEnabled = false;
let preview = defaults;

const paths = {
  steady: 'M1 10H29',
  ramp: 'M1 17H8V13H15V9H22V5H29',
  burst: 'M1 16H6V4H12V16H18V4H24V16H29',
  random: 'M1 14L6 7L10 12L16 3L22 16L28 8',
};
for (const [id, label] of Object.entries(patterns)) {
  const wrapper = document.createElement('label');
  const input = document.createElement('input');
  input.type = 'radio';
  input.name = 'pattern';
  input.value = id;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 30 20');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', paths[id]);
  svg.append(path);
  wrapper.append(input, svg, label);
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

function renderDistribution() {
  const host = $('distPanel');
  if (!run?.samples?.length) {
    host.replaceChildren(element('p', 'Run or open a test report to inspect latency distribution and endpoint metrics.'));
    return;
  }
  const prov = classifyProvenance(run);
  const hist = latencyHistogram(run.samples);
  const maxCount = Math.max(1, ...hist.map((b) => b.count));
  const nodes = [];

  const provLine = element('p', prov.label + ' — ' + prov.warning);
  provLine.className = 'muted-note';
  nodes.push(provLine);

  const histTitle = element('h3', 'Response Time Distribution');
  histTitle.className = 'section-gap-sm';
  nodes.push(histTitle);
  for (const b of hist) {
    const row = element('div', '');
    row.className = 'bar-row';
    const track = element('div', '');
    track.className = 'bar-track';
    const fillEl = element('div', '');
    fillEl.className = 'bar-fill';
    fillEl.style.width = Math.round((b.count * 100) / maxCount) + '%';
    track.append(fillEl);
    row.append(element('span', b.label), track, element('span', `${b.count} (${b.pct}%)`));
    nodes.push(row);
  }

  const pathsData = pathBreakdown(run.samples);
  if (pathsData.length) {
    const pathTitle = element('h3', 'Endpoint Breakdown');
    pathTitle.className = 'section-gap-sm';
    nodes.push(pathTitle);
    const wrap = element('div', '');
    wrap.className = 'table-wrapper';
    const table = element('table', '');
    const thead = element('thead', '');
    const hr = element('tr', '');
    for (const h of ['Path', 'Count', 'OK', 'Failed', 'Avg', 'P95']) {
      const th = element('th', h);
      th.scope = 'col';
      hr.append(th);
    }
    thead.append(hr);
    const tbody = element('tbody', '');
    for (const p of pathsData) {
      const tr = element('tr', '');
      for (const v of [p.path, p.count, p.ok, p.failed, latency(p.avg), latency(p.p95)]) {
        tr.append(element('td', v));
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    wrap.append(table);
    nodes.push(wrap);
  }

  const recs = generateRecommendations(run);
  if (recs.length) {
    const recTitle = element('h3', 'Recommendations');
    recTitle.className = 'section-gap-sm';
    nodes.push(recTitle);
    const ul = element('ul', '');
    ul.className = 'plain-list';
    for (const r of recs) {
      ul.append(element('li', `[${r.severity.toUpperCase()}] ${r.title}: ${r.evidence} ${r.action}`));
    }
    nodes.push(ul);
  }
  host.replaceChildren(...nodes);
}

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
  renderDistribution();
}

const isOperator = () => ['operator', 'project_admin', 'org_admin'].includes(identity?.role);

function controls() {
  const active = live(run);
  const operator = isOperator();
  const isDesk = activePage === 'workspace';
  $('sites').disabled = busy;
  $('pause').hidden = $('stop').hidden = !active || !operator || !isDesk;
  $('settings').disabled = !!run || busy;
  $('start').hidden = !!run || !isDesk || !operator;
  $('start').disabled = !online || busy;
  $('presets').disabled = !!run || busy;
  $('reset').hidden = !run || active || !isDesk;
  $('export').hidden = !run || active || !isDesk;

  $('pause').disabled = $('stop').disabled = busy || !online || run?.state === 'stopping';
  text('pause', run?.state === 'paused' ? 'Resume' : 'Pause');
  $('history').disabled = busy || !online;
  text('workspace', live(currentRun) && (!isDesk || pinned) ? 'Live run' : 'Workspace');
  text('reset', live(currentRun) ? 'View live run' : operator ? 'New test' : 'Workspace');
  $('desk').classList.toggle('live', !!run);
  const titles = {
    workspace: active ? 'Test in progress' : run ? 'Test report' : 'Test workspace',
    sites: 'Site analysis',
    history: 'Run history',
    overview: 'Executive overview',
    compare: 'Release comparisons',
    monitoring: 'Monitoring & observability',
    admin: 'Enterprise administration',
  };
  text('title', titles[activePage] || 'Test workspace');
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

for (const id of ['overview', 'requests', 'distribution']) {
  $(id).onclick = () => {
    for (const k of ['overview', 'requests', 'distribution']) {
      $(k).setAttribute('aria-pressed', String(id === k));
    }
    $('summary').hidden = id !== 'overview';
    $('log').hidden = id !== 'requests';
    $('distPanel').hidden = id !== 'distribution';
  };
}

async function api(path, body, { method, raw = false, timeoutMs = 5000 } = {}) {
  const verb = method || (body ? 'POST' : 'GET');
  const headers = {};
  if (token) headers.authorization = 'Bearer ' + token;
  if (verb !== 'GET') headers['X-Load-Lab'] = 'dashboard';
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch('/api/' + path, {
    method: verb,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (res.status === 401) {
    if (!openAccess) signOut('Access key rejected. Check your credential or request a fresh token.');
    throw Error('Unauthorized.');
  }
  if (raw) {
    const content = await res.text();
    if (!res.ok) throw Error(content || 'Request failed.');
    return content;
  }
  const data = await res.json();
  if (!res.ok) throw Error(data.error || 'Request failed.');
  return data;
}

const navMap = {
  workspace: ['workspace', 'desk'],
  sites: ['sites', 'analysis'],
  history: ['history', 'past'],
  overview: ['navOverview', 'overviewPage'],
  compare: ['navCompare', 'comparePage'],
  monitoring: ['navMonitoring', 'monitoringPage'],
  admin: ['navAdmin', 'adminPage'],
};

function navigate(name) {
  activePage = name;
  for (const [key, [btnId, secId]] of Object.entries(navMap)) {
    $(secId).hidden = key !== name;
    if (key === name) {
      $(btnId).setAttribute('aria-current', 'page');
      $(btnId).scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    } else $(btnId).removeAttribute('aria-current');
  }
  controls();
}

async function poll() {
  const ticket = revision;
  try {
    if (busy || (!token && !openAccess)) return;
    const data = await api('status');
    if (ticket !== revision) return;
    if (!online) message();
    identity = data.identity;
    openAccess = data.openAccess === true;
    domainVerificationEnabled = data.domainVerificationEnabled === true;
    $('domains').hidden = !domainVerificationEnabled;
    $('gate').hidden = true;
    document.querySelector('header').hidden = document.querySelector('main').hidden = false;
    text(
      'account',
      openAccess ? 'Local' : isOperator() ? 'Operator' : identity.role[0].toUpperCase() + identity.role.slice(1),
    );
    if (!data.storage)
      message('Report storage is unavailable. Stop the run and export any current report.');
    online = true;
    text('engine', 'Online');
    $('engine').className = 'online';
    localPort = data.appPort;
    const opt = $('target').options[3];
    opt.disabled = !localPort;
    opt.text = localPort ? 'Local app · 127.0.0.1:' + localPort : 'Local app · not connected';
    if (localPort && document.activeElement !== $('localAppUrl')) {
      $('localAppUrl').placeholder = 'http://127.0.0.1:' + localPort;
    }
    currentRun = data.run;
    if (!pinned && (live(data.run) || live(run) || (data.run && lastId !== data.run.id))) {
      lastId = data.run?.id;
      render(data.run);
      if (!data.run) message('The engine restarted. The active report is unavailable.');
    } else controls();
  } catch {
    if (ticket !== revision) return;
    if (!token && !openAccess) return;
    text('authError', 'Connection failed. Retrying…');
    online = false;
    text('engine', 'Offline');
    $('engine').className = '';
    message('Engine disconnected. Displayed results may be stale. Reconnecting…');
    controls();
  } finally {
    if (token || openAccess) timer = setTimeout(poll, live(run) ? 400 : 1800);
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
async function connectLocalApp() {
  const btn = $('connectLocalApp');
  const status = $('localAppStatus');
  const url = $('localAppUrl').value.trim();
  btn.disabled = true;
  status.className = 'muted-note';
  status.textContent = url ? 'Checking opt-in header…' : 'Disconnecting…';
  try {
    const res = await api('local-app', { url });
    localPort = res.appPort;
    const opt = $('target').options[3];
    opt.disabled = !localPort;
    opt.text = localPort ? 'Local app · 127.0.0.1:' + localPort : 'Local app · not connected';
    if (localPort) {
      $('target').value = 'app';
      status.textContent = 'Connected to ' + res.origin + ' (X-Load-Lab: allow verified).';
    } else {
      if ($('target').value === 'app') $('target').value = 'store';
      status.textContent = 'Local app disconnected.';
    }
    update();
  } catch (err) {
    status.className = 'bad';
    status.textContent = err.message || 'Could not connect local app.';
  } finally {
    btn.disabled = false;
  }
}
$('connectLocalApp').onclick = connectLocalApp;
$('localAppUrl').onkeydown = (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    connectLocalApp();
  }
};
$('pause').onclick = () => action(run.state === 'paused' ? 'resume' : 'pause');
$('stop').onclick = () => action('stop');
$('reset').onclick = () => {
  pinned = false;
  preview = run.config;
  lastId = currentRun?.id;
  render(live(currentRun) ? currentRun : null);
};

// Navigation bindings
$('workspace').onclick = () => {
  if (pinned) {
    pinned = false;
    lastId = currentRun?.id;
    render(currentRun);
  }
  navigate('workspace');
  draw();
};
$('sites').onclick = () => navigate('sites');
$('history').onclick = () => {
  navigate('history');
  loadHistory();
};
$('navOverview').onclick = () => {
  navigate('overview');
  loadOverview();
};
$('navCompare').onclick = () => {
  navigate('compare');
  loadCompareOptions();
};
$('navMonitoring').onclick = () => {
  navigate('monitoring');
  loadMonitoring();
};
$('navAdmin').onclick = () => {
  navigate('admin');
  loadAdmin();
};
$('qaRunTest').onclick = () => $('workspace').click();
$('qaCompare').onclick = () => $('navCompare').click();
$('qaMonitor').onclick = () => $('navMonitoring').click();
$('qaAdmin').onclick = () => $('navAdmin').click();

// ---------------- Run History + Metadata ----------------
async function loadHistory() {
  text('runs', 'Loading…');
  $('reportMetaPanel').hidden = true;
  try {
    const q = $('historySearch').value.trim();
    const pass = $('historyFilterPass').value;
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (pass) params.set('pass', pass);
    const items = await api('reports' + (params.toString() ? '?' + params.toString() : ''));
    cachedReports = items;
    $('runs').replaceChildren();
    if (!items.length) {
      text('runs', 'No saved reports yet.');
      return;
    }
    for (const { report: r, meta } of items) {
      const label =
        targets[r.config.target] +
        ' · ' +
        patterns[r.config.pattern] +
        (meta?.releaseTag ? ' · ' + meta.releaseTag : '') +
        (meta?.isBaseline ? ' [Baseline]' : '');
      const b = element('button', label);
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
        navigate('workspace');
        pinned = true;
        render(r);
      };
      $('runs').append(b);
    }
    if (isOperator() && items.length) {
      const first = items[0];
      $('metaReportId').value = first.report.id;
      $('metaReleaseTag').value = first.meta?.releaseTag || '';
      $('metaTags').value = (first.meta?.tags || []).join(', ');
      $('metaNotes').value = first.meta?.notes || '';
      $('metaBaseline').checked = Boolean(first.meta?.isBaseline);
      $('reportMetaPanel').hidden = false;
    }
  } catch (err) {
    text('runs', err.message);
  }
}
$('historyRefresh').onclick = loadHistory;
$('historySearch').oninput = () => loadHistory();
$('historyFilterPass').onchange = () => loadHistory();
$('reportMetaForm').onsubmit = async (e) => {
  e.preventDefault();
  const id = $('metaReportId').value;
  if (!id) return;
  try {
    const tags = $('metaTags').value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    await api('reports/' + id + '/meta', {
      releaseTag: $('metaReleaseTag').value.trim(),
      tags,
      notes: $('metaNotes').value.trim(),
      isBaseline: $('metaBaseline').checked,
    });
    text('metaStatus', 'Metadata saved.');
    loadHistory();
  } catch (err) {
    text('metaStatus', err.message);
  }
};
$('metaDelete').onclick = async () => {
  const id = $('metaReportId').value;
  if (!id || !confirm('Delete this report permanently?')) return;
  try {
    await api('reports/' + id, undefined, { method: 'DELETE' });
    text('metaStatus', 'Report deleted.');
    loadHistory();
  } catch (err) {
    text('metaStatus', err.message);
  }
};

// ---------------- Overview ----------------
async function loadOverview() {
  try {
    const [items, orgs, projects, health] = await Promise.all([
      api('reports'),
      api('orgs'),
      api('projects'),
      fetch('/ready').then((r) => r.json()).catch(() => ({ status: 'unknown' })),
    ]);
    cachedReports = items;
    activeOrg = orgs[0] ?? null;
    text('ovTotalRuns', items.length);
    text('ovOrgLabel', activeOrg?.name || 'Default Organisation');
    const completed = items.filter(({ report }) => report.metrics?.pass != null);
    const passed = completed.filter(({ report }) => report.metrics.pass === true).length;
    text('ovPassRate', completed.length ? Math.round((passed * 100) / completed.length) + '%' : '—');
    const p95s = completed
      .map(({ report }) => report.metrics.p95)
      .filter((v) => v != null)
      .sort((a, b) => a - b);
    text('ovMedianP95', p95s.length ? p95s[Math.floor(p95s.length / 2)] + ' ms' : '—');
    text('ovStorage', health.status === 'ready' ? 'Healthy' : 'Degraded');
    text('ovSchema', 'Schema v' + (health.schemaVersion ?? 2));

    $('ovProjects').replaceChildren(
      ...projects.map((p) => {
        const card = element('div', '');
        card.className = 'item-card';
        card.append(
          element('strong', p.name),
          element('small', `Slug: ${p.slug} · P95 SLO: ${p.slo?.p95Ms ?? 500} ms · Err ≤ ${p.slo?.errorRatePct ?? 1}%`),
        );
        return card;
      }),
    );
    drawTrendChart(buildTrend(items));
  } catch (err) {
    text('trendEmpty', err.message);
  }
}
$('ovRefresh').onclick = loadOverview;

function drawTrendChart(trend) {
  const svg = $('trendChart');
  const empty = $('trendEmpty');
  if (trend.length < 2) {
    svg.replaceChildren();
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  const w = Math.max(300, svg.clientWidth || 680);
  const h = 190;
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  const left = 44,
    right = w - 20,
    top = 18,
    bottom = h - 28;
  const max = Math.max(50, ...trend.flatMap((t) => [t.p50 || 0, t.p95 || 0, t.p99 || 0]));
  const x = (i) => left + ((right - left) * i) / (trend.length - 1);
  const y = (v) => bottom - ((bottom - top) * (v || 0)) / max;

  const lineOf = (key, color) => {
    const pts = trend.map((t, i) => `${x(i).toFixed(1)},${y(t[key]).toFixed(1)}`).join(' ');
    return `<polyline fill="none" stroke="${color}" stroke-width="2.4" points="${pts}" />`;
  };
  let html = '';
  for (let i = 0; i <= 3; i++) {
    const v = Math.round((max * i) / 3);
    const py = y(v);
    html += `<line x1="${left}" y1="${py}" x2="${right}" y2="${py}" stroke="var(--line)" stroke-dasharray="3 4"/>`;
    html += `<text x="${left - 8}" y="${py + 4}" text-anchor="end" font-size="11" fill="var(--muted)">${v}</text>`;
  }
  html += lineOf('p99', '#d97706') + lineOf('p95', '#00856b') + lineOf('p50', '#359cfa');
  html += `<text x="${left}" y="${h - 6}" font-size="11" fill="var(--muted)">Oldest</text>`;
  html += `<text x="${right}" y="${h - 6}" text-anchor="end" font-size="11" fill="var(--muted)">Latest</text>`;
  svg.innerHTML = html;
}

// ---------------- Compare ----------------
async function loadCompareOptions() {
  text('compareError', '');
  try {
    const items = await api('reports');
    cachedReports = items;
    const opts = (sel) => {
      sel.replaceChildren();
      for (const { report, meta } of items) {
        const opt = element(
          'option',
          `${targets[report.config.target]} · ${patterns[report.config.pattern]} · ${meta?.releaseTag || report.id.slice(0, 8)}${meta?.isBaseline ? ' [Baseline]' : ''}`,
        );
        opt.value = report.id;
        sel.append(opt);
      }
    };
    opts($('compareBaseline'));
    opts($('compareCandidate'));
    if (items.length >= 2) {
      const baseIdx = items.findIndex(({ meta }) => meta?.isBaseline);
      $('compareBaseline').selectedIndex = baseIdx >= 0 ? baseIdx : 1;
      $('compareCandidate').selectedIndex = 0;
    }
  } catch (err) {
    text('compareError', err.message);
  }
}
$('runCompareBtn').onclick = async () => {
  text('compareError', '');
  const baseId = $('compareBaseline').value;
  const candId = $('compareCandidate').value;
  if (!baseId || !candId) {
    text('compareError', 'Select two saved reports to compare.');
    return;
  }
  try {
    const res = await api(`reports/compare?baseline=${encodeURIComponent(baseId)}&candidate=${encodeURIComponent(candId)}`);
    $('compareResult').hidden = false;
    const badge = $('compareVerdictBadge');
    badge.textContent = res.verdict[0].toUpperCase() + res.verdict.slice(1);
    badge.className =
      'pill ' + (res.verdict === 'regression' ? 'bad' : res.verdict === 'warning' ? 'warn' : '');
    $('compareReasons').replaceChildren(...res.reasons.map((r) => element('li', r)));
    const rows = [
      ['P50 latency (ms)', res.metrics.p50],
      ['P95 latency (ms)', res.metrics.p95],
      ['P99 latency (ms)', res.metrics.p99],
      ['Average latency (ms)', res.metrics.avg],
      ['Throughput (req/s)', res.metrics.rps],
      ['Error rate (%)', res.metrics.errorRatePct],
      ['Availability (%)', res.metrics.availabilityPct],
    ];
    $('compareRows').replaceChildren(
      ...rows.map(([label, d]) => {
        const tr = element('tr', '');
        for (const v of [
          label,
          d.baseline ?? '—',
          d.candidate ?? '—',
          d.delta != null ? (d.delta > 0 ? '+' + d.delta : d.delta) : '—',
          d.pct != null ? (d.pct > 0 ? '+' + d.pct + '%' : d.pct + '%') : '—',
        ]) {
          tr.append(element('td', v));
        }
        return tr;
      }),
    );
  } catch (err) {
    text('compareError', err.message);
  }
};

// ---------------- Monitoring & Telemetry ----------------
async function loadMonitoring() {
  try {
    const items = await api('reports');
    $('telRunId').replaceChildren(element('option', 'No specific run'));
    $('telRunId').options[0].value = '';
    for (const { report } of items) {
      const opt = element('option', `${targets[report.config.target]} · ${report.id.slice(0, 8)}`);
      opt.value = report.id;
      $('telRunId').append(opt);
    }
    const telemetry = await api('telemetry');
    $('telList').replaceChildren(
      ...telemetry.map((t) => {
        const card = element('div', '');
        card.className = 'item-card';
        card.append(
          element('strong', `${t.source} (${t.summary.count} samples)`),
          element('small', `Peak CPU: ${t.summary.maxCpuPct ?? '—'}% · Peak Mem: ${t.summary.maxMemoryPct ?? '—'}% · Max DB: ${t.summary.maxDbLatencyMs ?? '—'} ms`),
          element('small', t.summary.findings.join(' ')),
        );
        return card;
      }),
    );
  } catch {}
  if (!isOperator()) {
    text('promPreview', 'Operator access required to inspect operational metrics and traces.');
    return;
  }
  try {
    const [m, prom, traces] = await Promise.all([
      api('metrics'),
      api('metrics/prometheus', undefined, { raw: true }),
      api('telemetry/traces?limit=20'),
    ]);
    cachedPromText = prom;
    text('monUptime', m.uptimeSeconds + ' s');
    text('monLoop', m.runtime?.eventLoopDelayMs ? m.runtime.eventLoopDelayMs.p99 + ' ms' : '—');
    text('monMemory', m.runtime?.memory ? amount(m.runtime.memory.rssBytes) : '—');
    text('monHeap', m.runtime?.memory ? 'Heap ' + amount(m.runtime.memory.heapUsedBytes) : '');
    text('monApiP95', m.runtime?.http?.latencyP95Ms != null ? m.runtime.http.latencyP95Ms + ' ms' : '—');
    text('monDenied', m.deniedCredentials + ' denied');
    text('promPreview', prom);
    $('traceRows').replaceChildren(
      ...traces.map((s) => {
        const tr = element('tr', '');
        for (const v of [s.name, s.status, s.durationMs + ' ms', s.traceId.slice(0, 12)]) {
          tr.append(element('td', v));
        }
        return tr;
      }),
    );
  } catch (err) {
    text('promPreview', err.message);
  }
}
$('monRefresh').onclick = loadMonitoring;
$('monDownloadProm').onclick = () => {
  if (!cachedPromText) return;
  downloadBlob(cachedPromText, 'load-lab.prom', 'text/plain');
};
$('telemetryForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api('telemetry', {
      source: $('telSource').value.trim(),
      format: $('telFormat').value,
      runId: $('telRunId').value || null,
      data: $('telData').value,
    });
    text('telStatus', 'Server telemetry imported and correlated.');
    $('telData').value = '';
    loadMonitoring();
  } catch (err) {
    text('telStatus', err.message);
  }
};

// ---------------- Admin ----------------
const admTabs = {
  admTabOrgs: 'admOrgs',
  admTabAudit: 'admAudit',
  admTabSchedules: 'admSchedules',
  admTabSessions: 'admSessions',
};
for (const [tabId, panelId] of Object.entries(admTabs)) {
  $(tabId).onclick = () => {
    for (const [t, p] of Object.entries(admTabs)) {
      $(t).setAttribute('aria-selected', String(t === tabId));
      $(p).hidden = p !== panelId;
    }
    if (panelId === 'admAudit') loadAudit();
    if (panelId === 'admSchedules') loadSchedules();
    if (panelId === 'admSessions') loadSessions();
  };
}
async function loadAdmin() {
  try {
    const [orgs, projects] = await Promise.all([api('orgs'), api('projects')]);
    activeOrg = orgs[0] ?? null;
    if (activeOrg) {
      $('orgName').value = activeOrg.name || '';
      $('orgDisplayName').value = activeOrg.branding?.displayName || '';
      $('orgPrimaryColor').value = activeOrg.branding?.primaryColor || '#006c56';
      $('orgFooterNote').value = activeOrg.branding?.footerNote || '';
    }
    $('projectList').replaceChildren(
      ...projects.map((p) => {
        const card = element('div', '');
        card.className = 'item-card';
        card.append(
          element('strong', p.name),
          element('small', `${p.slug} · P95 SLO ${p.slo?.p95Ms ?? 500} ms`),
        );
        return card;
      }),
    );
  } catch (err) {
    text('orgStatus', err.message);
  }
}
$('orgSettingsForm').onsubmit = async (e) => {
  e.preventDefault();
  if (!activeOrg) return;
  try {
    await api(
      'orgs/' + activeOrg.id,
      {
        name: $('orgName').value.trim(),
        branding: {
          displayName: $('orgDisplayName').value.trim(),
          primaryColor: $('orgPrimaryColor').value.trim(),
          footerNote: $('orgFooterNote').value.trim(),
        },
      },
      { method: 'PUT' },
    );
    text('orgStatus', 'Organisation settings updated.');
    loadAdmin();
  } catch (err) {
    text('orgStatus', err.message);
  }
};
$('projectCreateForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api('projects', {
      slug: $('projSlug').value.trim(),
      name: $('projName').value.trim(),
      slo: { p95Ms: $('projP95').valueAsNumber || 500, errorRatePct: 1, availabilityPct: 99 },
    });
    text('projStatus', 'Project created.');
    $('projSlug').value = $('projName').value = '';
    loadAdmin();
  } catch (err) {
    text('projStatus', err.message);
  }
};
async function loadAudit() {
  if (!isOperator()) {
    $('auditRows').replaceChildren();
    text('integrityResult', 'Operator access required to inspect audit records.');
    return;
  }
  try {
    const action = $('auditSearchAction').value.trim();
    const rows = await api('audit' + (action ? '?action=' + encodeURIComponent(action) : ''));
    $('auditRows').replaceChildren(
      ...rows.slice(0, 100).map((r) => {
        const tr = element('tr', '');
        for (const v of [r.id, r.at, r.actor, r.action, r.runId || '—']) tr.append(element('td', v));
        return tr;
      }),
    );
  } catch (err) {
    text('integrityResult', err.message);
  }
}
$('auditRefreshBtn').onclick = loadAudit;
$('verifyIntegrityBtn').onclick = async () => {
  try {
    const res = await api('audit/verify');
    text(
      'integrityResult',
      `${res.ok ? 'Integrity OK' : 'INTEGRITY FAILED'} · Sealed: ${res.sealed ? 'Yes' : 'No (local plaintext)'} · ${res.auditCount} audit rows checked.`,
    );
  } catch (err) {
    text('integrityResult', err.message);
  }
};
$('admExportAudit').onclick = async () => {
  try {
    downloadJson(await api('audit'), 'load-lab-audit.json');
  } catch (err) {
    text('integrityResult', err.message);
  }
};
async function loadSchedules() {
  try {
    const items = await api('schedules');
    $('scheduleList').replaceChildren(
      ...items.map((s) => {
        const card = element('div', '');
        card.className = 'item-card';
        const row = element('div', '');
        row.className = 'row';
        row.append(element('strong', s.name), element('span', `${s.cadence} · ${s.format.toUpperCase()}`));
        const acts = element('div', '');
        acts.className = 'actions section-gap-sm';
        if (isOperator()) {
          const trigger = element('button', 'Run now');
          trigger.onclick = async () => {
            await api(`schedules/${s.id}/run`, {});
            loadSchedules();
          };
          const del = element('button', 'Delete');
          del.onclick = async () => {
            await api(`schedules/${s.id}`, undefined, { method: 'DELETE' });
            loadSchedules();
          };
          acts.append(trigger, del);
        }
        card.append(row, element('small', `Next: ${s.nextRunAt || 'Disabled'} · Last: ${s.lastRunAt || 'Never'}`), acts);
        return card;
      }),
    );
    if (!items.length) $('scheduleList').replaceChildren(element('p', 'No scheduled reports yet.'));
  } catch (err) {
    text('schedStatus', err.message);
  }
}
$('scheduleCreateForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api('schedules', {
      name: $('schedName').value.trim(),
      cadence: $('schedCadence').value,
      format: $('schedFormat').value,
    });
    $('schedName').value = '';
    text('schedStatus', 'Schedule created.');
    loadSchedules();
  } catch (err) {
    text('schedStatus', err.message);
  }
};
async function loadSessions() {
  if (!isOperator()) {
    $('sessionRows').replaceChildren();
    return;
  }
  try {
    const rows = await api('auth/sessions');
    $('sessionRows').replaceChildren(
      ...rows.map((s) => {
        const tr = element('tr', '');
        const status = s.revokedAt ? 'Revoked' : s.expiresAt <= Date.now() ? 'Expired' : 'Active';
        for (const v of [s.actor, s.role, s.provider, new Date(s.expiresAt).toLocaleString(), status]) {
          tr.append(element('td', v));
        }
        const td = element('td', '');
        if (status === 'Active') {
          const btn = element('button', 'Revoke');
          btn.onclick = async () => {
            await api(`auth/sessions/${s.id}/revoke`, {});
            loadSessions();
          };
          td.append(btn);
        }
        tr.append(td);
        return tr;
      }),
    );
  } catch {}
}
$('sessRefreshBtn').onclick = loadSessions;

// ---------------- Modals & Exports ----------------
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
    'Export JSON for a full report, CSV for all request timings, or Executive HTML (print to PDF).',
    'Use Overview, Compare, Monitoring, and Admin to analyse trends, regressions, telemetry, projects, and audit integrity.',
  ])
    $('content').append(element('p', line));
};
function downloadBlob(body, filename, mime) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([body], { type: mime }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function downloadJson(data, name) {
  downloadBlob(JSON.stringify(data, null, 2), name, 'application/json');
}
$('export').onclick = () => {
  const report = run;
  dialog('Export report');
  for (const type of ['json', 'csv'])
    choice(type === 'json' ? 'Full report · JSON' : 'All requests · CSV', () => {
      const columns = ['seq', 'at', 'path', 'asset', 'status', 'ms', 'bytes', 'pageMs'];
      const body =
        type === 'json'
          ? JSON.stringify(report, null, 2)
          : [columns.join(','), ...report.samples.map((s) => columns.map((k) => s[k] ?? '').join(','))].join(
              '\r\n',
            );
      downloadBlob(body, 'load-lab-' + report.id + '.' + type, type === 'json' ? 'application/json' : 'text/csv');
    });
  choice('Executive report · HTML / Print PDF', async () => {
    try {
      const html = await api('reports/' + report.id + '/executive', undefined, { raw: true });
      downloadBlob(html, 'load-lab-executive-' + report.id + '.html', 'text/html');
    } catch (err) {
      message(err.message);
    }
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
$('account').onclick = () => {
  dialog('Account');
  $('content').append(
    element('p', [identity.tenant, identity.name, identity.role].filter(Boolean).join(' · ')),
  );
  if (isOperator())
    choice('Download audit log', async () => {
      try {
        downloadJson(await api('audit'), 'load-lab-audit.json');
      } catch (err) {
        message(err.message);
      }
    });
  if (domainVerificationEnabled) choice('Domain verification', openRegistry);
  if (!openAccess) {
    choice('Sign out', async () => {
      try {
        if (identity?.sessionId) await api('auth/logout', {});
      } catch {}
      signOut();
    });
  }
};

// ---------------- Site Analysis & Resource Waterfall ----------------
function renderWaterfall(raw, observation) {
  const wf = readWaterfall(raw);
  const panel = $('waterfallPanel');
  if (!wf.length) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const insights = analyzeObservationBottlenecks(observation);
  $('bottleneckList').replaceChildren(
    ...insights.map((ins) => {
      const card = element('div', '');
      card.className = 'item-card';
      card.append(element('strong', ins.title), element('small', ins.detail));
      return card;
    }),
  );
  const totalMs = Math.max(observation.loadMs, ...wf.map((w) => w.startMs + w.durationMs), 1);
  $('waterfallBars').replaceChildren(
    ...wf.slice(0, 40).map((w) => {
      const row = element('div', '');
      row.className = 'wf-row';
      const track = element('div', '');
      track.className = 'bar-track';
      const bar = element('div', '');
      bar.className = 'wf-bar';
      bar.style.left = Math.min(98, (w.startMs * 100) / totalMs).toFixed(1) + '%';
      bar.style.width = Math.max(1.5, (w.durationMs * 100) / totalMs).toFixed(1) + '%';
      track.append(bar);
      row.append(element('span', `#${w.index} ${w.kind}`), track, element('span', w.durationMs + ' ms'));
      return row;
    }),
  );
}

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
  const bucketed = perSecond.length > 120;
  const buckets = [];
  if (bucketed) {
    const count = 60;
    const size = Math.ceil(perSecond.length / count);
    for (let i = 0; i < perSecond.length; i += size) {
      const endSec = Math.min(perSecond.length, i + size);
      let sum = 0;
      for (let j = i; j < endSec; j++) sum += perSecond[j];
      buckets.push({ label: `${i + 1}–${endSec} s`, value: sum, avgPerSec: +(sum / (endSec - i)).toFixed(1) });
    }
  } else {
    for (let i = 0; i < perSecond.length; i++) {
      buckets.push({ label: `Second ${i + 1}`, value: perSecond[i], avgPerSec: perSecond[i] });
    }
  }
  const peakSec = Math.max(...perSecond);
  const high = Math.max(...buckets.map((b) => b.value), 1),
    width = Math.max(200, $('bars').clientWidth - 20),
    step = width / buckets.length;
  $('bars').setAttribute(
    'aria-label',
    bucketed
      ? `Modelled visit completions across ${perSecond.length} seconds in ${buckets.length} buckets`
      : 'Modelled visit completions per second: ' + perSecond.join(', '),
  );
  $('bars').setAttribute('viewBox', '0 0 ' + (width + 20) + ' 164');
  $('bars').innerHTML =
    '<text x="1" y="13" fill="currentColor">Peak · ' +
    peakSec +
    ' visits/s' +
    (bucketed ? ' (' + buckets.length + ' buckets)' : '') +
    '</text>' +
    buckets
      .map((b, i) => {
        const n = b.value;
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
          '"><title>' +
          b.label +
          ' · ' +
          n +
          ' visits' +
          (bucketed ? ' (' + b.avgPerSec + '/s avg)' : '') +
          '</title></rect>' +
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
  if (bucketed) {
    for (const b of buckets) {
      const row = $('values').insertRow();
      row.insertCell().textContent = b.label;
      row.insertCell().textContent = b.value + ' (' + b.avgPerSec + '/s)';
    }
  } else {
    for (const [i, value] of perSecond.entries()) {
      const row = $('values').insertRow();
      row.insertCell().textContent = i + 1;
      row.insertCell().textContent = value;
    }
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
  $('waterfallPanel').hidden = true;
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
    if (domainVerificationEnabled) {
      api('domains')
        .then((records) => {
          if (version === fileVersion) matchEvidence(records);
        })
        .catch(() => {});
    }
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
    renderWaterfall(raw, site);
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
$('urlAnalyzeForm').onsubmit = async (e) => {
  e.preventDefault();
  const url = $('siteUrl').value.trim();
  if (!url) return;
  const btn = $('analyzeUrlBtn');
  btn.disabled = true;
  btn.textContent = 'Analyzing URL…';
  text('urlError', '');
  text('fileError', '');
  setEvidence(null);
  $('waterfallPanel').hidden = true;
  try {
    const result = await api('analyze-url', { url }, { timeoutMs: 20000 });
    const hostLabel = new URL(result.finalUrl || result.origin).host;
    text('siteOrigin', hostLabel);
    text('observationKind', 'Measured · single-visit URL probe');
    const extras = [
      result.server ? 'Server ' + result.server : '',
      result.cacheControl ? 'Cache ' + result.cacheControl : '',
      result.contentEncoding ? 'Encoding ' + result.contentEncoding : '',
      result.truncated ? 'Body truncated at 5 MiB' : '',
    ].filter(Boolean);
    text(
      'when',
      new Date(result.observed).toLocaleString() +
        ' · HTTP ' +
        result.status +
        (extras.length ? ' · ' + extras.join(' · ') : ''),
    );
    $('observedStats').replaceChildren();
    for (const [label, value] of [
      ['First byte', latency(result.ttfbMs)],
      ['Total load', latency(result.loadMs)],
      ['HTTP status', String(result.status)],
      ['Response size', amount(result.bytes)],
      ['Redirects', String(result.redirects ?? 0)],
      ['Content type', result.contentType || '—'],
    ]) {
      const node = element('div', label);
      node.append(element('strong', value));
      $('observedStats').append(node);
    }
    if (result.status === 200) {
      site = readObservation(result);
      refreshEstimate();
      $('downloadSite').disabled = false;
    } else {
      site = null;
      refreshEstimate();
      $('downloadSite').disabled = true;
      text(
        'urlError',
        'Probe completed with HTTP ' +
          result.status +
          '. Offline capacity modeling requires an HTTP 200 response.',
      );
    }
    if (innerWidth <= 780) $('siteOrigin').closest('.plot').scrollIntoView({ block: 'start' });
  } catch (err) {
    text('urlError', err.message || 'Could not analyze URL.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Analyze URL';
  }
};

fill(defaults);
render(null);
async function boot() {
  if (token) {
    poll();
    return;
  }
  try {
    const res = await fetch('/api/status', { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const data = await res.json();
      if (data.openAccess) {
        openAccess = true;
        poll();
        return;
      }
    }
  } catch {}
}
boot();

// ---------------- Domain Registry (v2.2.0 preserved intact) ----------------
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
  $('issue').hidden = !isOperator();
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
