# Operations & Steps

`OperationManager` in `src/sdk/operations.ts` runs staged writes as an in-memory state machine: `preflight -> apply -> transmit`.

PostgreSQL in `doorking-api` is the durable system of record. If the sidecar restarts mid-operation, `GET /internal/v1/operations/:id` returns `404 OPERATION_NOT_FOUND`. Terminal records stay in memory for `DEFAULT_OPERATION_RETENTION_MS = 3_600_000` ms (1 hour).

## Phases

`OperationPhase` values in `src/sdk/types.ts`:

- `preflight` — Verifying gate binding, checking active send slots, and reading the initial `PortalProjection`.
- `preflight_ready` — Preflight succeeded; ready for `apply` (or `card-notes`).
- `applying` — Executing ordered `CloudStep` mutations.
- `applied` — All steps succeeded and post-apply projection is stored; ready for `transmit`.
- `transmitting` — Triggering `Send Data` (`delta` or `full`) and waiting for the postback answer.
- `transmit_complete` — Transmit settled cleanly.
- `failed` — Terminal error; `error` carries `{ code, message, details? }`.
- `cancelled` — Terminal cancellation before transmit started.

## Idempotency & leases

- Commands `preflight`, `apply`, and `transmit` are idempotent per `(operationId, command)` using canonical JSON payload hashing. Reusing an `operationId` with a different payload returns `409 OPERATION_PAYLOAD_MISMATCH`.
- Every staged command takes a `grantUntil` epoch-ms (or ISO datetime) timestamp granted by `doorking-api`. The sidecar never extends `grantUntil` on its own.
- Call `POST /internal/v1/operations/:id/lease` to extend an active operation's lease.
- `POST /internal/v1/operations/:id/cancel` waits for active work to settle before returning `200` with `phase: 'cancelled'`. Once transmit starts, cancel returns `409 CANNOT_CANCEL_AFTER_TRANSMIT`.

## Status payload (`GET /internal/v1/operations/:id`)

```json
{
  "operationId": "op-123",
  "phase": "applied",
  "applyCompleted": true,
  "progress": { "completed": 3, "total": 3 },
  "appliedSteps": [
    {
      "stepId": "step-1",
      "kind": "update_resident",
      "status": "applied",
      "at": "2026-12-31T00:00:00.000Z"
    }
  ],
  "dataCommSessionId": null,
  "sendReceiptId": null,
  "sessionLog": null,
  "sendTriggered": false,
  "activeSendSlots": [],
  "terminalStatus": null,
  "grantUntil": 1798761600000,
  "error": null
}
```

Each entry in `appliedSteps` records `status: 'applied'` or `'indeterminate'`. `dataCommSessionId` holds the matched `SessionLog.aspx` `SessionID` (never the Send page receipt); `sendReceiptId` holds the Send page `#hdnDataCommSessionID` receipt proving DoorKing accepted the send; `sessionLog` holds the bounded multi-line text of the matched row while running or once settled.

## `CloudStep` kinds

All 18 step kinds accepted by `POST /internal/v1/operations/:id/apply` (`cloudStepSchema` in `src/server/routes.ts`). Every step includes `stepId` (`1..128` chars).

| `kind`                       | Purpose                                                                                                                           |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `delete_resident`            | Delete resident by `directoryCode`.                                                                                               |
| `delete_vendor`              | Delete vendor by `directoryCode`.                                                                                                 |
| `add_resident`               | Add resident (`data.floor` optional: `""` or `1`..`64`; absent = none).                                                           |
| `add_vendor`                 | Add vendor (`data.floor` optional: `""` or `1`..`64`; absent = none).                                                             |
| `update_resident`            | Update resident by `directoryCode` (cannot change `directoryCode`; `data.floor` optional: `""` or `1`..`64`, absent = unchanged). |
| `update_vendor`              | Update vendor by `directoryCode` (cannot change `directoryCode`; `data.floor` optional: `""` or `1`..`64`, absent = unchanged).   |
| `delete_device`              | Delete card/device from `resident` or `vendor` tab.                                                                               |
| `add_device`                 | Add card/device to `resident` or `vendor` tab.                                                                                    |
| `update_system_info`         | Update non-destructive system info fields with `expectedBefore`.                                                                  |
| `update_relays`              | Update relay entries (`index: 0..18`) and optional tracker toggles with `expectedBefore`.                                         |
| `update_hold_open`           | Update one hold-open slot with `expectedBefore`.                                                                                  |
| `update_security_level`      | Update one security level config with `expectedBefore`.                                                                           |
| `update_anti_pass_back`      | Update anti-passback settings (excluding read-only options) with `expectedBefore`.                                                |
| `update_facility_codes`      | Update facility codes with `expectedBefore`.                                                                                      |
| `update_holidays`            | Update holiday schedule with `expectedBefore`.                                                                                    |
| `update_system_message`      | Update `Single Line` or `8 Line` system message with `expectedBefore`.                                                            |
| `update_relay_elevator`      | Update relay-elevator matrix with `expectedBefore`.                                                                               |
| `update_elevator_references` | Update elevator reference list with `expectedBefore`.                                                                             |

Duplicate owners in `owners` (normalized by tab and `directoryCode`) are rejected with `400 VALIDATION_ERROR`.
