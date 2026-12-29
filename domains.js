import { randomBytes, randomUUID } from 'node:crypto';
import { Resolver } from 'node:dns/promises';

export function hostname(input) {
  if (
    typeof input !== 'string' ||
    input.length > 243 ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(input) ||
    /\.(local|internal|localhost|onion|arpa)$/i.test(input)
  )
    throw Error('Enter an exact DNS hostname without a scheme, port, path or wildcard.');
  return input.toLowerCase();
}

export async function dnsTxt(name, resolver = new Resolver({ timeout: 1100, tries: 1 })) {
  const timer = setTimeout(() => resolver.cancel(), 2100);
  try {
    return await resolver.resolveTxt(name);
  } finally {
    clearTimeout(timer);
  }
}

// A point-in-time DNS observation. The HTTP dispatcher never consumes these records.
export function registry(store, { clock = Date.now, lookup = dnsTxt } = {}) {
  let checking = false,
    next = 0;
  const state = (row) =>
    row.revoked ? 'revoked' : row.expires <= clock() ? 'expired' : row.checked ? 'verified' : 'pending';
  function view(row, operator) {
    const { value, reference, ...rest } = row;
    return {
      ...rest,
      state: state(row),
      name: '_load-lab.' + row.host,
      ...(operator
        ? { reference, ...(['pending', 'verified'].includes(state(row)) ? { value } : {}) }
        : {}),
    };
  }
  function save(actor, row, action, reclaim) {
    store.domain(actor, row, action, reclaim);
    return view(row, true);
  }
  async function change(actor, input, stillAllowed = () => true) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw Error('Expected a domain request.');
    const { action, id, kind, reference = '' } = input;
    const rows = store.domains();
    if (action === 'issue') {
      const host = hostname(input.host);
      if (
        Object.keys(input).some((k) => !['action', 'kind', 'host', 'reference'].includes(k)) ||
        !(
          (kind === 'owner' && reference === '') ||
          (kind === 'delegated' &&
            typeof reference === 'string' &&
            /^[a-z0-9][a-z0-9._-]{1,47}$/i.test(reference))
        )
      )
        throw Error('Use owner or delegated access with an approval ID.');
      const old = rows.find((r) => r.host === host);
      let reclaim;
      if (!old && rows.length >= 100) {
        reclaim = rows
          .filter((r) => ['revoked', 'expired'].includes(state(r)))
          .sort((a, b) => (a.revoked ?? a.expires) - (b.revoked ?? b.expires))[0];
        if (!reclaim) throw Error('Domain limit reached. Revoke an active record to make space.');
      }
      if (old && ['pending', 'verified'].includes(state(old)))
        throw Error('Revoke the current record before issuing another.');
      const now = clock();
      return save(
        actor,
        {
          id: randomUUID(),
          host,
          kind,
          reference,
          issuedBy: actor,
          issued: now,
          expires: now + 3600000,
          value: 'load-lab-verification=' + randomBytes(32).toString('hex'),
        },
        'issued',
        reclaim,
      );
    }
    const row = rows.find((r) => r.id === id);
    if (!row || !['check', 'revoke'].includes(action) || Object.keys(input).length !== 2)
      throw Error('Unknown request. Refresh the registry.');
    if (!['pending', 'verified'].includes(state(row))) throw Error('This record is revoked or expired.');
    if (action === 'revoke') return save(actor, { ...row, revoked: clock() }, 'revoked');
    if (checking || next > clock()) throw Error('Wait ten seconds before checking DNS again.');
    checking = true;
    next = clock() + 10000;
    let found = false;
    try {
      try {
        const records = await lookup('_load-lab.' + row.host + '.');
        found = records.some((parts) => parts.join('') === row.value);
      } catch {
        found = false;
      }
      if (!(await stillAllowed())) throw Error('Access changed. Sign in again.');
      const current = store.domains().find((r) => r.id === id);
      if (!current || !['pending', 'verified'].includes(state(current)))
        throw Error('Record changed or expired. Refresh the registry.');
      const now = clock();
      return save(
        actor,
        {
          ...row,
          checked: found ? now : null,
          attempt: now,
          expires: found && !row.checked ? now + 86400000 : row.expires,
          ...(!found && row.checked ? { revoked: now } : {}),
        },
        found ? 'verified' : 'unconfirmed',
      );
    } finally {
      checking = false;
    }
  }
  return { list: (operator) => store.domains().map((r) => view(r, operator)), change };
}
