# Hardware Sync, Transactions & Relays

Methods that communicate with physical DoorKing gate controllers, download/export transactions, manage automated transfer schedules, configure relays (including Tracker expansion boards), and toggle live relays.

---

## `sendData(entrySystemIds, options?)`

Opens `SendData.aspx?sendall=n|y`, selects the specified gate(s) in `grdSendData` (`SendNow` column via Infragistics `EditingCore.commit()`), and submits `#btnOK` to push cloud database changes to the physical controller(s).

**Signature**

```ts
sendData(
  entrySystemIds: string | string[],
  options?: SendDataOptions
): Promise<SendDataResult>
```

**Inputs**

| Parameter                    | Type                 | Required | Description                                                                                                                |
| ---------------------------- | -------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `entrySystemIds`             | `string \| string[]` | Yes      | Gate ID or array of gate IDs to sync.                                                                                      |
| `options.sendAll`            | `boolean`            | No       | `false` (default) = Send Data Now (`sendall=n`, delta). `true` = Send All Data / Set the Clock (`sendall=y`, full upload). |
| `options.rememberSelections` | `boolean`            | No       | Toggles `#chkRememberSelections`.                                                                                          |

**Output**

- `Promise<SendDataResult>` — `{ entrySystemIds, sendAll, message, dataCommSessionId }`.

**Note:** Follow with `await client.waitForIdle(gateId)` before invoking another hardware operation on the same panel.

---

## `receiveTransactions(entrySystemIds)`

Opens `ReceiveTransactions.aspx`, checks `ReceiveNow` for the specified gate(s) in `grdReceiveTransactions`, and submits `#btnOK` to pull hardware event logs into DK Cloud.

**Signature**

```ts
receiveTransactions(
  entrySystemIds: string | string[]
): Promise<ReceiveTransactionsResult>
```

**Inputs**

| Parameter        | Type                 | Required | Description                   |
| ---------------- | -------------------- | -------- | ----------------------------- |
| `entrySystemIds` | `string \| string[]` | Yes      | Gate ID or array of gate IDs. |

**Output**

- `Promise<ReceiveTransactionsResult>` — `{ entrySystemIds, message }`.

**Example**

```ts
await client.receiveTransactions('10001');
await client.waitForIdle('10001');
const latest = await client.getTransactions('10001');
```

---

## `waitForIdle(entrySystemId, options?)`

Polls `SessionLog.aspx` until no hardware communication session is active (`In Progress`, `Starting`, `% complete`, `Pending`, `Queued`, `Sending`, `Receiving`, `Connecting`).

**Signature**

```ts
waitForIdle(
  entrySystemId: string,
  options?: WaitForIdleOptions
): Promise<SessionLogEntry[]>
```

**Inputs**

| Parameter                | Type                                   | Required | Description                                                  |
| ------------------------ | -------------------------------------- | -------- | ------------------------------------------------------------ |
| `entrySystemId`          | `string`                               | Yes      | Entry system ID.                                             |
| `options.pollIntervalMs` | `number`                               | No       | Delay between polls in ms (default: `3000`).                 |
| `options.timeoutMs`      | `number`                               | No       | Maximum wait time in ms before throwing (default: `120000`). |
| `options.onPoll`         | `(entries: SessionLogEntry[]) => void` | No       | Optional progress callback fired on each poll.               |

**Output**

- `Promise<SessionLogEntry[]>` — Latest session log rows once the panel is idle.

---

## `getTransactions(entrySystemId, options?)`

Navigates to **Transactions** for a gate, selects Regular or Gate transaction view, and reads rows from `grdTransactions`.

**Signature**

```ts
getTransactions(
  entrySystemId: string,
  options?: { type?: "regular" | "gate"; allPages?: boolean }
): Promise<TransactionRecord[]>
```

**Inputs**

| Parameter          | Type                  | Required | Description                                    |
| ------------------ | --------------------- | -------- | ---------------------------------------------- |
| `entrySystemId`    | `string`              | Yes      | Entry system ID.                               |
| `options.type`     | `"regular" \| "gate"` | No       | `"regular"` (default) or `"gate"`.             |
| `options.allPages` | `boolean`             | No       | Walk all pages if paginated (default: `true`). |

**Output**

- `Promise<TransactionRecord[]>` — Array of `{ seq, entrySystemName, tranDate, tranTime, event, device, name, access, relay, apb }`.

---

## `exportTransactions(entrySystemId)`

Loads the gate's Transactions into session state and downloads the Excel export directly from `TransactionExport.aspx` using authenticated session cookies.

**Signature**

```ts
exportTransactions(entrySystemId: string): Promise<Buffer>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<Buffer>` — Raw `.xlsx` Excel workbook bytes.

---

## `getScheduledTransfers()`

Navigates to **Scheduled Transfers** and reads both the per-gate assignment table (`grdDataTransferSched`) and schedule definitions `A`–`D`.

**Signature**

```ts
getScheduledTransfers(): Promise<ScheduledTransfersData>
```

**Inputs**

- None.

**Output**

- `Promise<ScheduledTransfersData>` — `{ systems: ScheduledTransferSystem[], slots: ScheduledTransferSlot[] }`.

---

## `updateScheduledTransfers(update)`

Updates per-gate schedule checkboxes (`Enabled`, `Sched_A..D`) in `grdDataTransferSched` and/or schedule slot definitions (`A`–`D`) and saves via `#btn_SchedTrans_Save`.

**Signature**

```ts
updateScheduledTransfers(update: {
  systems?: Array<{
    entrySystemId: string;
    enabled?: boolean;
    schedA?: boolean;
    schedB?: boolean;
    schedC?: boolean;
    schedD?: boolean;
  }>;
  slots?: ScheduledTransferSlot[];
}): Promise<void>
```

**Inputs**

| Parameter        | Type                      | Required | Description                                                                                    |
| ---------------- | ------------------------- | -------- | ---------------------------------------------------------------------------------------------- |
| `update.systems` | `Array<...>`              | No       | Per-gate checkbox changes keyed by `entrySystemId`.                                            |
| `update.slots`   | `ScheduledTransferSlot[]` | No       | Schedule slots (`A`–`D`) with `days`, `sendData`, `receiveTransactions`, `repeat`, and `time`. |

**Output**

- `Promise<void>`

---

## `getRelaysConfig(entrySystemId)`

Opens `Relays.aspx` and returns all visible relays (`0..2`, plus `3..10` and `11..18` when Tracker expansion boards are enabled) along with Tracker board availability and checked states.

**Signature**

```ts
getRelaysConfig(entrySystemId: string): Promise<RelaysPageConfig>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<RelaysPageConfig>` — `{ relays: RelayConfig[], tracker1Available, tracker1Enabled, tracker2Available, tracker2Enabled }`.

---

## `getRelays(entrySystemId)`

Convenience wrapper around `getRelaysConfig()` that returns only the `RelayConfig[]` array.

**Signature**

```ts
getRelays(entrySystemId: string): Promise<RelayConfig[]>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<RelayConfig[]>` — Array of `{ index, header, holdOpen, description, time }`.

---

## `updateRelays(entrySystemId, relays, options?)`

Opens `Relays.aspx`, optionally enables/disables Tracker expansion boards (`#chkAddlRelaysTracker_1` for relays `11..18`, `#chkAddlRelaysTracker_2` for relays `3..10`), updates relay descriptions/times, and clicks `#btnSave`.

**Signature**

```ts
updateRelays(
  entrySystemId: string,
  relays: Array<Partial<RelayConfig> & { index: number }>,
  options?: UpdateRelaysOptions
): Promise<void>
```

**Inputs**

| Parameter                 | Type                                              | Required | Description                                                                        |
| ------------------------- | ------------------------------------------------- | -------- | ---------------------------------------------------------------------------------- |
| `entrySystemId`           | `string`                                          | Yes      | Entry system ID.                                                                   |
| `relays`                  | `Array<Partial<RelayConfig> & { index: number }>` | Yes      | Relay patches (`description` max 50 chars, `time` max 2 digits).                   |
| `options.tracker1Enabled` | `boolean`                                         | No       | Toggle Tracker board 1 (`11..18`). Note: enabling resets Relay 1's time to `"00"`. |
| `options.tracker2Enabled` | `boolean`                                         | No       | Toggle Tracker board 2 (`3..10`). Note: enabling resets Relay 2's time to `"00"`.  |

**Output**

- `Promise<void>`

---

## `getRelayControl(entrySystemId, entrySystem?)`

Opens `RelayControl.aspx` and reads the currently displayed relay checkboxes without sending a live poll or command to the hardware.

**Signature**

```ts
getRelayControl(
  entrySystemId: string,
  entrySystem?: EntrySystem
): Promise<RelayControlState>
```

**Inputs**

| Parameter       | Type          | Required | Description                                                                                                     |
| --------------- | ------------- | -------- | --------------------------------------------------------------------------------------------------------------- |
| `entrySystemId` | `string`      | Yes      | Entry system ID.                                                                                                |
| `entrySystem`   | `EntrySystem` | No       | Optional pre-fetched `EntrySystem` (avoids an extra `getEntrySystems()` lookup for `masterCode`/`systemPhone`). |

**Output**

- `Promise<RelayControlState>` — `{ relays: Array<{ relayCode, description, active, inactive }>, autoRefresh, message? }`.

---

## `checkRelays(entrySystemId)`

Opens `RelayControl.aspx` and clicks `#btnCheck` to query the live relay state directly from the physical DoorKing controller.

**Signature**

```ts
checkRelays(entrySystemId: string): Promise<RelayControlState>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<RelayControlState>` — Live hardware relay states. If the controller is busy with another session, `message` contains `"Error: the system is temporarily busy."`.

---

## `setRelayControl(entrySystemId, commands)`

Opens `RelayControl.aspx`, sets one or more relays active or inactive, and clicks `#btnApply` to send the live relay command immediately to the physical controller.

**Signature**

```ts
setRelayControl(
  entrySystemId: string,
  commands: Array<{ relayCode: string; active: boolean }>
): Promise<RelayControlState>
```

**Inputs**

| Parameter       | Type                                            | Required | Description                                                                                                           |
| --------------- | ----------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------- |
| `entrySystemId` | `string`                                        | Yes      | Entry system ID.                                                                                                      |
| `commands`      | `Array<{ relayCode: string; active: boolean }>` | Yes      | Relay commands, e.g. `[{ relayCode: "01", active: true }]` (`"00"`, `"01"`, `"02"`, etc.; zero-padded automatically). |

**Output**

- `Promise<RelayControlState>` — Resulting relay state and optional `message`.
