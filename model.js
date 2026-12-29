export const defaults = Object.freeze({
  target: 'store',
  pattern: 'ramp',
  users: 8,
  duration: 15,
  think: 600,
  browse: true,
  assets: false,
  method: 'GET',
  budget: 500,
  tolerance: 1,
});
export const targets = {
  store: 'Demo storefront',
  mixed: 'Intermittent errors',
  slow: 'Slow responses',
  app: 'Local application',
};
export const patterns = { steady: 'Steady', ramp: 'Ramp up', burst: 'Burst', random: 'Random' };

export function validate(input) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !Object.hasOwn(defaults, k)) ||
    Object.keys(defaults).some((k) => !Object.hasOwn(input, k))
  )
    throw Error('Use a complete test configuration.');
  for (const [k, min, max] of [
    ['users', 1, 12],
    ['duration', 2, 60],
    ['think', 100, 3000],
    ['budget', 1, 2000],
    ['tolerance', 0, 100],
  ]) {
    if (!Number.isInteger(input[k]) || input[k] < min || input[k] > max)
      throw Error(k + ' must be a whole number from ' + min + ' to ' + max + '.');
  }
  const { target, pattern, method, assets, browse } = input;
  if (
    typeof target !== 'string' ||
    !Object.hasOwn(targets, target) ||
    typeof pattern !== 'string' ||
    !Object.hasOwn(patterns, pattern) ||
    !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ||
    typeof assets !== 'boolean' ||
    typeof browse !== 'boolean' ||
    (target === 'app' && method !== 'GET') ||
    ((target === 'app' || method !== 'GET') && (assets || browse))
  )
    throw Error('Choose a supported scenario and method.');
  return Object.freeze({ ...input });
}

// A fixed sequence lets the plan, the runner and a replay agree.
export function usersAt({ users, pattern }, fraction) {
  const p = Math.min(0.999999, Math.max(0, fraction));
  switch (pattern) {
    case 'steady':
      return users;
    case 'ramp':
      return 1 + Math.floor(users * p);
    case 'burst':
      return (p * 3) % 1 < 0.6 ? Math.ceil(users / 4) : users;
    case 'random':
      return Math.ceil(users * [0.25, 0.7, 0.4, 1, 0.6, 0.2, 0.85, 0.5, 0.9, 0.35][Math.floor(p * 10)]);
  }
}

export function summarize(samples, elapsed, config) {
  const completed = samples.filter((s) => s.status !== 'cancelled');
  const total = completed.length;
  const times = completed.map((s) => s.ms).sort((a, b) => a - b);
  const rank = (p) => times[Math.ceil(total * p) - 1] ?? null;
  const errors = { '3xx': 0, '4xx': 0, '5xx': 0, timeout: 0, network: 0, oversize: 0 };
  let bytes = 0,
    ok = 0,
    assets = 0,
    pages = 0,
    pageTime = 0;
  for (const s of completed) {
    bytes += s.bytes;
    if (s.asset) assets++;
    if (s.pageMs != null) {
      pages++;
      pageTime += s.pageMs;
    }
    if (typeof s.status === 'number' && s.status >= 200 && s.status < 300) ok++;
    else errors[typeof s.status === 'number' ? Math.floor(s.status / 100) + 'xx' : s.status]++;
  }
  const failed = total - ok;
  return {
    total,
    ok,
    failed,
    cancelled: samples.length - total,
    bytes,
    errors,
    assets,
    pages,
    pageAvg: pages ? Math.round(pageTime / pages) : null,
    p50: rank(0.5),
    p95: rank(0.95),
    p99: rank(0.99),
    avg: total ? Math.round(times.reduce((a, b) => a + b, 0) / total) : null,
    rps: elapsed ? +((total * 1000) / elapsed).toFixed(2) : 0,
    pass: total ? rank(0.95) <= config.budget && failed * 100 <= config.tolerance * total : null,
  };
}
