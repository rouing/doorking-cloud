# Docker & Configuration

`doorking-cloud` runs in Docker as a non-root container (`USER 1000:1000`) built from `node:26-slim` with Playwright Chromium installed under `/ms-playwright`.

## Docker Compose

In `doorking-docker`, the sidecar is gated behind the optional `cloud` Compose profile:

```bash
docker compose --profile cloud up -d
```

Key container settings in `docker/docker-compose.yml`:

| Setting             | Value                            | Why                                                                                                                                     |
| ------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `profiles`          | `['cloud']`                      | Opt-in; not started unless `--profile cloud` is passed.                                                                                 |
| `restart`           | `unless-stopped`                 | Automatically restarts on unexpected exit.                                                                                              |
| `stop_grace_period` | `330s`                           | Gives in-flight operations time to settle before `SIGKILL`.                                                                             |
| `shm_size`          | `'512m'`                         | Shared memory for Chromium. The process launches Chromium with `ignoreDefaultArgs: ['--disable-dev-shm-usage']` and OS sandbox enabled. |
| `init`              | `true`                           | Reaps zombie Chromium child processes.                                                                                                  |
| `security_opt`      | `seccomp=./seccomp.json`         | Allows `clone`, `setns`, and `unshare` so Chromium's OS sandbox works without `--no-sandbox`.                                           |
| `networks`          | `cloud-internal`, `cloud-egress` | `cloud-internal` is shared only with `api`; `cloud-egress` allows outbound access to the portal.                                        |

In `docker/.env`, set `CLOUD_SIDECAR_URL=http://cloud:8090` and a 64-character hex `CLOUD_SIDECAR_TOKEN`. `api` reads those two variables to reach the sidecar.

## Environment variables

Parsed in `src/server/index.ts`. Startup fails immediately on invalid values.

| Variable                | Default                       | Validation                                                                                                                           |
| ----------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `CLOUD_SIDECAR_TOKEN`   | _(required)_                  | Must match `/^[0-9a-fA-F]{64}$/`.                                                                                                    |
| `HOST`                  | `0.0.0.0`                     | Listen address (`process.env.HOST?.trim() \|\| '0.0.0.0'`).                                                                          |
| `PORT`                  | `8090`                        | Positive integer in `1..65535`.                                                                                                      |
| `CLOUD_MAX_SESSIONS`    | `8`                           | Positive integer (`DEFAULT_MAX_SESSIONS = 8`).                                                                                       |
| `CLOUD_SESSION_IDLE_MS` | `600000`                      | Positive integer in ms (`DEFAULT_SESSION_IDLE_MS = 600_000`, 10 minutes).                                                            |
| `CLOUD_BASE_URL`        | `https://access.doorking.com` | Bare `https:` origin, or loopback `http:` origin (`localhost`, `[::1]`, `127.x.x.x`), with no credentials, path, query, or fragment. |

The Dockerfile sets `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=8090`, and `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`.

## Health check

`GET /health` is unauthenticated and returns HTTP `200`:

```json
{
  "ok": true,
  "uptimeMs": 12450,
  "activeSessions": 1,
  "maxSessions": 8,
  "browserConnected": true
}
```

Both `Dockerfile` and `docker/docker-compose.yml` probe `http://127.0.0.1:8090/health` with:

- `interval: 30s`
- `timeout: 5s`
- `start_period: 15s`
- `retries: 3`

## Graceful shutdown

On `SIGTERM` or `SIGINT`, `src/server/index.ts` runs one ordered drain sequence bounded by `DEFAULT_SHUTDOWN_TIMEOUT_MS = 300_000` ms (300 s, safely below `stop_grace_period: 330s`):

1. `operationManager.shutdown()` stops accepting new operations and waits for running executors to settle.
2. `app.close()` closes the Fastify HTTP listener.
3. `sessionPool.shutdown()` logs out and closes pooled sessions, then closes Chromium.
4. If the 300 s deadline expires or drain fails, `sessionPool.forceKillBrowsers()` kills the Chromium process and the server exits with code `1`.

## Local Docker test target

```bash
npm run test:docker
```

This builds the `test` stage in `Dockerfile` and runs `npm test` inside a container with `--security-opt seccomp=seccomp.json --shm-size=512m`.
