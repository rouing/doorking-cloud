# Residents, Devices & Vendors

All Resident and Vendor methods automatically navigate `#tvw` to the target `entrySystemId`, activate the correct `TabContainer` tab (`Resident` vs `Vendor`), paginate across 500+ row grids, and enforce `FIELD_LIMITS` before writing.

---

## `getResidents(entrySystemId)`

Extracts all residents for an entry system from `tc_tpResidents_grdResidents` (including hidden `ID` and `ExtraDevices` columns across all pages).

**Signature**

```ts
getResidents(entrySystemId: string): Promise<Resident[]>
```

**Inputs**

| Parameter       | Type     | Required | Description             |
| --------------- | -------- | -------- | ----------------------- |
| `entrySystemId` | `string` | Yes      | Entry system (gate) ID. |

**Output**

- `Promise<Resident[]>` — Array of `{ id, name, hide, areaCode, phone, directoryCode, entryCode, securityLevel, deviceType, device, multiDevice, floor, elevatorRefno, notes, extraDevices }`.

---

## `getResidentDevices(entrySystemId, residentId)`

Selects a resident row, reads every assigned device from `tc_tpResidents_grdResidentDeviceList`, and closes the detail panel without modifying anything.

**Signature**

```ts
getResidentDevices(entrySystemId: string, residentId: string): Promise<ResidentDevice[]>
```

**Inputs**

| Parameter       | Type     | Required | Description                            |
| --------------- | -------- | -------- | -------------------------------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID.                       |
| `residentId`    | `string` | Yes      | Resident `id` (from `getResidents()`). |

**Output**

- `Promise<ResidentDevice[]>` — Array of `{ residentId, deviceId, deviceType, device, notes }`.

---

## `addResident(entrySystemId, input, initialDevice?)`

Adds a new resident (and optionally an initial card/transmitter device) and clicks `#tc_tpResidents_btn_Resident_Save`. If `directoryCode` is omitted, DK Cloud auto-assigns the next available directory code.

**Signature**

```ts
addResident(
  entrySystemId: string,
  input: ResidentInput,
  initialDevice?: ResidentDeviceInput
): Promise<void>
```

**Inputs**

| Parameter       | Type                  | Required | Description                                                                                                                                                                                        |
| --------------- | --------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `entrySystemId` | `string`              | Yes      | Entry system ID.                                                                                                                                                                                   |
| `input`         | `ResidentInput`       | Yes      | `{ name?, hide?, areaCode?, phone?, directoryCode?, entryCode?, securityLevel?, floor?, elevatorRefno?, notes? }`. Validated against `FIELD_LIMITS.resident` and live `directoryCode` `maxLength`. |
| `initialDevice` | `ResidentDeviceInput` | No       | Optional initial device `{ device, notes? }` (max 5 digits / 80 chars).                                                                                                                            |

**Output**

- `Promise<void>`

**Example**

```ts
await client.addResident(
  '10001',
  { name: 'Smith, Alex', hide: false, entryCode: '1234', securityLevel: '01', notes: 'Unit 204' },
  { device: '65001', notes: 'Gate fob' },
);
```

---

## `updateResident(entrySystemId, residentId, patch)`

Selects an existing resident row (paginating if needed), updates only the fields present in `patch`, and clicks `#tc_tpResidents_btn_Resident_Save`.

**Signature**

```ts
updateResident(
  entrySystemId: string,
  residentId: string,
  patch: ResidentInput
): Promise<void>
```

**Inputs**

| Parameter       | Type            | Required | Description                                                                 |
| --------------- | --------------- | -------- | --------------------------------------------------------------------------- |
| `entrySystemId` | `string`        | Yes      | Entry system ID.                                                            |
| `residentId`    | `string`        | Yes      | Resident `id`.                                                              |
| `patch`         | `ResidentInput` | Yes      | Partial set of fields to update. Validated against `FIELD_LIMITS.resident`. |

**Output**

- `Promise<void>`

---

## `deleteResident(entrySystemId, residentId)`

Selects an existing resident row, clicks `#tc_tpResidents_btn_Resident_Delete`, and accepts the confirmation dialog.

**Signature**

```ts
deleteResident(entrySystemId: string, residentId: string): Promise<void>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |
| `residentId`    | `string` | Yes      | Resident `id`.   |

**Output**

- `Promise<void>`

---

## `addResidentDevice(entrySystemId, residentId, device)`

Selects a resident, clicks `#btn_Resident_DevAdd`, fills `#tc_tpResidents_txtResident_DeviceAdd` & `#tc_tpResidents_txtResident_DeviceNote`, clicks Add, and saves the resident.

**Signature**

```ts
addResidentDevice(
  entrySystemId: string,
  residentId: string,
  device: ResidentDeviceInput
): Promise<void>
```

**Inputs**

| Parameter       | Type                  | Required | Description                                                                         |
| --------------- | --------------------- | -------- | ----------------------------------------------------------------------------------- |
| `entrySystemId` | `string`              | Yes      | Entry system ID.                                                                    |
| `residentId`    | `string`              | Yes      | Resident `id`.                                                                      |
| `device`        | `ResidentDeviceInput` | Yes      | `{ device: string, notes?: string }` (`device` max 5 digits, `notes` max 80 chars). |

**Output**

- `Promise<void>`

---

## `updateResidentDevice(entrySystemId, residentId, deviceIdOrNumber, patch)`

Selects a resident, clicks the target device row in `tc_tpResidents_grdResidentDeviceList` (matching by `deviceId` or `device` number), updates device number/notes, clicks Update, and saves.

**Signature**

```ts
updateResidentDevice(
  entrySystemId: string,
  residentId: string,
  deviceIdOrNumber: string,
  patch: Partial<ResidentDeviceInput>
): Promise<void>
```

**Inputs**

| Parameter          | Type                           | Required | Description                                                                                 |
| ------------------ | ------------------------------ | -------- | ------------------------------------------------------------------------------------------- |
| `entrySystemId`    | `string`                       | Yes      | Entry system ID.                                                                            |
| `residentId`       | `string`                       | Yes      | Resident `id`.                                                                              |
| `deviceIdOrNumber` | `string`                       | Yes      | Either `ResidentDevice.deviceId` (e.g. `"19896474"`) or the device number (e.g. `"65001"`). |
| `patch`            | `Partial<ResidentDeviceInput>` | Yes      | `{ device?: string, notes?: string }`.                                                      |

**Output**

- `Promise<void>`

---

## `deleteResidentDevice(entrySystemId, residentId, deviceIdOrNumber)`

Selects a resident, clicks the target device row in `tc_tpResidents_grdResidentDeviceList`, clicks `#tc_tpResidents_btn_Resident_DeviceDelete`, and confirms DK Cloud's in-page confirmation button (`#tc_tpResidents_btnNonEnabledDeviceDelete_Yes`).

**Signature**

```ts
deleteResidentDevice(
  entrySystemId: string,
  residentId: string,
  deviceIdOrNumber: string
): Promise<void>
```

**Inputs**

| Parameter          | Type     | Required | Description                                 |
| ------------------ | -------- | -------- | ------------------------------------------- |
| `entrySystemId`    | `string` | Yes      | Entry system ID.                            |
| `residentId`       | `string` | Yes      | Resident `id`.                              |
| `deviceIdOrNumber` | `string` | Yes      | `ResidentDevice.deviceId` or device number. |

**Output**

- `Promise<void>`

---

## `searchResidents(entrySystemId, query)`

Opens `#btn_Resident_Search`, fills any provided search criteria, clicks `#btnResidentSearch`, and returns matching `Resident[]` rows.

**Signature**

```ts
searchResidents(entrySystemId: string, query: ResidentSearchQuery): Promise<Resident[]>
```

**Inputs**

| Parameter       | Type                  | Required | Description                                                                                                                                              |
| --------------- | --------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `entrySystemId` | `string`              | Yes      | Entry system ID.                                                                                                                                         |
| `query`         | `ResidentSearchQuery` | Yes      | Any combination of `{ name?, areaCode?, phone?, directoryCode?, entryCode?, securityLevel?, deviceType?, deviceNumber?, floor?, elevatorRef?, notes? }`. |

**Output**

- `Promise<Resident[]>`

---

## `getResidentSettings(entrySystemId)`

Opens `#btn_Resident_Settings`, reads the custom Resident & Vendor tab header labels, and closes the panel.

**Signature**

```ts
getResidentSettings(entrySystemId: string): Promise<ResidentSettings>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<ResidentSettings>` — `{ residentHeader: string, vendorHeader: string }`.

---

## `updateResidentSettings(entrySystemId, patch)`

Updates the Resident and/or Vendor display header labels (`maxLength: 12` each).

**Signature**

```ts
updateResidentSettings(
  entrySystemId: string,
  patch: Partial<ResidentSettings>
): Promise<void>
```

**Inputs**

| Parameter       | Type                        | Required | Description                                           |
| --------------- | --------------------------- | -------- | ----------------------------------------------------- |
| `entrySystemId` | `string`                    | Yes      | Entry system ID.                                      |
| `patch`         | `Partial<ResidentSettings>` | Yes      | `{ residentHeader?: string, vendorHeader?: string }`. |

**Output**

- `Promise<void>`

---

## `getVendors(entrySystemId)`

Extracts all vendors for an entry system from `tc_tpVendors_grdVendors`.

**Signature**

```ts
getVendors(entrySystemId: string): Promise<Vendor[]>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |

**Output**

- `Promise<Vendor[]>` — Array of `{ id, name, directoryCode, entryCode, securityLevel, deviceType, device, multiDevice, floor, elevatorRefno, notes, extraDevices }`.

---

## `addVendor(entrySystemId, input, initialDevice?)`

Switches to the Vendor tab, clicks `#btn_Resident_Add`, fills `#tc_tpVendors_txtVendor_*` (and optional initial device), and saves via `#tc_tpVendors_btn_Vendor_Save`.

**Signature**

```ts
addVendor(
  entrySystemId: string,
  input: VendorInput,
  initialDevice?: ResidentDeviceInput
): Promise<void>
```

**Inputs**

| Parameter       | Type                  | Required | Description                                                                                                                       |
| --------------- | --------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `entrySystemId` | `string`              | Yes      | Entry system ID.                                                                                                                  |
| `input`         | `VendorInput`         | Yes      | `{ name?, directoryCode?, entryCode?, securityLevel?, floor?, elevatorRefno?, notes? }`. Validated against `FIELD_LIMITS.vendor`. |
| `initialDevice` | `ResidentDeviceInput` | No       | Optional initial device `{ device, notes? }`.                                                                                     |

**Output**

- `Promise<void>`

---

## `updateVendor(entrySystemId, vendorId, patch)`

Selects a vendor row on the Vendor tab, applies fields in `patch`, and clicks `#tc_tpVendors_btn_Vendor_Save`.

**Signature**

```ts
updateVendor(
  entrySystemId: string,
  vendorId: string,
  patch: VendorInput
): Promise<void>
```

**Inputs**

| Parameter       | Type          | Required | Description                        |
| --------------- | ------------- | -------- | ---------------------------------- |
| `entrySystemId` | `string`      | Yes      | Entry system ID.                   |
| `vendorId`      | `string`      | Yes      | Vendor `id` (from `getVendors()`). |
| `patch`         | `VendorInput` | Yes      | Partial fields to update.          |

**Output**

- `Promise<void>`

---

## `deleteVendor(entrySystemId, vendorId)`

Selects a vendor row on the Vendor tab, clicks `#tc_tpVendors_btn_Vendor_Delete`, and accepts the confirmation dialog.

**Signature**

```ts
deleteVendor(entrySystemId: string, vendorId: string): Promise<void>
```

**Inputs**

| Parameter       | Type     | Required | Description      |
| --------------- | -------- | -------- | ---------------- |
| `entrySystemId` | `string` | Yes      | Entry system ID. |
| `vendorId`      | `string` | Yes      | Vendor `id`.     |

**Output**

- `Promise<void>`

---

## `exportResidentsCsv(entrySystemIds)`

Opens `ExportResidentsCSV.aspx`, checks the target entry system(s) in `grdExportResidents`, clicks `#btnOK`, and returns the downloaded CSV file as a `Buffer`.

**Signature**

```ts
exportResidentsCsv(entrySystemIds: string | string[]): Promise<Buffer>
```

**Inputs**

| Parameter        | Type                 | Required | Description                                    |
| ---------------- | -------------------- | -------- | ---------------------------------------------- |
| `entrySystemIds` | `string \| string[]` | Yes      | One gate ID or an array of gate IDs to export. |

**Output**

- `Promise<Buffer>` — Raw UTF-8 CSV bytes (`ACCOUNT,Resident,H,AAC,PHONE,Dir,ENT,SL,Device,...`).
