# Load Lab · Website Stress Test

Analyse browser timings from a real site or run bounded HTTP workloads against an isolated local application. Site analysis works offline. The two modes measure different things.

![Load Lab report with latency, request counts and pass criteria](screenshots/hero.png)

## Run locally

Use Node.js 24 or later. From the checkout or extracted release folder run `npm ci` to install the locked dependencies, then `npm start`, then open [the local dashboard](http://127.0.0.1:3000/). Use the printed address exactly. Opening index.html directly will not work. Press Ctrl+C to stop the server.

On first start the terminal shows the path to the local accounts file. Open that file privately and copy the operator's 64-character key into **Sign in**. Keep the file out of source control, support tickets and shared folders. See [operating notes](OPERATIONS.md) for viewer setup and key rotation.

## Verify domain control

1. Open **Site analysis → Domain verification** as an operator. Enter a single ASCII hostname, such as `www.example.org`. Choose the owner or delegated option. For delegated work enter a ticket ID and retain the signed authorisation in your organisation’s system.
2. Have the DNS administrator publish the displayed TXT name and value. The name is fully qualified. If the provider appends the zone name, enter only the relative part. Never share an account credential or upload a private document.
3. Select **Check DNS** within one hour. Only the exact challenge for this host is accepted. The application uses its system DNS servers. A matching observation lasts at most 24 hours. A failed recheck invalidates the record. Choose **Revoke** to withdraw it immediately and remove the TXT value from DNS.
4. Import a capture of the same hostname. The browser matches the registry locally and includes the last observed DNS match and expiry in the exported analysis. Open the registry for current status. Treat the export as historical evidence. The browser never sends imported URLs to a resolver.

An operator can request a challenge, a viewer can inspect status. A TXT response documents control of a DNS record at a point in time. It does not authenticate the approver, validate a contract, cover other hosts or permit public workload generation.

## Managed operation

[Operating notes](OPERATIONS.md) cover signed enterprise access tokens, a dedicated service and database per tenant, signed audit forwarding, health and metrics, supervised restart and encrypted backups. Run `npm run start:managed` for crash recovery on the same host.

## Analyse a real website

1. Open **Site analysis** and select **Open Corporate Tech sample**, or import `examples/corporatetech-observation.json`. This is an anonymised timing capture from one visit to the Corporate Tech homepage. No live site is contacted when you import it.
2. To use your own measurements, import a single-page browser HAR with a successful HTML document, a page start and a positive load event time. Files are limited to 10 MiB and 25,000 entries. HAR files may contain sensitive content. This tab processes them in memory. It does not upload or replay them.
3. The measured panel shows the original visit. Resource P95 describes individual resource durations in that capture, not the distribution of user page loads. Unavailable sizes and navigation timings are excluded. The reported transfer excludes the main HTML document.
4. Change the model to compare patterns. Every simulated visit takes the original page load time. New visits are scheduled on 100 ms increments after the specified think time. A visit already in progress can finish after demand drops. The output is an arithmetic estimate. It cannot measure contention, throughput limits or breaking points.
5. **Export analysis** saves the origin, summary and estimates. Neither raw resource URLs nor credentials are included. The local run database does not store imported captures.

![Website analysis with real timings and a separate offline estimate](screenshots/analysis.png)

## Run a local workload

1. Select **Demo storefront** and **Run test**. The default plan ramps to eight scheduled users over 15 seconds.
2. Inspect the per-second chart, switch to P95 and check the request log. **Pause** stops new work and freezes the test clock. Pending requests settle. **Stop test** cancels outstanding work and produces a partial report.
3. **Export** saves a full JSON report or all request rows as CSV. **New test** copies the settings. Choose **Intermittent errors** to check the failure path.

The server holds one run at a time. Refreshing or closing the page does not stop it. The last 20 completed or stopped reports persist in SQLite across restarts. A preset and the colour theme stay in the browser. History contains no response bodies. Export reports you need to retain longer.

## Test a local development app

Start your disposable app on a separate loopback port. It must respond to `HEAD /` with HTTP 200 and the response header `X-Load-Lab: allow`. Every subsequent `GET /` must also return this header. Missing consent ends the run. Only use a read-only route that does not trigger external calls or business actions.

Set `LAB_APP_PORT` to that port before starting Load Lab. For example, in PowerShell run `$env:LAB_APP_PORT = '4100'` followed by `npm start`. Select **Local app** in the dashboard. The consent probe is excluded from sample totals. The runner only connects to IPv4 loopback. It never follows redirects, parses arbitrary links or sends custom credentials.

## Workload model

- **Steady** schedules all users throughout. **Ramp up** adds users in equal time steps. **Burst** alternates low and peak demand three times. **Random** repeats a fixed ten-step sequence for comparison.
- Each user has at most one pending request. Think time is the delay between visits. Scheduled users can differ from in-flight requests. A shared dispatcher spaces workload starts at least 50 ms apart. Every asset uses the same capacity.
- Limits are 1–12 users, 2–60 seconds, 100–3,000 ms think time, one second per request and 256 KiB per response before cancellation. A two-minute wall clock stops abandoned paused runs. Each request uses a fresh HTTP connection.
- The fixture simulates a four-page path and two asset transfers per successful page when enabled. GET follows a fixed route list. POST, PUT, PATCH and DELETE use the fixture only and do not persist data. The mixed scenario alternates 503 and 404 every fifth request. Slow responses exceed the timeout.
- This measures HTTP requests. There is no browser rendering, JavaScript execution, cache simulation or network capacity estimate for another site.

## Read the report

`total = ok + failed`. A 2xx response succeeds. Redirects, HTTP errors, network errors, oversized responses and timeouts fail. Cancelled requests are listed separately and excluded from totals, timings and payload bytes. The engine cancels in-flight requests at the deadline, so always inspect cancellations.

P50, P95 and P99 use the nearest rank across all settled, non-cancelled requests, including failures and assets. Mean page time covers the page and its queued assets through the last completed transfer, including waits. Times are milliseconds. Bytes count received payload chunks before completion or failure. The rate is total divided by active elapsed time. Chart bins count completed requests in each second, including a partial last bin. The log shows the most recent 100 records.

Only a completed run with samples receives a pass or fail. P95 and the unrounded failed percentage must both be within the configured limits. A passing fixture run says nothing about production capacity.

## Verification

- `npm test` runs the Node tests.
- `npm run test:soak` runs the maximum 60-second local fixture plan and checks the report.
- `npm ci` installs the pinned development tools. Run `npx playwright install chromium firefox webkit` to provision test browsers. `npm run test:e2e` runs Chromium. Set `BROWSERS=chromium,firefox,webkit` in the environment for the full suite. The browsers visit only the local dashboard. The registry suite uses temporary signed tokens and a real TXT lookup against a loopback-only DNS fixture. Results go to `test-results/`.
- The verification ledger records sampled checks and intentional single-defect tests. Its scope is limited to the inputs exercised.

## Migration and operating limits

This branch replaces the public forwarding proxy and browser workers. It drops arbitrary destinations, destructive requests to real apps, custom headers and payloads, unrestricted crawling, public deployment scripts and unattended updates. Old presets and proxy clients are incompatible. Do not put this local service behind a reverse proxy, public tunnel or shared listener.

Local mode uses per-account keys and a shared report collection on a trusted host. Operators control runs and inspect the audit log. Viewers have read access. Corporate mode validates access tokens against pinned public keys. An external identity provider and an operator-managed host boundary are required. Multi-host failover and interactive single sign-on are outside this release. See [operating notes](OPERATIONS.md) for release considerations. Review the original [license](LICENSE) before distribution.
