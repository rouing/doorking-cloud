# HTTP Routes & Error Table

Defined in `src/server/routes.ts` and `src/server/app.ts`. Default JSON body limit is `4 MiB` (`4 * 1024 * 1024` bytes). `POST /internal/v1/operations/:id/apply` raises its per-route limit to `64 MiB` (`MAX_APPLY_BODY_BYTES = 64 * 1024 * 1024`).

All `/internal/v1/*` routes require `X-Internal-Token` matching `CLOUD_SIDECAR_TOKEN`. `GET /health` is unauthenticated.

## Endpoints

| Method & path                                                         | Success | Purpose                                                                                                                                                         |
| --------------------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                                         | `200`   | Returns `{ ok, uptimeMs, activeSessions, maxSessions, browserConnected }`.                                                                                      |
| `POST /internal/v1/discover`                                          | `200`   | Accepts `{ credentials }`; returns `{ systems }` with `id`, `entrySystemName`, `systemPhone`, `masterCode`, `permission`, `status`, `usable`, `unusableReason`. |
| `POST /internal/v1/operations`                                        | `202`   | Starts preflight with `{ operationId, credentials, binding, gridReadTimeoutMs, grantUntil }`.                                                                   |
| `POST /internal/v1/operations/:id/lease`                              | `200`   | Renews active lease with `{ grantUntil }`.                                                                                                                      |
| `POST /internal/v1/operations/:id/apply`                              | `202`   | Starts ordered write steps with `{ credentials, binding, owners, steps, transferMode, stepTimeoutMs, grantUntil }`.                                             |
| `POST /internal/v1/operations/:id/transmit`                           | `202`   | Triggers Send Data with `{ credentials, binding, transferMode, deadlineAt, settleDeadlineAt, grantUntil }`.                                                     |
| `GET /internal/v1/operations/:id`                                     | `200`   | Returns live `SidecarOperationState`.                                                                                                                           |
| `GET /internal/v1/operations/:id/projection?phase=preflight\|applied` | `200`   | Returns stored `PortalProjection` for `preflight` or `applied`.                                                                                                 |
| `POST /internal/v1/operations/:id/card-notes`                         | `202`   | Starts per-card notes read with `{ owners, ownerTimeoutMs, grantUntil }`.                                                                                       |
| `GET /internal/v1/operations/:id/card-notes`                          | `200`   | Returns card-notes read status (`running` \| `done` \| `failed`) and owner results.                                                                             |
| `POST /internal/v1/operations/:id/cancel`                             | `200`   | Cancels an operation before transmit starts.                                                                                                                    |

All per-item timeouts (`gridReadTimeoutMs`, `stepTimeoutMs`, `ownerTimeoutMs`) must be positive integers `<= 1_800_000` ms (`MAX_ITEM_TIMEOUT_MS`, 30 minutes).

On `transmit`, `settleDeadlineAt >= deadlineAt` and `grantUntil >= settleDeadlineAt` are enforced.

## Declared errors (`ROUTE_ERRORS`)

Every route under `/internal/v1` can return:

- `400 BAD_REQUEST`
- `400 VALIDATION_ERROR`
- `401 UNAUTHORIZED`
- `413 BAD_REQUEST` (POST routes with request bodies)
- `500 INTERNAL_ERROR`

Additional route-specific errors:

| Route                                         | Extra `{ status, code }` entries                                                                                                                                                                |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                 | `500 INTERNAL_ERROR` only (no auth errors)                                                                                                                                                      |
| `POST /internal/v1/discover`                  | `401 AUTH_FAILED`, `401 SESSION_EXPIRED`, `409 CLOUD_STATE_CONFLICT`, `422 CLOUD_VALIDATION_ERROR`, `502 CLOUD_INCOMPLETE_READ`, `502 CLOUD_TRANSPORT_ERROR`, `503 SIDECAR_BUSY`, `504 TIMEOUT` |
| `POST /internal/v1/operations`                | `409 INVALID_PHASE`, `409 OPERATION_PAYLOAD_MISMATCH`, `503 SIDECAR_BUSY`                                                                                                                       |
| `POST /internal/v1/operations/:id/lease`      | `404 OPERATION_NOT_FOUND`, `409 INVALID_PHASE`                                                                                                                                                  |
| `POST /internal/v1/operations/:id/apply`      | `404 OPERATION_NOT_FOUND`, `409 BINDING_MISMATCH`, `409 INVALID_PHASE`, `409 OPERATION_PAYLOAD_MISMATCH`, `503 SIDECAR_BUSY`                                                                    |
| `POST /internal/v1/operations/:id/transmit`   | `404 OPERATION_NOT_FOUND`, `409 BINDING_MISMATCH`, `409 INVALID_PHASE`, `409 OPERATION_PAYLOAD_MISMATCH`, `503 SIDECAR_BUSY`                                                                    |
| `GET /internal/v1/operations/:id`             | `404 OPERATION_NOT_FOUND`                                                                                                                                                                       |
| `GET /internal/v1/operations/:id/projection`  | `404 OPERATION_NOT_FOUND`, `409 PROJECTION_NOT_READY`                                                                                                                                           |
| `POST /internal/v1/operations/:id/card-notes` | `401 SESSION_EXPIRED`, `404 OPERATION_NOT_FOUND`, `409 INVALID_PHASE`, `503 SIDECAR_BUSY`                                                                                                       |
| `GET /internal/v1/operations/:id/card-notes`  | `404 OPERATION_NOT_FOUND`, `409 PROJECTION_NOT_READY`                                                                                                                                           |
| `POST /internal/v1/operations/:id/cancel`     | `404 OPERATION_NOT_FOUND`, `409 CANNOT_CANCEL_AFTER_TRANSMIT`, `409 INVALID_PHASE`                                                                                                              |

Unknown paths return `404 NOT_FOUND`.
