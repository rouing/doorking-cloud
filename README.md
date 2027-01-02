# doorking-cloud

> **Status: partial live verification.** Full sends are in use; anything not proven on the live portal is refused. `PRODUCTION_PORTAL_CONTRACT` in `src/sdk/portal-contract.ts` is checked per capability, so unset fields block only the operations that require them (`CLOUD_INCOMPLETE_READ` with reason `portal_contract_unverified`).
>
> Currently proven and enabled: entry-system permission `use` and empty status `''`, `grdSendData` row key, full-send event `Send All Data`, resident/vendor owner delete prompts (`Are you sure?`), resident card delete panel (`tc_tpResidents_pnlResidentDeviceDeleteNonEnabled` with Yes/Cancel), vendor card delete panel (`tc_tpVendors_pnlVendorDeviceDelete` clicking No/Cancel so deleted cards do not stay enabled), resident/vendor post-write message contracts (`Resident Saved` / `Vendor Saved` for save and card add, `''` for owner delete and card delete), six settings pages (`systemInfoSaved` for ordinary `SysInfo` fields `talkTime`, `dialFirst`, and `relays`, `systemTrackerToggleSaved` for the Master Tracker switch in both directions, `holdOpenSaved`, `securityLevelSaved`, `relaysSaved`, `holidayScheduleSaved`, and `systemMessageSaved`), and `allowedTrackerSwitches.tracker2`.
>
> Still unset (fail closed before writes or sends):
>
> - Settings `acceptedSuccessMessages`: `systemSensitiveFieldsSaved` (blocks area-code mode `areaCodes`, `antiPassBackEnabled`, `serviceType`, `transactionsEnabled`, `interfaceWith`, `multipleSystems`, `baudRate`, and `timeZone`), `residentSettingsSaved`, `antiPassBackSaved`, `scheduledTransfersSaved`, `relayControlApplied`, `deviceAssociationsSaved`, `facilityCodesSaved`, `holidayToggleSaved`, `relayElevatorSaved`, `elevatorReferencesSaved`, and `preferencesSaved`
> - `allowedTrackerSwitches.tracker1` (`false`)
> - `sendSessionEvents.delta` (delta-send `SessionEvent` string not yet captured)
>
> `holidayToggleConfirm` is proven and enabled: `securityLevelWarning(this)` is verified before clicking, switching ON prompts with `TZ<digit>`, and switching OFF asks nothing.

Internal Fastify 5 HTTP sidecar that runs headless Chromium via `playwright-core` to stage and send edits through the **DoorKing DK Cloud Entry System Manager** (`https://access.doorking.com`).

Only `doorking-api` talks to this service, over an internal Docker network with a shared 64-character hex token (`X-Internal-Token`). Pulls and live relay control stay on SOAP inside `doorking-api`. There is no cloud-only push.

## Quick start

Run with Node.js 26+:

```bash
npm install
CLOUD_SIDECAR_TOKEN="$(openssl rand -hex 32)" npm start
```

Check health:

```bash
curl http://127.0.0.1:8090/health
```

Run checks and tests:

```bash
npm run typecheck
npm run lint
npm run format:check
npm test
npm run test:docker
```

## Docker

In `doorking-docker`, this service runs under the optional `cloud` Compose profile:

```bash
docker compose --profile cloud up -d
```

The container runs as non-root user `1000:1000` with:

- `stop_grace_period: 330s` (outer graceful shutdown deadline in code is `300_000` ms)
- `shm_size: '512m'` (Chromium is launched with `ignoreDefaultArgs: ['--disable-dev-shm-usage']` and sandbox enabled)
- `init: true`
- `security_opt: [seccomp=./seccomp.json]`
- Networks: `cloud-internal` (shared only with `api`) and `cloud-egress` (outbound to the portal)

## Environment variables

| Variable                | Default                       | Description                                                                                                                                  |
| ----------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLOUD_SIDECAR_TOKEN`   | _(required)_                  | Shared 64-character hexadecimal token checked on every `/internal/v1/*` request via `X-Internal-Token`. Startup fails if missing or invalid. |
| `HOST`                  | `0.0.0.0`                     | Listen address.                                                                                                                              |
| `PORT`                  | `8090`                        | Listen port (`1..65535`).                                                                                                                    |
| `CLOUD_MAX_SESSIONS`    | `8`                           | Maximum concurrent pooled portal sessions.                                                                                                   |
| `CLOUD_SESSION_IDLE_MS` | `600000`                      | Idle timeout (ms) before an unleased pooled session is closed (10 minutes).                                                                  |
| `CLOUD_BASE_URL`        | `https://access.doorking.com` | Bare `https:` origin (or loopback `http:` origin for tests) without credentials, path, query, or fragment.                                   |

## HTTP routes

`GET /health` is unauthenticated. Every route under `/internal/v1` requires the `X-Internal-Token` header.

| Method & path                                                         | Purpose                                                                                           |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `GET /health`                                                         | Liveness and pool counts (`ok`, `uptimeMs`, `activeSessions`, `maxSessions`, `browserConnected`). |
| `POST /internal/v1/discover`                                          | List entry systems visible to the given DKS credentials.                                          |
| `POST /internal/v1/operations`                                        | Start async `202` preflight (verify binding, check active send slots, read full projection).      |
| `POST /internal/v1/operations/:id/lease`                              | Extend `grantUntil` for an active operation.                                                      |
| `POST /internal/v1/operations/:id/apply`                              | Start async `202` ordered write steps (64 MiB body limit).                                        |
| `POST /internal/v1/operations/:id/transmit`                           | Start async `202` `delta` or `full` Send Data trigger and settle wait.                            |
| `GET /internal/v1/operations/:id`                                     | Read live operation phase, progress, `appliedSteps`, `dataCommSessionId`, and error.              |
| `GET /internal/v1/operations/:id/projection?phase=preflight\|applied` | Fetch stored preflight or post-apply portal projection.                                           |
| `POST /internal/v1/operations/:id/card-notes`                         | Start async `202` read of per-card notes for specific owners.                                     |
| `GET /internal/v1/operations/:id/card-notes`                          | Poll card-notes read status and results.                                                          |
| `POST /internal/v1/operations/:id/cancel`                             | Cancel an operation before transmit starts.                                                       |

Operation state lives in process memory only; PostgreSQL in `doorking-api` is the durable record. Terminal operations are retained for 1 hour (`3_600_000` ms).

## Documentation

- **Markdown docs:** [`./docs/README.md`](./docs/README.md)
  - Guides: [Docker & Configuration](./docs/docker-and-configuration.md) · [Session Pool & Auth](./docs/session-pool-and-auth.md) · [Portal Behavior & Limits](./docs/portal-behavior-and-limits.md)
  - HTTP API: [Routes & Error Table](./docs/api/http-routes.md) · [Operations & Steps](./docs/api/operations-and-steps.md)
- **Docs7 site:** [`./docs7/docs.json`](./docs7/docs.json)
