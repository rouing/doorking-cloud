# doorking-cloud-sdk

> **Status: not approved for live sends.** This repository is now the `doorking-cloud` sidecar service. Every apply and send is refused until the portal's real labels and permission values are captured in `src/sdk/portal-contract.ts`.
>
> Fix these before the first live send:
>
> - The check that only the intended gate is ticked and the click on Send happen in separate browser steps, so the page could change in between.
> - A session slot is freed before its Chromium process has exited.
> - `newContext`, `newPage`, `route` and dialog calls have no deadline and could hang.
> - A field that is still being edited may not be saved before the next click.
>
> The usage below and in `docs/` and `docs7/` still describes the old client API, which has been removed.

TypeScript SDK for automating **DoorKing DK Cloud Entry System Manager** (`https://access.doorking.com`) via `playwright-core`. Supports credential login, Chrome CDP attach, multi-gate extraction, full CRUD, **Send Data**, **Receive Transactions**, live **Relay Control**, and all system configuration popups.

## Install

Requires **Node.js 24+** and Chrome or Microsoft Edge (or a custom Chromium binary via `executablePath`).

```bash
npm install doorking-cloud-sdk
```

From source:

```bash
npm install
npm run build
```

## Quick Start

```ts
import { DoorKingClient } from 'doorking-cloud-sdk';

const client = await DoorKingClient.login({
  username: process.env.DK_USERNAME!,
  password: process.env.DK_PASSWORD!,
  headless: true, // auto-detects Playwright Chromium, Chrome, Edge, or Linux Chromium
});

try {
  const systems = await client.getEntrySystems();
  const gateId = systems[0].id;

  // Read-only full snapshot (or extractAllSystems() for multi-gate accounts)
  const snapshot = await client.extractAll(gateId);
  console.log(`${snapshot.entrySystem.entrySystemName}: ${snapshot.residents.length} residents`);

  // Push cloud changes to gate hardware ("Snd Data")
  await client.sendData(gateId, { sendAll: false });
  await client.waitForIdle(gateId);

  // Pull hardware events ("Rcv Tran")
  await client.receiveTransactions(gateId);
  await client.waitForIdle(gateId);
} finally {
  await client.logout();
  await client.close();
}
```

Or attach to an already-logged-in Chrome window started with `--remote-debugging-port=9222`:

```ts
const client = await DoorKingClient.connectOverCDP({ cdpUrl: 'http://localhost:9222' });
```

### Local Login Smoke Test

```bash
cp .env.example .env
# Fill in DK_USERNAME and DK_PASSWORD in .env (gitignored)
npm run test:login
```

## Headless Linux & Docker Notes

- **Install browser + OS libs once on bare Linux:**
  ```bash
  npx playwright-core install chromium --with-deps
  ```
  _(Or in Docker, use `mcr.microsoft.com/playwright:v1.50.0-noble`, or install system `chromium` and pass `executablePath: "/usr/bin/chromium"`.)_
- **Auto browser & container flags:** When `channel`/`executablePath` are omitted, `login()` auto-detects Playwright Chromium, system Chrome/Edge, and `/usr/bin/chromium*`. On Linux it automatically adds `--disable-dev-shm-usage` (prevents 64MB `/dev/shm` container crashes) and `--no-sandbox` / `--disable-setuid-sandbox` when running as `root` (override via `launchArgs`).
- **Always clean up & run sequentially:** Wrap runs in `try { ... } finally { await client.logout().catch(() => {}); await client.close(); }` to avoid orphaned Chromium processes or stale DK Cloud sessions, avoid concurrent calls on one client (ASP.NET per-session lock), and call `waitForIdle(gateId)` between hardware operations.

## Documentation

- **Standard Markdown docs:** [`./docs/README.md`](./docs/README.md)
  - Guides: [Overview](./docs/overview.md) · [Authentication](./docs/authentication.md) · [Multi-Gate](./docs/multi-gate.md) · [Field Limits & Constraints](./docs/constraints.md)
  - API Reference: [Auth & Extraction](./docs/api/auth-and-session.md) · [Residents & Vendors](./docs/api/residents-and-vendors.md) · [Hardware & Relays](./docs/api/hardware-and-transactions.md) · [System Config](./docs/api/system-configuration.md) · [Logs & Admin](./docs/api/logs-and-admin.md) · [Types & Limits](./docs/api/types-and-limits.md)
- **Docs7 site:** [`./docs7/`](./docs7/docs.json) — point Docs7's `docs_path` to `docs7` when publishing from GitHub.
