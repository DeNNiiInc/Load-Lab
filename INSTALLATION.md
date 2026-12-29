# Installation Guide

## Prerequisites

- **Node.js**: Version `24` or newer (tested on Node 24 and Node 26).
- **OS**: Windows, macOS, or Linux.
- **Browsers (for E2E tests only)**: Chromium, Firefox, and WebKit via Playwright.

## Clean Installation

```bash
git clone https://github.com/DeNNiiInc/Website-Stress-Test.git
cd Website-Stress-Test
npm ci
```

On Windows environments where PowerShell blocks `.ps1` shims, invoke `npm.cmd` and `npx.cmd`.

## Optional Playwright Browser Installation

```bash
npx playwright install chromium firefox webkit
```

## First Run

```bash
npm start
```

1. Open the printed address (default `http://127.0.0.1:3000/`).
2. Read the printed `accounts.json` path privately.
3. Copy the 64-character hex operator key into **Sign in**.
4. Keep `accounts.json`, `.lab-data/`, and any seal/backup keys out of Git and shared storage.

## Managed Startup (Single-Host Supervision)

```bash
npm run start:managed
```
