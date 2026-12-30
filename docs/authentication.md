# Authentication & Sessions

`DoorKingClient` supports two authentication workflows: automated browser login with username and password, or attaching to an existing Chrome/Edge browser via Chrome DevTools Protocol (CDP).

## Option 1: Login with Credentials (`DoorKingClient.login`)

`DoorKingClient.login()` launches Chrome/Edge via `playwright-core`, navigates to `https://access.doorking.com/`, fills `#body_txtUserID` and `#body_txtPassword`, submits `#body_btnLogin`, checks `#body_lblMsg` on failure, and waits until `EntrySystemManager.aspx`, `Sys.WebForms.PageRequestManager`, and `grdEntrySystemList` finish initializing.

```ts
import { DoorKingClient } from 'doorking-cloud-sdk';

const client = await DoorKingClient.login({
  username: process.env.DK_USERNAME!,
  password: process.env.DK_PASSWORD!,
  headless: true, // set false to watch the browser
  channel: 'chrome', // or "msedge"; omit if passing executablePath
  timeoutMs: 30000,
});

try {
  const session = await client.getSessionContext();
  console.log('Logged in as:', session.userId, 'TZ:', session.timezone);
} finally {
  await client.logout();
  await client.close();
}
```

### Local `.env` Testing

A `.env.example` template and `scripts/test-login.mjs` smoke script are included in the repository root:

```bash
cp .env.example .env
# Edit .env with DK_USERNAME and DK_PASSWORD (.env is gitignored)
npm run test:login
```

## Option 2: Attach via Chrome DevTools Protocol (`DoorKingClient.connectOverCDP`)

If you prefer to sign in manually in your own browser window (keeping credentials out of scripts and environment variables):

1. Start Chrome with remote debugging enabled:

```bash
chrome.exe --remote-debugging-port=9222 --user-data-dir="C:\temp\dk-chrome"
```

2. Log into `https://access.doorking.com/` manually in that Chrome window.
3. Attach from Node.js:

```ts
import { DoorKingClient } from 'doorking-cloud-sdk';

const client = await DoorKingClient.connectOverCDP({
  cdpUrl: 'http://localhost:9222',
});

try {
  const systems = await client.getEntrySystems();
  console.log(systems);
} finally {
  // Disconnects CDP without closing your Chrome window
  await client.close();
}
```

## Clean Shutdown (`logout` vs `close`)

- **`await client.logout()`** clicks `#imgBtnLogout`, awaits the `#upLogout` UpdatePanel postback, and waits until DK Cloud redirects to `Login.aspx?action=logout`. Always call `logout()` when using `DoorKingClient.login()` so you don't leave orphaned server sessions.
- **`await client.close()`** closes the browser launched by `login()`, or cleanly disconnects the CDP socket when attached via `connectOverCDP()`.

## Running on a Headless Linux Server / Docker

On headless Linux servers (Ubuntu/Debian/Alpine/Docker), Google Chrome is typically not preinstalled. `DoorKingClient.login()` automatically handles Linux servers:

1. **Auto browser detection:** When neither `executablePath` nor `channel` is specified, the SDK tries Playwright's bundled Chromium first, then system `chrome`, `msedge`, and standard Linux binary paths (`/usr/bin/chromium`, `/usr/bin/chromium-browser`, `/usr/bin/google-chrome`, `/usr/bin/google-chrome-stable`).
2. **Container-safe flags:** On Linux, `--disable-dev-shm-usage` is passed automatically (prevents crashes on 64MB `/dev/shm` containers), and `--no-sandbox` + `--disable-setuid-sandbox` are added automatically when running as `root`.
3. **Viewport:** Launches with a `1440×900` viewport so DK Cloud's wide Infragistics grids render without clipping.

Install Playwright's Chromium and its Linux OS libraries in one command:

```bash
npx playwright-core install chromium --with-deps
```

Or use the official Playwright base image in Docker (e.g. `mcr.microsoft.com/playwright:v1.50.0-noble`), or pass a system binary explicitly via `executablePath: "/usr/bin/chromium"`.

## Session Concurrency Note

ASP.NET WebForms acquires an **exclusive per-session write lock** (`ASP.NET_SessionId`). Avoid invoking multiple methods concurrently on the same `DoorKingClient` instance—run calls sequentially with `await`.
