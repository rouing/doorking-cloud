# doorking-cloud-sdk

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
import { DoorKingClient } from "doorking-cloud-sdk";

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
const client = await DoorKingClient.connectOverCDP({ cdpUrl: "http://localhost:9222" });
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
  *(Or in Docker, use `mcr.microsoft.com/playwright:v1.50.0-noble`, or install system `chromium` and pass `executablePath: "/usr/bin/chromium"`.)*
- **Auto browser & container flags:** When `channel`/`executablePath` are omitted, `login()` auto-detects Playwright Chromium, system Chrome/Edge, and `/usr/bin/chromium*`. On Linux it automatically adds `--disable-dev-shm-usage` (prevents 64MB `/dev/shm` container crashes) and `--no-sandbox` / `--disable-setuid-sandbox` when running as `root` (override via `launchArgs`).
- **Always clean up & run sequentially:** Wrap runs in `try { ... } finally { await client.logout().catch(() => {}); await client.close(); }` to avoid orphaned Chromium processes or stale DK Cloud sessions, avoid concurrent calls on one client (ASP.NET per-session lock), and call `waitForIdle(gateId)` between hardware operations.

## Documentation

- **Standard Markdown docs:** [`./docs/README.md`](./docs/README.md)
  - Guides: [Overview](./docs/overview.md) · [Authentication](./docs/authentication.md) · [Multi-Gate](./docs/multi-gate.md) · [Field Limits & Constraints](./docs/constraints.md)
  - API Reference: [Auth & Extraction](./docs/api/auth-and-session.md) · [Residents & Vendors](./docs/api/residents-and-vendors.md) · [Hardware & Relays](./docs/api/hardware-and-transactions.md) · [System Config](./docs/api/system-configuration.md) · [Logs & Admin](./docs/api/logs-and-admin.md) · [Types & Limits](./docs/api/types-and-limits.md)
- **Docs7 site:** [`./docs7/`](./docs7/docs.json) — point Docs7's `docs_path` to `docs7` when publishing from GitHub.
