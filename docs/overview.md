# DoorKing Cloud SDK (`doorking-cloud-sdk`)

`doorking-cloud-sdk` is a strongly typed TypeScript SDK for automating **DoorKing DK Cloud Entry System Manager** (`https://access.doorking.com`).

DK Cloud is a legacy ASP.NET WebForms application powered by `UpdatePanel` partial postbacks and Infragistics `WebDataGrid` controls. This SDK uses `playwright-core` to drive DK Cloud cleanly via its client-side `Sys.WebForms.PageRequestManager` and `$find(...)` APIs—avoiding brittle HTML scraping and manual `__VIEWSTATE` replay.

## Capabilities

- **Authentication:** Headless/headed login via `DoorKingClient.login()`, or attach to an already-logged-in Chrome/Edge window via `DoorKingClient.connectOverCDP()`.
- **Complete Extraction:** Extract single gates (`extractAll()`) or every gate on a multi-gate account (`extractAllSystems()`), plus CSV resident exports and Excel (`.xlsx`) transaction exports.
- **Full CRUD:** Add, update, search, and delete Residents, Resident Devices, and Vendors, with automatic pagination across 500+ row grids and fail-fast `FIELD_LIMITS` validation.
- **Hardware Operations:** Trigger **Send Data** (`sendall=n|y`), **Receive Transactions**, `waitForIdle()` polling on `SessionLog.aspx`, and live **Relay Control** (`checkRelays` / `setRelayControl`).
- **System Configuration:** Read and update System Info, Hold Open schedules, 64-floor Security Levels (including `HOL` mode), Anti-Passback, Scheduled Transfers, Relays & Tracker expansion boards, Device Associations, Facility Codes, Holiday Schedules, System Messages, Relay/Elevator matrices, Elevator References, and Preferences.

## Installation

Requires **Node.js 24+** and Chrome or Microsoft Edge installed locally (or any Chromium binary passed via `executablePath`).

```bash
npm install doorking-cloud-sdk
```

Or install from this repository locally:

```bash
cd doorking-cloud-sdk
npm install
npm run build
```

## Quick Start

```ts
import { DoorKingClient } from 'doorking-cloud-sdk';

const client = await DoorKingClient.login({
  username: process.env.DK_USERNAME!,
  password: process.env.DK_PASSWORD!,
  headless: true,
  channel: 'chrome',
});

try {
  // 1. Discover all entry systems (gates) on the account
  const systems = await client.getEntrySystems();
  const gateId = systems[0].id;

  // 2. Extract everything for a gate (strictly read-only)
  const snapshot = await client.extractAll(gateId);
  console.log(
    `${snapshot.entrySystem.entrySystemName}: ${snapshot.residents.length} residents, ${snapshot.transactions.length} transactions`,
  );

  // 3. Add a resident with an initial card/device
  await client.addResident(
    gateId,
    { name: 'Doe, Jane', directoryCode: '927', entryCode: '4321', securityLevel: '01' },
    { device: '65001', notes: 'Primary fob' },
  );

  // 4. Push cloud changes to physical gate hardware ("Snd Data")
  await client.sendData(gateId, { sendAll: false });
  await client.waitForIdle(gateId);

  // 5. Pull latest hardware transactions ("Rcv Tran")
  await client.receiveTransactions(gateId);
  await client.waitForIdle(gateId);
  const transactions = await client.getTransactions(gateId);
  console.log('Latest event:', transactions[0]);
} finally {
  await client.logout();
  await client.close();
}
```
