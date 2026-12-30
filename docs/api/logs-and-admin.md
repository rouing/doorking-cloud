# Logs, Stats, Preferences & Admin

Reporting, audit logging, account preferences, and administrative operations.

---

## `getStatistics(entrySystemId)`

Opens `EntrySystemStatistics.aspx` and reads resident, vendor, code, device, and area code totals for a gate.

**Signature**

```ts
getStatistics(entrySystemId: string): Promise<EntrySystemStats>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<EntrySystemStats>` — `{ residents, vendors, entryCodes, directoryCodes, assignedDevices, massEnabled, areaCodes }` (all `number`).

---

## `getSessionLog(entrySystemId, options?)`

Opens `SessionLog.aspx` and reads hardware communication session logs from `grdSessionLog`.

**Signature**

```ts
getSessionLog(
  entrySystemId: string,
  options?: { allPages?: boolean }
): Promise<SessionLogEntry[]>
```

**Inputs**

| Parameter          | Type      | Required | Description                                                         |
| ------------------ | --------- | -------- | ------------------------------------------------------------------- |
| `entrySystemId`    | `string`  | Yes      | Entry system ID.                                                    |
| `options.allPages` | `boolean` | No       | Paginate through all pages (default: `false`, returns latest page). |

**Output**

- `Promise<SessionLogEntry[]>` — Array of `{ date, time, session, event, status, log }`.

---

## `getDataCommHistory(options?)`

Opens `DataCommHistory.aspx` and reads account-wide data communication history from `grdDataCommHist`.

**Signature**

```ts
getDataCommHistory(
  options?: { allPages?: boolean }
): Promise<DataCommHistoryEntry[]>
```

**Inputs**

| Parameter          | Type      | Required | Description                                    |
| ------------------ | --------- | -------- | ---------------------------------------------- |
| `options.allPages` | `boolean` | No       | Paginate through all pages (default: `false`). |

**Output**

- `Promise<DataCommHistoryEntry[]>` — Array of `{ date, time, dataCommType, raw }`.

---

## `getServerMessages()`

Calls `PageMethods.getServerMsgStatus(guid, userId)` and opens `ServerMessages.aspx` (`grdMessageLog`) to read pending server notifications.

**Signature**

```ts
getServerMessages(): Promise<ServerMessageResult>
```

**Inputs**

- None.

**Output**

- `Promise<ServerMessageResult>` — `{ status: "None" | "Normal" | "High" | string, messages: Array<Record<string, unknown>> }`.

---

## `getChangeLog(entrySystemId, entrySystemName?)`

Opens `ChangeLog.aspx?type=residents&...` and parses every accordion entry into structured metadata (`timestamp`, `targetName`, `action`) plus per-field diffs (`fieldName`, `oldValue`, `newValue`).

**Signature**

```ts
getChangeLog(
  entrySystemId: string,
  entrySystemName?: string
): Promise<ChangeLogEntry[]>
```

**Inputs**

| Parameter         | Type     | Required | Description                                                   |
| ----------------- | -------- | -------- | ------------------------------------------------------------- |
| `entrySystemId`   | `string` | Yes      | Entry system ID.                                              |
| `entrySystemName` | `string` | No       | Optional display name passed in query string (default: `""`). |

**Output**

- `Promise<ChangeLogEntry[]>` — Array of `{ header, timestamp?, targetName?, action?, changes: Array<{ fieldName, oldValue, newValue }> }`.

---

## `getPreferences()`

Opens `Preferences.aspx` and reads the cloud history entry retention count (`#txtHistoryEntries`).

**Signature**

```ts
getPreferences(): Promise<PreferencesConfig>
```

**Inputs**

- None.

**Output**

- `Promise<PreferencesConfig>` — `{ historyEntries: number }`.

---

## `updatePreferences(historyEntries)`

Opens `Preferences.aspx`, sets `#txtHistoryEntries`, and clicks `#btnSave`.

**Signature**

```ts
updatePreferences(historyEntries: number): Promise<void>
```

**Inputs**

| Parameter        | Type     | Required | Description                          |
| ---------------- | -------- | -------- | ------------------------------------ |
| `historyEntries` | `number` | Yes      | Number of history entries to retain. |

**Output**

- `Promise<void>`

---

## `allowUpload(entrySystemIds)`

Opens `AllowUpload.aspx`, checks `AllowUpload` in `grdAllowUpload` for the given gate(s), and clicks `#btnOK`.

> **Caution:** This is DK Cloud's safety unlock allowing a **Restore Database** or **6.5 Database Conversion Upload** to overwrite an existing entry system that already contains directory codes. Leave disabled unless performing a migration/restore.

**Signature**

```ts
allowUpload(entrySystemIds: string | string[]): Promise<AllowUploadResult>
```

**Inputs**

| Parameter        | Type                 | Required | Description                             |
| ---------------- | -------------------- | -------- | --------------------------------------- |
| `entrySystemIds` | `string \| string[]` | Yes      | Gate ID or array of gate IDs to unlock. |

**Output**

- `Promise<AllowUploadResult>` — `{ entrySystemIds, message }`.

---

## `changePhoneOrMasterCode(input)`

Opens `EntrySystemChangePhoneMC.aspx`, fills existing/new phone number, existing/new master code, and login credentials, and submits `#btnChangePhoneMC`.

> **Caution:** Modifies panel connection credentials in DK Cloud. Ensure the physical controller is programmed to match before changing.

**Signature**

```ts
changePhoneOrMasterCode(input: ChangePhoneMasterCodeInput): Promise<string>
```

**Inputs**

| Parameter                  | Type     | Required | Description                        |
| -------------------------- | -------- | -------- | ---------------------------------- |
| `input.existingPhone`      | `string` | Yes      | Current entry system phone number. |
| `input.existingMasterCode` | `string` | Yes      | Current 4-digit master code.       |
| `input.newPhone`           | `string` | Yes      | New entry system phone number.     |
| `input.newMasterCode`      | `string` | Yes      | New 4-digit master code.           |
| `input.loginId`            | `string` | Yes      | DK Cloud User ID.                  |
| `input.password`           | `string` | Yes      | DK Cloud password.                 |

**Output**

- `Promise<string>` — Server confirmation/error message from `#lblMsg`.

---

## `resetLastTransactionAddress(phone, masterCode)`

Opens `ResetLastTransactionAddress.aspx`, submits the system phone number and master code, and resets DK Cloud's stored transaction buffer pointer so the **next `receiveTransactions()` downloads the entire onboard transaction buffer** from the beginning.

**Signature**

```ts
resetLastTransactionAddress(phone: string, masterCode: string): Promise<string>
```

**Inputs**

| Parameter    | Type     | Required | Description                                                    |
| ------------ | -------- | -------- | -------------------------------------------------------------- |
| `phone`      | `string` | Yes      | Entry system phone number (matches `EntrySystem.systemPhone`). |
| `masterCode` | `string` | Yes      | Entry system master code (matches `EntrySystem.masterCode`).   |

**Output**

- `Promise<string>` — Server confirmation/error message from `#lblMsg`.
