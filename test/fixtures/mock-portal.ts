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
import type { SessionLogEntry } from '../../src/sdk/types.ts';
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
  /** Optional override for `grdSendData` columns on `SendData.aspx`. */
  sendGridColumns?: string[];
  /** Optional override for `grdSendData` rows on `SendData.aspx`. */
  sendGridRows?: Array<Record<string, unknown>>;
  /** Optional page size enabling paging on `grdSendData`. */
  sendGridPageSize?: number;
  /** When `true`, paging to the last page of `grdSendData` acknowledges postback while staying put. */
  sendGridStalledLastPage?: boolean;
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
        session: '12-30-001',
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
    nextDataCommSessionId: '12-30-002',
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
      window.$find = (id) => window.__grids[id] || null;
      window.__registerGrid = (id, cols, rows, options = {}) => {
        const table = document.getElementById(id);
        const pageSize = options.pageSize || 0;
        const pageCount = pageSize > 0 ? Math.max(1, Math.ceil(rows.length / pageSize)) : 1;
        let currentPage = options.initialPage || 0;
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
            const stall = Boolean(options.stalledLastPage) && idx === pageCount - 1 && pageCount > 1;
            if (!stall) {
              currentPage = idx;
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
  yesId: string,
  label: string,
  confirmText: string,
  state: MockPortalState,
): string {
  const hasDialog = state.deviceDeleteDialog !== false;
  const hasPanel = Boolean(state.deviceDeletePanel);
  const body = hasPanel
    ? `document.getElementById('${yesId}').style.display='inline-block'; window.__fireEndRequest(null);`
    : `window.__delDevice('${tab}'); window.__fireEndRequest(null);`;
  const onclick = hasDialog ? `if (confirm('${confirmText}')) { ${body} }` : body;
  return [
    `<button id="${buttonId}" type="button" onclick="${onclick}">${label}</button>`,
    `<input id="${yesId}" type="button" value="Yes" style="display:none" onclick="window.__delDevice('${tab}'); this.style.display='none'; window.__fireEndRequest(null);" />`,
  ].join('\n      ');
}

function renderMainPage(state: MockPortalState): string {
  const specialKey = `rk'1"2\\3]`;
  const residentDeviceDelete = renderDeviceDeleteControls(
    'resident',
    'tc_tpResidents_btn_Resident_DeviceDelete',
    'tc_tpResidents_btnNonEnabledDeviceDelete_Yes',
    'Del Dev',
    'Delete device?',
    state,
  );
  const vendorDeviceDelete = renderDeviceDeleteControls(
    'vendor',
    'tc_tpVendors_btn_Vendor_DeviceDelete',
    'tc_tpVendors_btnNonEnabledDeviceDelete_Yes',
    'Del VDev',
    'Delete vendor device?',
    state,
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
  <input id="hdnEntrySystemID" type="hidden" value="10001" />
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
    <button id="btn_Resident_Add" type="button" onclick="window.__startAddOwner('resident'); fetch('/__action?name=openAddResident'); window.__fireEndRequest(null);">Add</button>
    <button id="btn_Resident_Search" type="button" onclick="document.getElementById('search-panel').style.display='block'; window.__fireEndRequest(null);">Search</button>
    <button id="btn_Resident_Settings" type="button" onclick="window.__fireEndRequest(null);">Settings</button>
    <button id="btn_Resident_DevAdd" type="button" onclick="window.__fireEndRequest(null);">Add Device</button>
    <input id="txtResidentHeader" value="Resident" />
    <input id="txtVendorHeader" value="Vendor" />
    <button id="btnResidentSettingsSave" type="button" onclick="window.__fireEndRequest(null);">Save Settings</button>
    <button id="btnResidentSettingsClose" type="button" onclick="window.__fireEndRequest(null);">Close</button>

    <div id="tab-resident">
      <span id="tc_tpResidents_lblResidentsMsg"></span>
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
      <button id="tc_tpResidents_btn_Resident_Save" type="button" onclick="window.__saveOwner('resident'); fetch('/__action?name=saveResident'); window.__fireEndRequest(null);">Save</button>
      <button id="tc_tpResidents_btn_Resident_Cancel" type="button" onclick="window.__cancelOwner('resident'); window.__fireEndRequest(null);">Cancel</button>
      <button id="tc_tpResidents_btn_Resident_Delete" type="button" onclick="if (confirm('Delete resident?')) { window.__delOwner('resident'); fetch('/__action?name=deleteResident'); if (window.__postDeleteAlert) { alert(window.__postDeleteAlert); } window.__fireEndRequest(null); }">Delete</button>
      <table id="tc_tpResidents_grdResidentDeviceList"><tbody data-ig="x:rdev|mkr:rows"></tbody></table>
    </div>

    <div id="tab-vendor" style="display:none">
      <span id="tc_tpVendors_lblVendorsMsg"></span>
      <table id="tc_tpVendors_grdVendors"><tbody data-ig="x:ven|mkr:rows"></tbody></table>
      <input id="tc_tpVendors_txtVendor_Name" />
      <input id="tc_tpVendors_txtVendor_DirectoryCode" maxlength="4" />
      <input id="tc_tpVendors_txtVendor_EntryCode" />
      <input id="tc_tpVendors_txtVendor_SecurityLevel" />
      <input id="tc_tpVendors_txtVendor_Floor" maxlength="50" />
      <input id="tc_tpVendors_txtVendor_ElevatorRef" />
      <input id="tc_tpVendors_txtVendor_Notes" />
      <input id="tc_tpVendors_txtVendor_DeviceAdd" maxlength="5" />
      <input id="tc_tpVendors_txtVendor_DeviceNote" maxlength="80" />
      <button id="tc_tpVendors_btn_Vendor_DeviceAdd" type="button" onclick="window.__addDevice('vendor'); window.__fireEndRequest(null);">Add VDev</button>
      ${vendorDeviceDelete}
      <button id="tc_tpVendors_btn_Vendor_Save" type="button" onclick="window.__saveOwner('vendor'); fetch('/__action?name=saveVendor'); window.__fireEndRequest(null);">Save V</button>
      <button id="tc_tpVendors_btn_Vendor_Cancel" type="button" onclick="window.__cancelOwner('vendor'); window.__fireEndRequest(null);">Cancel V</button>
      <button id="tc_tpVendors_btn_Vendor_Delete" type="button" onclick="if (confirm('Delete vendor?')) { window.__delOwner('vendor'); fetch('/__action?name=deleteVendor'); if (window.__postDeleteAlert) { alert(window.__postDeleteAlert); } window.__fireEndRequest(null); }">Delete V</button>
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

  <div id="view-sysinfo" style="display:none">
    <select id="ddlSysInfoMemory"><option value="1" selected>100</option></select>
    <input id="txtSysInfoTalkTime" value="1:00" />
    <select id="ddlSysInfoDigitsInDirCode"><option value="4" selected>4</option></select>
    <input id="chkSysInfoAntiPassBack" type="checkbox" />
    <select id="ddlSysInfoServiceType"><option value="1" selected>IP</option></select>
    <select id="ddlSysInfoModelNumber"><option value="1835" selected>1835</option></select>
    <select id="ddlSysInfoAreaCodes"><option value="10" selected>10 Area Codes</option></select>
    <input id="txtSysInfoDialFirst" value="" />
    <input id="chkSysInfoTransactions" type="checkbox" checked />
    <input id="chkSysInfoInterfaceWith" type="checkbox" />
    <input id="chkSysInfoTracker" type="checkbox" />
    <input id="chkSysInfoMultipleSystems" type="checkbox" />
    <select id="ddlSysInfoBaudRate"><option value="9600" selected>9600</option></select>
    <select id="ddlSysInfoTimeZone"><option value="1" selected>CST</option></select>
    <input id="txtSysInfoMomentary_0" value="9" /><input id="txtSysInfoHold_0" value="8" /><input id="txtSysInfoRelease_0" value="7" /><input id="txtSysInfoHold1Hr_0" value="6" />
    <input id="chkSysInfoPostal0" type="checkbox" /><input id="chkSysInfoRotary0" type="checkbox" />
    <input id="txtSysInfoEntryCodeFrom0" value="" /><input id="txtSysInfoEntryCodeTo0" value="" />
    <input id="txtSysInfoMomentary_1" value="" /><input id="txtSysInfoHold_1" value="" /><input id="txtSysInfoRelease_1" value="" /><input id="txtSysInfoHold1Hr_1" value="" />
    <input id="chkSysInfoPostal1" type="checkbox" /><input id="chkSysInfoRotary1" type="checkbox" />
    <input id="txtSysInfoEntryCodeFrom1" value="" /><input id="txtSysInfoEntryCodeTo1" value="" />
    <input id="txtSysInfoMomentary_2" value="" /><input id="txtSysInfoHold_2" value="" /><input id="txtSysInfoRelease_2" value="" /><input id="txtSysInfoHold1Hr_2" value="" />
    <input id="chkSysInfoPostal2" type="checkbox" /><input id="chkSysInfoRotary2" type="checkbox" />
    <input id="txtSysInfoEntryCodeFrom2" value="" /><input id="txtSysInfoEntryCodeTo2" value="" />
    <button id="btn_SysInfo_Save" type="button" onclick="window.__fireEndRequest(null);">Save</button>
  </div>

  <div id="view-holdopen" style="display:none">
    <input id="txtHoldOpenBeginTime_1" value="08:00" />
    <input id="txtHoldOpenEndTime_1" value="17:00" />
    <input id="chkHoldOpen_Sun_1" type="checkbox" />
    <input id="chkHoldOpen_Mon_1" type="checkbox" checked />
    <input id="chkHoldOpen_Tue_1" type="checkbox" />
    <input id="chkHoldOpen_Wed_1" type="checkbox" />
    <input id="chkHoldOpen_Thu_1" type="checkbox" />
    <input id="chkHoldOpen_Fri_1" type="checkbox" />
    <input id="chkHoldOpen_Sat_1" type="checkbox" />
    <input id="chkHoldOpen_Relay_0_1" type="checkbox" checked />
    <button id="btn_HoldOpen_Save" type="button" onclick="window.__fireEndRequest(null);">Save</button>
  </div>

  <div id="view-security" style="display:none">
    <select id="ddlSecurityLevel" onchange="window.__fireEndRequest(null);">
      <option value="02" selected>02</option>
    </select>
    <button id="btn_SecurityLevel_TZ_1" type="button" value="TZ1" onclick="window.__fireEndRequest(null);">TZ1</button>
    <button id="btn_SecurityLevel_TZ_2" type="button" value="TZ2" onclick="window.__fireEndRequest(null);">TZ2</button>
    <button id="btn_SecurityLevel_TZ_3" type="button" value="TZ3" onclick="window.__fireEndRequest(null);">TZ3</button>
    <button id="btn_SecurityLevel_TZ_4" type="button" value="TZ4" onclick="window.__fireEndRequest(null);">TZ4</button>
    <input id="txtSecurityLevelDescription" value="Standard" />
    <input id="txtSecurityLevelBeginTime" value="00:00" />
    <input id="txtSecurityLevelEndTime" value="23:59" />
    <input id="chkSecurityLevelTime_Sun" type="checkbox" checked />
    <input id="chkSecurityLevelTime_Mon" type="checkbox" checked />
    <input id="chkSecurityLevelTime_Tue" type="checkbox" checked />
    <input id="chkSecurityLevelTime_Wed" type="checkbox" checked />
    <input id="chkSecurityLevelTime_Thu" type="checkbox" checked />
    <input id="chkSecurityLevelTime_Fri" type="checkbox" checked />
    <input id="chkSecurityLevelTime_Sat" type="checkbox" checked />
    <input id="chkSecurityLevelRelay_0" type="checkbox" checked />
    <button id="btn_SecurityLevel_Save" type="button" onclick="window.__fireEndRequest(null);">Save</button>
  </div>

  <div id="view-antipass" style="display:none">
    <select id="ddlTrueAntiPassBack"><option value="0" selected>Off</option></select>
    <select id="ddlRecordFacilityCounterEvery"><option value="0" selected>Never</option></select>
    <input id="chkResyncAllDevices" type="checkbox" />
    <input id="chkEnableResyncList" type="checkbox" />
    <input id="txtResyncList_1" value="" /><input id="txtResyncList_2" value="" /><input id="txtResyncList_3" value="" /><input id="txtResyncList_4" value="" /><input id="txtResyncList_5" value="" />
    <input id="chkResetFacilityCounter" type="checkbox" />
    <input id="txtFacilityCounter" value="" />
    <input id="chkEnableScheduledResyncAll" type="checkbox" />
    <input id="chkEnableScheduledResync_Sun" type="checkbox" /><input id="chkEnableScheduledResync_Mon" type="checkbox" /><input id="chkEnableScheduledResync_Tue" type="checkbox" /><input id="chkEnableScheduledResync_Wed" type="checkbox" /><input id="chkEnableScheduledResync_Thu" type="checkbox" /><input id="chkEnableScheduledResync_Fri" type="checkbox" /><input id="chkEnableScheduledResync_Sat" type="checkbox" />
    <input id="txtEnableScheduledResyncTime" value="" />
    <button id="btn_AntiPassBack_Save" type="button" onclick="window.__fireEndRequest(null);">Save</button>
  </div>

  <div id="view-transactions" style="display:none">
    <button id="btn_Transactions_Regular" type="button" onclick="window.__fireEndRequest(null);">Regular</button>
    <table id="grdTransactions"><tbody data-ig="x:tx|mkr:rows"></tbody></table>
  </div>

  <span id="lblMsg"></span>

  <script>
    const SPECIAL_KEY = "${specialKey.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}";
    window.__residentRows = [
      { ID: 'r1', Name: 'Alice', Hide: false, AreaCode: '555', Phone: '0101', DirectoryCode: '101', EntryCode: '1234', SecurityLevel: '02', DeviceType: 'C', Device: '', MultiDevice: ' ', Floor: '', ElevatorRefno: '', Notes: '', ExtraDevices: '' },
      { ID: SPECIAL_KEY, Name: 'Special', Hide: false, AreaCode: '555', Phone: '0102', DirectoryCode: '102', EntryCode: '5678', SecurityLevel: '02', DeviceType: 'C', Device: '', MultiDevice: ' ', Floor: '', ElevatorRefno: '', Notes: '', ExtraDevices: '' }
    ];
    window.__vendorRows = [
      { ID: 'v1', Name: 'Acme', DirectoryCode: '900', EntryCode: '4321', SecurityLevel: '02', DeviceType: 'C', Device: '', MultiDevice: ' ', Floor: '', ElevatorRefno: '', Notes: '', ExtraDevices: '' }
    ];
    window.__residentDevices = [
      { ResidentID: 'r1', DeviceID: 'rd1', DeviceType: 'C', Device: '12345', Notes: 'Gate card' },
      { ResidentID: 'r1', DeviceID: 'rd2', DeviceType: 'C', Device: '23456', Notes: 'Spare card 1' },
      { ResidentID: 'r1', DeviceID: 'rd3', DeviceType: 'C', Device: '34567', Notes: 'Spare card 2' },
      { ResidentID: SPECIAL_KEY, DeviceID: 'rd4', DeviceType: 'C', Device: '99999', Notes: 'Special card' }
    ];
    window.__vendorDevices = [{ VendorID: 'v1', DeviceID: 'vd1', DeviceType: 'C', Device: '54321', Notes: 'Vendor card' }];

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
    window.__ownerSeq = 10;
    window.__deviceSeq = 10;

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
      window.__registerGrid(m.deviceGridId, m.deviceCols, visible);
      const tbody = document.querySelector('#' + m.deviceGridId + ' tbody[data-ig*="mkr:rows"]');
      if (!tbody) return;
      tbody.innerHTML = '';
      for (const dev of visible) {
        const tr = document.createElement('tr');
        tr.setAttribute('data-rowkey', dev.DeviceID);
        const td = document.createElement('td');
        td.textContent = dev.Device;
        td.onclick = () => {
          window.__selectedDeviceId[tab] = dev.DeviceID;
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

    window.__renderOwnerGrid = (tab) => {
      const m = tabMeta(tab);
      window.__registerGrid(m.ownerGridId, m.ownerCols, m.ownerList);
      const tbody = document.querySelector('#' + m.ownerGridId + ' tbody[data-ig*="mkr:rows"]');
      if (!tbody) return;
      tbody.innerHTML = '';
      for (const owner of m.ownerList) {
        const tr = document.createElement('tr');
        tr.setAttribute('data-rowkey', owner.ID);
        const td = document.createElement('td');
        td.textContent = owner.Name;
        td.onclick = () => {
          window.__addingOwner[tab] = false;
          window.__selectedOwner = owner.ID === SPECIAL_KEY ? 'special' : owner.ID;
          window.__selectedOwnerId[tab] = owner.ID;
          window.__selectedDeviceId[tab] = '';
          fillOwnerForm(tab, owner);
          window.__renderDeviceGrid(tab, owner.ID);
          window.__fireEndRequest(null);
        };
        tr.appendChild(td);
        tbody.appendChild(tr);
      }
    };

    window.__startAddOwner = (tab) => {
      window.__addingOwner[tab] = true;
      window.__selectedOwnerId[tab] = '';
      window.__selectedDeviceId[tab] = '';
      fillOwnerForm(tab, null);
    };

    window.__saveOwner = (tab) => {
      const m = tabMeta(tab);
      if (window.__addingOwner[tab]) {
        const created = readOwnerForm(tab, null);
        m.ownerList.push(created);
        window.__addingOwner[tab] = false;
        window.__selectedOwnerId[tab] = created.ID;
        window.__renderOwnerGrid(tab);
        window.__renderDeviceGrid(tab, created.ID);
        return;
      }
      const ownerId = window.__selectedOwnerId[tab];
      if (!ownerId) return;
      const idx = m.ownerList.findIndex((item) => item.ID === ownerId);
      if (idx < 0) return;
      m.ownerList[idx] = readOwnerForm(tab, m.ownerList[idx]);
      window.__renderOwnerGrid(tab);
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
      owner.ExtraDevices = cards.slice(1).map((c) => (c.DeviceType || 'C') + '\\t\\t' + c.Device + ' ').join('');
    }
    for (const o of window.__residentRows) syncOwnerCards('resident', o.ID);
    for (const o of window.__vendorRows) syncOwnerCards('vendor', o.ID);

    window.__registerGrid('grdTransactions', ['SEQ','EntrySystemName','TranDate','TranTime','Event','Device','Name','Access','Relay','APB'], []);
    window.__renderOwnerGrid('resident');
    window.__renderDeviceGrid('resident', '');
    window.__renderOwnerGrid('vendor');
    window.__renderDeviceGrid('vendor', '');

    window.__showTab = (tab) => {
      document.getElementById('tab-resident').style.display = tab === 'resident' ? 'block' : 'none';
      document.getElementById('tab-vendor').style.display = tab === 'vendor' ? 'block' : 'none';
    };
    window.__addDevice = (tab) => {
      const m = tabMeta(tab);
      const ownerId = window.__selectedOwnerId[tab] || (tab === 'resident' ? 'r1' : 'v1');
      const device = document.getElementById(m.devId).value;
      const notes = document.getElementById(m.noteId).value;
      const selectedId = window.__selectedDeviceId[tab];
      if (selectedId) {
        const selected = m.deviceList.find((item) => item.DeviceID === selectedId && item[m.ownerKey] === ownerId);
        if (selected) {
          selected.Device = device;
          selected.Notes = notes;
          syncOwnerCards(tab, ownerId);
          window.__renderDeviceGrid(tab, ownerId);
          return;
        }
      }
      const existing = m.deviceList.find((item) => item[m.ownerKey] === ownerId && item.Device === device);
      if (existing) {
        existing.Notes = notes;
        syncOwnerCards(tab, ownerId);
        window.__renderDeviceGrid(tab, ownerId);
        return;
      }
      const rowId = tab + '_d' + (++window.__deviceSeq);
      const record = { DeviceID: rowId, DeviceType: 'C', Device: device, Notes: notes };
      record[m.ownerKey] = ownerId;
      m.deviceList.push(record);
      syncOwnerCards(tab, ownerId);
      window.__renderDeviceGrid(tab, ownerId);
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
      window.__renderDeviceGrid(tab, ownerId);
    };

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
        for (const v of Object.values(views)) document.getElementById(v).style.display = 'none';
        document.getElementById(viewId).style.display = 'block';
        document.getElementById('tvw_SelectedNode').value = id;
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
        Date: e.date,
        Time: e.time,
        Session: e.session,
        Event: e.event,
        Status: e.status,
        Log: e.log,
      })),
    );
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <table id="grdSessionLog"><tbody data-ig="x:sl|mkr:rows"></tbody></table>
        <script>
          window.__registerGrid('grdSessionLog', ['Date','Time','Session','Event','Status','Log'], ${jsonRows});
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
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <button id="btnClear" type="button" onclick="${clearAction}">Clear</button>
        <input id="chkRememberSelections" type="checkbox" onchange="${rememberAction}" />
        <table id="grdSendData"><tbody data-ig="x:sd|mkr:rows"><tr data-rowkey="10001"><td>10001</td></tr></tbody></table>
        <input id="hdnDataCommSessionID" type="hidden" value="${escapeHtml(state.nextDataCommSessionId)}" />
        <span id="lblMsg"></span>
        <button id="btnOK" type="button" onclick="fetch('/__action?name=sendOk').then(() => { document.getElementById('lblMsg').textContent = 'Data send queued'; window.__fireEndRequest(null); });">OK</button>
        <script>
          window.__registerGrid('grdSendData', ${JSON.stringify(state.sendGridColumns ?? ['EntrySystemID', 'EntrySystemName', 'SendNow'])}, ${JSON.stringify(state.sendGridRows ?? [{ EntrySystemID: '10001', EntrySystemName: 'Synthetic Gate', SendNow: false }])}, { failCommit: ${String(state.failSendCommit)}, pageSize: ${state.sendGridPageSize ?? 0}, stalledLastPage: ${String(Boolean(state.sendGridStalledLastPage))} });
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
    const holidayOnclick =
      state.holidayToggleDialog === false
        ? `window.__fireEndRequest(null);`
        : `if (!confirm('Convert TZ4 to holidays?')) return false; window.__fireEndRequest(null);`;
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <input id="chkHolidaysForSecurityLevels" type="checkbox" onclick="${holidayOnclick}" />
        <input id="txtHoliday_1" value="New Year" /><select id="ddlMonth_1"><option value="01" selected>01</option></select><select id="ddlDay_1"><option value="01" selected>01</option></select>
        <input id="txtHoliday_5" value="Holiday 5" /><select id="ddlMonth_5"><option value="12" selected>12</option></select><select id="ddlDay_5"><option value="25" selected>25</option></select>
        <button id="btnSave" type="button" onclick="window.__fireEndRequest(null)">Save</button>
      </body></html>`,
    };
  }

  if (pathname === '/ElevatorReference.aspx') {
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <input id="txt_1" value="Floor 1" /><input id="chk_1_1" type="checkbox" checked />
        <input id="txt_4" value="Floor 4" /><input id="chk_4_2" type="checkbox" checked />
        <button id="btnSave" type="button" onclick="window.__fireEndRequest(null)">Save</button>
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
            window.__fireEndRequest(null);
          };
        </script>
      </body></html>`,
    };
  }

  if (pathname === '/Relays.aspx') {
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <input id="txtRelay_0_Hdr" value="0" />
        <input id="chkRelayHoldOpen_0" type="checkbox" />
        <input id="txtRelayDescription_0" value="Main Gate" />
        <input id="txtRelayTime_0" value="05" />
        <button id="btnSave" type="button" onclick="window.__fireEndRequest(null)">Save</button>
      </body></html>`,
    };
  }

  if (pathname === '/FacilityCodes.aspx') {
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <input id="chkEnableFacilityCode" type="checkbox" checked />
        <input id="txtFC_1" value="001" />
        <button id="btnSave" type="button" onclick="window.__fireEndRequest(null)">Save</button>
      </body></html>`,
    };
  }

  if (pathname === '/RelayElevator.aspx') {
    return {
      status: 200,
      headers: DEFAULT_HEADERS,
      body: `<!DOCTYPE html><html><head>${commonRuntimeScript()}</head><body>
        <input id="chk_0_1" type="checkbox" checked />
        <button id="btnSave" type="button" onclick="window.__fireEndRequest(null)">Save</button>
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

/** Starts a local mock DoorKing DK Cloud server on `127.0.0.1:0`. */
export async function startMockPortal(): Promise<MockPortalServer> {
  const state = createInitialState();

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
      } else if (name === 'searchExit') {
        state.searchExitCount += 1;
      } else if (name.startsWith('relay:')) {
        state.relayEvents.push(name);
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }

    if (pathname === '/' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const params = new URLSearchParams(body);
        if (params.get('user') === 'testuser' && params.get('pass') === 'testpass') {
          res.writeHead(302, { Location: '/EntrySystemManager.aspx' });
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

    if (pathname === '/EntrySystemManager.aspx') {
      res.writeHead(200, DEFAULT_HEADERS);
      res.end(renderMainPage(state));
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
