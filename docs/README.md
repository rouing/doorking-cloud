# DoorKing Cloud Sidecar Documentation

`doorking-cloud` is an internal Fastify 5 HTTP service that runs headless Chromium via `playwright-core` to stage and send edits through the **DoorKing DK Cloud Entry System Manager** (`https://access.doorking.com`).

> **Status: partial live verification.** Full sends are in use; anything not proven on the live portal is refused. `PRODUCTION_PORTAL_CONTRACT` in `src/sdk/portal-contract.ts` is verified per capability: resident and vendor `deviceDeletes.*.panel` and `acceptedSuccessMessages`, six settings pages (`systemInfoSaved` for ordinary `SysInfo` fields `talkTime`, `dialFirst`, and `relays`, `systemTrackerToggleSaved` for the Master Tracker switch in both directions, `holdOpenSaved`, `securityLevelSaved`, `relaysSaved`, `holidayScheduleSaved`, and `systemMessageSaved`), and `allowedTrackerSwitches.tracker2` are enabled. Still refused (`CLOUD_INCOMPLETE_READ` with reason `portal_contract_unverified`): `systemSensitiveFieldsSaved` (blocks area-code mode `areaCodes`, `antiPassBackEnabled`, `serviceType`, `transactionsEnabled`, `interfaceWith`, `multipleSystems`, `baudRate`, and `timeZone`), `residentSettingsSaved`, `antiPassBackSaved`, `scheduledTransfersSaved`, `relayControlApplied`, `deviceAssociationsSaved`, `facilityCodesSaved`, `holidayToggleSaved`, `relayElevatorSaved`, `elevatorReferencesSaved`, `preferencesSaved`, `allowedTrackerSwitches.tracker1` (`false`), and `sendSessionEvents.delta`.

Only `doorking-api` connects to this service, over an internal Docker network with a shared 64-character hexadecimal token (`X-Internal-Token`). Pulls and live relay control stay on SOAP inside `doorking-api`. There is no cloud-only push.

## Guides

- [Docker & Configuration](./docker-and-configuration.md) — Compose profile `cloud`, `seccomp.json`, `shm_size`, environment variables, health check, and shutdown timing.
- [Session Pool & Auth](./session-pool-and-auth.md) — `X-Internal-Token` rules, `CLOUD_BASE_URL` validation, shared Chromium pool, idle TTL, LRU eviction, and redacted logging.
- [Portal Behavior & Limits](./portal-behavior-and-limits.md) — What the sidecar reads and writes in the portal, what it never does, `FIELD_LIMITS`, and cross-field rules.

## HTTP API Reference

- [Routes & Error Table](./api/http-routes.md) — Every endpoint, request body limit, and declared `{ status, code }` error response.
- [Operations & Steps](./api/operations-and-steps.md) — Async `202` `preflight -> apply -> transmit` lifecycle, leases, cancellation, projections, card notes, and all 18 `CloudStep` kinds.
