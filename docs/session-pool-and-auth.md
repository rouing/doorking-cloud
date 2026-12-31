# Session Pool & Authentication

## Internal token rules

Every route under `/internal/v1` checks the `X-Internal-Token` header in `src/server/auth.ts`:

- `CLOUD_SIDECAR_TOKEN` is required at startup and must match `/^[0-9a-fA-F]{64}$/`.
- Request headers are validated against the same 64-character hex pattern.
- Comparison uses `node:crypto` `timingSafeEqual` on equal-length UTF-8 buffers.
- Missing or invalid tokens receive HTTP `401` with `{ "code": "UNAUTHORIZED", "message": "Missing or invalid internal token." }`.

Only `GET /health` is unauthenticated.

## Portal origin validation

`validateCloudBaseUrl` in `src/server/session-pool.ts` defaults to `https://access.doorking.com` and accepts only:

- bare `https:` origins, or
- loopback `http:` origins (`localhost`, `[::1]`, or `127.0.0.0/8`).

Origins with embedded credentials, a non-root path, a query string, or a fragment are rejected at startup.

## Shared Chromium session pool

`SessionPool` in `src/server/session-pool.ts` manages one shared sandboxed Chromium process with isolated browser contexts per portal credential set (keyed by SHA-256 of normalized user, password, and base URL).

Defaults:

| Constant                      | Value     | Meaning                                                     |
| ----------------------------- | --------- | ----------------------------------------------------------- |
| `DEFAULT_MAX_SESSIONS`        | `8`       | Hard cap on concurrent pooled portal sessions.              |
| `DEFAULT_SESSION_IDLE_MS`     | `600_000` | Idle TTL (10 minutes) before an unleased session is closed. |
| `DEFAULT_DISPOSAL_TIMEOUT_MS` | `10_000`  | Shared deadline for logout, page close, and context close.  |
| `DEFAULT_LOGOUT_TIMEOUT_MS`   | `5_000`   | Portal logout cap inside the disposal deadline.             |
| `DEFAULT_ACQUIRE_TIMEOUT_MS`  | `30_000`  | Wait budget to acquire a slot or per-account lock.          |
| `DEFAULT_SHUTDOWN_TIMEOUT_MS` | `300_000` | Outer graceful shutdown deadline.                           |

Key behaviors:

- **Per-account FIFO lock:** Only one operation runs per portal account at a time because ASP.NET WebForms serializes requests per session.
- **Single-owner leases:** Staged operations hold a lease until settled, cancelled, failed, or grant-expired.
- **LRU idle eviction:** When the pool is full, unleased idle sessions are evicted to make room. If no slot opens within the acquire budget, the sidecar returns `503 SIDECAR_BUSY`.
- **Single-flight crash recovery:** If Chromium disconnects, the pool marks affected sessions dead and relaunches Chromium on the next request.
- **Warm-session checks:** Before reusing a pooled session, the pool calls `ensureAuthenticated()` and re-logs in if expired.

## Redacted logging

`createSidecarLoggerOptions` in `src/server/app.ts` configures Pino at `info` level:

- Redacts `req.headers["x-internal-token"]`, `req.headers.authorization`, `*.password`, `*.credentials`, `*.token`, `*.guid`, `*.mc`, `*.pn`, `*.username`, `*.wirePhone`, `*.masterCode`, and `*.systemPhone` with `[REDACTED]`.
- Logs only `method` and route template (`request.routeOptions?.url ?? 'unmatched'`).
- Error serializer emits `type` (class name) only, redacting `message` and clearing `stack`.
