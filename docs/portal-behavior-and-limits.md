# Portal Behavior & Limits

## Live send gate

> **Partial live verification.** Full sends are in use; anything not proven on the live portal is refused. `PRODUCTION_PORTAL_CONTRACT` in `src/sdk/portal-contract.ts` is verified per capability (`assertEntrySystemContract`, `assertSendGridContract`, `assertSendSessionEventContract`, `assertDeleteConfirmContract`, `assertDeviceDeleteContract`, `assertHolidayToggleContract`, `assertTrackerSwitchContract`, `assertSuccessMessageContract`).

An unset field throws `CLOUD_INCOMPLETE_READ` with `reason: 'portal_contract_unverified'` and blocks only operations requiring it (plans are checked before the first portal write). Resident and vendor `deviceDeletes.*.panel` and `acceptedSuccessMessages`, six settings pages (`systemInfoSaved` for ordinary `SysInfo` fields `talkTime`, `dialFirst`, and `relays`, `systemTrackerToggleSaved` for the Master Tracker switch in both directions, `holdOpenSaved`, `securityLevelSaved`, `relaysSaved`, `holidayScheduleSaved`, and `systemMessageSaved`), and `allowedTrackerSwitches.tracker2` are enabled. Still unset and refused: `systemSensitiveFieldsSaved` (`null`, refused before writes: blocks area-code mode `areaCodes`, `antiPassBackEnabled`, `serviceType`, `transactionsEnabled`, `interfaceWith`, `multipleSystems`, `baudRate`, and `timeZone`), `residentSettingsSaved`, `antiPassBackSaved`, `scheduledTransfersSaved`, `relayControlApplied`, `deviceAssociationsSaved`, `facilityCodesSaved`, `holidayToggleSaved`, `relayElevatorSaved`, `elevatorReferencesSaved`, `preferencesSaved`, `allowedTrackerSwitches.tracker1` (`false`), and `sendSessionEvents.delta`.

## What the sidecar reads and writes

In `preflight`, the sidecar reads the full portal projection (`PortalProjection`):

- Entry systems (also available standalone via `POST /internal/v1/discover`)
- Active send slots and scheduled transfers
- Residents and vendors (summary grids; per-card notes are read on demand via `/card-notes`)
- Resident settings, system info, hold-open slots, security levels, anti-passback, relays, device associations, facility codes, holidays, system message, relay-elevator matrix, and elevator references

In `apply`, the sidecar executes ordered `CloudStep` writes against the verified gate binding (`entrySystemId`, `wirePhone`, `masterCode`) and checks `expectedBefore` preconditions before changing portal screens.

In `transmit`, the sidecar triggers `Send Data` in either `delta` (`sendall=n`) or `full` (`sendall=y`) mode and waits for the portal postback answer.

## What the sidecar never does

- **No pulls or live relay control:** Receive Transactions and live relay triggers stay on SOAP in `doorking-api`. There is no cloud-only push.
- **No durable storage:** Operation state lives in process memory only. PostgreSQL in `doorking-api` is the system of record.
- **No `directoryCode` renames on update:** `update_resident` and `update_vendor` reject any `data.directoryCode` that differs from the normalized target `directoryCode`.
- **No time windows across midnight:** The portal refuses a security-level or hold-open window whose end is before its begin. The sidecar rejects it before the first write (`CLOUD_VALIDATION_ERROR`, `reason: 'time_span_crosses_midnight'`). Use one window that ends before midnight and one that starts at 12:00 AM on the next day.
- **No destructive system-info changes:** `update_system_info` omits `memory`, `digitsInDirCode`, and `modelNumber` so it cannot wipe resident/device data.
- **No sensitive system-info changes:** Area-code mode (`areaCodes`) and other sensitive `SysInfo` fields (`antiPassBackEnabled`, `serviceType`, `transactionsEnabled`, `interfaceWith`, `multipleSystems`, `baudRate`, and `timeZone`) are refused before the first write (`CLOUD_INCOMPLETE_READ`, `reason: 'portal_contract_unverified'`) because `systemSensitiveFieldsSaved` is `null`.
- **No `--no-sandbox`:** Chromium runs with the OS sandbox enabled under `seccomp.json`.
- **No self-extended leases:** Only `doorking-api` extends `grantUntil` via `POST /internal/v1/operations/:id/lease`.

## Field limits (`FIELD_LIMITS`)

Defined in `src/sdk/limits.ts`:

| Section            | Field                                          | Limit / Rule                                                             |
| ------------------ | ---------------------------------------------- | ------------------------------------------------------------------------ |
| Resident & Vendor  | `name`                                         | 15 chars                                                                 |
| Resident           | `areaCode`                                     | 4 chars                                                                  |
| Resident           | `phone`                                        | 8 chars                                                                  |
| Resident & Vendor  | `directoryCode`                                | 4 digits                                                                 |
| Resident & Vendor  | `entryCode`                                    | 4 chars                                                                  |
| Resident & Vendor  | `securityLevel`                                | 2 chars (editable levels `2..30`)                                        |
| Resident & Vendor  | `floor`                                        | `""` or integer `1..64` (no leading zeros) in staged writes              |
| Resident & Vendor  | `elevatorRefno`                                | Integer `1..8` or empty                                                  |
| Resident & Vendor  | `notes`                                        | 80 chars                                                                 |
| Resident & Vendor  | `device`                                       | 5 chars                                                                  |
| Resident & Vendor  | `deviceNotes`                                  | 80 chars                                                                 |
| Resident Settings  | `residentHeader` / `vendorHeader`              | 12 chars                                                                 |
| System Info        | `toneDigit`                                    | 1 digit                                                                  |
| System Info        | `entryCodeRange`                               | 4 chars                                                                  |
| Security Level     | `description` / `floorLabel`                   | 200 / 50 chars (`min: 2`, `max: 30`)                                     |
| Anti-Pass Back     | `resyncDevice` / `facilityCounter`             | 5 chars; `resyncAllDevices` and `enableResyncList` cannot both be `true` |
| Relay              | `index`                                        | `0..18`                                                                  |
| Relay              | `description` / `timeDigits`                   | 50 chars / 2 digits                                                      |
| Device Association | `device` / `range`                             | 9 / 5 chars                                                              |
| Facility Code      | `codeDigits`                                   | 3 digits                                                                 |
| Holiday            | `seq` / `name`                                 | `1..32` / 15 chars                                                       |
| System Message     | `singleLineMessage` / `singleLineInstructions` | 48 / 52 chars                                                            |
| System Message     | `eightLineMax`                                 | 20 chars per line                                                        |
| Elevator Reference | `textMax`                                      | 15 chars                                                                 |
| Preferences        | `historyEntries`                               | Integer `1..9999`                                                        |
