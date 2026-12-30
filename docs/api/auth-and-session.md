# Auth, Session & Extraction

Methods for authenticating with DK Cloud, inspecting session metadata, discovering entry systems (gates), and extracting full read-only snapshots.

---

## `DoorKingClient.login(options)`

Launches a Chromium browser via `playwright-core`, submits the DK Cloud login form (`#body_txtUserID`, `#body_txtPassword`, `#body_btnLogin`), validates that `EntrySystemManager.aspx` loaded, and waits for ASP.NET AJAX + `grdEntrySystemList` initialization.

**Signature**

```ts
static login(options: DoorKingLoginOptions): Promise<DoorKingClient>
```

**Inputs**

| Parameter                | Type       | Required | Description                                                                                                                         |
| ------------------------ | ---------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `options.username`       | `string`   | Yes      | DK Cloud User ID.                                                                                                                   |
| `options.password`       | `string`   | Yes      | DK Cloud password.                                                                                                                  |
| `options.baseUrl`        | `string`   | No       | Base URL (default: `"https://access.doorking.com"`).                                                                                |
| `options.headless`       | `boolean`  | No       | Run browser headless (default: `true`).                                                                                             |
| `options.channel`        | `string`   | No       | Optional browser channel (`"chrome"`, `"msedge"`). If omitted, auto-detects Playwright Chromium, Chrome, Edge, or Linux Chromium.   |
| `options.executablePath` | `string`   | No       | Explicit path to a Chromium/Chrome/Edge executable.                                                                                 |
| `options.launchArgs`     | `string[]` | No       | Custom Chromium CLI args (on Linux, `--disable-dev-shm-usage` and root `--no-sandbox` are applied automatically unless overridden). |
| `options.timeoutMs`      | `number`   | No       | Default timeout in ms for navigation and postbacks (default: `30000`).                                                              |

**Output**

- `Promise<DoorKingClient>` — Authenticated client instance. Throws an `Error` containing `#body_lblMsg` text if login fails.

**Example**

```ts
const client = await DoorKingClient.login({
  username: process.env.DK_USERNAME!,
  password: process.env.DK_PASSWORD!,
  headless: true,
});
```

---

## `DoorKingClient.connectOverCDP(options)`

Attaches to an already-logged-in Chrome/Edge instance started with `--remote-debugging-port` and locates the open `EntrySystemManager.aspx` tab.

**Signature**

```ts
static connectOverCDP(options: DoorKingCdpOptions): Promise<DoorKingClient>
```

**Inputs**

| Parameter           | Type     | Required | Description                                          |
| ------------------- | -------- | -------- | ---------------------------------------------------- |
| `options.cdpUrl`    | `string` | Yes      | CDP endpoint URL, e.g. `"http://localhost:9222"`.    |
| `options.baseUrl`   | `string` | No       | Base URL (default: `"https://access.doorking.com"`). |
| `options.timeoutMs` | `number` | No       | Default timeout in ms (default: `30000`).            |

**Output**

- `Promise<DoorKingClient>` — Client attached to your existing browser tab. Calling `close()` disconnects without closing Chrome.

---

## `getPage()`

Returns the underlying Playwright `Page` for custom scripting or inspecting raw DOM state.

**Signature**

```ts
getPage(): Page
```

**Inputs**

- None.

**Output**

- `Page` — Active Playwright `Page` pointing at `EntrySystemManager.aspx`.

---

## `getSessionContext()`

Reads the authenticated user session metadata from hidden inputs (`#hdnUser_UserID`, `#hdnUser_GUID`, `#hdnTimezone`, `#hdnTimezoneID`, `#hdnLocalUser`).

**Signature**

```ts
getSessionContext(): Promise<SessionContext>
```

**Inputs**

- None.

**Output**

- `Promise<SessionContext>` — `{ userId, guid, timezone, timezoneId, localUser }`.

---

## `logout()`

Logs out of DK Cloud cleanly by clicking `#imgBtnLogout`, awaiting the `#upLogout` UpdatePanel async postback, and waiting for redirect off `EntrySystemManager.aspx` to `Login.aspx?action=logout`.

**Signature**

```ts
logout(): Promise<void>
```

**Inputs**

- None.

**Output**

- `Promise<void>`

---

## `close()`

Closes the browser launched by `DoorKingClient.login()`, or disconnects cleanly from CDP when attached via `connectOverCDP()`.

**Signature**

```ts
close(): Promise<void>
```

**Inputs**

- None.

**Output**

- `Promise<void>`

---

## `getEntrySystems()`

Navigates to **Entry Systems** (skipped if already rendered) and extracts every gate row from `grdEntrySystemList` across all pages.

**Signature**

```ts
getEntrySystems(): Promise<EntrySystem[]>
```

**Inputs**

- None.

**Output**

- `Promise<EntrySystem[]>` — Array of `{ id, entrySystemName, contactName, contactPhone, systemPhone, masterCode, permission, status, ownerName }`.

---

## `extractAll(entrySystemId?)`

Strictly read-only full extraction for a single entry system (defaults to the first entry system on the account if `entrySystemId` is omitted). Fetches all main views and popup pages sequentially to avoid ASP.NET per-session lock contention.

**Signature**

```ts
extractAll(entrySystemId?: string): Promise<FullSystemSnapshot>
```

**Inputs**

| Parameter       | Type     | Required | Description                                                                           |
| --------------- | -------- | -------- | ------------------------------------------------------------------------------------- |
| `entrySystemId` | `string` | No       | Target gate ID (from `getEntrySystems()`). Defaults to the first gate on the account. |

**Output**

- `Promise<FullSystemSnapshot>` — Complete structured snapshot containing `extractedAt`, `session`, `entrySystem`, `statistics`, `residents`, `vendors`, `residentSettings`, `systemInfo`, `holdOpen`, `antiPassBack`, `transactions`, `scheduledTransfers`, `relays`, `relayControl`, `deviceAssociations`, `facilityCodes`, `holidays`, `systemMessage`, `relayElevator`, `elevatorReferences`, `sessionLog`, `dataCommHistory`, `serverMessages`, `changeLog`, and `preferences`.

---

## `extractAllSystems()`

Strictly read-only full extraction across **every** entry system (gate) on a multi-gate account.

**Signature**

```ts
extractAllSystems(): Promise<FullSystemSnapshot[]>
```

**Inputs**

- None.

**Output**

- `Promise<FullSystemSnapshot[]>` — One `FullSystemSnapshot` per gate returned by `getEntrySystems()`.
