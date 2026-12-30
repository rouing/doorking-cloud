# System Configuration

Methods for reading and modifying every configuration screen and popup for an entry system. Cloud edits are persisted in DK Cloud immediately and take effect on the physical gate hardware after calling `sendData()`.

---

## `getSystemInfo(entrySystemId)`

Navigates to **System Information** and reads all 40 system settings including per-relay tone opening digits and entry code ranges.

**Signature**

```ts
getSystemInfo(entrySystemId: string): Promise<SystemInfo>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<SystemInfo>` — `{ memoryValueId, talkTime, digitsInDirCode, antiPassBackEnabled, serviceTypeValueId, modelNumberValueId, areaCodesValueId, dialFirst, relays: RelayToneConfig[], transactionsEnabled, interfaceWith, trackerEnabled, multipleSystems, baudRateValueId, timeZoneValueId }`.

---

## `updateSystemInfo(entrySystemId, patch)`

Updates non-destructive fields on **System Information** and clicks `#btn_SysInfo_Save`. Destructive dropdowns (`memoryValueId`, `digitsInDirCode`, `modelNumberValueId`) are omitted from `SystemInfoUpdate` to prevent accidental resident/device data wipes.

**Signature**

```ts
updateSystemInfo(entrySystemId: string, patch: SystemInfoUpdate): Promise<void>
```

**Inputs**

| Parameter       | Type               | Required | Description                                                                                                  |
| --------------- | ------------------ | -------- | ------------------------------------------------------------------------------------------------------------ |
| `entrySystemId` | `string`           | Yes      | Entry system ID.                                                                                             |
| `patch`         | `SystemInfoUpdate` | Yes      | Partial System Info settings and/or `relays: Array<Partial<RelayToneConfig> & { relayIndex: 0 \| 1 \| 2 }>`. |

**Output**

- `Promise<void>`

---

## `getHoldOpen(entrySystemId)`

Navigates to **Hold Open** and reads time slots `1`–`7` plus the holiday hold-open slot `999`.

**Signature**

```ts
getHoldOpen(entrySystemId: string): Promise<HoldOpenSlot[]>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<HoldOpenSlot[]>` — Array of `{ slot: 1..7 | 999, beginTime, endTime, days: DaysOfWeek, relays: Record<number, boolean> }`.

---

## `updateHoldOpen(entrySystemId, slots)`

Updates one or more Hold Open schedule slots and clicks `#btn_HoldOpen_Save`.

**Signature**

```ts
updateHoldOpen(entrySystemId: string, slots: HoldOpenSlot[]): Promise<void>
```

**Inputs**

| Parameter       | Type             | Required | Description                                                                                                        |
| --------------- | ---------------- | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `entrySystemId` | `string`         | Yes      | Entry system ID.                                                                                                   |
| `slots`         | `HoldOpenSlot[]` | Yes      | One or more slots (`1`–`7` or `999`) with `beginTime`, `endTime` (`HH:MM AM/PM`), `days`, and `relays` (`0`–`18`). |

**Output**

- `Promise<void>`

---

## `getAvailableSecurityLevels(entrySystemId)`

Returns the editable security level values present in `#ddlSecurityLevel` (typically `"02"` through `"30"`; levels `"00"`, `"01"`, and `"31"` are fixed in DoorKing hardware).

**Signature**

```ts
getAvailableSecurityLevels(entrySystemId: string): Promise<string[]>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<string[]>` — Editable two-digit security level codes (e.g. `["02", "03", ..., "30"]`).

---

## `getSecurityLevel(entrySystemId, level, timeZone?)`

Selects an editable security level (`"02"`–`"30"`) and time zone (`1`–`4`), and reads its description, begin/end times, days, relays (`0`–`18`), all **64 floors** (`1`–`64`), and Holiday mode metadata (`timeZoneLabel`, `isHolidayMode`).

**Signature**

```ts
getSecurityLevel(
  entrySystemId: string,
  level: string,
  timeZone?: 1 | 2 | 3 | 4
): Promise<SecurityLevelConfig>
```

**Inputs**

| Parameter       | Type               | Required | Description                                                                                           |
| --------------- | ------------------ | -------- | ----------------------------------------------------------------------------------------------------- |
| `entrySystemId` | `string`           | Yes      | Entry system ID.                                                                                      |
| `level`         | `string`           | Yes      | Editable level (`"02"`–`"30"`, auto-padded from `"2"`). Throws if not in `#ddlSecurityLevel`.         |
| `timeZone`      | `1 \| 2 \| 3 \| 4` | No       | Time zone index (default: `1`). Time zone `4` is `"HOL"` when `holidaysForSecurityLevels` is enabled. |

**Output**

- `Promise<SecurityLevelConfig>` — `{ level, timeZone, timeZoneLabel, isHolidayMode, description, beginTime, endTime, days, relays, floors }`.

---

## `updateSecurityLevel(entrySystemId, config)`

Selects the level and time zone, updates description, times, days, relays, and floors (validated against `FIELD_LIMITS.securityLevel`), and clicks `#btn_SecurityLevel_Save`.

**Signature**

```ts
updateSecurityLevel(entrySystemId: string, config: SecurityLevelConfig): Promise<void>
```

**Inputs**

| Parameter       | Type                  | Required | Description                                                                    |
| --------------- | --------------------- | -------- | ------------------------------------------------------------------------------ |
| `entrySystemId` | `string`              | Yes      | Entry system ID.                                                               |
| `config`        | `SecurityLevelConfig` | Yes      | Full config object (tip: read with `getSecurityLevel()` and spread overrides). |

**Output**

- `Promise<void>`

---

## `getAntiPassBack(entrySystemId)`

Navigates to **Anti Pass** and reads mode, facility counter settings, IN/OUT relays (`0`–`18`), resync list, and scheduled resync configuration.

**Signature**

```ts
getAntiPassBack(entrySystemId: string): Promise<AntiPassBackConfig>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<AntiPassBackConfig>`

---

## `updateAntiPassBack(entrySystemId, patch)`

Updates Anti-Passback settings (automatically respecting mutual exclusion between `resyncAllDevices` and `enableResyncList`, and unlocking `readOnly` on `txtResyncList_1..5` / `txtFacilityCounter`) and clicks `#btn_AntiPassBack_Save`.

**Signature**

```ts
updateAntiPassBack(
  entrySystemId: string,
  patch: Partial<AntiPassBackConfig>
): Promise<void>
```

**Inputs**

| Parameter       | Type                          | Required | Description       |
| --------------- | ----------------------------- | -------- | ----------------- |
| `entrySystemId` | `string`                      | Yes      | Entry system ID.  |
| `patch`         | `Partial<AntiPassBackConfig>` | Yes      | Fields to update. |

**Output**

- `Promise<void>`

---

## `getDeviceAssociations(entrySystemId)`

Opens `DeviceAssociation.aspx` and reads the 10 device type / range association rows (`0`–`9`).

**Signature**

```ts
getDeviceAssociations(entrySystemId: string): Promise<DeviceAssociationEntry[]>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<DeviceAssociationEntry[]>` — Array of `{ index, device, from, to }`.

---

## `updateDeviceAssociations(entrySystemId, entries)`

Updates one or more rows on `DeviceAssociation.aspx` (`device` max 9 chars, `from`/`to` max 5 digits) and clicks `#btnSave`.

**Signature**

```ts
updateDeviceAssociations(
  entrySystemId: string,
  entries: DeviceAssociationEntry[]
): Promise<void>
```

**Inputs**

| Parameter       | Type                       | Required | Description      |
| --------------- | -------------------------- | -------- | ---------------- |
| `entrySystemId` | `string`                   | Yes      | Entry system ID. |
| `entries`       | `DeviceAssociationEntry[]` | Yes      | Rows to write.   |

**Output**

- `Promise<void>`

---

## `getFacilityCodes(entrySystemId)`

Opens `FacilityCodes.aspx` and reads `#chkEnableFacilityCode` and facility code slots `1`–`10`.

**Signature**

```ts
getFacilityCodes(entrySystemId: string): Promise<FacilityCodesConfig>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<FacilityCodesConfig>` — `{ enabled: boolean, codes: Array<{ index: number, value: string }> }`.

---

## `updateFacilityCodes(entrySystemId, config)`

Opens `FacilityCodes.aspx`, clicks `#chkEnableFacilityCode` (awaiting its `AutoPostBack` so `txtFC_1..10` unlock), writes zero-padded 3-digit facility codes, and clicks `#btnSave`.

**Signature**

```ts
updateFacilityCodes(
  entrySystemId: string,
  config: Partial<FacilityCodesConfig>
): Promise<void>
```

**Inputs**

| Parameter       | Type                           | Required | Description                                                                                                        |
| --------------- | ------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `entrySystemId` | `string`                       | Yes      | Entry system ID.                                                                                                   |
| `config`        | `Partial<FacilityCodesConfig>` | Yes      | `{ enabled?: boolean, codes?: Array<{ index: number, value: string }> }` (`index` `1`–`10`, `value` max 3 digits). |

**Output**

- `Promise<void>`

---

## `getHolidaySchedule(entrySystemId)`

Opens `HolidaySchedule.aspx` and reads `#chkHolidaysForSecurityLevels` plus all holiday rows (`1`–`32`).

**Signature**

```ts
getHolidaySchedule(entrySystemId: string): Promise<HolidayScheduleConfig>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<HolidayScheduleConfig>` — `{ holidaysForSecurityLevels: boolean, holidays: HolidayEntry[] }`.

---

## `updateHolidaySchedule(entrySystemId, update)`

Opens `HolidaySchedule.aspx`, optionally toggles `#chkHolidaysForSecurityLevels` (which turns Security Level TZ4 into `"HOL"`), updates any holiday entries (zero-padding `month`/`day` and calling `processMonth()` to populate `ddlDay_*`), and clicks `#btnSave`.

**Signature**

```ts
updateHolidaySchedule(
  entrySystemId: string,
  update: HolidayEntry[] | Partial<HolidayScheduleConfig>
): Promise<void>
```

**Inputs**

| Parameter       | Type                                               | Required | Description                                                                                                  |
| --------------- | -------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------ |
| `entrySystemId` | `string`                                           | Yes      | Entry system ID.                                                                                             |
| `update`        | `HolidayEntry[] \| Partial<HolidayScheduleConfig>` | Yes      | Either an array of `HolidayEntry` rows or `{ holidaysForSecurityLevels?, holidays? }` (`name` max 15 chars). |

**Output**

- `Promise<void>`

---

## `getSystemMessage(entrySystemId)`

Opens `SysMsg.aspx` and reads the display mode (`"Single Line"` or `"8 Line"`) and single-line welcome/instruction messages.

**Signature**

```ts
getSystemMessage(entrySystemId: string): Promise<SystemMessageConfig>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<SystemMessageConfig>` — `{ mode: "Single Line" | "8 Line", singleLineMessage, singleLineInstructions }`.

---

## `updateSystemMessage(entrySystemId, config)`

Opens `SysMsg.aspx`, switches display mode if requested (awaiting the radio button `AutoPostBack`), updates message text (`singleLineMessage` max 48 chars, `singleLineInstructions` max 52 chars), and clicks `#btnSave`.

**Signature**

```ts
updateSystemMessage(
  entrySystemId: string,
  config: Partial<SystemMessageConfig>
): Promise<void>
```

**Inputs**

| Parameter       | Type                           | Required | Description                                               |
| --------------- | ------------------------------ | -------- | --------------------------------------------------------- |
| `entrySystemId` | `string`                       | Yes      | Entry system ID.                                          |
| `config`        | `Partial<SystemMessageConfig>` | Yes      | `{ mode?, singleLineMessage?, singleLineInstructions? }`. |

**Output**

- `Promise<void>`

---

## `getRelayElevator(entrySystemId)`

Opens `RelayElevator.aspx` and reads the relay-to-elevator checkbox matrix (`chk_<relay>_<elevator>`).

**Signature**

```ts
getRelayElevator(entrySystemId: string): Promise<RelayElevatorMatrix>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<RelayElevatorMatrix>` — `{ matrix: Record<number, Record<number, boolean>> }` (relays `0`–`18` × elevators `1`–`8`).

---

## `updateRelayElevator(entrySystemId, data)`

Updates checkboxes in `RelayElevator.aspx` and clicks `#btnSave`.

**Signature**

```ts
updateRelayElevator(entrySystemId: string, data: RelayElevatorMatrix): Promise<void>
```

**Inputs**

| Parameter       | Type                  | Required | Description                                   |
| --------------- | --------------------- | -------- | --------------------------------------------- |
| `entrySystemId` | `string`              | Yes      | Entry system ID.                              |
| `data`          | `RelayElevatorMatrix` | Yes      | Partial or full relay × elevator boolean map. |

**Output**

- `Promise<void>`

---

## `getElevatorReferences(entrySystemId)`

Opens `ElevatorReference.aspx` and reads elevator reference rows `1`–`8` (relay time + elevator checkboxes `1`–`8`).

**Signature**

```ts
getElevatorReferences(entrySystemId: string): Promise<ElevatorReferenceEntry[]>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<ElevatorReferenceEntry[]>` — Array of `{ index, text, elevators: Record<number, boolean> }`.

---

## `updateElevatorReferences(entrySystemId, refs)`

Updates elevator reference rows on `ElevatorReference.aspx` and clicks `#btnSave`.

**Signature**

```ts
updateElevatorReferences(
  entrySystemId: string,
  refs: ElevatorReferenceEntry[]
): Promise<void>
```

**Inputs**

| Parameter       | Type                       | Required | Description                                             |
| --------------- | -------------------------- | -------- | ------------------------------------------------------- |
| `entrySystemId` | `string`                   | Yes      | Entry system ID.                                        |
| `refs`          | `ElevatorReferenceEntry[]` | Yes      | Rows to update (`text` relay time range `0:01`–`4:15`). |

**Output**

- `Promise<void>`
