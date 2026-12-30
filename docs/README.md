# DoorKing Cloud SDK Documentation

Standard Markdown documentation for `doorking-cloud-sdk`.

## Guides

- [Overview & Quick Start](./overview.md)
- [Authentication & Sessions](./authentication.md) — `login()`, `connectOverCDP()`, `.env` setup, `logout()`
- [Multi-Gate Accounts](./multi-gate.md) — multiple entry systems, `extractAllSystems()`, pagination
- [Field Limits & Cross-Field Constraints](./constraints.md) — `FIELD_LIMITS` and dynamic DK Cloud behaviors

## API Reference (All 69 Methods)

- [Auth, Session & Extraction](./api/auth-and-session.md) — `login`, `connectOverCDP`, `getPage`, `getSessionContext`, `logout`, `close`, `getEntrySystems`, `extractAll`, `extractAllSystems`
- [Residents, Devices & Vendors](./api/residents-and-vendors.md) — `getResidents`, `getResidentDevices`, `addResident`, `updateResident`, `deleteResident`, `addResidentDevice`, `updateResidentDevice`, `deleteResidentDevice`, `searchResidents`, `getResidentSettings`, `updateResidentSettings`, `getVendors`, `addVendor`, `updateVendor`, `deleteVendor`, `exportResidentsCsv`
- [Hardware Sync, Transactions & Relays](./api/hardware-and-transactions.md) — `sendData`, `receiveTransactions`, `waitForIdle`, `getTransactions`, `exportTransactions`, `getScheduledTransfers`, `updateScheduledTransfers`, `getRelaysConfig`, `getRelays`, `updateRelays`, `getRelayControl`, `checkRelays`, `setRelayControl`
- [System Configuration](./api/system-configuration.md) — `getSystemInfo`, `updateSystemInfo`, `getHoldOpen`, `updateHoldOpen`, `getAvailableSecurityLevels`, `getSecurityLevel`, `updateSecurityLevel`, `getAntiPassBack`, `updateAntiPassBack`, `getDeviceAssociations`, `updateDeviceAssociations`, `getFacilityCodes`, `updateFacilityCodes`, `getHolidaySchedule`, `updateHolidaySchedule`, `getSystemMessage`, `updateSystemMessage`, `getRelayElevator`, `updateRelayElevator`, `getElevatorReferences`, `updateElevatorReferences`
- [Logs, Stats, Preferences & Admin](./api/logs-and-admin.md) — `getStatistics`, `getSessionLog`, `getDataCommHistory`, `getServerMessages`, `getChangeLog`, `getPreferences`, `updatePreferences`, `allowUpload`, `changePhoneOrMasterCode`, `resetLastTransactionAddress`
- [Types & Constants](./api/types-and-limits.md) — Exported TypeScript interfaces & `FIELD_LIMITS`
