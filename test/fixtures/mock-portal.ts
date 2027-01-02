/**
 * @module test/fixtures/mock-portal
 * Local HTTP fixture server emulating DoorKing DK Cloud ASP.NET WebForms,
 * `PageRequestManager`, and Infragistics `WebDataGrid` behavior for Playwright tests.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Browser } from 'playwright-core';
import type { PortalContract } from '../../src/sdk/portal-contract.ts';
import { DoorKingSession } from '../../src/sdk/session.ts';
import type {
  AntiPassBackConfig,
  ElevatorReferenceEntry,
  FacilityCodesConfig,
  RelayElevatorMatrix,
  SessionLogEntry,
  SystemInfo,
} from '../../src/sdk/types.ts';
import { SYNTHETIC_PORTAL_CONTRACT } from './portal-contract.ts';

export interface MockPortalState {
  /** Current session log rows served by `SessionLog.aspx`. */
  sessionLog: SessionLogEntry[];
  /** Incrementing request counter for `SessionLog.aspx`. */
  sessionLogHits: number;
  /** Optional mutation callback executed on each `SessionLog.aspx` load. */
  onSessionLogLoad?: (hit: number, state: MockPortalState) => void;
  /** Force `SendData.aspx` `#btnClear` to throw an async postback error. */
  failSendClear: boolean;
  /** Force `SendData.aspx` `#chkRememberSelections` postback error. */
  failRememberSelections: boolean;
  /** Force `SendData.aspx` `editingCore.commit()` error. */
  failSendCommit: boolean;
  /** Track whether `#btnOK` was clicked on `SendData.aspx`. */
  sendOkClicked: boolean;
  /** Session ID placed in `#hdnDataCommSessionID` after `SendData.aspx` OK. */
  nextDataCommSessionId: string;
  /** Force `TransactionExport.aspx` / `ExportResidentsCSV.aspx` behavior. */
  exportMode: 'csv' | 'redirect-login' | 'html-error';
  /** Current `SysMsg.aspx` display mode. */
  sysMsgMode: 'Single Line' | '8 Line';
  /** Single-line message state. */
  singleLineMessage: string;
  singleLineInstructions: string;
  /** 8-line message state. */
  eightLineMessages: [string, string, string, string];
  eightLineInstructions: [string, string, string, string];
  /** Track whether `SysMsg.aspx` mode radio buttons were clicked. */
  sysMsgModeSwitched: boolean;
  /** Ordered list of mode targets clicked on `SysMsg.aspx` radio buttons. */
  sysMsgModeSwitches: Array<'Single Line' | '8 Line'>;
  /** Track whether `#btnSave` was clicked on `SysMsg.aspx`. */
  sysMsgSaveClicked: boolean;
  /** When `true`, `SysMsg.aspx` renders only the active mode's fields and swaps them on radio postback. */
  sysMsgSeparatePanels?: boolean;
  /** Track whether `addResident` modal button `#btn_Resident_Add` was clicked. */
  addResidentModalOpened: boolean;
  /** Track whether `searchResidents` left inputs dirty after returning. */
  searchExitCount: number;
  /** Track last `RelayControl.aspx` DOM events fired. */
  relayEvents: string[];
  /** Track saved `Residents` and `Vendors` actions. */
  actions: string[];
  /** Popup pathnames that should render a bare error page without expected controls. */
  missingScreens: string[];
  /** When set, fires `alert(postDeleteAlert)` immediately after a confirmed owner delete. */
  postDeleteAlert?: string;
  /** When `false`, device delete buttons emit no browser `confirm()` dialog (default: `true`). */
  deviceDeleteDialog?: boolean;
  /** When `true`, clicking device delete reveals the tab's `btnNonEnabledDeviceDelete_Yes` panel. */
  deviceDeletePanel?: boolean;
  /** When `false`, `#chkHolidaysForSecurityLevels` emits no browser `confirm()` dialog (default: `true`). */
  holidayToggleDialog?: boolean;
  /** Optional wording override for `securityLevelWarning`'s `confirm(...)` prompt. */
  holidayToggleWordingOverride?: string;
  /** Optional override for `grdSendData` columns on `SendData.aspx`. */
  sendGridColumns?: string[];
  /** Optional override for `grdSendData` rows on `SendData.aspx`. */
  sendGridRows?: Array<Record<string, unknown>>;
  /** Optional onclick attribute injected on `#btnOK` for shape-mismatch tests. */
  sendOkOnclick?: string;
  /** Optional onclick attribute injected on `#btnClear` for shape-mismatch tests. */
  sendClearOnclick?: string;
  /** Optional page size enabling paging on `grdSendData`. */
  sendGridPageSize?: number;
  /** When `true`, paging to the last page of `grdSendData` acknowledges postback while staying put. */
  sendGridStalledLastPage?: boolean;
  /** Persistent `SysInfo.trackerEnabled` mirrored to `/Relays.aspx`. */
  trackerEnabled: boolean;
  /** Persistent `Relays.aspx` Tracker expansion board 1 toggle (relays 11..18). */
  tracker1Enabled: boolean;
  /** Persistent `Relays.aspx` Tracker expansion board 2 toggle (relays 3..10). */
  tracker2Enabled: boolean;
  /** When `true`, turning `SysInfo.trackerEnabled` off also clears `tracker1Enabled`/`tracker2Enabled`. */
  trackerOffClearsChildren?: boolean;
  /** When `true`, Hold Open, Security, Anti-Passback, and Relay/Elevator show relay `3..18` controls only when Tracker enables them. */
  relayControlsFollowTracker?: boolean;
  /** When `true`, saving a resident or vendor with a blank `securityLevel` fails validation (BB-9). */
  requireSecurityLevel?: boolean;
  /** Optional page size enabling paginated `grdResidents` and `grdVendors` rendering (BB-7). */
  directoryPageSize?: number;
  /** When `true`, directory grids sort by `DirectoryCode` on every add/update save (CC-5). */
  sortDirectoryByCode?: boolean;
  /** When `true`, newly added owners remain hidden from the grid until TreeView refresh (CC-5). */
  hideNewOwnersUntilReload?: boolean;
  /** When `true`, resident update Save answers `Resident Saved` without persisting changes. */
  dropResidentUpdateSave?: boolean;
  /** Persistent `Relays.aspx` rows keyed by relay index `0..18`. */
  relays: Record<number, { header: string; holdOpen: boolean; description: string; time: string }>;
  /** Persistent `HoldOpen` slots driving read-only `chkRelayHoldOpen_*` indicators on `Relays.aspx`. */
  holdOpenSlots: Array<{
    slot: number;
    beginTime: string;
    endTime: string;
    days: {
      sun: boolean;
      mon: boolean;
      tue: boolean;
      wed: boolean;
      thu: boolean;
      fri: boolean;
      sat: boolean;
    };
    relays: Record<string, boolean>;
  }>;
  /** Persistent `Security` records keyed by `"02:1"`..`"30:4"`. */
  securityLevels: Record<
    string,
    {
      description: string;
      beginTime: string;
      endTime: string;
      days: Record<string, boolean>;
      relay0?: boolean;
      relays?: Record<string, boolean>;
      floors?: Record<string, { label: string; enabled: boolean }>;
    }
  >;
  /** Optional full-screen seeds for AA-14 `plan-cases.json` replay. */
  seedSysInfo?: SystemInfo;
  seedApb?: AntiPassBackConfig;
  seedFacilityCodes?: FacilityCodesConfig;
  seedHolidaysFull?: boolean;
  seedSecurityFull?: boolean;
  seedRelayElevator?: RelayElevatorMatrix;
  seedElevatorRefs?: ElevatorReferenceEntry[];
  /** Optional directory row/device overrides for AA-3 scaling and AA-14 plan replay. */
  residentRows?: Array<Record<string, unknown>>;
  vendorRows?: Array<Record<string, unknown>>;
  residentDevices?: Array<Record<string, unknown>>;
  vendorDevices?: Array<Record<string, unknown>>;
  /** Optional `digitsInDirCode` dropdown value on `SysInfo` (default `'4'`). */
  digitsInDirCode?: string;
  /** Persistent `HolidaySchedule.aspx` toggle mirrored to `Security` TZ4 button label. */
  holidaysForSecurityLevels: boolean;
  /** Persistent `HolidaySchedule.aspx` entries. */
  holidays: Array<{ seq: number; name: string; month: string; day: string }>;
  /** Persistent `FacilityCodes.aspx` state. */
  facilityCodesEnabled: boolean;
  facilityCode1: string;
  /** Persistent `RelayElevator.aspx` checkbox `chk_0_1`. */
  relayElevator01: boolean;
  /** Persistent `ElevatorReference.aspx` entries. */
  elevatorRef1Text: string;
  elevatorRef1Elev1: boolean;
  elevatorRef4Text: string;
  elevatorRef4Elev2: boolean;
  /** Optional synthetic label/time format overrides (defaults match existing tests). */
  sysInfoMemoryLabel?: string;
  apbModeLabel?: string;
  apbCounterEveryLabel?: string;
  holdOpenBeginTime?: string;
  holdOpenEndTime?: string;
  secBeginTime?: string;
  secEndTime?: string;
}

declare global {
  interface Window {
    __fireBeginRequest?: (element?: Element | null, request?: object) => object;
    __fireEndRequest?: (
      errMsg?: string | null,
      delayMs?: number,
      element?: Element | null,
      request?: object,
      aborted?: boolean,
    ) => object;
    __registerGrid?: (
      id: string,
      cols: string[],
      rows: Array<Record<string, unknown>>,
      options?: {
        failCommit?: boolean;
        pageSize?: number;
        initialPage?: number;
        stalledLastPage?: boolean;
      },
    ) => unknown;
    __selectedOwner?: string;
    __lastSearch?: string;
    __lastSearchPhone?: string;
    __postDeleteAlert?: string;
  }
}

export interface MockPortalServer {
  readonly baseUrl: string;
  readonly state: MockPortalState;
  reset(): void;
  close(): Promise<void>;
}

const DEFAULT_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
};

function createInitialState(): MockPortalState {
  return {
    sessionLog: [
      {
        date: '12/30/2026',
        time: '01:00:00',
        session: '900000001',
        event: 'Send Data',
        status: 'Succeeded',
        log: '100% complete',
      },
    ],
    sessionLogHits: 0,
    failSendClear: false,
    failRememberSelections: false,
    failSendCommit: false,
    sendOkClicked: false,
    nextDataCommSessionId: '7000002',
    exportMode: 'csv',
    sysMsgMode: 'Single Line',
    singleLineMessage: 'WELCOME TO TEST GATE',
    singleLineInstructions: 'PRESS CALL TO ENTER',
    eightLineMessages: ['LINE 1', 'LINE 2', 'LINE 3', 'LINE 4'],
    eightLineInstructions: ['INSTR 1', 'INSTR 2', 'INSTR 3', 'INSTR 4'],
    sysMsgModeSwitched: false,
    sysMsgModeSwitches: [],
    sysMsgSaveClicked: false,
    addResidentModalOpened: false,
    searchExitCount: 0,
    relayEvents: [],
    actions: [],
    missingScreens: [],
    trackerEnabled: false,
    tracker1Enabled: false,
    tracker2Enabled: false,
    relays: {
      0: { header: '0', holdOpen: true, description: 'Main Gate', time: '05' },
      1: { header: '1', holdOpen: false, description: 'Relay 1', time: '05' },
      2: { header: '2', holdOpen: false, description: 'Relay 2', time: '05' },
    },
    holdOpenSlots: [
      {
        slot: 1,
        beginTime: '08:00',
        endTime: '17:00',
        days: {
          sun: false,
          mon: true,
          tue: false,
          wed: false,
          thu: false,
          fri: false,
          sat: false,
        },
        relays: { '0': true },
      },
      {
        slot: 2,
        beginTime: '00:00',
        endTime: '00:00',
        days: {
          sun: false,
          mon: false,
          tue: false,
          wed: false,
          thu: false,
          fri: false,
          sat: false,
        },
        relays: { '0': false },
      },
    ],
    securityLevels: {},
    holidaysForSecurityLevels: false,
    holidays: [
      { seq: 1, name: 'New Year', month: '01', day: '01' },
      { seq: 5, name: 'Holiday 5', month: '12', day: '25' },
    ],
    facilityCodesEnabled: true,
    facilityCode1: '001',
    relayElevator01: true,
    elevatorRef1Text: 'Floor 1',
    elevatorRef1Elev1: true,
    elevatorRef4Text: 'Floor 4',
    elevatorRef4Elev2: true,
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function commonRuntimeScript(): string {
  return `
  <script>
    (function() {
      const beginListeners = [];
      const listeners = [];
      let inAsync = false;
      let lastPostBackElement = null;
      document.addEventListener('click', (e) => {
        if (e.target instanceof Element) lastPostBackElement = e.target;
      }, true);
      document.addEventListener('change', (e) => {
        if (e.target instanceof Element) lastPostBackElement = e.target;
      }, true);
      const prm = {
        add_beginRequest(fn) { beginListeners.push(fn); },
        remove_beginRequest(fn) {
          const idx = beginListeners.indexOf(fn);
          if (idx >= 0) beginListeners.splice(idx, 1);
        },
        add_endRequest(fn) { listeners.push(fn); },
        remove_endRequest(fn) {
          const idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        },
        get_isInAsyncPostBack() { return inAsync; },
        __fireBegin(element, request) {
          const el = element !== undefined ? element : lastPostBackElement;
          const req = request !== undefined ? request : {};
          const args = {
            get_postBackElement() { return el; },
            get_request() { return req; },
          };
          for (const fn of beginListeners.slice()) fn(prm, args);
          return req;
        },
        __fire(errMsg, request, aborted = false) {
          inAsync = false;
          const req = request !== undefined ? request : {};
          const args = {
            get_error() { return errMsg ? new Error(errMsg) : null; },
            set_errorHandled() {},
            get_response() {
              return {
                get_webRequest() { return req; },
                get_aborted() { return Boolean(aborted); },
              };
            },
          };
          for (const fn of listeners.slice()) fn(prm, args);
        }
      };
      window.Sys = window.Sys || {};
      window.Sys.WebForms = { PageRequestManager: { getInstance: () => prm } };
      window.Sys.Application = window.Sys.Application || { getComponents: () => [] };
      window.__fireBeginRequest = (element, request) => prm.__fireBegin(element, request);
      window.__fireEndRequest = (errMsg, delayMs = 5, element, request, aborted = false) => {
        const req = prm.__fireBegin(element, request);
        inAsync = true;
        setTimeout(() => prm.__fire(errMsg || null, req, aborted), delayMs);
        return req;
      };
      window.__grids = window.__grids || {};
      window.__pageChangeCount = window.__pageChangeCount || 0;
      window.$find = (id) => window.__grids[id] || null;
      window.__registerGrid = (id, cols, rows, options = {}) => {
        const table = document.getElementById(id);
        const pageSize = options.pageSize || 0;
        const pageCount = pageSize > 0 ? Math.max(1, Math.ceil(rows.length / pageSize)) : 1;
        let currentPage = Math.min(options.initialPage || 0, Math.max(0, pageCount - 1));
        const sliceRows = () => {
          if (pageSize <= 0) return rows;
          const start = currentPage * pageSize;
          return rows.slice(start, start + pageSize);
        };
        const pagingBehavior = pageSize > 0 ? {
          get_pageIndex: () => currentPage,
          get_pageCount: () => pageCount,
          get_pageSize: () => pageSize,
          set_pageIndex: (idx) => {
            window.__pageChangeCount = (window.__pageChangeCount || 0) + 1;
            const stall = Boolean(options.stalledLastPage) && idx === pageCount - 1 && pageCount > 1;
            if (!stall) {
              currentPage = idx;
              if (options.onPageChange) {
                options.onPageChange(sliceRows());
              }
            }
            window.__fireEndRequest(null, 5, table || document.getElementById(id));
          }
        } : null;
        const grid = {
          get_columns: () => ({
            get_length: () => cols.length,
            get_column: (i) => ({ get_key: () => cols[i], get_headerText: () => cols[i], get_hidden: () => false })
          }),
          get_rows: () => {
            const pageRows = sliceRows();
            return {
              get_length: () => pageRows.length,
              get_row: (r) => {
                const row = pageRows[r];
                const tr = table ? table.querySelectorAll('tbody[data-ig*="mkr:rows"] > tr')[r] : null;
                return {
                  get_dataKey: () => (
                    Array.isArray(row.__dataKey)
                      ? row.__dataKey
                      : [row.ID ?? row.EntrySystemID ?? row.DeviceID ?? row.Device ?? '']
                  ),
                  get_element: () => tr || document.createElement('tr'),
                  get_cellByColumnKey: (k) => (
                    cols.includes(k)
                      ? {
                          get_value: () => (row[k] === undefined ? null : row[k]),
                          set_value: (v) => { row[k] = v; }
                        }
                      : null
                  )
                };
              }
            };
          },
          get_behaviors: () => ({
            get_paging: () => pagingBehavior,
            get_editingCore: options.failCommit
              ? () => ({
                  commit: () => {
                    window.__fireEndRequest(
                      'EditingCore commit failed',
                      5,
                      table || document.getElementById(id),
                    );
                  },
                })
              : () => ({
                  commit: () => {
                    window.__fireEndRequest(null, 5, table || document.getElementById(id));
                  },
                })
          })
        };
        window.__grids[id] = grid;
        return grid;
      };
      window.Page_IsValid = true;
      window.Page_Validators = [];
    })();
  </script>`;
}

function renderLoginPage(errorMessage = ''): string {
  return `<!DOCTYPE html>
<html>
<head><title>DK Cloud Login</title></head>
<body>
  <form method="POST" action="/">
    <input id="body_txtUserID" name="user" type="text" />
    <input id="body_txtPassword" name="pass" type="password" />
    <button id="body_btnLogin" type="submit">Login</button>
    <span id="body_lblMsg">${escapeHtml(errorMessage)}</span>
  </form>
</body>
</html>`;
}

function renderDeviceDeleteControls(
  tab: 'resident' | 'vendor',
  buttonId: string,
  panelId: string,
  confirmId: string,
  cancelId: string,
  label: string,
  confirmText: string,
  state: MockPortalState,
  vendorYesId?: string,
): string {
  const hasDialog = state.deviceDeleteDialog === true;
  const hasPanel = state.deviceDeletePanel !== false;
  const body = hasPanel
    ? `document.getElementById('${panelId}').style.display='block'; window.__fireEndRequest(null);`
    : `window.__delDevice('${tab}'); window.__fireEndRequest(null);`;
  const onclickAttr =
    state.deviceDeleteDialog !== undefined
      ? ` onclick="${hasDialog ? `if (confirm('${confirmText}')) { ${body} }` : body}"`
      : '';
  const panelInner =
    tab === 'vendor' && vendorYesId !== undefined
      ? `After deleting this entry, do you want to return<br />the device back to the enabled list?<br />Yes - this device number will stay enabled.<br />No - this device number will also be removed from the<br />enabled list.<br />Cancel - do nothing, don't delete this entry.` +
        `<input id="${vendorYesId}" type="submit" value="Yes" onclick="window.__vendorDeleteKeptEnabled = true; window.__delDevice('${tab}'); document.getElementById('${panelId}').style.display='none'; window.__fireEndRequest(null);" />` +
        `<input id="${confirmId}" type="submit" value="No" onclick="window.__delDevice('${tab}'); document.getElementById('${panelId}').style.display='none'; window.__fireEndRequest(null);" />` +
        `<input id="${cancelId}" type="submit" value="Cancel" onclick="document.getElementById('${panelId}').style.display='none'; window.__fireEndRequest(null);" />`
      : `<p>Are you sure you want to delete this device?</p>` +
        `<input id="${confirmId}" type="submit" value="Yes" onclick="window.__delDevice('${tab}'); document.getElementById('${panelId}').style.display='none'; window.__fireEndRequest(null);" />` +
        `<input id="${cancelId}" type="submit" value="Cancel" onclick="document.getElementById('${panelId}').style.display='none'; window.__fireEndRequest(null);" />`;
  return [
    `<input id="${buttonId}" type="submit" value="${escapeHtml(label)}" data-dev-del-tab="${tab}" data-dev-del-panel="${panelId}" data-dev-del-yes="${confirmId}" data-dev-del-has-panel="${String(hasPanel)}"${onclickAttr} />`,
    `<div id="${panelId}" style="display:none">${panelInner}</div>`,
  ].join('\n      ');
}

function isRelayControlVisible(state: MockPortalState, relayIndex: number): boolean {
  if (!state.relayControlsFollowTracker || relayIndex <= 2) {
    return true;
  }
  if (!state.trackerEnabled) {
    return false;
  }
  if (relayIndex >= 3 && relayIndex <= 10) {
    return state.tracker2Enabled;
  }
  if (relayIndex >= 11 && relayIndex <= 18) {
    return state.tracker1Enabled;
  }
  return false;
}

interface SessionDirectorySnapshot {
  residentRows?: Array<Record<string, unknown>>;
  vendorRows?: Array<Record<string, unknown>>;
  residentDevices?: Array<Record<string, unknown>>;
  vendorDevices?: Array<Record<string, unknown>>;
}

function renderMainPage(state: MockPortalState, synced?: SessionDirectorySnapshot): string {
  const specialKey = `rk'1"2\\3]`;
  const residentDeviceDelete = renderDeviceDeleteControls(
    'resident',
    'tc_tpResidents_btn_Resident_DeviceDelete',
    'tc_tpResidents_pnlResidentDeviceDeleteNonEnabled',
    'tc_tpResidents_btnNonEnabledDeviceDelete_Yes',
    'tc_tpResidents_btnNonEnabledDeviceDelete_Cancel',
    'Del Dev',
    'Delete device?',
    state,
  );
  const vendorDeviceDelete = renderDeviceDeleteControls(
    'vendor',
    'tc_tpVendors_btn_Vendor_DeviceDelete',
    'tc_tpVendors_pnlVendorDeviceDelete',
    'tc_tpVendors_btnVendorDeviceDeleteNo',
    'tc_tpVendors_btnVendorDeviceDeleteCancel',
    'Del VDev',
    'Delete vendor device?',
    state,
    'tc_tpVendors_btnVendorDeviceDeleteYes',
  );
  return `<!DOCTYPE html>
<html>
<head><title>EntrySystemManager</title>${commonRuntimeScript()}</head>
<body>
  <script>
    window.__postDeleteAlert = ${JSON.stringify(state.postDeleteAlert ?? '')};
  </script>
  <input id="hdnUser_UserID" type="hidden" value="testuser" />
  <input id="hdnUser_GUID" type="hidden" value="test-guid-0001" />
  <input id="hdnTimezone" type="hidden" value="CST" />
  <input id="hdnTimezoneID" type="hidden" value="1" />
  <input id="hdnLocalUser" type="hidden" value="False" />
  <input id="hdnUpdateWarning" type="hidden" value="n" />
  <input id="tvw_SelectedNode" type="hidden" value="" />
  <input id="hdnEntrySystemID" type="hidden" value="" />
  <input id="__VIEWSTATE" type="hidden" value="mock-viewstate-payload" />
  <input id="__EVENTVALIDATION" type="hidden" value="mock-eventvalidation-payload" />
  <button id="imgBtnLogout" type="button" onclick="window.__fireEndRequest(null); setTimeout(() => { location.href = '/'; }, 15);">Logout</button>

  <nav id="tvw">
    <a id="tvw_0" href="javascript:__doPostBack('tvw','sEntrySys')">Entry Systems</a>
    <a id="tvw_1" href="javascript:__doPostBack('tvw','sSchedTrans')">Scheduled Transfers</a>
    <a id="tvw_2" href="javascript:__doPostBack('tvw','Resident_10001_1')">Residents</a>
    <a id="tvw_3" href="javascript:__doPostBack('tvw','SysInfo_10001_1')">SysInfo</a>
    <a id="tvw_4" href="javascript:__doPostBack('tvw','HoldOpen_10001_1')">HoldOpen</a>
    <a id="tvw_5" href="javascript:__doPostBack('tvw','Security_10001_1')">Security</a>
    <a id="tvw_6" href="javascript:__doPostBack('tvw','AntiPass_10001_1')">AntiPass</a>
    <a id="tvw_7" href="javascript:__doPostBack('tvw','Transactions_10001_1')">Transactions</a>
  </nav>

  <div id="view-entry-systems">
    <table id="grdEntrySystemList"><tbody data-ig="x:grdEntrySystemList|mkr:rows">
      <tr data-rowkey="10001"><td>10001</td><td>Synthetic Gate</td></tr>
    </tbody></table>
  </div>

  <div id="view-sched" style="display:none">
    <table id="grdDataTransferSched"><tbody data-ig="x:grdDataTransferSched|mkr:rows">
      <tr data-rowkey="10001"><td>10001</td><td>Synthetic Gate</td></tr>
    </tbody></table>
    ${(['A', 'B', 'C', 'D'] as const)
      .map(
        (s) => `
    <input id="chkDataTransferSched_${s}_Sun" type="checkbox" />
    <input id="chkDataTransferSched_${s}_Mon" type="checkbox" />
    <input id="chkDataTransferSched_${s}_Tue" type="checkbox" />
    <input id="chkDataTransferSched_${s}_Wed" type="checkbox" />
    <input id="chkDataTransferSched_${s}_Thu" type="checkbox" />
    <input id="chkDataTransferSched_${s}_Fri" type="checkbox" />
    <input id="chkDataTransferSched_${s}_Sat" type="checkbox" />
    <input id="chkDataTransferSched_${s}_SndDta" type="checkbox" ${s === 'A' ? 'checked' : ''} />
    <input id="chkDataTransferSched_${s}_RcvTran" type="checkbox" />
    <input id="chkDataTransferSched_${s}_Repeat" type="checkbox" />
    <input id="txtDataTransferSched_${s}_Time" value="06:00" />`,
      )
      .join('')}
  </div>

  <div id="view-residents" style="display:none">
    <button id="__tab_tc_tpResidents" type="button" onclick="window.__showTab('resident')">Residents</button>
    <button id="__tab_tc_tpVendors" type="button" onclick="window.__showTab('vendor')">Vendors</button>
    <button id="btn_Resident_Add" type="button" onclick="window.__startAddOwner(window.__activeTab || 'resident'); fetch('/__action?name=openAddResident'); window.__fireEndRequest(null);">Add</button>
    <button id="btn_Resident_Search" type="button" onclick="document.getElementById('search-panel').style.display='block'; window.__fireEndRequest(null);">Search</button>
    <button id="btn_Resident_Settings" type="button" onclick="window.__fireEndRequest(null);">Settings</button>
    <button id="btn_Resident_DevAdd" type="button" onclick="['tc_tpResidents_hdnResidentDeviceID','tc_tpVendors_hdnVendorDeviceID'].forEach((id) => { const el = document.getElementById(id); if (el) el.value = '0'; }); ['tc_tpResidents_txtResident_DeviceAdd','tc_tpResidents_txtResident_DeviceNote','tc_tpVendors_txtVendor_DeviceAdd','tc_tpVendors_txtVendor_DeviceNote'].forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; }); window.__fireEndRequest(null);">Add Device</button>
    <input id="txtResidentHeader" value="Resident" />
    <input id="txtVendorHeader" value="Vendor" />
    <button id="btnResidentSettingsSave" type="button" onclick="window.__fireEndRequest(null);">Save Settings</button>
    <button id="btnResidentSettingsClose" type="button" onclick="window.__fireEndRequest(null);">Close</button>

    <div id="tab-resident">
      <span id="tc_tpResidents_lblResidentsMsg"></span>
      <input id="tc_tpResidents_hdnResidentID" type="hidden" value="0" />
      <input id="tc_tpResidents_hdnResidentDeviceID" type="hidden" value="0" />
      <input id="tc_tpResidents_hdnResidentDeviceType" type="hidden" value="" />
      <input id="tc_tpResidents_hdnResidentDeviceSL" type="hidden" value="" />
      <input id="tc_tpResidents_hdnResidentDeviceNo" type="hidden" value="" />
      <table id="tc_tpResidents_grdResidents"><tbody data-ig="x:res|mkr:rows"></tbody></table>
      <input id="tc_tpResidents_txtResident_Name" />
      <input id="tc_tpResidents_chkResident_Hide" type="checkbox" />
      <input id="tc_tpResidents_txtResident_AreaCode" />
      <input id="tc_tpResidents_txtResident_PhoneNumber" />
      <input id="tc_tpResidents_txtResident_DirectoryCode" maxlength="4" />
      <input id="tc_tpResidents_txtResident_EntryCode" />
      <input id="tc_tpResidents_txtResident_SecurityLevel" />
      <input id="tc_tpResidents_txtResident_Floor" maxlength="50" />
      <input id="tc_tpResidents_txtResident_ElevatorRef" />
      <input id="tc_tpResidents_txtResident_Notes" />
      <input id="tc_tpResidents_txtResident_DeviceAdd" maxlength="5" />
      <input id="tc_tpResidents_txtResident_DeviceNote" maxlength="80" />
      <button id="tc_tpResidents_btn_Resident_DeviceAdd" type="button" onclick="window.__addDevice('resident'); window.__fireEndRequest(null);">Add Dev</button>
      ${residentDeviceDelete}
      <button id="tc_tpResidents_btn_Resident_Save" type="button" onclick="if (window.__saveOwner('resident') !== false) { fetch('/__action?name=saveResident'); window.__fireEndRequest(null); } else { window.__fireEndRequest('Security Level is required.'); }">Save</button>
      <button id="tc_tpResidents_btn_Resident_Cancel" type="button" onclick="window.__cancelOwner('resident'); window.__fireEndRequest(null);">Cancel</button>
      <button id="tc_tpResidents_btn_Resident_Delete" type="button" style="display:none" onclick="if (confirm('Delete resident?')) { window.__delOwner('resident'); fetch('/__action?name=deleteResident'); if (window.__postDeleteAlert) { alert(window.__postDeleteAlert); } window.__fireEndRequest(null); }">Delete</button>
      <table id="tc_tpResidents_grdResidentDeviceList"><tbody data-ig="x:rdev|mkr:rows"></tbody></table>
    </div>

    <div id="tab-vendor" style="display:none">
      <span id="tc_tpVendors_lblVendorsMsg"></span>
      <input id="tc_tpVendors_hdnVendorID" type="hidden" value="0" />
      <input id="tc_tpVendors_hdnVendorDeviceID" type="hidden" value="0" />
      <input id="tc_tpVendors_hdnVendorDeviceType" type="hidden" value="" />
      <input id="tc_tpVendors_hdnVendorDeviceSL" type="hidden" value="" />
      <input id="tc_tpVendors_hdnVendorDeviceNo" type="hidden" value="" />
      <table id="tc_tpVendors_grdVendors"><tbody data-ig="x:ven|mkr:rows"></tbody></table>
      <input id="tc_tpVendors_txtVendor_Name" maxlength="15" />
      <input id="tc_tpVendors_txtVendor_DirectoryCode" maxlength="4" />
      <input id="tc_tpVendors_txtVendor_EntryCode" maxlength="4" />
      <input id="tc_tpVendors_txtVendor_SecurityLevel" maxlength="2" />
      <input id="tc_tpVendors_txtVendor_Floor" maxlength="50" />
      <input id="tc_tpVendors_txtVendor_ElevatorRef" maxlength="2" />
      <input id="tc_tpVendors_txtVendor_Notes" maxlength="80" />
      <input id="tc_tpVendors_txtVendor_DeviceAdd" maxlength="5" />
      <input id="tc_tpVendors_txtVendor_DeviceNote" maxlength="80" />
      <button id="tc_tpVendors_btn_Vendor_DeviceAdd" type="button" onclick="window.__addDevice('vendor'); window.__fireEndRequest(null);">Add VDev</button>
      ${vendorDeviceDelete}
      <button id="tc_tpVendors_btn_Vendor_Save" type="button" onclick="if (window.__saveOwner('vendor') !== false) { fetch('/__action?name=saveVendor'); window.__fireEndRequest(null); } else { window.__fireEndRequest('Security Level is required.'); }">Save V</button>
      <button id="tc_tpVendors_btn_Vendor_Cancel" type="button" onclick="window.__cancelOwner('vendor'); window.__fireEndRequest(null);">Cancel V</button>
      <button id="tc_tpVendors_btn_Vendor_Delete" type="button" style="display:none" onclick="if (confirm('Delete vendor?')) { window.__delOwner('vendor'); fetch('/__action?name=deleteVendor'); if (window.__postDeleteAlert) { alert(window.__postDeleteAlert); } window.__fireEndRequest(null); }">Delete V</button>
      <table id="tc_tpVendors_grdVendorDeviceList"><tbody data-ig="x:vdev|mkr:rows"></tbody></table>
    </div>

    <div id="search-panel" style="display:none">
      <input id="txtResidentNameSearch" value="STALE_NAME" />
      <input id="txtAreaCodeSearch" value="999" />
      <input id="txtPhoneNumberSearch" value="9999999" />
      <input id="txtDirectoryCodeSearch" value="9999" />
      <input id="txtEntryCodeSearch" value="9999" />
      <input id="txtSecurityLevelSearch" value="09" />
      <input id="txtTypeSearch" value="X" />
      <input id="txtDeviceNumberSearch" value="99999" />
      <input id="txtFloorSearch" value="9" />
      <input id="txtElevatorRefSearch" value="9" />
      <input id="txtNoteSearch" value="STALE_NOTE" />
      <button id="btnResidentSearch" type="button" onclick="window.__lastSearch = document.getElementById('txtResidentNameSearch').value; window.__lastSearchPhone = document.getElementById('txtPhoneNumberSearch').value; window.__fireEndRequest(null);">Go</button>
      <button id="btnResidentSearchClose" type="button" onclick="document.getElementById('search-panel').style.display='none'; fetch('/__action?name=searchExit'); window.__fireEndRequest(null);">Close</button>
    </div>
  </div>

  ${(() => {
    const si = state.seedSysInfo;
    const renderSelect = (id: string, opts: readonly string[], selected: string) => {
      const list = opts.includes(selected) ? opts : [...opts, selected];
      return `<select id="${id}">${list.map((o) => `<option value="${escapeHtml(o)}"${o === selected ? ' selected' : ''}>${escapeHtml(o)}</option>`).join('')}</select>`;
    };
    const toneHtml = ([0, 1, 2] as const)
      .map((i) => {
        const r = si?.relays.find((row) => row.relayIndex === i);
        const mom = r ? (r.momentary === '' ? ' ' : r.momentary) : i === 0 ? '9' : ' ';
        const hold = r ? (r.hold === '' ? ' ' : r.hold) : i === 0 ? '8' : ' ';
        const rel = r ? (r.release === '' ? ' ' : r.release) : i === 0 ? '7' : ' ';
        const h1 = r ? (r.hold1Hr === '' ? ' ' : r.hold1Hr) : i === 0 ? '6' : ' ';
        return `<input id="txtSysInfoMomentary_${i}" value="${escapeHtml(mom)}" /><input id="txtSysInfoHold_${i}" value="${escapeHtml(hold)}" /><input id="txtSysInfoRelease_${i}" value="${escapeHtml(rel)}" /><input id="txtSysInfoHold1Hr_${i}" value="${escapeHtml(h1)}" /><input id="chkSysInfoPostal${i}" type="checkbox"${r?.postal ? ' checked' : ''} /><input id="chkSysInfoRotary${i}" type="checkbox"${r?.rotary ? ' checked' : ''} /><input id="txtSysInfoEntryCodeFrom${i}" value="${escapeHtml(r?.entryCodeFrom ?? '')}" /><input id="txtSysInfoEntryCodeTo${i}" value="${escapeHtml(r?.entryCodeTo ?? '')}" />`;
      })
      .join('');
    return `<div id="view-sysinfo" style="display:none">
    ${renderSelect('ddlSysInfoMemory', [si?.memory ?? state.sysInfoMemoryLabel ?? '100'], si?.memory ?? state.sysInfoMemoryLabel ?? '100')}
    <input id="txtSysInfoTalkTime" value="${escapeHtml(si?.talkTime ?? '1:00')}" />
    ${renderSelect('ddlSysInfoDigitsInDirCode', [si?.digitsInDirCode ?? state.digitsInDirCode ?? '4'], si?.digitsInDirCode ?? state.digitsInDirCode ?? '4')}
    <input id="chkSysInfoAntiPassBack" type="checkbox"${si?.antiPassBackEnabled ? ' checked' : ''} />
    ${renderSelect('ddlSysInfoServiceType', [si?.serviceType ?? 'IP'], si?.serviceType ?? 'IP')}
    ${renderSelect('ddlSysInfoModelNumber', [si?.modelNumber ?? '1835'], si?.modelNumber ?? '1835')}
    ${renderSelect('ddlSysInfoAreaCodes', si?.areaCodesOptions ?? ['10 Area Codes'], si?.areaCodes ?? '10 Area Codes')}
    <input id="txtSysInfoDialFirst" value="${escapeHtml(si?.dialFirst ?? '')}" onchange="if (this.value === '') { this.value = '_'; }" onblur="if (this.value === '_') { this.value = ''; }" />
    <input id="chkSysInfoTransactions" type="checkbox"${(si?.transactionsEnabled ?? true) ? ' checked' : ''} />
    <input id="chkSysInfoInterfaceWith" type="checkbox"${si?.interfaceWith ? ' checked' : ''} />
    <input id="chkSysInfoTracker" type="checkbox"${(si?.trackerEnabled ?? state.trackerEnabled) ? ' checked' : ''} />
    <input id="chkSysInfoMultipleSystems" type="checkbox"${si?.multipleSystems ? ' checked' : ''} />
    ${renderSelect('ddlSysInfoBaudRate', [si?.baudRate ?? '9600'], si?.baudRate ?? '9600')}
    ${renderSelect('ddlSysInfoTimeZone', [si?.timeZone ?? 'CST'], si?.timeZone ?? 'CST')}
    ${toneHtml}
    <span id="lblSysInfoMsg"></span>
    <button id="btn_SysInfo_Save" type="button" onclick="window.__saveSysInfo()">Save</button>
  </div>`;
  })()}

  <div id="view-holdopen" style="display:none">
    ${state.holdOpenSlots
      .map((slot) => {
        const s = slot.slot;
        const begin =
          s === 1 && state.holdOpenBeginTime !== undefined
            ? state.holdOpenBeginTime
            : slot.beginTime;
        const end =
          s === 1 && state.holdOpenEndTime !== undefined ? state.holdOpenEndTime : slot.endTime;
        const dayInputs = (
          [
            ['Sun', slot.days.sun],
            ['Mon', slot.days.mon],
            ['Tue', slot.days.tue],
            ['Wed', slot.days.wed],
            ['Thu', slot.days.thu],
            ['Fri', slot.days.fri],
            ['Sat', slot.days.sat],
          ] as const
        )
          .map(
            ([label, checked]) =>
              `<input id="chkHoldOpen_${label}_${s}" type="checkbox"${checked ? ' checked' : ''} />`,
          )
          .join('');
        const relayInputs = Object.keys(slot.relays)
          .filter((r) => isRelayControlVisible(state, Number(r)))
          .sort((a, b) => Number(a) - Number(b))
          .map(
            (r) =>
              `<input id="chkHoldOpen_Relay_${r}_${s}" type="checkbox"${slot.relays[r] ? ' checked' : ''} />`,
          )
          .join('');
        return `<input id="txtHoldOpenBeginTime_${s}" value="${escapeHtml(begin)}" /><input id="txtHoldOpenEndTime_${s}" value="${escapeHtml(end)}" />${dayInputs}<span id="holdOpenRelays_${s}">${relayInputs}</span>`;
      })
      .join('')}
    <span id="lblHoldOpenMsg"></span>
    <button id="btn_HoldOpen_Save" type="button" onclick="window.__saveHoldOpen()">Save</button>
  </div>

  <div id="view-security" style="display:none">
    <select id="ddlSecurityLevel" onchange="window.__selectSecLevel(this.value)">
      ${Array.from({ length: 29 }, (_, idx) => String(idx + 2).padStart(2, '0'))
        .map((lvl) => `<option value="${lvl}"${lvl === '02' ? ' selected' : ''}>${lvl}</option>`)
        .join('')}
    </select>
    <button id="btn_SecurityLevel_TZ_1" type="button" value="TZ1" onclick="window.__selectSecTz(1)">TZ1</button>
    <button id="btn_SecurityLevel_TZ_2" type="button" value="TZ2" onclick="window.__selectSecTz(2)">TZ2</button>
    <button id="btn_SecurityLevel_TZ_3" type="button" value="TZ3" onclick="window.__selectSecTz(3)">TZ3</button>
    <button id="btn_SecurityLevel_TZ_4" type="button" value="TZ4" onclick="window.__selectSecTz(4)">TZ4</button>
    <input id="txtSecurityLevelDescription" value="Standard" />
    <input id="txtSecurityLevelBeginTime" value="${escapeHtml(state.secBeginTime ?? '00:00')}" />
    <input id="txtSecurityLevelEndTime" value="${escapeHtml(state.secEndTime ?? '23:59')}" />
    <input id="chkSecurityLevelTime_Sun" type="checkbox" checked />
    <input id="chkSecurityLevelTime_Mon" type="checkbox" checked />
    <input id="chkSecurityLevelTime_Tue" type="checkbox" checked />
    <input id="chkSecurityLevelTime_Wed" type="checkbox" checked />
    <input id="chkSecurityLevelTime_Thu" type="checkbox" checked />
    <input id="chkSecurityLevelTime_Fri" type="checkbox" checked />
    <input id="chkSecurityLevelTime_Sat" type="checkbox" checked />
    <span id="secRelays">${Array.from({ length: state.seedSecurityFull ? 19 : 1 }, (_, r) => r)
      .filter((r) => isRelayControlVisible(state, r))
      .map(
        (r) =>
          `<input id="chkSecurityLevelRelay_${r}" type="checkbox"${r === 0 ? ' checked' : ''} />`,
      )
      .join('')}</span>
    ${
      state.seedSecurityFull
        ? Array.from({ length: 64 }, (_, idx) => {
            const pad = String(idx + 1).padStart(2, '0');
            return `<input id="txtSecurityLevelFloor_${pad}" value="" /><input id="chkSecurityLevelFloor_${pad}" type="checkbox" />`;
          }).join('')
        : ''
    }
    <span id="lblSecurityLevelMsg"></span>
    <button id="btn_SecurityLevel_Save" type="button" onclick="window.__saveSecTz()">Save</button>
  </div>

  ${(() => {
    const apb = state.seedApb;
    const renderOpts = (opts: readonly string[], sel: string) =>
      opts
        .map(
          (o) =>
            `<option value="${escapeHtml(o)}"${o === sel ? ' selected' : ''}>${escapeHtml(o)}</option>`,
        )
        .join('');
    const modeOpts = apb?.modeOptions ?? [state.apbModeLabel ?? 'Off'];
    const everyOpts = apb?.recordFacilityCounterEveryOptions ?? [
      state.apbCounterEveryLabel ?? 'Never',
    ];
    const rl = apb?.resyncList ?? ['', '', '', '', ''];
    const d = apb?.scheduledResyncDays ?? {
      sun: false,
      mon: false,
      tue: false,
      wed: false,
      thu: false,
      fri: false,
      sat: false,
    };
    const renderRelayChecks = (prefix: string, map: Record<number, boolean> | undefined) =>
      map === undefined
        ? ''
        : Object.keys(map)
            .filter((r) => isRelayControlVisible(state, Number(r)))
            .sort((a, b) => Number(a) - Number(b))
            .map(
              (r) =>
                `<input id="${prefix}${r}" type="checkbox"${map[Number(r)] ? ' checked' : ''} />`,
            )
            .join('');
    return `<div id="view-antipass" style="display:none">
    <select id="ddlTrueAntiPassBack">${renderOpts(modeOpts, apb?.mode ?? state.apbModeLabel ?? 'Off')}</select>
    <select id="ddlRecordFacilityCounterEvery">${renderOpts(everyOpts, apb?.recordFacilityCounterEvery ?? state.apbCounterEveryLabel ?? 'Never')}</select>
    <span id="apbRelaysIn">${renderRelayChecks('chkAntiPassRelayIN_', apb?.relaysIn)}</span>
    <span id="apbRelaysOut">${renderRelayChecks('chkAntiPassRelayOUT_', apb?.relaysOut)}</span>
    <input id="chkResyncAllDevices" type="checkbox"${apb?.resyncAllDevices ? ' checked' : ''} />
    <input id="chkEnableResyncList" type="checkbox"${apb?.enableResyncList ? ' checked' : ''} />
    <input id="txtResyncList_1" value="${escapeHtml(rl[0])}" /><input id="txtResyncList_2" value="${escapeHtml(rl[1])}" /><input id="txtResyncList_3" value="${escapeHtml(rl[2])}" /><input id="txtResyncList_4" value="${escapeHtml(rl[3])}" /><input id="txtResyncList_5" value="${escapeHtml(rl[4])}" />
    <input id="chkResetFacilityCounter" type="checkbox"${apb?.resetFacilityCounter ? ' checked' : ''} />
    <input id="txtFacilityCounter" value="${escapeHtml(apb?.facilityCounter ?? '')}" />
    <input id="chkEnableScheduledResyncAll" type="checkbox"${apb?.enableScheduledResyncAll ? ' checked' : ''} />
    <input id="chkEnableScheduledResync_Sun" type="checkbox"${d.sun ? ' checked' : ''} /><input id="chkEnableScheduledResync_Mon" type="checkbox"${d.mon ? ' checked' : ''} /><input id="chkEnableScheduledResync_Tue" type="checkbox"${d.tue ? ' checked' : ''} /><input id="chkEnableScheduledResync_Wed" type="checkbox"${d.wed ? ' checked' : ''} /><input id="chkEnableScheduledResync_Thu" type="checkbox"${d.thu ? ' checked' : ''} /><input id="chkEnableScheduledResync_Fri" type="checkbox"${d.fri ? ' checked' : ''} /><input id="chkEnableScheduledResync_Sat" type="checkbox"${d.sat ? ' checked' : ''} />
    <input id="txtEnableScheduledResyncTime" value="${escapeHtml(apb?.scheduledResyncTime ?? '')}" />
    <button id="btn_AntiPassBack_Save" type="button" onclick="window.__saveApb()">Save</button>
  </div>`;
  })()}

  <div id="view-transactions" style="display:none">
    <button id="btn_Transactions_Regular" type="button" onclick="window.__fireEndRequest(null);">Regular</button>
    <table id="grdTransactions"><tbody data-ig="x:tx|mkr:rows"></tbody></table>
  </div>

  <span id="lblMsg"></span>

  <script>
    const SPECIAL_KEY = "${specialKey.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}";
    window.__residentRows = ${JSON.stringify(synced?.residentRows ?? state.residentRows ?? null)} || [
      { ID: 'r1', Name: 'Alice', Hide: false, AreaCode: '555', Phone: '0101', DirectoryCode: '101', EntryCode: '1234', SecurityLevel: '02', DeviceType: 'C', Device: '', MultiDevice: ' ', Floor: '', ElevatorRefno: '', Notes: '', ExtraDevices: '' },
      { ID: SPECIAL_KEY, Name: 'Special', Hide: false, AreaCode: '555', Phone: '0102', DirectoryCode: '102', EntryCode: '5678', SecurityLevel: '02', DeviceType: 'C', Device: '', MultiDevice: ' ', Floor: '', ElevatorRefno: '', Notes: '', ExtraDevices: '' }
    ];
    window.__vendorRows = ${JSON.stringify(synced?.vendorRows ?? state.vendorRows ?? null)} || [
      { ID: 'v1', Name: 'Acme', DirectoryCode: '900', EntryCode: '4321', SecurityLevel: '02', DeviceType: 'C', Device: '', MultiDevice: ' ', Floor: '', ElevatorRefno: '', Notes: '', ExtraDevices: '' }
    ];
    window.__residentDevices = ${JSON.stringify(synced?.residentDevices ?? state.residentDevices ?? null)} || [
      { ResidentID: 'r1', DeviceID: 'rd1', DeviceType: 'C', Device: '12345', Notes: 'Gate card' },
      { ResidentID: 'r1', DeviceID: 'rd2', DeviceType: 'C', Device: '23456', Notes: 'Spare card 1' },
      { ResidentID: 'r1', DeviceID: 'rd3', DeviceType: 'C', Device: '34567', Notes: 'Spare card 2' },
      { ResidentID: SPECIAL_KEY, DeviceID: 'rd4', DeviceType: 'C', Device: '99999', Notes: 'Special card' }
    ];
    window.__vendorDevices = ${JSON.stringify(synced?.vendorDevices ?? state.vendorDevices ?? null)} || [{ VendorID: 'v1', DeviceID: 'vd1', DeviceType: 'C', Device: '54321', Notes: 'Vendor card' }];

    window.__registerGrid('grdEntrySystemList', ['ID','EntrySystemName','ContactName','ContactPhone','SystemPhone','MasterCode','Permission','Status','OwnerName'], [
      { ID: '10001', EntrySystemName: 'Synthetic Gate', ContactName: 'Ops', ContactPhone: '5550100', SystemPhone: '555-0100', MasterCode: '1234', Permission: 'Full Access', Status: 'Active', OwnerName: 'Owner' }
    ]);
    window.__registerGrid('grdDataTransferSched', ['EntrySystemID','Enabled','Name','Sched_A','Sched_B','Sched_C','Sched_D','LastActivity','ModifiedSince','LastReceived'], [
      { EntrySystemID: '10001', Enabled: true, Name: 'Synthetic Gate', Sched_A: true, Sched_B: false, Sched_C: false, Sched_D: false, LastActivity: null, ModifiedSince: '', LastReceived: null }
    ]);
    const RESIDENT_COLS = ['ID','Name','Hide','AreaCode','Phone','DirectoryCode','EntryCode','SecurityLevel','DeviceType','Device','MultiDevice','Floor','ElevatorRefno','Notes','ExtraDevices'];
    const VENDOR_COLS = ['ID','Name','DirectoryCode','EntryCode','SecurityLevel','DeviceType','Device','MultiDevice','Floor','ElevatorRefno','Notes','ExtraDevices'];
    window.__selectedOwnerId = { resident: '', vendor: '' };
    window.__selectedDeviceId = { resident: '', vendor: '' };
    window.__addingOwner = { resident: false, vendor: false };
    window.__ownerSeq = Math.max(
      10,
      ...window.__residentRows.concat(window.__vendorRows).map((r) => {
        const m = /(\\d+)$/.exec(String(r.ID || ''));
        return m ? Number(m[1]) : 0;
      }),
    );
    window.__deviceSeq = Math.max(
      10,
      ...window.__residentDevices.concat(window.__vendorDevices).map((d) => {
        const m = /(\\d+)$/.exec(String(d.DeviceID || ''));
        return m ? Number(m[1]) : 0;
      }),
    );

    function syncDirectoryToServer(overrides) {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/__directory', false);
      xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.send(
        JSON.stringify({
          residentRows: overrides && overrides.residentRows ? overrides.residentRows : window.__residentRows,
          vendorRows: overrides && overrides.vendorRows ? overrides.vendorRows : window.__vendorRows,
          residentDevices: window.__residentDevices,
          vendorDevices: window.__vendorDevices,
        }),
      );
    }

    function tabMeta(tab) {
      return tab === 'resident'
        ? {
            ownerList: window.__residentRows,
            ownerCols: RESIDENT_COLS,
            ownerGridId: 'tc_tpResidents_grdResidents',
            ownerKey: 'ResidentID',
            deviceList: window.__residentDevices,
            deviceCols: ['ResidentID','DeviceID','DeviceType','Device','Notes'],
            deviceGridId: 'tc_tpResidents_grdResidentDeviceList',
            devId: 'tc_tpResidents_txtResident_DeviceAdd',
            noteId: 'tc_tpResidents_txtResident_DeviceNote',
            prefix: 'tc_tpResidents_txtResident_',
            hideId: 'tc_tpResidents_chkResident_Hide',
          }
        : {
            ownerList: window.__vendorRows,
            ownerCols: VENDOR_COLS,
            ownerGridId: 'tc_tpVendors_grdVendors',
            ownerKey: 'VendorID',
            deviceList: window.__vendorDevices,
            deviceCols: ['VendorID','DeviceID','DeviceType','Device','Notes'],
            deviceGridId: 'tc_tpVendors_grdVendorDeviceList',
            devId: 'tc_tpVendors_txtVendor_DeviceAdd',
            noteId: 'tc_tpVendors_txtVendor_DeviceNote',
            prefix: 'tc_tpVendors_txtVendor_',
            hideId: null,
          };
    }

    function fillOwnerForm(tab, owner) {
      const m = tabMeta(tab);
      const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
      setVal(m.prefix + 'Name', owner ? owner.Name : '');
      if (m.hideId) {
        const hideEl = document.getElementById(m.hideId);
        if (hideEl) hideEl.checked = Boolean(owner && owner.Hide);
        setVal(m.prefix + 'AreaCode', owner ? owner.AreaCode : '');
        setVal(m.prefix + 'PhoneNumber', owner ? owner.Phone : '');
      }
      setVal(m.prefix + 'DirectoryCode', owner ? owner.DirectoryCode : '');
      setVal(m.prefix + 'EntryCode', owner ? owner.EntryCode : '');
      setVal(m.prefix + 'SecurityLevel', owner ? owner.SecurityLevel : '');
      setVal(m.prefix + 'Floor', owner ? owner.Floor : '');
      setVal(m.prefix + 'ElevatorRef', owner ? owner.ElevatorRefno : '');
      setVal(m.prefix + 'Notes', owner ? owner.Notes : '');
      setVal(m.devId, '');
      setVal(m.noteId, '');
    }

    function readOwnerForm(tab, existing) {
      const m = tabMeta(tab);
      const getVal = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };
      const base = existing ? Object.assign({}, existing) : {
        ID: (tab === 'resident' ? 'r' : 'v') + (++window.__ownerSeq),
        DeviceType: 'C',
        Device: '',
        MultiDevice: ' ',
        ExtraDevices: '',
      };
      base.Name = getVal(m.prefix + 'Name');
      if (m.hideId) {
        const hideEl = document.getElementById(m.hideId);
        base.Hide = Boolean(hideEl && hideEl.checked);
        base.AreaCode = getVal(m.prefix + 'AreaCode');
        base.Phone = getVal(m.prefix + 'PhoneNumber');
      }
      base.DirectoryCode = getVal(m.prefix + 'DirectoryCode');
      base.EntryCode = getVal(m.prefix + 'EntryCode');
      base.SecurityLevel = getVal(m.prefix + 'SecurityLevel');
      base.Floor = getVal(m.prefix + 'Floor');
      base.ElevatorRefno = getVal(m.prefix + 'ElevatorRef');
      base.Notes = getVal(m.prefix + 'Notes');
      return base;
    }

    window.__renderDeviceGrid = (tab, ownerId) => {
      const m = tabMeta(tab);
      const visible = ownerId ? m.deviceList.filter((item) => item[m.ownerKey] === ownerId) : m.deviceList.slice();
      const tbody = document.querySelector('#' + m.deviceGridId + ' tbody[data-ig*="mkr:rows"]');
      if (visible.length === 0) {
        if (tbody) tbody.innerHTML = '';
        const gridEl = document.getElementById(m.deviceGridId);
        if (gridEl && !gridEl.querySelector('tbody[data-mock-layout="1"]')) {
          const layout = document.createElement('tbody');
          layout.setAttribute('data-mock-layout', '1');
          const tr = document.createElement('tr');
          const td = document.createElement('td');
          tr.appendChild(td);
          layout.appendChild(tr);
          gridEl.appendChild(layout);
        }
        window.__grids[m.deviceGridId] = {
          get_columns: () => ({ get_length: () => 0, get_column: () => null }),
          get_rows: () => ({ get_length: () => -1, get_row: () => null }),
          get_behaviors: () => ({ get_paging: () => null }),
        };
        return;
      }
      window.__registerGrid(m.deviceGridId, m.deviceCols, visible);
      if (!tbody) return;
      tbody.innerHTML = '';
      for (const dev of visible) {
        const tr = document.createElement('tr');
        tr.setAttribute('data-rowkey', dev.DeviceID);
        const td = document.createElement('td');
        td.textContent = dev.Device;
        td.onclick = () => {
          if (window.__selectedDeviceId[tab] === dev.DeviceID) {
            return;
          }
          window.__selectedDeviceId[tab] = dev.DeviceID;
          const devIdEl = document.getElementById(tab === 'resident' ? 'tc_tpResidents_hdnResidentDeviceID' : 'tc_tpVendors_hdnVendorDeviceID');
          if (devIdEl) devIdEl.value = String(dev.DeviceID);
          const devNoEl = document.getElementById(tab === 'resident' ? 'tc_tpResidents_hdnResidentDeviceNo' : 'tc_tpVendors_hdnVendorDeviceNo');
          if (devNoEl) devNoEl.value = String(dev.Device);
          const devEl = document.getElementById(m.devId);
          const noteEl = document.getElementById(m.noteId);
          if (devEl) devEl.value = dev.Device;
          if (noteEl) noteEl.value = dev.Notes;
          window.__fireEndRequest(null);
        };
        tr.appendChild(td);
        tbody.appendChild(tr);
      }
    };

    const __directoryPageSize = ${state.directoryPageSize ?? 0};
    const __requireSecurityLevel = ${String(Boolean(state.requireSecurityLevel))};
    const __sortDirectoryByCode = ${String(Boolean(state.sortDirectoryByCode))};
    const __hideNewOwnersUntilReload = ${String(Boolean(state.hideNewOwnersUntilReload))};
    const __pendingOwners = { resident: [], vendor: [] };
    const __savedOwnerDevices = { resident: {}, vendor: {} };
    function sortOwnersByCode(list) {
      if (!__sortDirectoryByCode) return;
      list.sort((a, b) => String(a.DirectoryCode || '').localeCompare(String(b.DirectoryCode || ''), undefined, { numeric: true }));
    }
    function renderOwnerRows(tab, rows) {
      const m = tabMeta(tab);
      const tbody = document.querySelector('#' + m.ownerGridId + ' tbody[data-ig*="mkr:rows"]');
      if (!tbody) return;
      tbody.innerHTML = '';
      for (const owner of rows) {
        const tr = document.createElement('tr');
        tr.setAttribute('data-rowkey', owner.ID);
        const td = document.createElement('td');
        td.textContent = owner.Name;
        td.onclick = () => {
          if (window.__selectedOwnerId[tab] === owner.ID) {
            return;
          }
          window.__addingOwner[tab] = false;
          window.__selectedOwner = owner.ID === SPECIAL_KEY ? 'special' : owner.ID;
          window.__selectedOwnerId[tab] = owner.ID;
          window.__selectedDeviceId[tab] = '';
          const hiddenEl = document.getElementById(tab === 'resident' ? 'tc_tpResidents_hdnResidentID' : 'tc_tpVendors_hdnVendorID');
          if (hiddenEl) hiddenEl.value = String(owner.ID);
          const devIdEl = document.getElementById(tab === 'resident' ? 'tc_tpResidents_hdnResidentDeviceID' : 'tc_tpVendors_hdnVendorDeviceID');
          if (devIdEl) devIdEl.value = '0';
          const devNoEl = document.getElementById(tab === 'resident' ? 'tc_tpResidents_hdnResidentDeviceNo' : 'tc_tpVendors_hdnVendorDeviceNo');
          if (devNoEl) devNoEl.value = '';
          const delEl = document.getElementById(tab === 'resident' ? 'tc_tpResidents_btn_Resident_Delete' : 'tc_tpVendors_btn_Vendor_Delete');
          if (delEl) delEl.style.display = 'inline-block';
          fillOwnerForm(tab, owner);
          window.__renderDeviceGrid(tab, owner.ID);
          window.__fireEndRequest(null);
        };
        tr.appendChild(td);
        tbody.appendChild(tr);
      }
    }

    window.__renderOwnerGrid = (tab) => {
      const m = tabMeta(tab);
      if (m.ownerList.length === 0) {
        const tbody = document.querySelector('#' + m.ownerGridId + ' tbody[data-ig*="mkr:rows"]');
        if (tbody) tbody.innerHTML = '';
        window.__grids[m.ownerGridId] = {
          get_columns: () => ({ get_length: () => 0, get_column: () => null }),
          get_rows: () => ({ get_length: () => -1, get_row: () => null }),
          get_behaviors: () => ({ get_paging: () => null }),
        };
        return;
      }
      const existingGrid = window.__grids[m.ownerGridId];
      const existingPaging = existingGrid && existingGrid.get_behaviors().get_paging();
      const prevPage = existingPaging ? existingPaging.get_pageIndex() : 0;
      const maxPage = __directoryPageSize > 0
        ? Math.max(0, Math.ceil(m.ownerList.length / __directoryPageSize) - 1)
        : 0;
      const initialPage = Math.min(prevPage, maxPage);
      window.__registerGrid(m.ownerGridId, m.ownerCols, m.ownerList, {
        pageSize: __directoryPageSize,
        initialPage,
        onPageChange: (pageRows) => renderOwnerRows(tab, pageRows),
      });
      const initialRows = __directoryPageSize > 0
        ? m.ownerList.slice(initialPage * __directoryPageSize, (initialPage + 1) * __directoryPageSize)
        : m.ownerList;
      renderOwnerRows(tab, initialRows);
    };

    window.__startAddOwner = (tab) => {
      const m = tabMeta(tab);
      window.__addingOwner[tab] = true;
      window.__selectedOwnerId[tab] = '';
      window.__selectedDeviceId[tab] = '';
      fillOwnerForm(tab, null);
      const hiddenEl = document.getElementById(tab === 'resident' ? 'tc_tpResidents_hdnResidentID' : 'tc_tpVendors_hdnVendorID');
      if (hiddenEl) hiddenEl.value = '0';
      const devHiddenEl = document.getElementById(tab === 'resident' ? 'tc_tpResidents_hdnResidentDeviceID' : 'tc_tpVendors_hdnVendorDeviceID');
      if (devHiddenEl) devHiddenEl.value = '0';
      const delEl = document.getElementById(tab === 'resident' ? 'tc_tpResidents_btn_Resident_Delete' : 'tc_tpVendors_btn_Vendor_Delete');
      if (delEl) delEl.style.display = 'none';
      const maxCode = m.ownerList.reduce((acc, row) => Math.max(acc, Number(row.DirectoryCode) || 0), 0);
      const dirEl = document.getElementById(m.prefix + 'DirectoryCode');
      if (dirEl) dirEl.value = String(maxCode + 1);
      const secEl = document.getElementById(m.prefix + 'SecurityLevel');
      if (secEl) secEl.value = '01';
      const elevEl = document.getElementById(m.prefix + 'ElevatorRef');
      if (elevEl) elevEl.value = '1';
    };

    window.__saveOwner = (tab) => {
      const m = tabMeta(tab);
      const msgEl = document.getElementById(tab === 'resident' ? 'tc_tpResidents_lblResidentsMsg' : 'tc_tpVendors_lblVendorsMsg');
      if (window.__addingOwner[tab]) {
        const created = readOwnerForm(tab, null);
        if (__requireSecurityLevel && String(created.SecurityLevel || '').trim() === '') {
          if (msgEl) msgEl.textContent = 'Security Level is required.';
          return false;
        }
        const savedCopy = Object.assign({}, created, { Device: '' });
        if (__hideNewOwnersUntilReload) {
          __pendingOwners[tab].push(savedCopy);
        } else {
          // On the live portal, the in-page grid row has Device: null until a fresh reload.
          __savedOwnerDevices[tab][created.ID] = savedCopy.Device;
          m.ownerList.push(Object.assign({}, savedCopy, { Device: null }));
          sortOwnersByCode(m.ownerList);
        }
        window.__addingOwner[tab] = false;
        window.__selectedOwnerId[tab] = created.ID;
        // Server stores Device: '' cleanly (fresh load reads the server copy).
        const serverRows = (tab === 'resident' ? window.__residentRows : window.__vendorRows).map((r) =>
          r.ID === created.ID ? savedCopy : r,
        );
        syncDirectoryToServer({
          residentRows: tab === 'resident' ? serverRows : window.__residentRows,
          vendorRows: tab === 'vendor' ? serverRows : window.__vendorRows,
        });
        window.__renderOwnerGrid(tab);
        window.__renderDeviceGrid(tab, created.ID);
        if (msgEl) {
          msgEl.style.color = 'rgb(255, 0, 0)';
          msgEl.textContent = tab === 'resident' ? 'Resident Saved' : 'Vendor Saved';
        }
        return true;
      }
      const ownerId = window.__selectedOwnerId[tab];
      if (!ownerId) return true;
      const idx = m.ownerList.findIndex((item) => item.ID === ownerId);
      if (idx < 0) return true;
      const updated = readOwnerForm(tab, m.ownerList[idx]);
      if (__requireSecurityLevel && String(updated.SecurityLevel || '').trim() === '') {
        if (msgEl) msgEl.textContent = 'Security Level is required.';
        return false;
      }
      if (tab === 'resident' && ${String(Boolean(state.dropResidentUpdateSave))}) {
        if (msgEl) {
          msgEl.style.color = 'rgb(255, 0, 0)';
          msgEl.textContent = 'Resident Saved';
        }
        return true;
      }
      const savedCopy = Object.assign({}, updated);
      // On the live portal, the in-page grid row shows Device: null after every Save until reload.
      __savedOwnerDevices[tab][savedCopy.ID] = savedCopy.Device;
      m.ownerList[idx] = Object.assign({}, savedCopy, { Device: null });
      sortOwnersByCode(m.ownerList);
      const serverRows = (tab === 'resident' ? window.__residentRows : window.__vendorRows).map((r) =>
        r.ID === savedCopy.ID ? savedCopy : r,
      );
      syncDirectoryToServer({
        residentRows: tab === 'resident' ? serverRows : window.__residentRows,
        vendorRows: tab === 'vendor' ? serverRows : window.__vendorRows,
      });
      window.__renderOwnerGrid(tab);
      if (msgEl) {
        msgEl.style.color = 'rgb(255, 0, 0)';
        msgEl.textContent = tab === 'resident' ? 'Resident Saved' : 'Vendor Saved';
      }
      return true;
    };

    window.__cancelOwner = (tab) => {
      window.__addingOwner[tab] = false;
      window.__selectedDeviceId[tab] = '';
    };

    window.__delOwner = (tab) => {
      const m = tabMeta(tab);
      const ownerId = window.__selectedOwnerId[tab];
      if (!ownerId) return;
      const idx = m.ownerList.findIndex((item) => item.ID === ownerId);
      if (idx < 0) return;
      m.ownerList.splice(idx, 1);
      for (let i = m.deviceList.length - 1; i >= 0; i--) {
        if (m.deviceList[i][m.ownerKey] === ownerId) m.deviceList.splice(i, 1);
      }
      window.__selectedOwnerId[tab] = '';
      window.__selectedDeviceId[tab] = '';
      syncDirectoryToServer();
      fillOwnerForm(tab, null);
      window.__renderOwnerGrid(tab);
      window.__renderDeviceGrid(tab, '');
    };

    function syncOwnerCards(tab, ownerId) {
      const m = tabMeta(tab);
      const owner = m.ownerList.find((item) => item.ID === ownerId);
      if (!owner) return;
      const cards = m.deviceList.filter((item) => item[m.ownerKey] === ownerId);
      owner.Device = cards[0] ? cards[0].Device : '';
      owner.DeviceType = cards[0] ? cards[0].DeviceType : '';
      owner.MultiDevice = cards.length > 1 ? '+' : ' ';
      owner.ExtraDevices = cards.slice(1).map((c) => (c.DeviceType || '') + '\\t\\t' + c.Device + '\\t\\t' + (c.Notes ?? '') + '\\r\\n').join('');
    }
    if (${JSON.stringify(synced === undefined)}) {
      for (const o of window.__residentRows) syncOwnerCards('resident', o.ID);
      for (const o of window.__vendorRows) syncOwnerCards('vendor', o.ID);
    }

    window.__registerGrid('grdTransactions', ['SEQ','EntrySystemName','TranDate','TranTime','Event','Device','Name','Access','Relay','APB'], []);
    window.__renderOwnerGrid('resident');
    window.__renderDeviceGrid('resident', '');
    window.__renderOwnerGrid('vendor');
    window.__renderDeviceGrid('vendor', '');

    window.__activeTab = 'resident';
    window.__showTab = (tab) => {
      window.__activeTab = tab;
      document.getElementById('tab-resident').style.display = tab === 'resident' ? 'block' : 'none';
      document.getElementById('tab-vendor').style.display = tab === 'vendor' ? 'block' : 'none';
    };
    window.__addDevice = (tab) => {
      const m = tabMeta(tab);
      const ownerId = window.__selectedOwnerId[tab] || (tab === 'resident' ? 'r1' : 'v1');
      const device = document.getElementById(m.devId).value;
      const notes = document.getElementById(m.noteId).value;
      const setSavedMsg = () => {
        const msgEl = document.getElementById(tab === 'resident' ? 'tc_tpResidents_lblResidentsMsg' : 'tc_tpVendors_lblVendorsMsg');
        if (msgEl) {
          msgEl.style.color = 'rgb(255, 0, 0)';
          msgEl.textContent = tab === 'resident' ? 'Resident Saved' : 'Vendor Saved';
        }
      };
      const selectedId = window.__selectedDeviceId[tab];
      if (selectedId) {
        const selected = m.deviceList.find((item) => item.DeviceID === selectedId && item[m.ownerKey] === ownerId);
        if (selected) {
          selected.Device = device;
          selected.Notes = notes;
          syncOwnerCards(tab, ownerId);
          syncDirectoryToServer();
          window.__renderDeviceGrid(tab, ownerId);
          setSavedMsg();
          return;
        }
      }
      const existing = m.deviceList.find((item) => item[m.ownerKey] === ownerId && item.Device === device);
      if (existing) {
        existing.Notes = notes;
        syncOwnerCards(tab, ownerId);
        syncDirectoryToServer();
        window.__renderDeviceGrid(tab, ownerId);
        setSavedMsg();
        return;
      }
      const rowId = tab + '_d' + (++window.__deviceSeq);
      const record = { DeviceID: rowId, DeviceType: 'C', Device: device, Notes: notes };
      record[m.ownerKey] = ownerId;
      m.deviceList.push(record);
      syncOwnerCards(tab, ownerId);
      syncDirectoryToServer();
      window.__renderDeviceGrid(tab, ownerId);
      setSavedMsg();
    };
    window.__delDevice = (tab) => {
      const m = tabMeta(tab);
      const ownerId = window.__selectedOwnerId[tab];
      const selectedId = window.__selectedDeviceId[tab];
      if (!selectedId) return;
      const idx = m.deviceList.findIndex((item) => item.DeviceID === selectedId);
      if (idx < 0) return;
      m.deviceList.splice(idx, 1);
      window.__selectedDeviceId[tab] = '';
      syncOwnerCards(tab, ownerId);
      syncDirectoryToServer();
      window.__renderDeviceGrid(tab, ownerId);
    };

    window.__saveSysInfo = async () => {
      const p = new URLSearchParams({
        name: 'saveSysInfo',
        trackerEnabled: document.getElementById('chkSysInfoTracker').checked ? '1' : '0',
        talkTime: document.getElementById('txtSysInfoTalkTime').value,
        antiPassBackEnabled: document.getElementById('chkSysInfoAntiPassBack').checked ? '1' : '0',
        serviceType: document.getElementById('ddlSysInfoServiceType').value,
        areaCodes: document.getElementById('ddlSysInfoAreaCodes').value,
        dialFirst: document.getElementById('txtSysInfoDialFirst').value,
        transactionsEnabled: document.getElementById('chkSysInfoTransactions').checked ? '1' : '0',
        interfaceWith: document.getElementById('chkSysInfoInterfaceWith').checked ? '1' : '0',
        multipleSystems: document.getElementById('chkSysInfoMultipleSystems').checked ? '1' : '0',
        baudRate: document.getElementById('ddlSysInfoBaudRate').value,
        timeZone: document.getElementById('ddlSysInfoTimeZone').value,
      });
      for (const i of [0, 1, 2]) {
        for (const [key, prefix] of [
          ['mom', 'txtSysInfoMomentary_'],
          ['hold', 'txtSysInfoHold_'],
          ['rel', 'txtSysInfoRelease_'],
          ['h1', 'txtSysInfoHold1Hr_'],
        ]) {
          const el = document.getElementById(prefix + i);
          if (el) p.set(key + i, el.value);
        }
      }
      await fetch('/__action?' + p);
      const msgEl = document.getElementById('lblSysInfoMsg');
      if (msgEl) {
        msgEl.textContent = 'System Information Saved';
      }
      window.__fireEndRequest(null);
    };

    window.__saveApb = async () => {
      const p = new URLSearchParams({
        name: 'saveApb',
        mode: document.getElementById('ddlTrueAntiPassBack').value,
        every: document.getElementById('ddlRecordFacilityCounterEvery').value,
        resyncAll: document.getElementById('chkResyncAllDevices').checked ? '1' : '0',
        enableResyncList: document.getElementById('chkEnableResyncList').checked ? '1' : '0',
        rl1: document.getElementById('txtResyncList_1').value,
        rl2: document.getElementById('txtResyncList_2').value,
        rl3: document.getElementById('txtResyncList_3').value,
        rl4: document.getElementById('txtResyncList_4').value,
        rl5: document.getElementById('txtResyncList_5').value,
        resetFc: document.getElementById('chkResetFacilityCounter').checked ? '1' : '0',
        fc: document.getElementById('txtFacilityCounter').value,
        schedAll: document.getElementById('chkEnableScheduledResyncAll').checked ? '1' : '0',
        sun: document.getElementById('chkEnableScheduledResync_Sun').checked ? '1' : '0',
        mon: document.getElementById('chkEnableScheduledResync_Mon').checked ? '1' : '0',
        tue: document.getElementById('chkEnableScheduledResync_Tue').checked ? '1' : '0',
        wed: document.getElementById('chkEnableScheduledResync_Wed').checked ? '1' : '0',
        thu: document.getElementById('chkEnableScheduledResync_Thu').checked ? '1' : '0',
        fri: document.getElementById('chkEnableScheduledResync_Fri').checked ? '1' : '0',
        sat: document.getElementById('chkEnableScheduledResync_Sat').checked ? '1' : '0',
        time: document.getElementById('txtEnableScheduledResyncTime').value,
      });
      const relaysIn = {};
      const relaysOut = {};
      for (let r = 0; r <= 18; r++) {
        const inEl = document.getElementById('chkAntiPassRelayIN_' + r);
        if (inEl) relaysIn[String(r)] = inEl.checked;
        const outEl = document.getElementById('chkAntiPassRelayOUT_' + r);
        if (outEl) relaysOut[String(r)] = outEl.checked;
      }
      p.set('relaysIn', JSON.stringify(relaysIn));
      p.set('relaysOut', JSON.stringify(relaysOut));
      if (__apbRelaysIn) Object.assign(__apbRelaysIn, relaysIn);
      if (__apbRelaysOut) Object.assign(__apbRelaysOut, relaysOut);
      await fetch('/__action?' + p);
      window.__fireEndRequest(null);
    };

    const DAY_KEYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const HOLD_OPEN_SLOTS = ${JSON.stringify(state.holdOpenSlots)};
    const parseMin = (raw) => {
      const t = String(raw || '').trim();
      if (t === '' || /^00:00\\s*AM$/i.test(t)) return null;
      const m12 = /^(\\d{1,2}):(\\d{2})\\s*(AM|PM)$/i.exec(t);
      if (m12) {
        const h = Number(m12[1]);
        const min = Number(m12[2]);
        if (h < 1 || h > 12 || min > 59) return null;
        const pm = m12[3].toUpperCase() === 'PM';
        return (h === 12 ? (pm ? 12 : 0) : pm ? h + 12 : h) * 60 + min;
      }
      return null;
    };
    const crossesMidnight = (begin, end) => {
      const from = parseMin(begin);
      const to = parseMin(end);
      return from !== null && to !== null && to < from;
    };
    window.__saveHoldOpen = async () => {
      for (const { slot } of HOLD_OPEN_SLOTS) {
        const begin = document.getElementById('txtHoldOpenBeginTime_' + slot);
        const end = document.getElementById('txtHoldOpenEndTime_' + slot);
        if (begin && end && crossesMidnight(begin.value, end.value)) {
          document.getElementById('lblHoldOpenMsg').textContent =
            'Time Span cannot cross midnight hour for Time ' + slot;
          window.__fireEndRequest(null);
          return;
        }
      }
      const updated = HOLD_OPEN_SLOTS.map((slot) => {
        const s = slot.slot;
        const beginEl = document.getElementById('txtHoldOpenBeginTime_' + s);
        const endEl = document.getElementById('txtHoldOpenEndTime_' + s);
        const days = {};
        for (const d of DAY_KEYS) {
          const el = document.getElementById('chkHoldOpen_' + d + '_' + s);
          days[d.toLowerCase()] = el ? el.checked : Boolean(slot.days[d.toLowerCase()]);
        }
        const relays = {};
        for (const r of Object.keys(slot.relays)) {
          const el = document.getElementById('chkHoldOpen_Relay_' + r + '_' + s);
          relays[r] = el ? el.checked : Boolean(slot.relays[r]);
        }
        slot.beginTime = beginEl ? beginEl.value : slot.beginTime;
        slot.endTime = endEl ? endEl.value : slot.endTime;
        slot.days = days;
        slot.relays = relays;
        return {
          slot: s,
          beginTime: slot.beginTime,
          endTime: slot.endTime,
          days,
          relays,
        };
      });
      await fetch('/__action?name=saveHoldOpen&slots=' + encodeURIComponent(JSON.stringify(updated)));
      const msgEl = document.getElementById('lblHoldOpenMsg');
      if (msgEl) {
        msgEl.innerHTML =
          "Hold Open Information Saved to Cloud Database.<br>Use the 'Snd Data' button above to send to Entry System.";
      }
      window.__fireEndRequest(null);
    };

    const makeDefaultTz = (tz) => ({
      description: tz === 4 ? 'Schedule 4' : 'Standard',
      beginTime: ${JSON.stringify(state.secBeginTime ?? '00:00')},
      endTime: ${JSON.stringify(state.secEndTime ?? '23:59')},
      days: { Sun: true, Mon: true, Tue: true, Wed: true, Thu: true, Fri: true, Sat: true },
      relay0: true,
    });
    window.__secCurrentLevel = '02';
    window.__secCurrentTz = 1;
    window.__secLevels = ${JSON.stringify(state.securityLevels)};
    function renderSecRecord() {
      const key = window.__secCurrentLevel + ':' + window.__secCurrentTz;
      const rec = window.__secLevels[key] || makeDefaultTz(window.__secCurrentTz);
      document.getElementById('txtSecurityLevelDescription').value = rec.description;
      document.getElementById('txtSecurityLevelBeginTime').value = rec.beginTime;
      document.getElementById('txtSecurityLevelEndTime').value = rec.endTime;
      for (const d of DAY_KEYS) {
        document.getElementById('chkSecurityLevelTime_' + d).checked = Boolean(
          rec.days[d] !== undefined ? rec.days[d] : rec.days[d.toLowerCase()],
        );
      }
      for (let r = 0; r <= 18; r++) {
        const el = document.getElementById('chkSecurityLevelRelay_' + r);
        if (!el) continue;
        el.checked = rec.relays ? Boolean(rec.relays[String(r)]) : r === 0 ? Boolean(rec.relay0) : false;
      }
      for (let f = 1; f <= 64; f++) {
        const pad = String(f).padStart(2, '0');
        const txt = document.getElementById('txtSecurityLevelFloor_' + pad);
        const chk = document.getElementById('chkSecurityLevelFloor_' + pad);
        if (!txt || !chk) continue;
        const info = rec.floors && rec.floors[String(f)];
        txt.value = info ? info.label : '';
        chk.checked = info ? Boolean(info.enabled) : false;
      }
    }
    window.__refreshHolidayLabel = async () => {
      const res = await fetch('/__action?name=getHolidayMode');
      const isHol = (await res.text()) === '1';
      const btn4 = document.getElementById('btn_SecurityLevel_TZ_4');
      if (btn4) {
        btn4.textContent = isHol ? 'HOL' : 'TZ4';
        btn4.value = isHol ? 'HOL' : 'TZ4';
      }
    };
    window.__selectSecLevel = async (level) => {
      window.__secCurrentLevel = level;
      await window.__refreshHolidayLabel();
      renderSecRecord();
      window.__fireEndRequest(null);
    };
    window.__selectSecTz = async (tz) => {
      window.__secCurrentTz = tz;
      await window.__refreshHolidayLabel();
      renderSecRecord();
      window.__fireEndRequest(null);
    };
    window.__saveSecTz = async () => {
      const key = window.__secCurrentLevel + ':' + window.__secCurrentTz;
      const days = {};
      for (const d of DAY_KEYS) {
        days[d] = document.getElementById('chkSecurityLevelTime_' + d).checked;
      }
      const relays = {};
      for (let r = 0; r <= 18; r++) {
        const el = document.getElementById('chkSecurityLevelRelay_' + r);
        if (el) relays[String(r)] = el.checked;
      }
      const floors = {};
      for (let f = 1; f <= 64; f++) {
        const pad = String(f).padStart(2, '0');
        const txt = document.getElementById('txtSecurityLevelFloor_' + pad);
        const chk = document.getElementById('chkSecurityLevelFloor_' + pad);
        if (txt && chk) floors[String(f)] = { label: txt.value, enabled: chk.checked };
      }
      const beginTime = document.getElementById('txtSecurityLevelBeginTime').value;
      const endTime = document.getElementById('txtSecurityLevelEndTime').value;
      if (crossesMidnight(beginTime, endTime)) {
        const msgEl = document.getElementById('lblSecurityLevelMsg');
        if (msgEl) {
          msgEl.textContent = 'Time Span cannot cross midnight hour.';
        }
        window.__fireEndRequest(null);
        return;
      }
      const rec = {
        description: document.getElementById('txtSecurityLevelDescription').value,
        beginTime,
        endTime,
        days,
        relay0: Boolean(relays['0']),
        relays,
        floors,
      };
      window.__secLevels[key] = rec;
      await fetch(
        '/__action?name=saveSecurityLevel&key=' +
          encodeURIComponent(key) +
          '&rec=' +
          encodeURIComponent(JSON.stringify(rec)),
      );
      const msgEl = document.getElementById('lblSecurityLevelMsg');
      if (msgEl) {
        msgEl.textContent = 'Security Level Information Saved';
      }
      window.__fireEndRequest(null);
    };

    const __relayFollowsTracker = ${String(Boolean(state.relayControlsFollowTracker))};
    const __secRelayCount = ${state.seedSecurityFull ? 19 : 1};
    const __apbRelaysIn = ${JSON.stringify(state.seedApb?.relaysIn ?? null)};
    const __apbRelaysOut = ${JSON.stringify(state.seedApb?.relaysOut ?? null)};
    function __isRelayVisible(t, r) {
      if (!__relayFollowsTracker || r <= 2) return true;
      if (!t.trackerEnabled) return false;
      if (r >= 3 && r <= 10) return Boolean(t.tracker2Enabled);
      if (r >= 11 && r <= 18) return Boolean(t.tracker1Enabled);
      return false;
    }
    async function __refreshRelayVisibility() {
      if (!__relayFollowsTracker) return;
      const res = await fetch('/__action?name=getTrackerState');
      const t = await res.json();
      for (const slot of HOLD_OPEN_SLOTS) {
        const host = document.getElementById('holdOpenRelays_' + slot.slot);
        if (!host) continue;
        host.innerHTML = Object.keys(slot.relays)
          .filter((r) => __isRelayVisible(t, Number(r)))
          .sort((a, b) => Number(a) - Number(b))
          .map((r) => '<input id="chkHoldOpen_Relay_' + r + '_' + slot.slot + '" type="checkbox"' + (slot.relays[r] ? ' checked' : '') + ' />')
          .join('');
      }
      const secHost = document.getElementById('secRelays');
      if (secHost) {
        const key = window.__secCurrentLevel + ':' + window.__secCurrentTz;
        const rec = window.__secLevels[key] || makeDefaultTz(window.__secCurrentTz);
        const parts = [];
        for (let r = 0; r < __secRelayCount; r++) {
          if (!__isRelayVisible(t, r)) continue;
          const checked = rec.relays ? Boolean(rec.relays[String(r)]) : r === 0 ? Boolean(rec.relay0) : false;
          parts.push('<input id="chkSecurityLevelRelay_' + r + '" type="checkbox"' + (checked ? ' checked' : '') + ' />');
        }
        secHost.innerHTML = parts.join('');
      }
      const renderApb = (hostId, prefix, map) => {
        const host = document.getElementById(hostId);
        if (!host || !map) return;
        host.innerHTML = Object.keys(map)
          .filter((r) => __isRelayVisible(t, Number(r)))
          .sort((a, b) => Number(a) - Number(b))
          .map((r) => '<input id="' + prefix + r + '" type="checkbox"' + (map[r] ? ' checked' : '') + ' />')
          .join('');
      };
      renderApb('apbRelaysIn', 'chkAntiPassRelayIN_', __apbRelaysIn);
      renderApb('apbRelaysOut', 'chkAntiPassRelayOUT_', __apbRelaysOut);
    }

    for (const delBtn of document.querySelectorAll('input[data-dev-del-tab]')) {
      if (delBtn.hasAttribute('onclick')) continue;
      delBtn.addEventListener('click', (e) => {
        e.preventDefault();
        const tab = delBtn.getAttribute('data-dev-del-tab');
        const panelId = delBtn.getAttribute('data-dev-del-panel');
        if (delBtn.getAttribute('data-dev-del-has-panel') === 'true' && panelId) {
          document.getElementById(panelId).style.display = 'block';
          window.__fireEndRequest(null);
          return;
        }
        window.__delDevice(tab);
        window.__fireEndRequest(null);
      });
    }
    const views = {
      tvw_0: 'view-entry-systems',
      tvw_1: 'view-sched',
      tvw_2: 'view-residents',
      tvw_3: 'view-sysinfo',
      tvw_4: 'view-holdopen',
      tvw_5: 'view-security',
      tvw_6: 'view-antipass',
      tvw_7: 'view-transactions'
    };
    for (const [id, viewId] of Object.entries(views)) {
      const a = document.getElementById(id);
      a.addEventListener('click', (e) => {
        e.preventDefault();
        const isTopLevel = id === 'tvw_0' || id === 'tvw_1';
        const sysEl = document.getElementById('hdnEntrySystemID');
        if (isTopLevel && (!sysEl || sysEl.value.trim() === '')) {
          fetch('/EntrySystemManager.aspx', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: '__EVENTTARGET=tvw&__mockTopLevel=1&hdnEntrySystemID=',
          }).then(() => {
            window.__fireEndRequest(
              'Sys.WebForms.PageRequestManagerServerErrorException: An unknown error occurred while processing the request on the server. The status code returned from the server was: 500',
            );
          });
          return;
        }
        for (const v of Object.values(views)) document.getElementById(v).style.display = 'none';
        document.getElementById(viewId).style.display = 'block';
        document.getElementById('tvw_SelectedNode').value = id;
        if (!isTopLevel && sysEl) {
          sysEl.value = '10001';
        }
        if (id === 'tvw_4' || id === 'tvw_6') {
          __refreshRelayVisibility().then(() => window.__fireEndRequest(null));
          return;
        }
        if (id === 'tvw_2') {
          let flushed = false;
          for (const t of ['resident', 'vendor']) {
            window.__selectedOwnerId[t] = '';
            window.__selectedDeviceId[t] = '';
            for (const hid of t === 'resident'
              ? ['tc_tpResidents_hdnResidentID', 'tc_tpResidents_hdnResidentDeviceID', 'tc_tpResidents_hdnResidentDeviceNo']
              : ['tc_tpVendors_hdnVendorID', 'tc_tpVendors_hdnVendorDeviceID', 'tc_tpVendors_hdnVendorDeviceNo']) {
              const hel = document.getElementById(hid);
              if (hel) hel.value = hid.endsWith('DeviceNo') ? '' : '0';
            }
            const m = tabMeta(t);
            let tabChanged = false;
            if (__pendingOwners[t].length > 0) {
              m.ownerList.push(...__pendingOwners[t]);
              __pendingOwners[t] = [];
              tabChanged = true;
            }
            // Fresh tree load clears the post-Save in-page Device: null quirk.
            for (const row of m.ownerList) {
              if (row.Device === null) {
                const savedDev = __savedOwnerDevices[t][row.ID];
                row.Device = typeof savedDev === 'string' ? savedDev : '';
                delete __savedOwnerDevices[t][row.ID];
                tabChanged = true;
              }
            }
            if (tabChanged) {
              sortOwnersByCode(m.ownerList);
              window.__renderOwnerGrid(t);
              flushed = true;
            }
          }
          if (flushed) {
            window.__fireEndRequest(null);
            return;
          }
        }
        if (id === 'tvw_5') {
          Promise.all([window.__refreshHolidayLabel(), __refreshRelayVisibility()]).then(() =>
            window.__fireEndRequest(null),
          );
          return;
        }
        window.__fireEndRequest(null);
      });
    }
  </script>
</body>
</html>`;
}

function renderPopup(
  pathname: string,
  state: MockPortalState,
): { status: number; headers: Record<string, string>; body: string } {
  if (state.missingScreens.includes(pathname)) {
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body><div id="error">Screen unavailable</div></body></html>`,
    };
  }
  if (pathname === '/SessionLog.aspx') {
    state.sessionLogHits += 1;
    state.onSessionLogLoad?.(state.sessionLogHits, state);
    const jsonRows = JSON.stringify(
      state.sessionLog.map((e) => ({
        SessionDate: e.date,
        SessionTime: e.time,
        SessionID: e.session,
        SessionEvent: e.event,
        SessionEventID: '1',
        SessionStatus: e.status,
        SessionLog: e.log,
      })),
    );
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <table id="grdSessionLog"><tbody data-ig="x:sl|mkr:rows"></tbody></table>
        <script>
          window.__registerGrid('grdSessionLog', ['SessionDate','SessionTime','SessionID','SessionEvent','SessionEventID','SessionStatus','SessionLog'], ${jsonRows});
        </script></body></html>`,
    };
  }

  if (pathname === '/SendData.aspx') {
    const clearAction = state.failSendClear
      ? `window.__fireEndRequest('Clear failed on server')`
      : `window.__fireEndRequest(null)`;
    const rememberAction = state.failRememberSelections
      ? `window.__fireEndRequest('RememberSelections postback failed')`
      : `window.__fireEndRequest(null)`;
    const clearOnclickAttr =
      state.sendClearOnclick !== undefined
        ? ` onclick="${escapeHtml(state.sendClearOnclick)}"`
        : '';
    const okOnclickAttr =
      state.sendOkOnclick !== undefined ? ` onclick="${escapeHtml(state.sendOkOnclick)}"` : '';
    const cols = state.sendGridColumns ?? ['EntrySystemName', 'ResidentCount', 'SendNow'];
    const rows = state.sendGridRows ?? [
      { __dataKey: ['10001'], EntrySystemName: 'Synthetic Gate', ResidentCount: 2, SendNow: false },
    ];
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <input id="btnClear" type="submit" value="Clear All"${clearOnclickAttr} />
        <input id="chkRememberSelections" type="checkbox" onchange="${rememberAction}" />
        <table id="grdSendData"><tbody data-ig="x:sd|mkr:rows"></tbody></table>
        <input id="hdnDataCommSessionID" type="hidden" value="${escapeHtml(state.nextDataCommSessionId)}" />
        <span id="lblMsg"></span>
        <input id="btnOK" type="submit" value="OK"${okOnclickAttr} />
        <input id="btnExit" type="button" value="Exit" onclick="window.close();" />
        <script>
          (function () {
            const cols = ${JSON.stringify(cols)};
            const rows = ${JSON.stringify(rows)};
            const tbody = document.querySelector('#grdSendData tbody[data-ig*="mkr:rows"]');
            const tickSrc = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
            for (let i = 0; i < rows.length; i++) {
              const row = rows[i];
              const tr = document.createElement('tr');
              const dk = Array.isArray(row.__dataKey) ? row.__dataKey[0] : (row.EntrySystemID ?? '');
              tr.setAttribute('data-rowkey', String(dk));
              for (const col of cols) {
                const td = document.createElement('td');
                if (col === 'SendNow') {
                  const img = document.createElement('img');
                  img.src = tickSrc;
                  img.alt = 'SendNow';
                  img.setAttribute('data-send-tick', String(i));
                  img.addEventListener('click', () => {
                    row.SendNow = !Boolean(row.SendNow);
                    window.__lastEventTarget = 'grdSendData';
                    window.__fireEndRequest(null);
                  });
                  td.appendChild(img);
                } else {
                  td.textContent = row[col] === undefined || row[col] === null ? '' : String(row[col]);
                }
                tr.appendChild(td);
              }
              tbody.appendChild(tr);
            }
            window.__registerGrid('grdSendData', cols, rows, { failCommit: ${String(state.failSendCommit)}, pageSize: ${state.sendGridPageSize ?? 0}, stalledLastPage: ${String(Boolean(state.sendGridStalledLastPage))} });
            document.getElementById('btnClear').addEventListener('click', (ev) => {
              ev.preventDefault();
              ${clearAction}
            });
            document.getElementById('btnOK').addEventListener('click', (ev) => {
              ev.preventDefault();
              fetch('/__action?name=sendOk').then(() => { document.getElementById('lblMsg').textContent = 'Data send queued'; window.__fireEndRequest(null); });
            });
          })();
        </script></body></html>`,
    };
  }

  if (pathname === '/ReceiveTransactions.aspx') {
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <button id="btnClear" type="button" onclick="window.__fireEndRequest(null)">Clear</button>
        <table id="grdReceiveTransactions"><tbody data-ig="x:rt|mkr:rows"><tr data-rowkey="10001"><td>10001</td></tr></tbody></table>
        <span id="lblMsg"></span>
        <button id="btnOK" type="button" onclick="document.getElementById('lblMsg').textContent = 'Receive queued'; window.__fireEndRequest(null);">OK</button>
        <script>
          window.__registerGrid('grdReceiveTransactions', ['EntrySystemID','ReceiveNow'], [{ EntrySystemID: '10001', ReceiveNow: false }]);
        </script></body></html>`,
    };
  }

  if (pathname === '/ExportResidentsCSV.aspx') {
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <button id="btnClearAll" type="button" onclick="window.__fireEndRequest(null)">Clear</button>
        <table id="grdExportResidents"><tbody data-ig="x:er|mkr:rows"><tr data-rowkey="10001"><td>10001</td></tr></tbody></table>
        <button id="btnOK" type="button" onclick="location.href='/ExportResidentsCSVDownload.aspx';">OK</button>
        <script>
          window.__registerGrid('grdExportResidents', ['EntrySystemID','Export'], [{ EntrySystemID: '10001', Export: false }]);
        </script></body></html>`,
    };
  }

  if (pathname === '/ExportResidentsCSVDownload.aspx' || pathname === '/TransactionExport.aspx') {
    if (state.exportMode === 'redirect-login') {
      return { status: 302, headers: { Location: '/' }, body: '' };
    }
    if (state.exportMode === 'html-error') {
      return { status: 200, headers: DEFAULT_HEADERS, body: '<html><body>Error</body></html>' };
    }
    return {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="export.csv"',
      },
      body: 'Name,Code\nAlice,101\n',
    };
  }

  if (pathname === '/RelayControl.aspx') {
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <table>
          <tr>
            <td>00 Main Gate (North)</td>
            <td><input id="chkActive_00_1" type="checkbox" oninput="fetch('/__action?name=relay:active:input')" onchange="fetch('/__action?name=relay:active:change')" /></td>
            <td><input id="chkInactive_00_1" type="checkbox" checked oninput="fetch('/__action?name=relay:inactive:input')" onchange="fetch('/__action?name=relay:inactive:change')" /></td>
          </tr>
        </table>
        <input id="chkAutoRefresh" type="checkbox" />
        <span id="lblMsg"></span>
        <button id="btnCheck" type="button" onclick="window.__fireEndRequest(null)">Check</button>
        <button id="btnApply" type="button" onclick="window.__fireEndRequest(null)">Apply</button>
      </body></html>`,
    };
  }

  if (pathname === '/DeviceAssociation.aspx') {
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <input id="txtDevice_0" value="100" /><input id="txtFrom_0" value="001" /><input id="txtTo_0" value="010" />
        <input id="txtDevice_3" value="200" /><input id="txtFrom_3" value="011" /><input id="txtTo_3" value="020" />
        <button id="btnSave" type="button" onclick="window.__fireEndRequest(null)">Save</button>
      </body></html>`,
    };
  }

  if (pathname === '/HolidaySchedule.aspx') {
    const holidayPrompt =
      state.holidayToggleWordingOverride ??
      'Enabling Holidays for Security Levels will make\\nTZ4 the Holiday schedule on All Security Levels.\\nAre you sure?';
    const holidayOnclick =
      state.holidayToggleDialog === false
        ? `window.__toggleHoliday(this.checked)`
        : `securityLevelWarning(this);setTimeout('__doPostBack(\\'chkHolidaysForSecurityLevels\\',\\'\\')', 0)`;
    const h1 = state.holidays.find((h) => h.seq === 1) ?? {
      seq: 1,
      name: 'New Year',
      month: '01',
      day: '01',
    };
    const h5 = state.holidays.find((h) => h.seq === 5) ?? {
      seq: 5,
      name: 'Holiday 5',
      month: '12',
      day: '25',
    };
    const optHtml = (vals: string[], selected: string) =>
      vals
        .map((v) => `<option value="${v}"${v === selected ? ' selected' : ''}>${v}</option>`)
        .join('');
    const months = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'));
    const days = Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, '0'));
    const holidaySeqs = state.seedHolidaysFull
      ? Array.from({ length: 32 }, (_, i) => i + 1)
      : [1, 5];
    const holidayInputs = holidaySeqs
      .map((seq) => {
        const entry =
          state.holidays.find((h) => h.seq === seq) ??
          (seq === 1 ? h1 : seq === 5 ? h5 : { seq, name: '', month: '', day: '' });
        const monthOpts = ['', ...months];
        const dayOpts = ['', ...days];
        return `<input id="txtHoliday_${seq}" value="${escapeHtml(entry.name)}" /><select id="ddlMonth_${seq}">${optHtml(monthOpts, entry.month)}</select><select id="ddlDay_${seq}">${optHtml(dayOpts, entry.day)}</select>`;
      })
      .join('\n        ');
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <input id="chkHolidaysForSecurityLevels" type="checkbox"${state.holidaysForSecurityLevels ? ' checked' : ''} onclick="${holidayOnclick}" />
        ${holidayInputs}
        <span id="lblMsg"></span>
        <button id="btnSave" type="button" onclick="window.__saveHolidays()">Save</button>
        <script>
          const __holSeqs = ${JSON.stringify(holidaySeqs)};
          window.securityLevelWarning = (ctl) => {
            if (ctl.checked == true) {
              if (!confirm('${holidayPrompt}')) {
                ctl.value = 'cancelled';
              }
            }
          };
          window.__doPostBack = (target) => {
            if (target === 'chkHolidaysForSecurityLevels') {
              const el = document.getElementById('chkHolidaysForSecurityLevels');
              window.__toggleHoliday(Boolean(el && el.checked));
            }
          };
          window.__toggleHoliday = async (checked) => {
            await fetch('/__action?name=toggleHolidayMode&enabled=' + (checked ? '1' : '0'));
            window.__fireEndRequest(null);
          };
          window.__saveHolidays = async () => {
            const rows = __holSeqs.map((seq) => ({
              seq,
              name: document.getElementById('txtHoliday_' + seq).value,
              month: document.getElementById('ddlMonth_' + seq).value,
              day: document.getElementById('ddlDay_' + seq).value,
            }));
            const p = new URLSearchParams({
              name: 'saveHolidays',
              enabled: document.getElementById('chkHolidaysForSecurityLevels').checked ? '1' : '0',
              rows: JSON.stringify(rows),
            });
            await fetch('/__action?' + p);
            const msgEl = document.getElementById('lblMsg');
            if (msgEl) {
              msgEl.textContent = 'Holidays Saved';
            }
            window.__fireEndRequest(null);
          };
        </script>
      </body></html>`,
    };
  }

  if (pathname === '/ElevatorReference.aspx') {
    if (state.seedElevatorRefs !== undefined) {
      const refs = state.seedElevatorRefs;
      const refsHtml = refs
        .map((r) => {
          const chks = Object.keys(r.elevators)
            .sort((a, b) => Number(a) - Number(b))
            .map(
              (e) =>
                `<input id="chk_${r.index}_${e}" type="checkbox"${r.elevators[Number(e)] ? ' checked' : ''} />`,
            )
            .join('');
          return `<input id="txt_${r.index}" value="${escapeHtml(r.text)}" />${chks}`;
        })
        .join('\n        ');
      return {
        status: 200,
        headers: DEFAULT_HEADERS,
        body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        ${refsHtml}
        <button id="btnSave" type="button" onclick="window.__saveElevRefs()">Save</button>
        <script>
          const __elevRefs = ${JSON.stringify(refs)};
          window.__saveElevRefs = async () => {
            const updated = __elevRefs.map((r) => {
              const elevators = {};
              for (const e of Object.keys(r.elevators)) {
                elevators[e] = document.getElementById('chk_' + r.index + '_' + e).checked;
              }
              return { index: r.index, text: document.getElementById('txt_' + r.index).value, elevators };
            });
            const p = new URLSearchParams({ name: 'saveElevatorRefs', refs: JSON.stringify(updated) });
            await fetch('/__action?' + p);
            window.__fireEndRequest(null);
          };
        </script>
      </body></html>`,
      };
    }
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <input id="txt_1" value="${escapeHtml(state.elevatorRef1Text)}" /><input id="chk_1_1" type="checkbox"${state.elevatorRef1Elev1 ? ' checked' : ''} />
        <input id="txt_4" value="${escapeHtml(state.elevatorRef4Text)}" /><input id="chk_4_2" type="checkbox"${state.elevatorRef4Elev2 ? ' checked' : ''} />
        <button id="btnSave" type="button" onclick="window.__saveElevRefs()">Save</button>
        <script>
          window.__saveElevRefs = async () => {
            const p = new URLSearchParams({
              name: 'saveElevatorRefs',
              txt1: document.getElementById('txt_1').value,
              chk11: document.getElementById('chk_1_1').checked ? '1' : '0',
              txt4: document.getElementById('txt_4').value,
              chk42: document.getElementById('chk_4_2').checked ? '1' : '0',
            });
            await fetch('/__action?' + p);
            window.__fireEndRequest(null);
          };
        </script>
      </body></html>`,
    };
  }

  if (pathname === '/SysMsg.aspx') {
    const is8 = state.sysMsgMode === '8 Line';
    const singleHtml = `<input id="txtSingleLineMessage" value="${escapeHtml(state.singleLineMessage)}" />
        <input id="txtSingleLineInstructions" value="${escapeHtml(state.singleLineInstructions)}" />`;
    const eightHtml = `<input id="txt8LineMsg1" maxlength="20" value="${escapeHtml(state.eightLineMessages[0])}" />
        <input id="txt8LineMsg2" maxlength="20" value="${escapeHtml(state.eightLineMessages[1])}" />
        <input id="txt8LineMsg3" maxlength="20" value="${escapeHtml(state.eightLineMessages[2])}" />
        <input id="txt8LineMsg4" maxlength="20" value="${escapeHtml(state.eightLineMessages[3])}" />
        <input id="txt8LineInstr1" maxlength="20" value="${escapeHtml(state.eightLineInstructions[0])}" />
        <input id="txt8LineInstr2" maxlength="20" value="${escapeHtml(state.eightLineInstructions[1])}" />
        <input id="txt8LineInstr3" maxlength="20" value="${escapeHtml(state.eightLineInstructions[2])}" />
        <input id="txt8LineInstr4" maxlength="20" value="${escapeHtml(state.eightLineInstructions[3])}" />`;
    const separate = state.sysMsgSeparatePanels === true;
    const fieldsHtml = separate
      ? is8
        ? eightHtml
        : singleHtml
      : `${singleHtml}\n        ${eightHtml}`;
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <input id="rblLines_0" type="radio" name="rblLines" ${is8 ? '' : 'checked'} onclick="window.__switchSysMsgMode('Single Line', this)" />
        <input id="rblLines_1" type="radio" name="rblLines" ${is8 ? 'checked' : ''} onclick="window.__switchSysMsgMode('8 Line', this)" />
        <div id="sysMsgFields">${fieldsHtml}</div>
        <span id="lblMsg"></span>
        <button id="btnSave" type="button" onclick="window.__saveSysMsg()">Save</button>
        <script>
          const __sysMsgSingleHtml = ${JSON.stringify(singleHtml)};
          const __sysMsgEightHtml = ${JSON.stringify(eightHtml)};
          const __sysMsgSeparate = ${JSON.stringify(separate)};
          window.__switchSysMsgMode = async (mode, el) => {
            window.__fireBeginRequest(el);
            await fetch('/__action?name=sysMsgModeSwitch&mode=' + encodeURIComponent(mode));
            if (__sysMsgSeparate) {
              document.getElementById('sysMsgFields').innerHTML =
                mode === '8 Line' ? __sysMsgEightHtml : __sysMsgSingleHtml;
            }
            window.__fireEndRequest(null);
          };
          window.__saveSysMsg = async () => {
            const params = new URLSearchParams({ name: 'saveSysMsg' });
            for (const input of document.querySelectorAll('input[id^="txt"]')) {
              params.set(input.id, input.value);
            }
            await fetch('/__action?' + params);
            const msgEl = document.getElementById('lblMsg');
            if (msgEl) {
              msgEl.textContent = 'System Messages Saved';
            }
            window.__fireEndRequest(null);
          };
        </script>
      </body></html>`,
    };
  }

  if (pathname === '/Relays.aspx') {
    const trackerHtml = state.trackerEnabled
      ? `<input id="chkAddlRelaysTracker_1" type="checkbox"${state.tracker1Enabled ? ' checked' : ''} onclick="window.__toggleTracker()" />
        <input id="chkAddlRelaysTracker_2" type="checkbox"${state.tracker2Enabled ? ' checked' : ''} onclick="window.__toggleTracker()" />`
      : '';
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        ${trackerHtml}
        <div id="relayRows"></div>
        <span id="lblMsg"></span>
        <button id="btnSave" type="button" onclick="window.__saveRelays()">Save</button>
        <script>
          const __relayData = ${JSON.stringify(
            Object.fromEntries(
              Object.entries(state.relays).map(([k, row]) => [
                k,
                {
                  ...row,
                  holdOpen: state.holdOpenSlots.some((s) => Boolean(s.relays[k])),
                },
              ]),
            ),
          )};
          const __trackerMaster = ${JSON.stringify(state.trackerEnabled)};
          let __t1 = ${JSON.stringify(state.tracker1Enabled)};
          let __t2 = ${JSON.stringify(state.tracker2Enabled)};
          const esc = (s) => String(s).replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;');
          function renderRelays() {
            const idxs = [0, 1, 2];
            if (__trackerMaster && __t2) { for (let i = 3; i <= 10; i++) idxs.push(i); }
            if (__trackerMaster && __t1) { for (let i = 11; i <= 18; i++) idxs.push(i); }
            let html = '';
            for (const i of idxs) {
              const r = __relayData[i] || { header: String(i), holdOpen: false, description: 'Relay ' + i, time: '' };
              html += '<input id="txtRelay_' + i + '_Hdr" value="' + esc(r.header) + '" />';
              html += '<input id="txtRelayDescription_' + i + '" value="' + esc(r.description) + '" />';
              // Tracker rows have neither a hold-open indicator nor a time field on the real portal.
              if (i <= 2) {
                html += '<input id="chkRelayHoldOpen_' + i + '" type="checkbox"' + (r.holdOpen ? ' checked' : '') + ' disabled />';
                html += '<input id="txtRelayTime_' + i + '" value="' + esc(r.time) + '" />';
              }
            }
            document.getElementById('relayRows').innerHTML = html;
          }
          function collectRelays() {
            const p = new URLSearchParams({ name: 'saveRelays' });
            const t1El = document.getElementById('chkAddlRelaysTracker_1');
            const t2El = document.getElementById('chkAddlRelaysTracker_2');
            if (t1El) p.set('t1', t1El.checked ? '1' : '0');
            if (t2El) p.set('t2', t2El.checked ? '1' : '0');
            for (let i = 0; i <= 18; i++) {
              const desc = document.getElementById('txtRelayDescription_' + i);
              if (!desc) continue;
              const hdr = document.getElementById('txtRelay_' + i + '_Hdr');
              const hold = document.getElementById('chkRelayHoldOpen_' + i);
              const time = document.getElementById('txtRelayTime_' + i);
              const row = {
                header: hdr ? hdr.value : String(i),
                holdOpen: Boolean(hold && hold.checked),
                description: desc.value,
                time: time ? time.value : '',
              };
              __relayData[i] = row;
              p.set('r_' + i + '_hdr', row.header);
              p.set('r_' + i + '_hold', row.holdOpen ? '1' : '0');
              p.set('r_' + i + '_desc', row.description);
              if (time) p.set('r_' + i + '_time', row.time);
            }
            return p;
          }
          window.__toggleTracker = async () => {
            const t1El = document.getElementById('chkAddlRelaysTracker_1');
            const t2El = document.getElementById('chkAddlRelaysTracker_2');
            __t1 = Boolean(t1El && t1El.checked);
            __t2 = Boolean(t2El && t2El.checked);
            renderRelays();
            window.__fireEndRequest(null);
          };
          window.__saveRelays = async () => {
            await fetch('/__action?' + collectRelays());
            const msgEl = document.getElementById('lblMsg');
            if (msgEl) {
              msgEl.textContent = 'Relays Saved';
            }
            window.__fireEndRequest(null);
          };
          renderRelays();
        </script>
      </body></html>`,
    };
  }

  if (pathname === '/FacilityCodes.aspx') {
    if (state.seedFacilityCodes !== undefined) {
      const fc = state.seedFacilityCodes;
      const inputs = fc.codes
        .map((c) => `<input id="txtFC_${c.index}" value="${escapeHtml(c.value)}" />`)
        .join('\n        ');
      return {
        status: 200,
        headers: DEFAULT_HEADERS,
        body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <input id="chkEnableFacilityCode" type="checkbox"${fc.enabled ? ' checked' : ''} onclick="window.__saveFc()" />
        ${inputs}
        <button id="btnSave" type="button" onclick="window.__saveFc()">Save</button>
        <script>
          const __fcIdxs = ${JSON.stringify(fc.codes.map((c) => c.index))};
          window.__saveFc = async () => {
            const codes = __fcIdxs.map((idx) => ({
              index: idx,
              value: document.getElementById('txtFC_' + idx).value,
            }));
            const p = new URLSearchParams({
              name: 'saveFacilityCodes',
              enabled: document.getElementById('chkEnableFacilityCode').checked ? '1' : '0',
              codes: JSON.stringify(codes),
            });
            await fetch('/__action?' + p);
            window.__fireEndRequest(null);
          };
        </script>
      </body></html>`,
      };
    }
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <input id="chkEnableFacilityCode" type="checkbox"${state.facilityCodesEnabled ? ' checked' : ''} onclick="window.__saveFc()" />
        <input id="txtFC_1" value="${escapeHtml(state.facilityCode1)}" />
        <button id="btnSave" type="button" onclick="window.__saveFc()">Save</button>
        <script>
          window.__saveFc = async () => {
            const p = new URLSearchParams({
              name: 'saveFacilityCodes',
              enabled: document.getElementById('chkEnableFacilityCode').checked ? '1' : '0',
              fc1: document.getElementById('txtFC_1').value,
            });
            await fetch('/__action?' + p);
            window.__fireEndRequest(null);
          };
        </script>
      </body></html>`,
    };
  }

  if (pathname === '/RelayElevator.aspx') {
    if (state.seedRelayElevator !== undefined) {
      const mat = state.seedRelayElevator.matrix;
      const visibleRelayKeys = Object.keys(mat)
        .filter((r) => isRelayControlVisible(state, Number(r)))
        .sort((a, b) => Number(a) - Number(b));
      const chks = visibleRelayKeys
        .flatMap((r) => {
          const row = mat[Number(r)] ?? {};
          return Object.keys(row)
            .sort((a, b) => Number(a) - Number(b))
            .map(
              (e) =>
                `<input id="chk_${r}_${e}" type="checkbox"${row[Number(e)] ? ' checked' : ''} />`,
            );
        })
        .join('');
      return {
        status: 200,
        headers: DEFAULT_HEADERS,
        body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        ${chks}
        <button id="btnSave" type="button" onclick="window.__saveRelElev()">Save</button>
        <script>
          const __mat = ${JSON.stringify(mat)};
          window.__saveRelElev = async () => {
            const next = {};
            for (const r of Object.keys(__mat)) {
              next[r] = {};
              for (const e of Object.keys(__mat[r])) {
                const el = document.getElementById('chk_' + r + '_' + e);
                next[r][e] = el ? el.checked : Boolean(__mat[r][e]);
              }
            }
            const p = new URLSearchParams({ name: 'saveRelayElevator', matrix: JSON.stringify(next) });
            await fetch('/__action?' + p);
            window.__fireEndRequest(null);
          };
        </script>
      </body></html>`,
      };
    }
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <input id="chk_0_1" type="checkbox"${state.relayElevator01 ? ' checked' : ''} />
        <button id="btnSave" type="button" onclick="window.__saveRelElev()">Save</button>
        <script>
          window.__saveRelElev = async () => {
            const p = new URLSearchParams({
              name: 'saveRelayElevator',
              chk01: document.getElementById('chk_0_1').checked ? '1' : '0',
            });
            await fetch('/__action?' + p);
            window.__fireEndRequest(null);
          };
        </script>
      </body></html>`,
    };
  }

  if (pathname === '/Preferences.aspx') {
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <input id="txtHistoryEntries" value="100" />
        <button id="btnSave" type="button" onclick="window.__fireEndRequest(null)">Save</button>
      </body></html>`,
    };
  }

  if (pathname === '/EntrySystemChangePhoneMC.aspx') {
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <form method="POST" action="/EntrySystemChangePhoneMC.aspx">
          <input id="txtExistingPhone" /><input id="txtExistingMasterCode" />
          <input id="txtNewPhone" /><input id="txtNewMasterCode" />
          <input id="txtLoginID" /><input id="txtPassword" />
          <span id="lblMsg"></span>
          <button id="btnChangePhoneMC" type="submit">Change</button>
        </form>
      </body></html>`,
    };
  }

  if (pathname === '/ResetLastTransactionAddress.aspx') {
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <form method="POST" action="/ResetLastTransactionAddress.aspx">
          <input id="txtPhone" /><input id="txtMasterCode" />
          <span id="lblMsg"></span>
          <button id="btnReset" type="submit">Reset</button>
        </form>
      </body></html>`,
    };
  }

  return { status: 404, headers: DEFAULT_HEADERS, body: 'Not Found' };
}

function applyHoldOpenUpdate(
  state: MockPortalState,
  slots: MockPortalState['holdOpenSlots'],
): void {
  state.holdOpenSlots = slots;
  state.holdOpenBeginTime = undefined;
  state.holdOpenEndTime = undefined;
  for (let i = 0; i <= 18; i++) {
    const existing = state.relays[i];
    const derivedHold = slots.some((s) => Boolean(s.relays[String(i)]));
    if (existing) {
      existing.holdOpen = derivedHold;
    } else if (derivedHold) {
      state.relays[i] = {
        header: String(i),
        holdOpen: true,
        description: `Relay ${i}`,
        time: '',
      };
    }
  }
}

/** Starts a local mock DoorKing DK Cloud server on `127.0.0.1:0`. */
export async function startMockPortal(): Promise<MockPortalServer> {
  const state = createInitialState();
  const sessionDirs = new Map<string, SessionDirectorySnapshot>();
  let nextSessionId = 1;
  const readSessionCookie = (req: http.IncomingMessage): string => {
    const header = req.headers.cookie ?? '';
    const match = /(?:^|;\s*)dk_mock_sess=([^;]+)/.exec(header);
    return match?.[1] ?? 'default';
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (pathname === '/__action') {
      const name = url.searchParams.get('name') ?? '';
      state.actions.push(name);
      if (name === 'openAddResident') {
        state.addResidentModalOpened = true;
      } else if (name === 'sendOk') {
        state.sendOkClicked = true;
      } else if (name === 'sysMsgModeSwitch') {
        state.sysMsgModeSwitched = true;
        const mode = url.searchParams.get('mode');
        if (mode === 'Single Line' || mode === '8 Line') {
          state.sysMsgModeSwitches.push(mode);
        }
      } else if (name === 'saveSysMsg') {
        state.sysMsgSaveClicked = true;
        if (url.searchParams.has('txtSingleLineMessage')) {
          state.singleLineMessage = url.searchParams.get('txtSingleLineMessage') ?? '';
        }
        if (url.searchParams.has('txtSingleLineInstructions')) {
          state.singleLineInstructions = url.searchParams.get('txtSingleLineInstructions') ?? '';
        }
        if (url.searchParams.has('txt8LineMsg1')) {
          state.eightLineMessages = [
            url.searchParams.get('txt8LineMsg1') ?? '',
            url.searchParams.get('txt8LineMsg2') ?? '',
            url.searchParams.get('txt8LineMsg3') ?? '',
            url.searchParams.get('txt8LineMsg4') ?? '',
          ];
        }
        if (url.searchParams.has('txt8LineInstr1')) {
          state.eightLineInstructions = [
            url.searchParams.get('txt8LineInstr1') ?? '',
            url.searchParams.get('txt8LineInstr2') ?? '',
            url.searchParams.get('txt8LineInstr3') ?? '',
            url.searchParams.get('txt8LineInstr4') ?? '',
          ];
        }
      } else if (name === 'saveSysInfo') {
        const nextTracker = url.searchParams.get('trackerEnabled') === '1';
        state.trackerEnabled = nextTracker;
        if (!nextTracker && state.trackerOffClearsChildren) {
          state.tracker1Enabled = false;
          state.tracker2Enabled = false;
        }
        if (state.seedSysInfo !== undefined) {
          state.seedSysInfo = {
            ...state.seedSysInfo,
            trackerEnabled: nextTracker,
            talkTime: url.searchParams.get('talkTime') ?? state.seedSysInfo.talkTime,
            antiPassBackEnabled: url.searchParams.get('antiPassBackEnabled') === '1',
            serviceType: url.searchParams.get('serviceType') ?? state.seedSysInfo.serviceType,
            areaCodes: url.searchParams.get('areaCodes') ?? state.seedSysInfo.areaCodes,
            dialFirst: url.searchParams.get('dialFirst') ?? state.seedSysInfo.dialFirst,
            transactionsEnabled: url.searchParams.get('transactionsEnabled') === '1',
            interfaceWith: url.searchParams.get('interfaceWith') === '1',
            multipleSystems: url.searchParams.get('multipleSystems') === '1',
            baudRate: url.searchParams.get('baudRate') ?? state.seedSysInfo.baudRate,
            timeZone: url.searchParams.get('timeZone') ?? state.seedSysInfo.timeZone,
            relays: state.seedSysInfo.relays.map((r) => {
              const i = r.relayIndex;
              const readTone = (param: string, fallback: string) => {
                const raw = url.searchParams.get(param);
                if (raw === null) return fallback;
                return raw === '' ? ' ' : raw;
              };
              return {
                ...r,
                momentary: readTone(`mom${i}`, r.momentary),
                hold: readTone(`hold${i}`, r.hold),
                release: readTone(`rel${i}`, r.release),
                hold1Hr: readTone(`h1${i}`, r.hold1Hr),
              };
            }),
          };
        }
      } else if (name === 'saveApb' && state.seedApb !== undefined) {
        state.seedApb = {
          ...state.seedApb,
          mode: url.searchParams.get('mode') ?? state.seedApb.mode,
          recordFacilityCounterEvery:
            url.searchParams.get('every') ?? state.seedApb.recordFacilityCounterEvery,
          resyncAllDevices: url.searchParams.get('resyncAll') === '1',
          enableResyncList: url.searchParams.get('enableResyncList') === '1',
          resyncList: [
            url.searchParams.get('rl1') ?? '',
            url.searchParams.get('rl2') ?? '',
            url.searchParams.get('rl3') ?? '',
            url.searchParams.get('rl4') ?? '',
            url.searchParams.get('rl5') ?? '',
          ],
          resetFacilityCounter: url.searchParams.get('resetFc') === '1',
          facilityCounter: url.searchParams.get('fc') ?? '',
          enableScheduledResyncAll: url.searchParams.get('schedAll') === '1',
          scheduledResyncDays: {
            sun: url.searchParams.get('sun') === '1',
            mon: url.searchParams.get('mon') === '1',
            tue: url.searchParams.get('tue') === '1',
            wed: url.searchParams.get('wed') === '1',
            thu: url.searchParams.get('thu') === '1',
            fri: url.searchParams.get('fri') === '1',
            sat: url.searchParams.get('sat') === '1',
          },
          ...(() => {
            const rawIn = url.searchParams.get('relaysIn');
            const rawOut = url.searchParams.get('relaysOut');
            return {
              relaysIn:
                rawIn !== null
                  ? {
                      ...state.seedApb.relaysIn,
                      ...(JSON.parse(rawIn) as Record<number, boolean>),
                    }
                  : state.seedApb.relaysIn,
              relaysOut:
                rawOut !== null
                  ? {
                      ...state.seedApb.relaysOut,
                      ...(JSON.parse(rawOut) as Record<number, boolean>),
                    }
                  : state.seedApb.relaysOut,
            };
          })(),
          scheduledResyncTime: url.searchParams.get('time') ?? '',
        };
      } else if (name === 'saveHoldOpen') {
        const raw = url.searchParams.get('slots');
        if (raw !== null) {
          applyHoldOpenUpdate(state, JSON.parse(raw) as MockPortalState['holdOpenSlots']);
        }
      } else if (name === 'saveSecurityLevel') {
        const key = url.searchParams.get('key');
        const raw = url.searchParams.get('rec');
        if (key !== null && raw !== null) {
          const parsed = JSON.parse(raw) as MockPortalState['securityLevels'][string];
          const prevRelays = state.securityLevels[key]?.relays ?? {};
          state.securityLevels[key] = {
            ...parsed,
            relays: { ...prevRelays, ...(parsed.relays ?? {}) },
          };
        }
      } else if (name === 'saveRelays') {
        const nextT1 = url.searchParams.has('t1')
          ? url.searchParams.get('t1') === '1'
          : state.tracker1Enabled;
        const nextT2 = url.searchParams.has('t2')
          ? url.searchParams.get('t2') === '1'
          : state.tracker2Enabled;
        const enablingT1 = !state.tracker1Enabled && nextT1;
        const enablingT2 = !state.tracker2Enabled && nextT2;
        const disablingT1 = state.tracker1Enabled && !nextT1;
        const disablingT2 = state.tracker2Enabled && !nextT2;
        state.tracker1Enabled = nextT1;
        state.tracker2Enabled = nextT2;
        for (let i = 0; i <= 18; i++) {
          if (!url.searchParams.has(`r_${i}_desc`)) {
            continue;
          }
          const prev = state.relays[i] ?? {
            header: String(i),
            holdOpen: false,
            description: `Relay ${i}`,
            time: '',
          };
          const derivedHold = state.holdOpenSlots.some((s) => Boolean(s.relays[String(i)]));
          state.relays[i] = {
            header: url.searchParams.get(`r_${i}_hdr`) ?? prev.header,
            holdOpen: derivedHold,
            description: url.searchParams.get(`r_${i}_desc`) ?? prev.description,
            time: url.searchParams.get(`r_${i}_time`) ?? prev.time,
          };
        }
        if (enablingT1 && state.relays[1]) {
          state.relays[1].time = '00';
        }
        if (enablingT2 && state.relays[2]) {
          state.relays[2].time = '00';
        }
        if (disablingT2) {
          for (let i = 3; i <= 10; i++) {
            const prev = state.relays[i] ?? {
              header: String(i),
              holdOpen: false,
              description: `Relay ${i}`,
              time: '',
            };
            state.relays[i] = { ...prev, description: `Relay ${i}` };
          }
        }
        if (disablingT1) {
          for (let i = 11; i <= 18; i++) {
            const prev = state.relays[i] ?? {
              header: String(i),
              holdOpen: false,
              description: `Relay ${i}`,
              time: '',
            };
            state.relays[i] = { ...prev, description: `Relay ${i}` };
          }
        }
      } else if (name === 'getTrackerState') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            trackerEnabled: state.trackerEnabled,
            tracker1Enabled: state.tracker1Enabled,
            tracker2Enabled: state.tracker2Enabled,
          }),
        );
        return;
      } else if (name === 'getHolidayMode') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(state.holidaysForSecurityLevels ? '1' : '0');
        return;
      } else if (name === 'toggleHolidayMode') {
        state.holidaysForSecurityLevels = url.searchParams.get('enabled') === '1';
      } else if (name === 'saveHolidays') {
        state.holidaysForSecurityLevels = url.searchParams.get('enabled') === '1';
        const rowsRaw = url.searchParams.get('rows');
        if (rowsRaw !== null) {
          state.holidays = JSON.parse(rowsRaw) as MockPortalState['holidays'];
        }
      } else if (name === 'saveFacilityCodes') {
        state.facilityCodesEnabled = url.searchParams.get('enabled') === '1';
        const codesRaw = url.searchParams.get('codes');
        if (codesRaw !== null && state.seedFacilityCodes !== undefined) {
          state.seedFacilityCodes = {
            enabled: state.facilityCodesEnabled,
            codes: JSON.parse(codesRaw) as FacilityCodesConfig['codes'],
          };
        } else {
          state.facilityCode1 = url.searchParams.get('fc1') ?? '';
        }
      } else if (name === 'saveRelayElevator') {
        const matRaw = url.searchParams.get('matrix');
        if (matRaw !== null) {
          state.seedRelayElevator = {
            matrix: JSON.parse(matRaw) as RelayElevatorMatrix['matrix'],
          };
        } else {
          state.relayElevator01 = url.searchParams.get('chk01') === '1';
        }
      } else if (name === 'saveElevatorRefs') {
        const refsRaw = url.searchParams.get('refs');
        if (refsRaw !== null) {
          state.seedElevatorRefs = JSON.parse(refsRaw) as ElevatorReferenceEntry[];
        } else {
          state.elevatorRef1Text = url.searchParams.get('txt1') ?? '';
          state.elevatorRef1Elev1 = url.searchParams.get('chk11') === '1';
          state.elevatorRef4Text = url.searchParams.get('txt4') ?? '';
          state.elevatorRef4Elev2 = url.searchParams.get('chk42') === '1';
        }
      } else if (name === 'searchExit') {
        state.searchExitCount += 1;
      } else if (name.startsWith('relay:')) {
        state.relayEvents.push(name);
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }

    if (pathname === '/__directory' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const parsed = JSON.parse(
          Buffer.concat(chunks).toString('utf8'),
        ) as SessionDirectorySnapshot;
        const sessId = readSessionCookie(req);
        const snap: SessionDirectorySnapshot = {};
        if (Array.isArray(parsed.residentRows)) {
          snap.residentRows = parsed.residentRows;
        }
        if (Array.isArray(parsed.vendorRows)) {
          snap.vendorRows = parsed.vendorRows;
        }
        if (Array.isArray(parsed.residentDevices)) {
          snap.residentDevices = parsed.residentDevices;
        }
        if (Array.isArray(parsed.vendorDevices)) {
          snap.vendorDevices = parsed.vendorDevices;
        }
        sessionDirs.set(sessId, snap);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      });
      return;
    }

    if (pathname === '/' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const params = new URLSearchParams(body);
        if (params.get('user') === 'testuser' && params.get('pass') === 'testpass') {
          const sessId = String(nextSessionId++);
          res.writeHead(302, {
            Location: '/EntrySystemManager.aspx',
            'Set-Cookie': `dk_mock_sess=${sessId}; Path=/; HttpOnly; SameSite=Lax`,
          });
          res.end();
          return;
        }
        res.writeHead(200, DEFAULT_HEADERS);
        res.end(renderLoginPage('Invalid user ID or password.'));
      });
      return;
    }

    if (pathname === '/EntrySystemChangePhoneMC.aspx' && req.method === 'POST') {
      res.writeHead(200, DEFAULT_HEADERS);
      res.end(
        `<!DOCTYPE html><html><body><span id="lblMsg">Updated phone and master code.</span></body></html>`,
      );
      return;
    }

    if (pathname === '/ResetLastTransactionAddress.aspx' && req.method === 'POST') {
      res.writeHead(200, DEFAULT_HEADERS);
      res.end(
        `<!DOCTYPE html><html><body><span id="lblMsg">Transaction address reset.</span></body></html>`,
      );
      return;
    }

    if (pathname === '/' || pathname.toLowerCase() === '/login.aspx') {
      res.writeHead(200, DEFAULT_HEADERS);
      res.end(renderLoginPage());
      return;
    }

    if (pathname === '/EntrySystemManager.aspx' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const isTopLevel = params.get('__mockTopLevel') === '1';
        const hasSys = (params.get('hdnEntrySystemID') ?? '').trim() !== '';
        if (isTopLevel && !hasSys) {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(
            '1|#||4|500|error|500|An unknown error occurred while processing the request on the server.|',
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('1|#||4|0|updatePanel|upMain||');
      });
      return;
    }

    if (pathname === '/EntrySystemStatistics.aspx') {
      const sessId = readSessionCookie(req);
      const synced = sessionDirs.get(sessId);
      const resRows = synced?.residentRows ?? state.residentRows;
      const venRows = synced?.vendorRows ?? state.vendorRows;
      const resDevs = synced?.residentDevices ?? state.residentDevices;
      const venDevs = synced?.vendorDevices ?? state.vendorDevices;
      const residentsCount = resRows ? resRows.length : 2;
      const vendorsCount = venRows ? venRows.length : 1;
      const devicesCount = (resDevs ? resDevs.length : 4) + (venDevs ? venDevs.length : 1);
      res.writeHead(200, DEFAULT_HEADERS);
      res.end(
        `<!DOCTYPE html><html><head><title>EntrySystemStatistics</title></head><body>` +
          `<input id="txtResidents" value="${residentsCount}" />` +
          `<input id="txtVendors" value="${vendorsCount}" />` +
          `<input id="txtEntryCodes" value="0" />` +
          `<input id="txtDirectoryCodes" value="${residentsCount + vendorsCount}" />` +
          `<input id="txtAssignedDevices" value="${devicesCount}" />` +
          `<input id="txtMassEnabled" value="0" />` +
          `<input id="txtAreaCodes" value="0" />` +
          `</body></html>`,
      );
      return;
    }

    if (pathname === '/EntrySystemManager.aspx') {
      const sessId = readSessionCookie(req);
      res.writeHead(200, DEFAULT_HEADERS);
      res.end(renderMainPage(state, sessionDirs.get(sessId)));
      return;
    }

    const popup = renderPopup(pathname, state);
    res.writeHead(popup.status, popup.headers);
    res.end(popup.body);
  });

  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => resolve());
  await promise;

  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    state,
    reset: () => {
      sessionDirs.clear();
      for (const key of Object.keys(state) as Array<keyof MockPortalState>) {
        delete state[key];
      }
      Object.assign(state, createInitialState());
    },
    close: async () => {
      const done = Promise.withResolvers<void>();
      server.close(() => done.resolve());
      await done.promise;
    },
  };
}

/**
 * Launches headless Chromium for tests with Chromium's OS sandbox enabled (no fallback)
 * and `--host-resolver-rules` pinned to the mock portal host (`127.0.0.1` by default).
 */
export async function launchTestBrowser(baseUrl = 'http://127.0.0.1'): Promise<Browser> {
  return DoorKingSession.launchBrowser({ baseUrl, sandbox: true });
}

/** Logs a fresh {@link DoorKingSession} into the given mock portal server. */
export async function openMockSession(
  browser: Browser,
  baseUrl: string,
  timeoutMs = 5000,
  contract: PortalContract = SYNTHETIC_PORTAL_CONTRACT,
): Promise<DoorKingSession> {
  const context = await DoorKingSession.createContext(browser, { baseUrl });
  return DoorKingSession.loginOnContext(context, {
    browser,
    username: 'testuser',
    password: 'testpass',
    baseUrl,
    timeoutMs,
    contract,
    ownsBrowser: false,
  });
}
