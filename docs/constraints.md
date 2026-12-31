# Field Limits & Cross-Field Constraints

DoorKing entry controllers enforce strict hardware limits on field lengths and formats. Without validation, DK Cloud inputs silently truncate oversized text or block saves via client-side validators.

`doorking-cloud-sdk` exports `FIELD_LIMITS` and throws a `RangeError` immediately whenever a write payload exceeds a limit.

## Exported `FIELD_LIMITS`

```ts
import { FIELD_LIMITS } from 'doorking-cloud-sdk';
console.log(FIELD_LIMITS.resident.name); // 15
```

| Section                | Field                                        | Limit / Rule                                                                                                   |
| ---------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **Resident & Vendor**  | `name`                                       | `15` characters                                                                                                |
|                        | `areaCode`                                   | `4` characters (digits, `#`, `*`)                                                                              |
|                        | `phone`                                      | `8` characters (`XXX-XXXX`, digits and `-`)                                                                    |
|                        | `directoryCode`                              | Up to `4` digits (also checked dynamically against the live system's `#ddlSysInfoDigitsInDirCode` `maxLength`) |
|                        | `entryCode`                                  | `4` digits                                                                                                     |
|                        | `securityLevel`                              | `2` digits (required)                                                                                          |
|                        | `floor`                                      | `50` characters                                                                                                |
|                        | `elevatorRefno`                              | Integer `1`–`8`                                                                                                |
|                        | `notes` / `deviceNotes`                      | `80` characters                                                                                                |
|                        | `device`                                     | `5` digits (zero-padded to 5)                                                                                  |
| **Resident Settings**  | `residentHeader` / `vendorHeader`            | `12` characters (required)                                                                                     |
| **System Info**        | `talkTime`                                   | `M:SS`, valid range `0:00`–`4:15`                                                                              |
|                        | `momentary` / `hold` / `release` / `hold1Hr` | `1` digit (must be unique across all 4 tone-opening groups)                                                    |
|                        | `entryCodeFrom` / `entryCodeTo`              | `4` digits (zero-padded to 4)                                                                                  |
| **Security Level**     | `description`                                | `200` characters                                                                                               |
|                        | `floors[1..64].label`                        | `50` characters                                                                                                |
| **Anti-Passback**      | `resyncList[0..4]` / `facilityCounter`       | `5` digits (zero-padded to 5)                                                                                  |
| **Relays**             | `description`                                | `50` characters                                                                                                |
|                        | `time`                                       | `2` digits (zero-padded to 2; not applicable to Tracker expansion relays `3..18`)                              |
| **Device Association** | `device`                                     | `9` characters                                                                                                 |
|                        | `from` / `to`                                | `5` digits (zero-padded to 5)                                                                                  |
| **Facility Codes**     | `codes[1..10]`                               | `3` digits (zero-padded to 3)                                                                                  |
| **Holiday Schedule**   | `name`                                       | `15` characters (`month`: `01`–`12`, `day`: `01`–`31`)                                                         |
| **System Message**     | `singleLineMessage`                          | `48` characters                                                                                                |
|                        | `singleLineInstructions`                     | `52` characters                                                                                                |
| **Elevator Reference** | `text` (relay time)                          | `M:SS`, valid range `0:01`–`4:15`                                                                              |

## Cross-Field & Cross-Screen Behaviors

DK Cloud contains several dynamic side effects where toggling a setting on one screen alters controls on another:

| Trigger                                                                 | Effect                                                                                                                                                                              | How the SDK Handles It                                                                                                                                                                                               |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Holiday Schedule → Security Level** (`#chkHolidaysForSecurityLevels`) | Converts **TZ4** on all Security Levels into the Holiday Schedule (**`HOL`**).                                                                                                      | `getHolidaySchedule()` reads `holidaysForSecurityLevels`; `updateHolidaySchedule()` handles its `AutoPostBack` + `confirm()`; `getSecurityLevel()` returns `timeZoneLabel` (`"TZ4"` or `"HOL"`) and `isHolidayMode`. |
| **System Info → Relays** (`#chkSysInfoTracker`)                         | Reveals `#chkAddlRelaysTracker_1` (expands Relays `11`–`18`, resets Relay 1 time to `"00"`) and `#chkAddlRelaysTracker_2` (expands Relays `3`–`10`, resets Relay 2 time to `"00"`). | `getRelaysConfig()` exposes tracker board availability/state; `updateRelays(id, relays, { tracker1Enabled?, tracker2Enabled? })` settles every Tracker switch, on or off, before filling any relay field.            |
| **Security Level Editable Range**                                       | Levels `00`, `01` (24/7), and `31` are fixed in hardware; only `"02"`–`"30"` are editable. Supports **64 floors** (`01`–`64`).                                                      | `getAvailableSecurityLevels()` returns valid levels; `getSecurityLevel` / `updateSecurityLevel` validate against live dropdown options and read/write floors `1..64`.                                                |
| **Anti-Passback Mutual Exclusion & Readonly Locks**                     | `resyncAllDevices` and `enableResyncList` are mutually exclusive; `txtResyncList_1..5` and `txtFacilityCounter` are `readonly` until their enabling checkboxes are checked.         | `updateAntiPassBack()` clears conflicting checkboxes and unlocks `readOnly` before setting values.                                                                                                                   |
| **Facility Codes Unlock** (`#chkEnableFacilityCode`)                    | `txtFC_1..10` are `readonly` until `#chkEnableFacilityCode` triggers an `AutoPostBack`.                                                                                             | `updateFacilityCodes()` clicks the checkbox and awaits its postback before writing zero-padded 3-digit codes.                                                                                                        |
| **Holiday Day Dropdown** (`#ddlMonth_*`)                                | `#ddlDay_*` starts empty and is populated client-side by `processMonth()`.                                                                                                          | `updateHolidaySchedule()` zero-pads month/day, triggers `processMonth()`, and guards `setSecurityLevelHdr()` when `window.opener` is absent.                                                                         |
| **System Message Mode** (`Single Line` vs `8 Line`)                     | Switching mode triggers an `AutoPostBack` to swap fields.                                                                                                                           | `updateSystemMessage()` awaits the radio button `AutoPostBack` before writing message fields.                                                                                                                        |
| **Relays Hold Open Checkboxes**                                         | `chkRelayHoldOpen_0..2` on `Relays.aspx` are read-only indicators (`disabled`) driven by the **Hold Open** view.                                                                    | Edit hold-open schedules via `updateHoldOpen()`.                                                                                                                                                                     |
| **Destructive System Info Dropdowns**                                   | Reducing `ddlSysInfoMemory`, reducing `ddlSysInfoDigitsInDirCode`, or changing `ddlSysInfoModelNumber` to `16` (`1834`) wipes Resident/Device data and disables advanced features.  | Intentionally omitted from `SystemInfoUpdate` to prevent accidental data loss.                                                                                                                                       |
| **Allow Upload or Restore** (`AllowUpload.aspx`)                        | Safety unlock permitting a 6.5 DB conversion upload or cloud Restore to overwrite an entry system that already has directory codes.                                                 | Leave unchecked unless intentionally overwriting the database.                                                                                                                                                       |
