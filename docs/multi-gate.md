# Multi-Gate Accounts

When a DK Cloud account manages multiple gates/buildings:

- The **Entry Systems** grid (`grdEntrySystemList`) contains one row per gate, each with a unique numeric string `id` (e.g. `"10001"`).
- The left navigation tree (`#tvw`) renders one collapsible folder per gate containing that gate's `System Information`, `Hold Open`, `Relay Control`, `Security Level`, `Anti Pass`, `Resident`, and `Transactions` nodes.
- Action popups (`SendData.aspx`, `ReceiveTransactions.aspx`, `AllowUpload.aspx`, `ExportResidentsCSV.aspx`) and **Scheduled Transfers** render one row per gate with per-gate selection checkboxes.

## Discovering All Gates

```ts
const systems = await client.getEntrySystems();
for (const sys of systems) {
  console.log(sys.id, sys.entrySystemName, sys.systemPhone, sys.masterCode);
}
```

## Extracting All Gates at Once

Use `extractAllSystems()` to iterate through every gate on the account and collect a `FullSystemSnapshot` for each:

```ts
const snapshots = await client.extractAllSystems();
for (const snap of snapshots) {
  console.log(snap.entrySystem.entrySystemName, snap.residents.length);
}
```

To extract a single specific gate, pass its `id` to `extractAll(entrySystemId)`:

```ts
const snapshot = await client.extractAll("10001");
```

## Targeting Multiple Gates in Hardware & Export Actions

Batch-capable methods accept either a single `string` ID or a `string[]` of gate IDs:

```ts
// Push changes to two gates in one Send Data operation
await client.sendData(["10001", "10002"], { sendAll: false });

// Wait until each gate's comm session finishes
await client.waitForIdle("10001");
await client.waitForIdle("10002");

// Receive transactions from multiple gates
await client.receiveTransactions(["10001", "10002"]);

// Export combined CSV across multiple gates
const csvBuffer = await client.exportResidentsCsv(["10001", "10002"]);
```

## Built-In Multi-Gate Safeguards

- **Strict Gate Isolation:** `navigateTree` matches `#tvw` postback targets by exact `entrySystemId` and verifies `#hdnEntrySystemID === entrySystemId` before reusing an already-loaded view, preventing cross-gate state leaks.
- **Row Key Matching:** Multi-gate grids match rows by `dataKey[0]`, `EntrySystemID`, or `ID` column.
- **Multi-Page Support (500+ Residents):** Both `readWebDataGrid` (resetting to page 0 when needed) and `selectGridRowByKey` automatically walk all pages of paginated Infragistics grids.
- **One Comm Session per Panel:** Each physical DoorKing controller handles one communication session at a time. Call `await client.waitForIdle(gateId)` between `sendData`, `receiveTransactions`, `checkRelays`, and `setRelayControl` for the same gate to avoid `"Error: the system is temporarily busy."`.
