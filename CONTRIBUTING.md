# Contributing to Load Lab

## Principles

1. **Zero unnecessary dependencies**: Prefer Node.js 24+ built-ins (`node:sqlite`, `node:crypto`, `node:http`, `node:test`) and browser-native APIs.
2. **Preserve the safety boundary**: Never modify `engine.js` to send workload traffic to public or third-party websites or bypass `X-Load-Lab: allow` opt-in.
3. **Preserve backward compatibility**: Keep existing tests, API payloads, and v2.2.0 database upgrades working.
4. **No secrets in Git**: Never commit `accounts.json`, `policy.json`, `.env`, `*.key`, `*.jwe`, `.lab-data/`, or `test-results/`.
5. **Zero external CDN requests**: All dashboard assets must remain same-origin.

## Local Workflow

```bash
npm ci
npm test
npm run test:e2e
npm run test:soak
```

Submit pull requests against `main` with clear descriptions of changes, verification results, and any remaining limitations. Ensure GitHub Actions (Node 24 and Node 26) passes before merge.

## Licensing Notice

`LICENSE` contains GNU GPLv3 while `package.json` currently declares `"private": true` without a `license` field. Consult the repository owner before modifying license metadata or redistributing derived works.
