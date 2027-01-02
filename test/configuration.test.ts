/**
 * @module test/configuration
 * Tests for configuration readers/writers, schedule slot checks, Wave 1 Round 1
 * unit regressions (W-1, W-2, W-12, W-13, W-17, W-18), and defects D-03, D-14..D-19.
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { Browser, BrowserContext, Locator, Page } from 'playwright-core';
import {
  assertTimeSpan,
  changePhoneOrMasterCode,
  exportTransactions,
  getActiveSendSlots,
  getAvailableSecurityLevels,
  getDeviceAssociations,
  getElevatorReferences,
  getFacilityCodes,
  getHolidaySchedule,
  getPreferences,
  getRelayElevator,
  getRelaysConfig,
  getScheduledTransfers,
  getSecurityLevel,
  getSystemInfo,
  getSystemMessage,
  readAntiPassBackFromPage,
  readDeviceAssociationsFromPage,
  readElevatorReferencesFromPage,
  readHolidayScheduleFromPage,
  readHoldOpenFromPage,
  readPreferencesFromPage,
  readRelaysConfigFromPage,
  readScheduledTransfersFromPage,
  readSecurityLevelFromPage,
  readSystemInfoFromPage,
  readSystemMessageFromPage,
  resetLastTransactionAddress,
  setRelayControl,
  updateAntiPassBack,
  updateElevatorReferences,
  updateFacilityCodes,
  updateHolidaySchedule,
  updateHoldOpen,
  updatePreferences,
  updateRelayElevator,
  updateRelays,
  updateScheduledTransfers,
  updateSecurityLevel,
  updateSystemInfo,
  updateSystemMessage,
} from '../src/sdk/configuration.ts';
import {
  DkCloudConflictError,
  DkCloudIncompleteReadError,
  DkCloudSessionExpiredError,
  DkCloudTimeoutError,
  DkCloudTransportError,
  DkCloudValidationError,
} from '../src/sdk/errors.ts';
import { PRODUCTION_PORTAL_CONTRACT, type PortalContract } from '../src/sdk/portal-contract.ts';
import type { DoorKingSession } from '../src/sdk/session.ts';
import type {
  ScheduledTransfersData,
  SystemMessageConfig,
  SystemMessageUpdate,
} from '../src/sdk/types.ts';
import {
  launchTestBrowser,
  openMockSession,
  startMockPortal,
  type MockPortalServer,
} from './fixtures/mock-portal.ts';
import { SYNTHETIC_PORTAL_CONTRACT } from './fixtures/portal-contract.ts';

class FakeInput {
  tagName = 'INPUT';
  type: string;
  value: string;
  checked: boolean;
  readOnly = false;
  className = '';
  textContent: string;
  onclick: string | null;
  id: string;
  constructor(
    id: string,
    opts: {
      type?: string;
      value?: string;
      checked?: boolean;
      textContent?: string;
      onclick?: string | null;
    } = {},
  ) {
    this.id = id;
    this.type = opts.type ?? 'text';
    this.value = opts.value ?? '';
    this.checked = opts.checked ?? false;
    this.textContent = opts.textContent ?? '';
    this.onclick = opts.onclick ?? null;
  }
  dispatchEvent(_ev: Event): boolean {
    return true;
  }
  getAttribute(name: string): string | null {
    if (name === 'onclick') {
      return this.onclick;
    }
    return name === 'value' ? this.value : null;
  }
  querySelectorAll(): FakeInput[] {
    return [];
  }
}

class FakeSelect {
  tagName = 'SELECT';
  value: string;
  options: Array<{ value: string; text: string }>;
  selectedIndex: number;
  id: string;
  constructor(
    id: string,
    opts: {
      value?: string;
      selectedIndex?: number;
      options?: Array<{ value: string; text: string }>;
    } = {},
  ) {
    this.id = id;
    this.value = opts.value ?? '';
    this.options = opts.options ?? [{ value: this.value, text: this.value }];
    this.selectedIndex =
      opts.selectedIndex ?? this.options.findIndex((o) => o.value === this.value);
  }
  dispatchEvent(_ev: Event): boolean {
    return true;
  }
}

function makeScheduleFixture(): ScheduledTransfersData {
  const days = {
    sun: false,
    mon: true,
    tue: false,
    wed: false,
    thu: false,
    fri: false,
    sat: false,
  };
  return {
    systems: [
      {
        entrySystemId: '10001',
        enabled: true,
        name: 'Gate A',
        schedA: true,
        schedB: true,
        schedC: true,
        schedD: false,
        lastActivity: null,
        modifiedSince: '',
        lastReceived: null,
      },
      {
        entrySystemId: '10002',
        enabled: false,
        name: 'Gate B',
        schedA: true,
        schedB: false,
        schedC: false,
        schedD: false,
        lastActivity: null,
        modifiedSince: '',
        lastReceived: null,
      },
    ],
    slots: [
      {
        slot: 'A',
        days,
        sendData: true,
        receiveTransactions: false,
        repeat: false,
        time: '06:00',
      },
      {
        slot: 'B',
        days,
        sendData: false,
        receiveTransactions: true,
        repeat: false,
        time: '07:00',
      },
      {
        slot: 'C',
        days,
        sendData: true,
        receiveTransactions: false,
        repeat: false,
        time: '08:00',
      },
      {
        slot: 'D',
        days,
        sendData: true,
        receiveTransactions: false,
        repeat: false,
        time: '09:00',
      },
    ],
  };
}

function createFakeConfigEnv(opts?: {
  controls?: Record<string, FakeInput | FakeSelect>;
  missingIds?: string[];
  grids?: Record<string, { cols: string[]; rows: Array<Record<string, unknown>> }>;
  contract?: PortalContract;
  timeoutMs?: number;
  gotoDelayMs?: number;
  onTreeClick?: (id: string, elements: Map<string, FakeInput | FakeSelect>) => void;
  onClick?: (selector: string, trial: boolean) => void;
}): {
  session: DoorKingSession;
  page: Page;
  clicks: Array<{ selector: string; trial: boolean }>;
  treeClicks: string[];
  elements: Map<string, FakeInput | FakeSelect>;
} {
  const missing = new Set(opts?.missingIds ?? []);
  const clicks: Array<{ selector: string; trial: boolean }> = [];
  const treeClicks: string[] = [];
  const elements = new Map<string, FakeInput | FakeSelect>();

  const defaults: Array<FakeInput | FakeSelect> = [
    new FakeInput('hdnUpdateWarning', { value: 'n' }),
    new FakeInput('hdnEntrySystemID', { value: '10001' }),
    new FakeInput('tvw_SelectedNode', { value: 'tvw_3' }),
    new FakeInput('lblMsg', { type: 'span' }),
    new FakeInput('lblSysInfoMsg', { type: 'span' }),
    new FakeInput('lblHoldOpenMsg', { type: 'span' }),
    new FakeInput('lblSecurityLevelMsg', { type: 'span' }),
    new FakeInput('btnSave', { type: 'button' }),
    new FakeInput('btn_SysInfo_Save', { type: 'button' }),
    new FakeInput('btn_HoldOpen_Save', { type: 'button' }),
    new FakeInput('btn_SecurityLevel_Save', { type: 'button' }),
    new FakeInput('btn_AntiPassBack_Save', { type: 'button' }),
    // SysInfo
    new FakeSelect('ddlSysInfoMemory', { value: '1' }),
    new FakeInput('txtSysInfoTalkTime', { value: '1:00' }),
    new FakeSelect('ddlSysInfoDigitsInDirCode', { value: '4' }),
    new FakeInput('chkSysInfoAntiPassBack', { type: 'checkbox', checked: false }),
    new FakeSelect('ddlSysInfoServiceType', { value: '1' }),
    new FakeSelect('ddlSysInfoModelNumber', { value: '1835' }),
    new FakeSelect('ddlSysInfoAreaCodes', { value: '10' }),
    new FakeInput('txtSysInfoDialFirst', { value: '' }),
    new FakeInput('chkSysInfoTransactions', { type: 'checkbox', checked: true }),
    new FakeInput('chkSysInfoInterfaceWith', { type: 'checkbox', checked: false }),
    new FakeInput('chkSysInfoTracker', { type: 'checkbox', checked: false }),
    new FakeInput('chkSysInfoMultipleSystems', { type: 'checkbox', checked: false }),
    new FakeSelect('ddlSysInfoBaudRate', { value: '9600' }),
    new FakeSelect('ddlSysInfoTimeZone', { value: '1' }),
    ...[0, 1, 2].flatMap((i) => [
      new FakeInput(`txtSysInfoMomentary_${i}`, { value: '9' }),
      new FakeInput(`txtSysInfoHold_${i}`, { value: '8' }),
      new FakeInput(`txtSysInfoRelease_${i}`, { value: '7' }),
      new FakeInput(`txtSysInfoHold1Hr_${i}`, { value: '6' }),
      new FakeInput(`chkSysInfoPostal${i}`, { type: 'checkbox', checked: false }),
      new FakeInput(`chkSysInfoRotary${i}`, { type: 'checkbox', checked: false }),
      new FakeInput(`txtSysInfoEntryCodeFrom${i}`, { value: '' }),
      new FakeInput(`txtSysInfoEntryCodeTo${i}`, { value: '' }),
    ]),
    // HoldOpen slot 1
    new FakeInput('txtHoldOpenBeginTime_1', { value: '08:00' }),
    new FakeInput('txtHoldOpenEndTime_1', { value: '17:00' }),
    ...['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(
      (d) => new FakeInput(`chkHoldOpen_${d}_1`, { type: 'checkbox', checked: d === 'Mon' }),
    ),
    ...Array.from(
      { length: 19 },
      (_, r) => new FakeInput(`chkHoldOpen_Relay_${r}_1`, { type: 'checkbox', checked: r === 0 }),
    ),
    // Security
    new FakeSelect('ddlSecurityLevel', {
      value: '02',
      options: [{ value: '02', text: '02' }],
    }),
    new FakeInput('btn_SecurityLevel_TZ_1', { type: 'button', value: 'TZ1', textContent: 'TZ1' }),
    new FakeInput('txtSecurityLevelDescription', { value: 'Standard' }),
    new FakeInput('txtSecurityLevelBeginTime', { value: '00:00' }),
    new FakeInput('txtSecurityLevelEndTime', { value: '23:59' }),
    ...['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(
      (d) => new FakeInput(`chkSecurityLevelTime_${d}`, { type: 'checkbox', checked: true }),
    ),
    ...Array.from(
      { length: 19 },
      (_, r) => new FakeInput(`chkSecurityLevelRelay_${r}`, { type: 'checkbox', checked: r === 0 }),
    ),
    // AntiPassBack
    new FakeSelect('ddlTrueAntiPassBack', { value: '0' }),
    new FakeSelect('ddlRecordFacilityCounterEvery', { value: '0' }),
    ...Array.from(
      { length: 19 },
      (_, r) => new FakeInput(`chkAntiPassRelayIN_${r}`, { type: 'checkbox', checked: r === 0 }),
    ),
    ...Array.from(
      { length: 19 },
      (_, r) => new FakeInput(`chkAntiPassRelayOUT_${r}`, { type: 'checkbox', checked: false }),
    ),
    new FakeInput('chkResyncAllDevices', { type: 'checkbox', checked: false }),
    new FakeInput('chkEnableResyncList', { type: 'checkbox', checked: false }),
    ...[1, 2, 3, 4, 5].map((i) => new FakeInput(`txtResyncList_${i}`, { value: '' })),
    new FakeInput('chkResetFacilityCounter', { type: 'checkbox', checked: false }),
    new FakeInput('txtFacilityCounter', { value: '' }),
    new FakeInput('chkEnableScheduledResyncAll', { type: 'checkbox', checked: false }),
    ...['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(
      (d) => new FakeInput(`chkEnableScheduledResync_${d}`, { type: 'checkbox', checked: false }),
    ),
    new FakeInput('txtEnableScheduledResyncTime', { value: '' }),
    // Relays.aspx
    new FakeInput('txtRelay_0_Hdr', { value: '0' }),
    new FakeInput('chkRelayHoldOpen_0', { type: 'checkbox', checked: false }),
    new FakeInput('txtRelayDescription_0', { value: 'Main Gate' }),
    new FakeInput('txtRelayTime_0', { value: '05' }),
    // FacilityCodes.aspx
    new FakeInput('chkEnableFacilityCode', { type: 'checkbox', checked: false }),
    new FakeInput('txtFC_1', { value: '001' }),
    // HolidaySchedule.aspx (sparse: 1 and 5)
    new FakeInput('chkHolidaysForSecurityLevels', {
      type: 'checkbox',
      checked: false,
      onclick:
        "securityLevelWarning(this);setTimeout('__doPostBack(\\'chkHolidaysForSecurityLevels\\',\\'\\')', 0)",
    }),
    new FakeInput('txtHoliday_1', { value: 'New Year' }),
    new FakeSelect('ddlMonth_1', { value: '01' }),
    new FakeSelect('ddlDay_1', { value: '01' }),
    new FakeInput('txtHoliday_5', { value: 'Holiday 5' }),
    new FakeSelect('ddlMonth_5', { value: '12' }),
    new FakeSelect('ddlDay_5', { value: '25' }),
    // DeviceAssociation.aspx (sparse: 0 and 3)
    new FakeInput('txtDevice_0', { value: '100' }),
    new FakeInput('txtFrom_0', { value: '001' }),
    new FakeInput('txtTo_0', { value: '010' }),
    new FakeInput('txtDevice_3', { value: '200' }),
    new FakeInput('txtFrom_3', { value: '011' }),
    new FakeInput('txtTo_3', { value: '020' }),
    // ElevatorReference.aspx (sparse: 1 and 4)
    new FakeInput('txt_1', { value: 'Floor 1' }),
    new FakeInput('chk_1_1', { type: 'checkbox', checked: true }),
    new FakeInput('txt_4', { value: 'Floor 4' }),
    new FakeInput('chk_4_2', { type: 'checkbox', checked: true }),
    // SysMsg.aspx (default 8 Line)
    new FakeInput('rblLines_0', { type: 'radio', checked: false }),
    new FakeInput('rblLines_1', { type: 'radio', checked: true }),
    new FakeInput('txtSingleLineMessage', { value: 'SINGLE' }),
    new FakeInput('txtSingleLineInstructions', { value: 'SINGLE INSTR' }),
    ...[1, 2, 3, 4].map((i) => new FakeInput(`txt8LineMsg${i}`, { value: `MSG${i}` })),
    ...[1, 2, 3, 4].map((i) => new FakeInput(`txt8LineInstr${i}`, { value: `INS${i}` })),
    // Preferences.aspx
    new FakeInput('txtHistoryEntries', { value: '100' }),
  ];

  for (const el of defaults) {
    if (!missing.has(el.id)) {
      elements.set(el.id, el);
    }
  }
  if (opts?.controls) {
    for (const [id, el] of Object.entries(opts.controls)) {
      elements.set(id, el);
    }
  }

  const beginListeners: Array<(sender: unknown, args: unknown) => void> = [];
  const endListeners: Array<(sender: unknown, args: unknown) => void> = [];
  const fireEndRequest = (element: unknown): void => {
    const req = {};
    queueMicrotask(() => {
      for (const fn of [...beginListeners]) {
        fn(null, {
          get_postBackElement: () => element,
          get_request: () => req,
        });
      }
      for (const fn of [...endListeners]) {
        fn(null, {
          get_error: () => null,
          set_errorHandled: () => {},
          get_response: () => ({ get_webRequest: () => req, get_aborted: () => false }),
        });
      }
    });
  };

  const grids = opts?.grids ?? {
    grdDataTransferSched: {
      cols: ['EntrySystemID', 'Enabled', 'Sched_A', 'Sched_B', 'Sched_C', 'Sched_D'],
      rows: [],
    },
  };

  const fakeWindow = {
    Page_IsValid: true,
    Page_Validators: [],
    securityLevelWarning: function securityLevelWarning(ctl: { checked: boolean; value: string }) {
      // prettier-ignore
      if (ctl.checked && !confirm('Enabling Holidays for Security Levels will make\nTZ4 the Holiday schedule on All Security Levels.\nAre you sure?')) {
        ctl.value = 'cancelled';
      }
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', color: 'rgb(0,0,0)' }),
    Sys: {
      WebForms: {
        PageRequestManager: {
          getInstance: () => ({
            add_beginRequest: (fn: (s: unknown, a: unknown) => void) => {
              beginListeners.push(fn);
            },
            remove_beginRequest: (fn: unknown) => {
              const i = beginListeners.indexOf(fn as (s: unknown, a: unknown) => void);
              if (i >= 0) {
                beginListeners.splice(i, 1);
              }
            },
            add_endRequest: (fn: (s: unknown, a: unknown) => void) => {
              endListeners.push(fn);
            },
            remove_endRequest: (fn: unknown) => {
              const i = endListeners.indexOf(fn as (s: unknown, a: unknown) => void);
              if (i >= 0) {
                endListeners.splice(i, 1);
              }
            },
            get_isInAsyncPostBack: () => false,
          }),
        },
      },
    },
    $find: (gridId: string) => {
      const def = grids[gridId];
      if (!def) {
        return null;
      }
      return {
        get_columns: () => ({
          get_length: () => def.cols.length,
          get_column: (i: number) => ({ get_key: () => def.cols[i] ?? '' }),
        }),
        get_rows: () => ({
          get_length: () => def.rows.length,
          get_row: (r: number) => {
            const row = def.rows[r] ?? {};
            return {
              get_dataKey: () => [''],
              get_element: () => ({ getAttribute: () => null, querySelectorAll: () => [] }),
              get_cellByColumnKey: (k: string) => ({
                get_value: () => row[k],
                set_value: (v: unknown) => {
                  row[k] = v;
                },
              }),
            };
          },
        }),
        get_behaviors: () => ({ get_paging: () => null, get_editingCore: () => null }),
      };
    },
  };

  const makeTreeLink = (id: string, textContent: string, target: string) => ({
    id,
    textContent,
    getAttribute: () => `javascript:__doPostBack('tvw','${target}')`,
    click: () => {
      treeClicks.push(id);
      const sel = elements.get('tvw_SelectedNode');
      if (sel instanceof FakeInput) {
        sel.value = id;
      }
      opts?.onTreeClick?.(id, elements);
      fireEndRequest(null);
    },
  });
  const treeLinks = [
    makeTreeLink('tvw_3', 'SysInfo', 'SysInfo_10001_1'),
    makeTreeLink('tvw_4', 'HoldOpen', 'HoldOpen_10001_1'),
    makeTreeLink('tvw_5', 'Security', 'Security_10001_1'),
    makeTreeLink('tvw_6', 'AntiPass', 'AntiPass_10001_1'),
  ];
  const treeLinkById = new Map(treeLinks.map((link) => [link.id, link]));

  const fakeDocument = {
    getElementById: (id: string) => treeLinkById.get(id) ?? elements.get(id) ?? null,
    querySelector: (selector: string) => {
      const m = /^#([A-Za-z0-9_]+)$/.exec(selector);
      return m?.[1] ? (elements.get(m[1]) ?? null) : null;
    },
    querySelectorAll: (selector: string) => {
      if (selector === '#tvw a[href]') {
        return treeLinks;
      }
      if (selector === 'input[type="checkbox"][id^="chk_"]') {
        return Array.from(elements.values()).filter(
          (el) => el instanceof FakeInput && el.type === 'checkbox' && el.id.startsWith('chk_'),
        );
      }
      return [];
    },
  };

  const withGlobals = <T>(fn: () => T): T => {
    const g = globalThis as Record<string, unknown>;
    const saved = {
      window: g.window,
      document: g.document,
      HTMLElement: g.HTMLElement,
      HTMLInputElement: g.HTMLInputElement,
      HTMLSelectElement: g.HTMLSelectElement,
      HTMLTextAreaElement: g.HTMLTextAreaElement,
    };
    g.window = fakeWindow;
    g.document = fakeDocument;
    g.HTMLElement = Object;
    g.HTMLInputElement = FakeInput;
    g.HTMLSelectElement = FakeSelect;
    g.HTMLTextAreaElement = class FakeTextArea {};
    try {
      return fn();
    } finally {
      g.window = saved.window;
      g.document = saved.document;
      g.HTMLElement = saved.HTMLElement;
      g.HTMLInputElement = saved.HTMLInputElement;
      g.HTMLSelectElement = saved.HTMLSelectElement;
      g.HTMLTextAreaElement = saved.HTMLTextAreaElement;
    }
  };

  let dialogListener:
    | ((d: {
        message: () => string;
        type: () => string;
        accept: () => Promise<void>;
        dismiss: () => Promise<void>;
      }) => void)
    | null = null;
  const makeLocator = (selector: string): Locator => {
    const id = /^#([A-Za-z0-9_]+)$/.exec(selector)?.[1];
    const getOrCreateEl = (): FakeInput | FakeSelect => {
      if (id) {
        const existing = elements.get(id);
        if (existing) {
          return existing;
        }
        const synthetic = new FakeInput(id);
        elements.set(id, synthetic);
        return synthetic;
      }
      return new FakeInput(selector);
    };
    const runRealClick = (el: FakeInput | FakeSelect): void => {
      clicks.push({ selector, trial: false });
      opts?.onClick?.(selector, false);
      if (id && el instanceof FakeInput && el.type === 'checkbox') {
        el.checked = !el.checked;
        if (el.onclick && /confirm\('([^']*)'\)/.test(el.onclick)) {
          const match = /confirm\('([^']*)'\)/.exec(el.onclick);
          dialogListener?.({
            type: () => 'confirm',
            message: () => match?.[1] ?? '',
            accept: async () => {},
            dismiss: async () => {},
          });
        } else if (
          el.checked &&
          el.onclick?.includes('securityLevelWarning(this)') &&
          dialogListener !== null
        ) {
          dialogListener({
            type: () => 'confirm',
            message: () =>
              'Enabling Holidays for Security Levels will make\nTZ4 the Holiday schedule on All Security Levels.\nAre you sure?',
            accept: async () => {},
            dismiss: async () => {},
          });
        }
      }
      const setLabel = (labelId: string, text: string) => {
        const msg = elements.get(labelId);
        if (msg instanceof FakeInput) {
          msg.textContent = text;
        }
      };
      if (el.id === 'btn_SysInfo_Save') {
        setLabel('lblSysInfoMsg', 'System Information Saved');
      } else if (el.id === 'btn_HoldOpen_Save') {
        setLabel(
          'lblHoldOpenMsg',
          "Hold Open Information Saved to Cloud Database.Use the 'Snd Data' button above to send to Entry System.",
        );
      } else if (el.id === 'btn_SecurityLevel_Save') {
        setLabel('lblSecurityLevelMsg', 'Security Level Information Saved');
      } else if (el.id === 'btnSave' && currentUrl.includes('/Relays.aspx')) {
        setLabel('lblMsg', 'Relays Saved');
      } else if (el.id === 'btnSave' && currentUrl.includes('/HolidaySchedule.aspx')) {
        setLabel('lblMsg', 'Holidays Saved');
      } else if (el.id === 'btnSave' && currentUrl.includes('/SysMsg.aspx')) {
        setLabel('lblMsg', 'System Messages Saved');
      }
      fireEndRequest(el);
    };
    const loc = {
      page: () => fakePage,
      count: async () => (id && elements.has(id) ? 1 : 0),
      isChecked: async () => {
        const el = id ? elements.get(id) : undefined;
        return el instanceof FakeInput ? el.checked : false;
      },
      getAttribute: async (name: string) => {
        const el = id ? elements.get(id) : undefined;
        return el instanceof FakeInput ? el.getAttribute(name) : null;
      },
      elementHandle: async () => {
        const el = getOrCreateEl();
        return Object.assign(el, {
          isConnected: true,
          click: () => runRealClick(el),
          dispose: async () => {},
        });
      },
      click: async (clickOpts?: { trial?: boolean }) => {
        const trial = Boolean(clickOpts?.trial);
        if (trial) {
          clicks.push({ selector, trial: true });
          opts?.onClick?.(selector, true);
          return;
        }
        runRealClick(getOrCreateEl());
      },
    };
    return loc as unknown as Locator;
  };

  let currentUrl = 'https://access.doorking.com/Popup.aspx';
  const fakePage = {
    url: () => currentUrl,
    isClosed: () => false,
    setDefaultTimeout: () => {},
    goto: async (url: string) => {
      currentUrl = url;
      if (opts?.gotoDelayMs) {
        const realNow = Date.now;
        const shifted = realNow() + opts.gotoDelayMs;
        Date.now = () => shifted;
      }
    },
    waitForSelector: async () => {},
    close: async () => {},
    on: (
      ev: string,
      fn: (d: {
        message: () => string;
        type: () => string;
        accept: () => Promise<void>;
        dismiss: () => Promise<void>;
      }) => void,
    ) => {
      if (ev === 'dialog') {
        dialogListener = fn;
      }
    },
    off: (ev: string) => {
      if (ev === 'dialog') {
        dialogListener = null;
      }
    },
    evaluate: async (fn: (...args: unknown[]) => unknown, arg?: unknown) =>
      withGlobals(() => fn(arg)),
    locator: (selector: string) => makeLocator(selector),
    click: async (selector: string) => {
      clicks.push({ selector, trial: false });
      const id = /^#([A-Za-z0-9_]+)$/.exec(selector)?.[1];
      fireEndRequest(id ? (elements.get(id) ?? null) : null);
    },
  } as unknown as Page;

  const fakeContext = {
    newPage: async () => fakePage,
  } as unknown as BrowserContext;

  const session = {
    baseUrl: 'https://access.doorking.com',
    timeoutMs: opts?.timeoutMs ?? 5_000,
    contract: opts?.contract ?? SYNTHETIC_PORTAL_CONTRACT,
    getPage: () => fakePage,
    getContext: () => fakeContext,
    getSessionContext: async () => ({
      userId: 'testuser',
      guid: 'test-guid',
      timezone: 'CST',
      timezoneId: '1',
      localUser: false,
    }),
    buildPopupUrl: async (path: string) => `https://access.doorking.com/${path}`,
  } as unknown as DoorKingSession;

  return { session, page: fakePage, clicks, treeClicks, elements };
}

describe('configuration unit regressions (W-1, W-2, W-12, W-13, W-17, W-18)', () => {
  test('W-12: getActiveSendSlots requires exactly one matching row', () => {
    const sched = makeScheduleFixture();
    assert.deepEqual(getActiveSendSlots(sched, '10001'), ['A', 'C']);
    assert.deepEqual(getActiveSendSlots(sched, '10002'), []);
    assert.throws(() => getActiveSendSlots(sched, '99999'), DkCloudIncompleteReadError);
    assert.throws(
      () =>
        getActiveSendSlots(
          {
            ...sched,
            systems: [...sched.systems, ...(sched.systems[0] ? [sched.systems[0]] : [])],
          },
          '10001',
        ),
      DkCloudIncompleteReadError,
    );
  });

  test('W-12: page readers fail closed on missing controls and missing relay 0..18 boxes', async () => {
    const sysInfoMissing = createFakeConfigEnv({ missingIds: ['txtSysInfoTalkTime'] });
    await assert.rejects(
      () => readSystemInfoFromPage(sysInfoMissing.page),
      DkCloudIncompleteReadError,
    );

    const holdOpenMissing = createFakeConfigEnv({ missingIds: ['chkHoldOpen_Fri_1'] });
    await assert.rejects(
      () => readHoldOpenFromPage(holdOpenMissing.page),
      DkCloudIncompleteReadError,
    );

    const schedMissing = createFakeConfigEnv({ missingIds: ['txtDataTransferSched_A_Time'] });
    await assert.rejects(
      () => readScheduledTransfersFromPage(schedMissing.page),
      DkCloudIncompleteReadError,
    );

    for (const missingId of ['txtRelayTime_0', 'chkRelayHoldOpen_0']) {
      const relaysMissing = createFakeConfigEnv({ missingIds: [missingId] });
      await assert.rejects(
        () => readRelaysConfigFromPage(relaysMissing.page),
        DkCloudIncompleteReadError,
      );
    }

    const prefsMissing = createFakeConfigEnv({ missingIds: ['txtHistoryEntries'] });
    await assert.rejects(
      () => readPreferencesFromPage(prefsMissing.page),
      DkCloudIncompleteReadError,
    );

    const holdMissingRelay = createFakeConfigEnv({ missingIds: ['chkHoldOpen_Relay_10_1'] });
    await assert.rejects(
      () => readHoldOpenFromPage(holdMissingRelay.page),
      DkCloudIncompleteReadError,
    );

    const secMissingRelay = createFakeConfigEnv({ missingIds: ['chkSecurityLevelRelay_11'] });
    await assert.rejects(
      () => readSecurityLevelFromPage(secMissingRelay.page, '02', 1),
      DkCloudIncompleteReadError,
    );

    const apbMissingIn = createFakeConfigEnv({ missingIds: ['chkAntiPassRelayIN_3'] });
    await assert.rejects(
      () => readAntiPassBackFromPage(apbMissingIn.page),
      DkCloudIncompleteReadError,
    );

    const apbMissingOut = createFakeConfigEnv({ missingIds: ['chkAntiPassRelayOUT_18'] });
    await assert.rejects(
      () => readAntiPassBackFromPage(apbMissingOut.page),
      DkCloudIncompleteReadError,
    );

    const fullEnv = createFakeConfigEnv();
    const sec = await readSecurityLevelFromPage(fullEnv.page, '02', 1);
    assert.equal(Object.keys(sec.relays).length, 19);
    assert.equal(sec.relays[0], true);
    assert.equal(sec.relays[18], false);

    const apb = await readAntiPassBackFromPage(fullEnv.page);
    assert.equal(Object.keys(apb.relaysIn).length, 19);
    assert.equal(Object.keys(apb.relaysOut).length, 19);
    assert.equal(apb.mode, '0');
    assert.deepEqual(apb.modeOptions, ['0']);
    assert.equal(apb.recordFacilityCounterEvery, '0');
    assert.deepEqual(apb.recordFacilityCounterEveryOptions, ['0']);

    const hold = await readHoldOpenFromPage(fullEnv.page);
    assert.equal(Object.keys(hold[0]?.relays ?? {}).length, 19);
    assert.equal(hold[0]?.relays[0], true);
    assert.equal(hold[0]?.relays[18], false);
  });

  test('W-12 & D-16: sparse rows continue past gaps but fail if a present row lacks paired controls', async () => {
    const ok = createFakeConfigEnv();
    assert.deepEqual(
      (await readDeviceAssociationsFromPage(ok.page)).map((e) => e.index),
      [0, 3],
    );
    assert.deepEqual(
      (await readHolidayScheduleFromPage(ok.page)).holidays.map((h) => h.seq),
      [1, 5],
    );
    assert.deepEqual(
      (await readElevatorReferencesFromPage(ok.page)).map((r) => r.index),
      [1, 4],
    );

    const brokenHol = createFakeConfigEnv({ missingIds: ['ddlMonth_5'] });
    await assert.rejects(
      () => readHolidayScheduleFromPage(brokenHol.page),
      DkCloudIncompleteReadError,
    );

    const brokenAssoc = createFakeConfigEnv({ missingIds: ['txtTo_3'] });
    await assert.rejects(
      () => readDeviceAssociationsFromPage(brokenAssoc.page),
      DkCloudIncompleteReadError,
    );
  });

  test('W-17: Tracker false with no control succeeds; Tracker true or missing requested fields throw', async () => {
    const absentTracker = createFakeConfigEnv();
    await updateRelays(absentTracker.session, '10001', [{ index: 0, time: '07' }], {
      tracker1Enabled: false,
      tracker2Enabled: false,
    });

    await assert.rejects(
      () =>
        updateRelays(absentTracker.session, '10001', [{ index: 0, time: '07' }], {
          tracker1Enabled: true,
        }),
      DkCloudIncompleteReadError,
    );

    const missingRelayTime = createFakeConfigEnv({ missingIds: ['txtRelayTime_0'] });
    await assert.rejects(
      () => updateRelays(missingRelayTime.session, '10001', [{ index: 0, time: '07' }]),
      DkCloudIncompleteReadError,
    );

    const missingHoldDay = createFakeConfigEnv({
      missingIds: ['chkHoldOpen_Fri_1'],
      controls: { tvw_SelectedNode: new FakeInput('tvw_SelectedNode', { value: 'tvw_4' }) },
    });
    await assert.rejects(
      () =>
        updateHoldOpen(missingHoldDay.session, '10001', [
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
              fri: true,
              sat: false,
            },
            relays: { 0: true },
          },
        ]),
      /chkHoldOpen_Fri_1/,
    );

    const missingMonth = createFakeConfigEnv({ missingIds: ['ddlMonth_1'] });
    await assert.rejects(
      () =>
        updateHolidaySchedule(missingMonth.session, '10001', [
          { seq: 1, name: 'New Year', month: '01', day: '01' },
        ]),
      DkCloudIncompleteReadError,
    );
  });

  test('W-18: SysMsg reads active mode plus both text sets and rejects cross-mode writes', async () => {
    const eightEnv = createFakeConfigEnv();
    const eight = await readSystemMessageFromPage(eightEnv.page);
    assert.equal(eight.mode, '8 Line');
    assert.equal(eight.singleLineMessage, 'SINGLE');
    assert.equal(eight.singleLineInstructions, 'SINGLE INSTR');
    assert.deepEqual(eight.eightLineMessages, ['MSG1', 'MSG2', 'MSG3', 'MSG4']);
    assert.deepEqual(eight.eightLineInstructions, ['INS1', 'INS2', 'INS3', 'INS4']);

    const singleEnv = createFakeConfigEnv({
      controls: {
        rblLines_0: new FakeInput('rblLines_0', { type: 'radio', checked: true }),
        rblLines_1: new FakeInput('rblLines_1', { type: 'radio', checked: false }),
      },
    });
    const single = await readSystemMessageFromPage(singleEnv.page);
    assert.equal(single.mode, 'Single Line');
    assert.equal(single.singleLineMessage, 'SINGLE');
    assert.equal(single.singleLineInstructions, 'SINGLE INSTR');
    assert.deepEqual(single.eightLineMessages, ['MSG1', 'MSG2', 'MSG3', 'MSG4']);
    assert.deepEqual(single.eightLineInstructions, ['INS1', 'INS2', 'INS3', 'INS4']);

    const badRadioEnv = createFakeConfigEnv({
      controls: {
        rblLines_0: new FakeInput('rblLines_0', { type: 'radio', checked: false }),
        rblLines_1: new FakeInput('rblLines_1', { type: 'radio', checked: false }),
      },
    });
    await assert.rejects(
      () => readSystemMessageFromPage(badRadioEnv.page),
      DkCloudIncompleteReadError,
    );

    await assert.rejects(
      () =>
        updateSystemMessage(eightEnv.session, '10001', {
          mode: '8 Line',
          singleLineMessage: 'BAD',
        } as unknown as SystemMessageUpdate),
      DkCloudValidationError,
    );

    await assert.rejects(
      () =>
        updateSystemMessage(eightEnv.session, '10001', {
          mode: 'Single Line',
          singleLineMessage: 'HI',
        }),
      DkCloudValidationError,
    );
  });

  test('W-1, W-2, W-13: mutators forward dispatch hooks to every write click and abort on verifyBefore/deadline', async () => {
    const relayEnv = createFakeConfigEnv({
      controls: {
        chkAddlRelaysTracker_1: new FakeInput('chkAddlRelaysTracker_1', {
          type: 'checkbox',
          checked: false,
        }),
      },
    });
    let relayDispatches = 0;
    await updateRelays(relayEnv.session, '10001', [{ index: 0, time: '06' }], {
      tracker1Enabled: true,
      deadlineAt: Date.now() + 5_000,
      onDispatch: () => {
        relayDispatches += 1;
      },
    });
    assert.equal(relayDispatches, 2);

    const fcEnv = createFakeConfigEnv();
    let fcDispatches = 0;
    await updateFacilityCodes(
      fcEnv.session,
      '10001',
      { enabled: true, codes: [{ index: 1, value: '7' }] },
      {
        onDispatch: () => {
          fcDispatches += 1;
        },
      },
    );
    assert.equal(fcDispatches, 2);

    const holEnv = createFakeConfigEnv();
    let holDispatches = 0;
    await updateHolidaySchedule(
      holEnv.session,
      '10001',
      { holidaysForSecurityLevels: true, holidays: [] },
      {
        onDispatch: () => {
          holDispatches += 1;
        },
      },
    );
    assert.equal(holDispatches, 2);

    const abortEnv = createFakeConfigEnv();
    let abortDispatches = 0;
    await assert.rejects(
      () =>
        updateSystemInfo(
          abortEnv.session,
          '10001',
          { talkTime: '2:00' },
          {
            onDispatch: () => {
              abortDispatches += 1;
            },
            verifyBefore: (cur) => {
              assert.equal(cur.talkTime, '1:00');
              throw new DkCloudConflictError('sysinfo drifted');
            },
          },
        ),
      DkCloudConflictError,
    );
    assert.equal(abortDispatches, 0);

    await assert.rejects(
      () =>
        updateSystemInfo(
          abortEnv.session,
          '10001',
          { talkTime: '2:00' },
          {
            deadlineAt: Date.now() - 10,
            onDispatch: () => {
              abortDispatches += 1;
            },
          },
        ),
      DkCloudTimeoutError,
    );
    assert.equal(abortDispatches, 0);
  });

  test('dropdowns resolve by trimmed visible label and fail closed on missing, blank, duplicate, or unselected options', async () => {
    const valid = createFakeConfigEnv({
      controls: {
        ddlSysInfoAreaCodes: new FakeSelect('ddlSysInfoAreaCodes', {
          value: '10',
          options: [
            { value: '10', text: ' 10 Area Codes ' },
            { value: '20', text: '20 Area Codes' },
          ],
        }),
        ddlTrueAntiPassBack: new FakeSelect('ddlTrueAntiPassBack', {
          value: '0',
          options: [
            { value: '0', text: 'Off' },
            { value: '1', text: 'Standard' },
          ],
        }),
        ddlRecordFacilityCounterEvery: new FakeSelect('ddlRecordFacilityCounterEvery', {
          value: '0',
          options: [
            { value: '0', text: 'Never' },
            { value: '60', text: 'Hourly' },
          ],
        }),
      },
    });
    const sys = await readSystemInfoFromPage(valid.page);
    assert.equal(sys.areaCodes, '10 Area Codes');
    assert.deepEqual(sys.areaCodesOptions, ['10 Area Codes', '20 Area Codes']);
    const apb = await readAntiPassBackFromPage(valid.page);
    assert.equal(apb.mode, 'Off');
    assert.deepEqual(apb.modeOptions, ['Off', 'Standard']);
    assert.equal(apb.recordFacilityCounterEvery, 'Never');
    assert.deepEqual(apb.recordFacilityCounterEveryOptions, ['Never', 'Hourly']);

    // Write by exact label sets the matching internal option value.
    let dispatches = 0;
    await updateSystemInfo(
      valid.session,
      '10001',
      { areaCodes: '20 Area Codes' },
      {
        onDispatch: () => {
          dispatches += 1;
        },
      },
    );
    assert.equal(dispatches, 1);
    assert.equal((await readSystemInfoFromPage(valid.page)).areaCodes, '20 Area Codes');

    // Missing or duplicate label on write fails with DkCloudValidationError before any click.
    dispatches = 0;
    await assert.rejects(
      () =>
        updateSystemInfo(
          valid.session,
          '10001',
          { areaCodes: 'Nonexistent Label' },
          {
            onDispatch: () => {
              dispatches += 1;
            },
          },
        ),
      DkCloudValidationError,
    );
    assert.equal(dispatches, 0);

    const dup = createFakeConfigEnv({
      controls: {
        ddlSysInfoAreaCodes: new FakeSelect('ddlSysInfoAreaCodes', {
          value: '10',
          options: [
            { value: '10', text: 'Same Label' },
            { value: '20', text: 'Same Label' },
          ],
        }),
      },
    });
    await assert.rejects(() => readSystemInfoFromPage(dup.page), DkCloudIncompleteReadError);
    dispatches = 0;
    await assert.rejects(
      () =>
        updateSystemInfo(
          dup.session,
          '10001',
          { areaCodes: 'Same Label' },
          {
            onDispatch: () => {
              dispatches += 1;
            },
          },
        ),
      DkCloudValidationError,
    );
    assert.equal(dispatches, 0);

    const blank = createFakeConfigEnv({
      controls: {
        ddlSysInfoAreaCodes: new FakeSelect('ddlSysInfoAreaCodes', {
          value: '10',
          options: [{ value: '10', text: '   ' }],
        }),
      },
    });
    await assert.rejects(() => readSystemInfoFromPage(blank.page), DkCloudIncompleteReadError);

    const unselected = createFakeConfigEnv({
      controls: {
        ddlSysInfoAreaCodes: new FakeSelect('ddlSysInfoAreaCodes', {
          selectedIndex: -1,
          options: [{ value: '10', text: '10 Area Codes' }],
        }),
      },
    });
    await assert.rejects(() => readSystemInfoFromPage(unselected.page), DkCloudIncompleteReadError);

    // D-3: non-list dropdown accepts blank/duplicate unselected options when selected option is non-blank.
    const nonListWithJunk = createFakeConfigEnv({
      controls: {
        ddlSysInfoMemory: new FakeSelect('ddlSysInfoMemory', {
          value: '1',
          options: [
            { value: '1', text: '100' },
            { value: '2', text: '   ' },
            { value: '3', text: 'Dup' },
            { value: '4', text: 'Dup' },
          ],
        }),
      },
    });
    assert.equal((await readSystemInfoFromPage(nonListWithJunk.page)).memory, '100');

    // Non-list dropdown with blank selected label is still refused.
    const nonListBlankSelected = createFakeConfigEnv({
      controls: {
        ddlSysInfoMemory: new FakeSelect('ddlSysInfoMemory', {
          value: '2',
          options: [
            { value: '1', text: '100' },
            { value: '2', text: '   ' },
          ],
        }),
      },
    });
    await assert.rejects(
      () => readSystemInfoFromPage(nonListBlankSelected.page),
      DkCloudIncompleteReadError,
    );
  });

  test('schedule without Enabled column refuses instead of reporting no slots', async () => {
    const missingEnabled = createFakeConfigEnv({
      grids: {
        grdDataTransferSched: {
          cols: ['EntrySystemID', 'Sched_A', 'Sched_B', 'Sched_C', 'Sched_D'],
          rows: [
            {
              EntrySystemID: '10001',
              Sched_A: true,
              Sched_B: false,
              Sched_C: false,
              Sched_D: false,
            },
          ],
        },
      },
    });
    await assert.rejects(
      () => readScheduledTransfersFromPage(missingEnabled.page),
      (err: unknown) => err instanceof DkCloudIncompleteReadError && /Enabled/.test(err.message),
    );

    const missingSchedCol = createFakeConfigEnv({
      grids: {
        grdDataTransferSched: {
          cols: ['EntrySystemID', 'Enabled', 'Sched_A', 'Sched_B', 'Sched_C'],
          rows: [
            {
              EntrySystemID: '10001',
              Enabled: true,
              Sched_A: true,
              Sched_B: false,
              Sched_C: false,
            },
          ],
        },
      },
    });
    await assert.rejects(
      () => readScheduledTransfersFromPage(missingSchedCol.page),
      (err: unknown) => err instanceof DkCloudIncompleteReadError && /Sched_D/.test(err.message),
    );

    const stringBoolean = createFakeConfigEnv({
      grids: {
        grdDataTransferSched: {
          cols: ['EntrySystemID', 'Enabled', 'Sched_A', 'Sched_B', 'Sched_C', 'Sched_D'],
          rows: [
            {
              EntrySystemID: '10001',
              Enabled: 'true',
              Sched_A: true,
              Sched_B: false,
              Sched_C: false,
              Sched_D: false,
            },
          ],
        },
      },
    });
    await assert.rejects(
      () => readScheduledTransfersFromPage(stringBoolean.page),
      (err: unknown) => err instanceof DkCloudIncompleteReadError && /boolean/i.test(err.message),
    );

    const slotControls: Record<string, FakeInput> = {};
    for (const s of ['A', 'B', 'C', 'D'] as const) {
      for (const d of ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const) {
        slotControls[`chkDataTransferSched_${s}_${d}`] = new FakeInput(
          `chkDataTransferSched_${s}_${d}`,
          { type: 'checkbox', checked: d === 'Mon' },
        );
      }
      slotControls[`chkDataTransferSched_${s}_SndDta`] = new FakeInput(
        `chkDataTransferSched_${s}_SndDta`,
        { type: 'checkbox', checked: s === 'A' },
      );
      slotControls[`chkDataTransferSched_${s}_RcvTran`] = new FakeInput(
        `chkDataTransferSched_${s}_RcvTran`,
        { type: 'checkbox', checked: false },
      );
      slotControls[`chkDataTransferSched_${s}_Repeat`] = new FakeInput(
        `chkDataTransferSched_${s}_Repeat`,
        { type: 'checkbox', checked: false },
      );
      slotControls[`txtDataTransferSched_${s}_Time`] = new FakeInput(
        `txtDataTransferSched_${s}_Time`,
        { value: '06:00' },
      );
    }
    const valid = createFakeConfigEnv({
      controls: slotControls,
      grids: {
        grdDataTransferSched: {
          cols: ['EntrySystemID', 'Enabled', 'Sched_A', 'Sched_B', 'Sched_C', 'Sched_D'],
          rows: [
            {
              EntrySystemID: '10001',
              Enabled: true,
              Sched_A: true,
              Sched_B: false,
              Sched_C: false,
              Sched_D: false,
            },
          ],
        },
      },
    });
    assert.deepEqual(
      getActiveSendSlots(await readScheduledTransfersFromPage(valid.page), '10001'),
      ['A'],
    );
  });

  test('empty security levels and elevator screens fail closed', async () => {
    const emptySec = createFakeConfigEnv({
      controls: {
        ddlSecurityLevel: new FakeSelect('ddlSecurityLevel', { value: '', options: [] }),
      },
    });
    await assert.rejects(
      () => getAvailableSecurityLevels(emptySec.session, '10001'),
      DkCloudIncompleteReadError,
    );

    const emptyMatrix = createFakeConfigEnv({
      missingIds: ['chk_1_1', 'chk_4_2'],
    });
    await assert.rejects(
      () => getRelayElevator(emptyMatrix.session, '10001'),
      DkCloudIncompleteReadError,
    );

    const emptyRefs = createFakeConfigEnv({
      missingIds: ['txt_1', 'txt_4'],
    });
    await assert.rejects(
      () => getElevatorReferences(emptyRefs.session, '10001'),
      DkCloudIncompleteReadError,
    );
    await assert.rejects(
      () => readElevatorReferencesFromPage(emptyRefs.page),
      DkCloudIncompleteReadError,
    );
  });

  test('second hold-open step sees a concurrent portal edit', async () => {
    let refreshes = 0;
    const env = createFakeConfigEnv({
      controls: { tvw_SelectedNode: new FakeInput('tvw_SelectedNode', { value: 'tvw_4' }) },
      onTreeClick: (id, elements) => {
        if (id === 'tvw_4') {
          refreshes += 1;
          if (refreshes === 2) {
            const begin = elements.get('txtHoldOpenBeginTime_1');
            if (begin instanceof FakeInput) {
              begin.value = '09:30';
            }
          }
        }
      },
    });

    const slot = {
      slot: 1 as const,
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
      relays: { 0: true },
    };

    await updateHoldOpen(env.session, '10001', [slot]);

    let observedBeginTime = '';
    await updateHoldOpen(env.session, '10001', [{ ...slot, beginTime: '10:00' }], {
      verifyBefore: (slots) => {
        observedBeginTime = slots[0]?.beginTime ?? '';
      },
    });

    assert.equal(refreshes, 2);
    assert.equal(observedBeginTime, '09:30');

    // Reads on Security must not force-refresh an already selected tree node (116 TZ reads).
    const secEnv = createFakeConfigEnv({
      controls: {
        tvw_SelectedNode: new FakeInput('tvw_SelectedNode', { value: 'tvw_5' }),
        btn_SecurityLevel_TZ_2: new FakeInput('btn_SecurityLevel_TZ_2', {
          type: 'button',
          value: 'TZ2',
          textContent: 'TZ2',
        }),
      },
    });
    await getSecurityLevel(secEnv.session, '10001', '02', 1);
    await getSecurityLevel(secEnv.session, '10001', '02', 2);
    assert.deepEqual(secEnv.treeClicks, []);
  });

  test('Y-8: updateHolidaySchedule verifies onclick against holidayToggleConfirm before clicking', async () => {
    const cases: Array<{
      label: string;
      contract: PortalContract;
      onclick: string | null;
      expectedReason: string;
    }> = [
      {
        label: 'unset holidayToggleConfirm refuses toggle',
        contract: { ...SYNTHETIC_PORTAL_CONTRACT, holidayToggleConfirm: null },
        onclick: "if (!confirm('Convert TZ4 to holidays?')) return false;",
        expectedReason: 'portal_contract_unverified',
      },
      {
        label: 'mismatched onclick text refuses toggle',
        contract: SYNTHETIC_PORTAL_CONTRACT,
        onclick: "if (!confirm('Wrong holiday prompt?')) return false;",
        expectedReason: 'unexpected_confirm_text',
      },
      {
        label: 'missing onclick when dialog expected refuses toggle',
        contract: SYNTHETIC_PORTAL_CONTRACT,
        onclick: null,
        expectedReason: 'unexpected_confirm_text',
      },
      {
        label: 'unexpected confirm() when contract expects none refuses toggle',
        contract: {
          ...SYNTHETIC_PORTAL_CONTRACT,
          holidayToggleConfirm: { kind: 'none' },
        },
        onclick: "if (!confirm('Convert TZ4 to holidays?')) return false;",
        expectedReason: 'unexpected_confirm_text',
      },
    ];

    for (const c of cases) {
      let dispatched = 0;
      const env = createFakeConfigEnv({
        contract: c.contract,
        controls: {
          chkHolidaysForSecurityLevels: new FakeInput('chkHolidaysForSecurityLevels', {
            type: 'checkbox',
            checked: false,
            onclick: c.onclick,
          }),
        },
      });
      await assert.rejects(
        () =>
          updateHolidaySchedule(
            env.session,
            '10001',
            { holidaysForSecurityLevels: true, holidays: [] },
            {
              onDispatch: () => {
                dispatched += 1;
              },
            },
          ),
        (err: unknown) => {
          assert.ok(err instanceof DkCloudIncompleteReadError, c.label);
          assert.equal(err.details?.reason, c.expectedReason, c.label);
          return true;
        },
      );
      assert.equal(dispatched, 0, c.label);
      assert.equal(
        env.clicks.some((click) => click.selector.includes('chkHolidaysForSecurityLevels')),
        false,
        c.label,
      );
    }

    // Valid kind: 'none' succeeds without confirmText.
    const noneEnv = createFakeConfigEnv({
      contract: {
        ...SYNTHETIC_PORTAL_CONTRACT,
        holidayToggleConfirm: { kind: 'none' },
      },
      controls: {
        chkHolidaysForSecurityLevels: new FakeInput('chkHolidaysForSecurityLevels', {
          type: 'checkbox',
          checked: false,
          onclick: 'window.__fireEndRequest(null);',
        }),
      },
    });
    let noneDispatched = 0;
    await updateHolidaySchedule(
      noneEnv.session,
      '10001',
      { holidaysForSecurityLevels: true, holidays: [] },
      {
        onDispatch: () => {
          noneDispatched += 1;
        },
      },
    );
    assert.equal(noneDispatched, 2);

    // When holidayScheduleSaved is null, updateHolidaySchedule refuses before clicking.
    const lockedEnv = createFakeConfigEnv({
      contract: {
        ...PRODUCTION_PORTAL_CONTRACT,
        acceptedSuccessMessages: {
          ...PRODUCTION_PORTAL_CONTRACT.acceptedSuccessMessages,
          holidayScheduleSaved: null,
        },
      },
    });
    await assert.rejects(
      () =>
        updateHolidaySchedule(lockedEnv.session, '10001', {
          holidaysForSecurityLevels: false,
          holidays: [],
        }),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError &&
        err.details?.reason === 'portal_contract_unverified',
    );

    // With PRODUCTION_PORTAL_CONTRACT, an unchanged toggle still skips holidayToggleConfirm.
    const unchangedEnv = createFakeConfigEnv({ contract: PRODUCTION_PORTAL_CONTRACT });
    await updateHolidaySchedule(unchangedEnv.session, '10001', {
      holidaysForSecurityLevels: false,
      holidays: [],
    });
  });

  test('Y-6: popup navigation and inner action share one absolute deadline', async () => {
    const realNow = Date.now;
    try {
      const env = createFakeConfigEnv({
        timeoutMs: 120,
        gotoDelayMs: 140,
      });
      let dispatched = 0;
      await assert.rejects(
        () =>
          updatePreferences(env.session, 200, {
            onDispatch: () => {
              dispatched += 1;
            },
          }),
        DkCloudTimeoutError,
      );
      assert.equal(dispatched, 0);
    } finally {
      Date.now = realNow;
    }
  });

  test('Y-9: ScheduledTransfers requires non-null decision columns while optional text may be null', async () => {
    const slotControls: Record<string, FakeInput> = {};
    for (const s of ['A', 'B', 'C', 'D'] as const) {
      for (const d of ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const) {
        slotControls[`chkDataTransferSched_${s}_${d}`] = new FakeInput(
          `chkDataTransferSched_${s}_${d}`,
          { type: 'checkbox', checked: d === 'Mon' },
        );
      }
      slotControls[`chkDataTransferSched_${s}_SndDta`] = new FakeInput(
        `chkDataTransferSched_${s}_SndDta`,
        { type: 'checkbox', checked: s === 'A' },
      );
      slotControls[`chkDataTransferSched_${s}_RcvTran`] = new FakeInput(
        `chkDataTransferSched_${s}_RcvTran`,
        { type: 'checkbox', checked: false },
      );
      slotControls[`chkDataTransferSched_${s}_Repeat`] = new FakeInput(
        `chkDataTransferSched_${s}_Repeat`,
        { type: 'checkbox', checked: false },
      );
      slotControls[`txtDataTransferSched_${s}_Time`] = new FakeInput(
        `txtDataTransferSched_${s}_Time`,
        { value: '06:00' },
      );
    }

    const nullOptional = createFakeConfigEnv({
      controls: slotControls,
      grids: {
        grdDataTransferSched: {
          cols: [
            'EntrySystemID',
            'Enabled',
            'Name',
            'Sched_A',
            'Sched_B',
            'Sched_C',
            'Sched_D',
            'LastActivity',
            'ModifiedSince',
            'LastReceived',
          ],
          rows: [
            {
              EntrySystemID: '10001',
              Enabled: true,
              Name: null,
              Sched_A: true,
              Sched_B: false,
              Sched_C: false,
              Sched_D: false,
              LastActivity: null,
              ModifiedSince: null,
              LastReceived: null,
            },
          ],
        },
      },
    });
    const parsed = await readScheduledTransfersFromPage(nullOptional.page);
    assert.equal(parsed.systems[0]?.name, '');
    assert.equal(parsed.systems[0]?.modifiedSince, '');
    assert.equal(parsed.systems[0]?.lastActivity, null);
    assert.equal(parsed.systems[0]?.lastReceived, null);

    for (const col of ['EntrySystemID', 'Enabled', 'Sched_A'] as const) {
      const row: Record<string, unknown> = {
        EntrySystemID: '10001',
        Enabled: true,
        Sched_A: true,
        Sched_B: false,
        Sched_C: false,
        Sched_D: false,
      };
      row[col] = null;
      const bad = createFakeConfigEnv({
        controls: slotControls,
        grids: {
          grdDataTransferSched: {
            cols: ['EntrySystemID', 'Enabled', 'Sched_A', 'Sched_B', 'Sched_C', 'Sched_D'],
            rows: [row],
          },
        },
      });
      await assert.rejects(
        () => readScheduledTransfersFromPage(bad.page),
        (err: unknown) => err instanceof DkCloudIncompleteReadError && err.message.includes(col),
      );
    }
  });
});

describe('configuration (D-03, D-14..D-19, getActiveSendSlots)', () => {
  let portal: MockPortalServer;
  let browser: Browser;

  before(async () => {
    portal = await startMockPortal();
    browser = await launchTestBrowser();
  });

  after(async () => {
    await browser.close();
    await portal.close();
  });

  test('getActiveSendSlots returns only enabled sendData slots for unique entrySystemId', () => {
    const sched = makeScheduleFixture();
    assert.deepEqual(getActiveSendSlots(sched, '10001'), ['A', 'C']);
    assert.deepEqual(getActiveSendSlots(sched, '10002'), []);
    assert.throws(() => getActiveSendSlots(sched, '99999'), DkCloudIncompleteReadError);
  });

  test('D-14: setRelayControl dispatches input/change events and parses descriptions safely', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    portal.state.relayEvents = [];
    try {
      const state = await setRelayControl(session, '10001', [{ relayCode: '00', active: true }]);
      assert.equal(state.relays[0]?.relayCode, '00');
      assert.equal(state.relays[0]?.description, 'Main Gate (North)');
      assert.deepEqual(portal.state.relayEvents.sort(), [
        'relay:active:change',
        'relay:active:input',
        'relay:inactive:change',
        'relay:inactive:input',
      ]);
    } finally {
      await session.close();
    }
  });

  test('D-15: exportTransactions rejects login redirects and non-CSV Content-Type', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      portal.state.exportMode = 'csv';
      const buf = await exportTransactions(session, '10001');
      assert.match(buf.toString('utf8'), /Alice,101/);

      portal.state.exportMode = 'redirect-login';
      await assert.rejects(() => exportTransactions(session, '10001'), DkCloudSessionExpiredError);

      portal.state.exportMode = 'html-error';
      await assert.rejects(() => exportTransactions(session, '10001'), DkCloudTransportError);
    } finally {
      portal.state.exportMode = 'csv';
      await session.close();
    }
  });

  test('D-16: gap loops continue instead of breaking early', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const assocs = await getDeviceAssociations(session, '10001');
      assert.deepEqual(
        assocs.map((a) => a.index),
        [0, 3],
      );
      const holidays = await getHolidaySchedule(session, '10001');
      assert.deepEqual(
        holidays.holidays.map((h) => h.seq),
        [1, 5],
      );
      const refs = await getElevatorReferences(session, '10001');
      assert.deepEqual(
        refs.map((r) => r.index),
        [1, 4],
      );
    } finally {
      await session.close();
    }
  });

  test('D-17: missing DOM controls and invalid ranges fail closed', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      await assert.rejects(() => updatePreferences(session, 0), DkCloudValidationError);
      await assert.rejects(
        () =>
          updateElevatorReferences(session, '10001', [
            { index: 1, text: 'A'.repeat(20), elevators: {} },
          ]),
        DkCloudValidationError,
      );
      await session.getPage().evaluate(() => {
        document.getElementById('chkSecurityLevelRelay_18')?.remove();
      });
      await assert.rejects(
        () =>
          updateSecurityLevel(session, '10001', {
            level: '02',
            timeZone: 1,
            description: 'Test',
            beginTime: '00:00',
            endTime: '23:59',
            days: {
              sun: true,
              mon: true,
              tue: true,
              wed: true,
              thu: true,
              fri: true,
              sat: true,
            },
            relays: { 18: true },
            floors: {},
          }),
        DkCloudIncompleteReadError,
      );
    } finally {
      await session.close();
    }
  });

  test('D-18: updateAntiPassBack rejects mutually exclusive resync flags', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      await assert.rejects(
        () =>
          updateAntiPassBack(session, '10001', {
            resyncAllDevices: true,
            enableResyncList: true,
          }),
        DkCloudValidationError,
      );
    } finally {
      await session.close();
    }
  });

  test('D-19: SysMsg reads both text sets without switching when both panels are present and refuses implicit mode switches', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    portal.state.sysMsgModeSwitched = false;
    portal.state.sysMsgModeSwitches = [];
    portal.state.sysMsgSaveClicked = false;
    const savedSingle = portal.state.singleLineMessage;
    const savedInstr = portal.state.singleLineInstructions;
    const savedEight: [string, string, string, string] = [...portal.state.eightLineMessages];
    const savedEightInstr: [string, string, string, string] = [
      ...portal.state.eightLineInstructions,
    ];
    try {
      portal.state.sysMsgMode = '8 Line';
      const eightLine = await getSystemMessage(session, '10001');
      assert.equal(eightLine.mode, '8 Line');
      assert.equal(eightLine.singleLineMessage, savedSingle);
      assert.equal(eightLine.singleLineInstructions, savedInstr);
      assert.deepEqual(eightLine.eightLineMessages, savedEight);
      assert.deepEqual(eightLine.eightLineInstructions, savedEightInstr);
      assert.equal(portal.state.sysMsgModeSwitched, false);
      assert.equal(portal.state.sysMsgSaveClicked, false);

      await assert.rejects(
        () =>
          updateSystemMessage(session, '10001', { mode: 'Single Line', singleLineMessage: 'HI' }),
        DkCloudValidationError,
      );
      await assert.rejects(
        () =>
          updateSystemMessage(session, '10001', {
            mode: '8 Line',
            singleLineMessage: 'HI',
          } as unknown as SystemMessageUpdate),
        DkCloudValidationError,
      );
      assert.equal(portal.state.sysMsgModeSwitched, false);
      assert.equal(portal.state.sysMsgSaveClicked, false);

      await updateSystemMessage(session, '10001', {
        mode: '8 Line',
        eightLineMessages: ['A', 'B', 'C', 'D'],
      });
      assert.equal(portal.state.sysMsgModeSwitched, false);
      assert.equal(portal.state.sysMsgSaveClicked, true);
    } finally {
      portal.state.sysMsgMode = 'Single Line';
      portal.state.singleLineMessage = savedSingle;
      portal.state.singleLineInstructions = savedInstr;
      portal.state.eightLineMessages = savedEight;
      portal.state.eightLineInstructions = savedEightInstr;
      await session.close();
    }
  });

  test('U-3: SysMsg switches radio to read inactive panel, restores mode, never saves on read, and honors deadline', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    const savedSingle = portal.state.singleLineMessage;
    const savedInstr = portal.state.singleLineInstructions;
    const savedEight: [string, string, string, string] = [...portal.state.eightLineMessages];
    const savedEightInstr: [string, string, string, string] = [
      ...portal.state.eightLineInstructions,
    ];
    try {
      portal.state.sysMsgSeparatePanels = true;

      // Starting in Single Line mode: switch -> 8 Line, read, switch back -> Single Line, never save.
      portal.state.sysMsgMode = 'Single Line';
      portal.state.sysMsgModeSwitches = [];
      portal.state.sysMsgSaveClicked = false;
      const single = await getSystemMessage(session, '10001');
      assert.equal(single.mode, 'Single Line');
      assert.equal(single.singleLineMessage, savedSingle);
      assert.equal(single.singleLineInstructions, savedInstr);
      assert.deepEqual(single.eightLineMessages, savedEight);
      assert.deepEqual(single.eightLineInstructions, savedEightInstr);
      assert.deepEqual(portal.state.sysMsgModeSwitches, ['8 Line', 'Single Line']);
      assert.equal(portal.state.sysMsgSaveClicked, false);

      // Starting in 8 Line mode: switch -> Single Line, read, switch back -> 8 Line, never save.
      portal.state.sysMsgMode = '8 Line';
      portal.state.sysMsgModeSwitches = [];
      portal.state.sysMsgSaveClicked = false;
      const eight = await getSystemMessage(session, '10001');
      assert.equal(eight.mode, '8 Line');
      assert.equal(eight.singleLineMessage, savedSingle);
      assert.equal(eight.singleLineInstructions, savedInstr);
      assert.deepEqual(eight.eightLineMessages, savedEight);
      assert.deepEqual(eight.eightLineInstructions, savedEightInstr);
      assert.deepEqual(portal.state.sysMsgModeSwitches, ['Single Line', '8 Line']);
      assert.equal(portal.state.sysMsgSaveClicked, false);

      // Already-expired deadline refuses to open or switch radio.
      portal.state.sysMsgModeSwitches = [];
      portal.state.sysMsgSaveClicked = false;
      await assert.rejects(
        () => getSystemMessage(session, '10001', { deadlineAt: Date.now() - 10 }),
        DkCloudTimeoutError,
      );
      assert.deepEqual(portal.state.sysMsgModeSwitches, []);
      assert.equal(portal.state.sysMsgSaveClicked, false);

      // updateSystemMessage on separate panels checks both sets, refuses mode change, and preserves inactive fields.
      portal.state.sysMsgMode = 'Single Line';
      portal.state.sysMsgModeSwitches = [];
      portal.state.sysMsgSaveClicked = false;
      await assert.rejects(
        () =>
          updateSystemMessage(session, '10001', {
            mode: '8 Line',
            eightLineMessages: ['X', 'X', 'X', 'X'],
          }),
        DkCloudValidationError,
      );
      assert.equal(portal.state.sysMsgSaveClicked, false);

      portal.state.sysMsgModeSwitches = [];
      let seenBefore: unknown;
      await updateSystemMessage(
        session,
        '10001',
        {
          mode: 'Single Line',
          singleLineMessage: 'NEW SINGLE',
        },
        {
          verifyBefore: (actual) => {
            seenBefore = actual;
          },
        },
      );
      assert.deepEqual(seenBefore, single);
      assert.deepEqual(portal.state.sysMsgModeSwitches, ['8 Line', 'Single Line']);
      assert.equal(portal.state.singleLineMessage, 'NEW SINGLE');
      assert.deepEqual(portal.state.eightLineMessages, savedEight);
      assert.deepEqual(portal.state.eightLineInstructions, savedEightInstr);

      // Active text changing on the return postback is re-read so verifyBefore catches drift and never saves.
      await session.getContext().route('**/SysMsg.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          "mode === '8 Line' ? __sysMsgEightHtml : __sysMsgSingleHtml;",
          "mode === '8 Line' ? __sysMsgEightHtml : __sysMsgSingleHtml.replace('NEW SINGLE', 'CONCURRENT EDIT');",
        );
        await route.fulfill({ response: res, body });
      });
      portal.state.sysMsgMode = 'Single Line';
      portal.state.sysMsgModeSwitches = [];
      portal.state.sysMsgSaveClicked = false;
      let driftSeen: SystemMessageConfig | undefined;
      await assert.rejects(
        () =>
          updateSystemMessage(
            session,
            '10001',
            { mode: 'Single Line', singleLineMessage: 'OVERWRITE ATTEMPT' },
            {
              verifyBefore: (actual) => {
                driftSeen = actual;
                if (actual.singleLineMessage !== 'NEW SINGLE') {
                  throw new Error(`active drift: ${actual.singleLineMessage}`);
                }
              },
            },
          ),
        /active drift: CONCURRENT EDIT/,
      );
      assert.equal(portal.state.sysMsgSaveClicked, false);
      assert.equal(driftSeen?.singleLineMessage, 'CONCURRENT EDIT');
      await session.getContext().unroute('**/SysMsg.aspx*');

      // Portal failing to restore active radio fails closed with DkCloudIncompleteReadError.
      await session.getContext().route('**/SysMsg.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          'window.__switchSysMsgMode = async (mode, el) => {',
          `window.__switchSysMsgMode = async (mode, el) => {
            if (mode === 'Single Line') {
              document.getElementById('rblLines_1').checked = true;
            }`,
        );
        await route.fulfill({ response: res, body });
      });
      portal.state.sysMsgMode = 'Single Line';
      portal.state.sysMsgSaveClicked = false;
      await assert.rejects(() => getSystemMessage(session, '10001'), DkCloudIncompleteReadError);
      assert.equal(portal.state.sysMsgSaveClicked, false);
    } finally {
      await session.getContext().unroute('**/SysMsg.aspx*');
      portal.state.sysMsgSeparatePanels = false;
      portal.state.sysMsgMode = 'Single Line';
      portal.state.singleLineMessage = savedSingle;
      portal.state.singleLineInstructions = savedInstr;
      portal.state.eightLineMessages = savedEight;
      portal.state.eightLineInstructions = savedEightInstr;
      await session.close();
    }
  });

  test('D-03: changePhoneOrMasterCode and resetLastTransactionAddress wait on post response', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const msg1 = await changePhoneOrMasterCode(session, {
        existingPhone: '5550100',
        existingMasterCode: '1234',
        newPhone: '5550101',
        newMasterCode: '4321',
        loginId: 'testuser',
        password: 'testpass',
      });
      assert.match(msg1, /Updated phone and master code/);
      const msg2 = await resetLastTransactionAddress(session, '5550100', '1234');
      assert.match(msg2, /Transaction address reset/);
    } finally {
      await session.close();
    }
  });

  test('W-12 & Y-6: missing screens time out with TIMEOUT and ScheduledTransfers renders all controls', async () => {
    const session = await openMockSession(browser, portal.baseUrl, 2_000);
    try {
      const sched = await getScheduledTransfers(session, '10001');
      assert.equal(sched.slots.length, 4);
      assert.deepEqual(getActiveSendSlots(sched, '10001'), ['A']);

      portal.state.missingScreens = [
        '/FacilityCodes.aspx',
        '/Relays.aspx',
        '/SysMsg.aspx',
        '/HolidaySchedule.aspx',
        '/Preferences.aspx',
      ];
      await assert.rejects(() => getFacilityCodes(session, '10001'), DkCloudTimeoutError);
      await assert.rejects(() => getRelaysConfig(session, '10001'), DkCloudTimeoutError);
      await assert.rejects(() => getSystemMessage(session, '10001'), DkCloudTimeoutError);
      await assert.rejects(() => getHolidaySchedule(session, '10001'), DkCloudTimeoutError);
      await assert.rejects(() => getPreferences(session), DkCloudTimeoutError);
    } finally {
      portal.state.missingScreens = [];
      await session.close();
    }
  });

  test('Y-8: HolidaySchedule toggle accepts confirm dialog when contracted and toggles without dialog for none', async () => {
    try {
      portal.state.holidaysForSecurityLevels = false;
      portal.state.holidayToggleDialog = true;
      const dialogSession = await openMockSession(
        browser,
        portal.baseUrl,
        5000,
        SYNTHETIC_PORTAL_CONTRACT,
      );
      try {
        // ON asks with TZ4 wording and reads back checked = true.
        let dispatched = 0;
        await updateHolidaySchedule(
          dialogSession,
          '10001',
          { holidaysForSecurityLevels: true, holidays: [] },
          {
            onDispatch: () => {
              dispatched += 1;
            },
          },
        );
        assert.equal(dispatched, 2);
        assert.equal(portal.state.holidaysForSecurityLevels, true);

        // OFF asks no dialog and reads back checked = false.
        await updateHolidaySchedule(
          dialogSession,
          '10001',
          { holidaysForSecurityLevels: false, holidays: [] },
          {
            onDispatch: () => {
              dispatched += 1;
            },
          },
        );
        assert.equal(dispatched, 4);
        assert.equal(portal.state.holidaysForSecurityLevels, false);

        // Changed wording is detected before clicking (zero dispatch, zero toggle).
        portal.state.holidayToggleWordingOverride = 'Changed holiday prompt?';
        let wordingDispatched = 0;
        await assert.rejects(
          () =>
            updateHolidaySchedule(
              dialogSession,
              '10001',
              { holidaysForSecurityLevels: true, holidays: [] },
              {
                onDispatch: () => {
                  wordingDispatched += 1;
                },
              },
            ),
          (err: unknown) =>
            err instanceof DkCloudIncompleteReadError &&
            err.details?.reason === 'unexpected_confirm_text',
        );
        assert.equal(wordingDispatched, 0);
        assert.equal(portal.state.holidaysForSecurityLevels, false);
        portal.state.holidayToggleWordingOverride = undefined;
      } finally {
        portal.state.holidayToggleWordingOverride = undefined;
        await dialogSession.close();
      }

      // Missing handler fails closed before clicking.
      portal.state.holidaysForSecurityLevels = false;
      portal.state.holidayToggleDialog = false;
      const missingHandlerSession = await openMockSession(
        browser,
        portal.baseUrl,
        5000,
        SYNTHETIC_PORTAL_CONTRACT,
      );
      try {
        await assert.rejects(
          () =>
            updateHolidaySchedule(missingHandlerSession, '10001', {
              holidaysForSecurityLevels: true,
              holidays: [],
            }),
          DkCloudIncompleteReadError,
        );
      } finally {
        await missingHandlerSession.close();
      }

      // Missing dialog with the live handler intact fails closed after click.
      portal.state.holidaysForSecurityLevels = false;
      portal.state.holidayToggleDialog = true;
      const suppressedDialogSession = await openMockSession(
        browser,
        portal.baseUrl,
        5000,
        SYNTHETIC_PORTAL_CONTRACT,
      );
      try {
        await suppressedDialogSession
          .getPage()
          .context()
          .addInitScript(() => {
            window.confirm = () => true;
          });
        await assert.rejects(
          () =>
            updateHolidaySchedule(suppressedDialogSession, '10001', {
              holidaysForSecurityLevels: true,
              holidays: [],
            }),
          (err: unknown) =>
            err instanceof DkCloudTransportError &&
            /Expected portal confirmation dialog did not appear/.test(err.message),
        );
      } finally {
        await suppressedDialogSession.close();
      }

      portal.state.holidaysForSecurityLevels = false;
      portal.state.holidayToggleDialog = false;
      const noDialogSession = await openMockSession(browser, portal.baseUrl, 5000, {
        ...SYNTHETIC_PORTAL_CONTRACT,
        holidayToggleConfirm: { kind: 'none' },
      });
      try {
        let dispatched = 0;
        await updateHolidaySchedule(
          noDialogSession,
          '10001',
          { holidaysForSecurityLevels: true, holidays: [] },
          {
            onDispatch: () => {
              dispatched += 1;
            },
          },
        );
        assert.equal(dispatched, 2);
      } finally {
        await noDialogSession.close();
      }
    } finally {
      portal.state.holidaysForSecurityLevels = false;
      portal.state.holidayToggleDialog = true;
    }
  });

  test('CC-1: popup save clicked before deadlineAt times out at deadlineAt when portal answers late', async () => {
    const session = await openMockSession(browser, portal.baseUrl, 5_000);
    const context = session.getContext();
    try {
      await context.route('**/SysMsg.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          /window\.__fireEndRequest\(null\);/g,
          'window.__fireEndRequest(null, 600);',
        );
        await route.fulfill({ response: res, body });
      });

      let dispatched = 0;
      await assert.rejects(
        () =>
          updateSystemMessage(
            session,
            '10001',
            {
              mode: 'Single Line',
              singleLineMessage: 'HELLO',
              singleLineInstructions: 'DIAL',
            },
            {
              deadlineAt: Date.now() + 250,
              onDispatch: () => {
                dispatched += 1;
              },
            },
          ),
        DkCloudTimeoutError,
      );
      assert.equal(dispatched, 1);
    } finally {
      await session.close();
    }
  });

  test('R6-3: getSecurityLevel does not start time-zone postback after deadlineAt expires during level change', async () => {
    const session = await openMockSession(browser, portal.baseUrl, 5_000);
    const context = session.getContext();
    try {
      await context.route('**/EntrySystemManager.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          '<option value="02" selected>02</option>',
          '<option value="02" selected>02</option><option value="03">03</option>',
        );
        await route.fulfill({ response: res, body });
      });
      await session.getPage().goto(`${portal.baseUrl}/EntrySystemManager.aspx`, {
        waitUntil: 'domcontentloaded',
      });
      await session.getPage().evaluate(() => {
        const sel = document.getElementById('ddlSecurityLevel') as HTMLSelectElement;
        sel.onchange = () => {
          // Real delay pushes past the phase deadline during the level change postback.
          window.__fireEndRequest?.(null, 250, sel);
        };
        const tzBtn = document.getElementById('btn_SecurityLevel_TZ_2') as HTMLButtonElement;
        tzBtn.onclick = () => {
          document.body.dataset.tz2Clicked = 'true';
          window.__fireEndRequest?.(null, 5, tzBtn);
        };
      });

      await assert.rejects(
        () => getSecurityLevel(session, '10001', '03', 2, { deadlineAt: Date.now() + 200 }),
        DkCloudTimeoutError,
      );
      assert.equal(
        await session.getPage().evaluate(() => document.body.dataset.tz2Clicked ?? ''),
        '',
      );
    } finally {
      await session.close();
    }
  });

  test('R6-3: getSecurityLevel times out when final time-zone postback answers after deadlineAt', async () => {
    const session = await openMockSession(browser, portal.baseUrl, 5_000);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const tzBtn = document.getElementById('btn_SecurityLevel_TZ_2') as HTMLButtonElement;
        tzBtn.onclick = () => {
          window.__fireEndRequest?.(null, 450, tzBtn);
        };
      });

      await assert.rejects(
        () => getSecurityLevel(session, '10001', '02', 2, { deadlineAt: Date.now() + 200 }),
        DkCloudTimeoutError,
      );
    } finally {
      await session.close();
    }
  });

  test('F-2 / R8-2: updateScheduledTransfers with absent EditingCore refuses before onDispatch with zero commits', async () => {
    const session = await openMockSession(browser, portal.baseUrl, 5_000);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const origFind = window.$find;
        window.$find = (id: string) => {
          const grid = origFind?.(id) ?? null;
          if (id === 'grdDataTransferSched' && grid) {
            return {
              ...grid,
              get_behaviors: () => ({
                get_paging: () => null,
                get_editingCore: () => null,
              }),
            };
          }
          return grid;
        };
      });

      let dispatched = 0;
      await assert.rejects(
        () =>
          updateScheduledTransfers(
            session,
            '10001',
            { systems: [{ entrySystemId: '10001', enabled: true }] },
            {
              onDispatch: () => {
                dispatched += 1;
              },
            },
          ),
        (err: unknown) =>
          err instanceof DkCloudIncompleteReadError &&
          err.details?.reason === 'missing_editing_core',
      );
      assert.equal(dispatched, 0);
    } finally {
      await session.close();
    }
  });

  test('R9-2: updateElevatorReferences refuses late change-handler resets before onDispatch', async () => {
    const session = await openMockSession(browser, portal.baseUrl, 5_000);
    try {
      await session.getContext().route('**/ElevatorReference.aspx*', async (route) => {
        const res = await route.fetch();
        const original = await res.text();
        const patched = original.replace(
          '</body>',
          `<script>
            (function () {
              var txt = document.getElementById('txt_1');
              var chk = document.getElementById('chk_1_1');
              if (txt) {
                txt.addEventListener('change', function () {
                  txt.value = 'Floor 1';
                });
              }
              if (chk) {
                chk.addEventListener('change', function () {
                  chk.checked = true;
                });
              }
            })();
          </script></body>`,
        );
        await route.fulfill({ response: res, body: patched });
      });

      let dispatched = 0;
      await assert.rejects(
        () =>
          updateElevatorReferences(
            session,
            '10001',
            [{ index: 1, text: 'Lobby', elevators: { 1: false } }],
            {
              onDispatch: () => {
                dispatched += 1;
              },
            },
          ),
        DkCloudValidationError,
      );
      assert.equal(dispatched, 0);
    } finally {
      await session.close();
    }
  });

  test('getRelaysConfig reads Tracker rows, which have a name but no hold-open indicator and no time field', async () => {
    const prevTracker = portal.state.trackerEnabled;
    const prevT2 = portal.state.tracker2Enabled;
    portal.state.trackerEnabled = true;
    portal.state.tracker2Enabled = true;
    const session = await openMockSession(browser, portal.baseUrl, 5_000);
    try {
      const config = await getRelaysConfig(session, '10001');
      assert.equal(config.tracker2Enabled, true);
      assert.deepEqual(
        config.relays.map((relay) => relay.index),
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      );
      for (const relay of config.relays.filter((row) => row.index >= 3)) {
        assert.deepEqual(relay, {
          index: relay.index,
          header: String(relay.index),
          holdOpen: false,
          description: `Relay ${relay.index}`,
          time: '',
        });
      }
    } finally {
      portal.state.trackerEnabled = prevTracker;
      portal.state.tracker2Enabled = prevT2;
      await session.close();
    }
  });

  test('CC-7: updateRelays refuses values for ranges being switched off and settles all Tracker switches before filling relay fields', async () => {
    const prevTracker = portal.state.trackerEnabled;
    const prevT1 = portal.state.tracker1Enabled;
    const prevT2 = portal.state.tracker2Enabled;
    portal.state.trackerEnabled = true;
    portal.state.tracker1Enabled = true;
    portal.state.tracker2Enabled = true;
    const session = await openMockSession(browser, portal.baseUrl, 5_000);
    try {
      await assert.rejects(
        () =>
          updateRelays(session, '10001', [{ index: 11, time: '05' }], {
            tracker1Enabled: false,
          }),
        DkCloudValidationError,
      );
      await assert.rejects(
        () =>
          updateRelays(session, '10001', [{ index: 3, description: 'Extra' }], {
            tracker2Enabled: false,
          }),
        DkCloudValidationError,
      );

      let recordedOrder: string[] = [];
      await session.getContext().route('**/__action*name=relayOrder*', async (route) => {
        const parsed = new URL(route.request().url());
        recordedOrder = JSON.parse(parsed.searchParams.get('order') ?? '[]') as string[];
        await route.fulfill({ status: 200, body: 'ok' });
      });
      await session.getContext().route('**/Relays.aspx*', async (route) => {
        const res = await route.fetch();
        const original = await res.text();
        const patched = original.replace(
          '</body>',
          `<script>
            (function () {
              window.__relayEventOrder = [];
              document.addEventListener('click', function (ev) {
                var id = ev.target && ev.target.id;
                if (id === 'chkAddlRelaysTracker_1' || id === 'chkAddlRelaysTracker_2') {
                  window.__relayEventOrder.push('toggle:' + id);
                }
              }, true);
              document.addEventListener('input', function (ev) {
                var id = ev.target && ev.target.id;
                if (id === 'txtRelayTime_1' || id === 'txtRelayTime_2') {
                  window.__relayEventOrder.push('fill:' + id);
                }
              }, true);
              var origSave = window.__saveRelays;
              window.__saveRelays = async function () {
                await fetch('/__action?name=relayOrder&order=' + encodeURIComponent(JSON.stringify(window.__relayEventOrder)));
                return origSave();
              };
            })();
          </script></body>`,
        );
        await route.fulfill({ response: res, body: patched });
      });

      await updateRelays(
        session,
        '10001',
        [
          { index: 1, time: '05' },
          { index: 2, time: '08' },
        ],
        { tracker1Enabled: false, tracker2Enabled: false },
      );

      const lastToggle = Math.max(
        recordedOrder.indexOf('toggle:chkAddlRelaysTracker_1'),
        recordedOrder.indexOf('toggle:chkAddlRelaysTracker_2'),
      );
      const firstFill = Math.min(
        recordedOrder.indexOf('fill:txtRelayTime_1'),
        recordedOrder.indexOf('fill:txtRelayTime_2'),
      );
      assert.ok(
        lastToggle >= 0 && firstFill > lastToggle,
        `Unexpected order: ${JSON.stringify(recordedOrder)}`,
      );
    } finally {
      portal.state.trackerEnabled = prevTracker;
      portal.state.tracker1Enabled = prevT1;
      portal.state.tracker2Enabled = prevT2;
      await session.close();
    }
  });

  test('EE-3: every settings mutator gives up at the step deadline on a stalled page', async () => {
    const cases: Array<{
      name: string;
      isPopup: boolean;
      run: (session: DoorKingSession, deadlineAt: number) => Promise<void>;
    }> = [
      {
        name: 'updateSystemInfo',
        isPopup: false,
        run: (s, deadlineAt) => updateSystemInfo(s, '10001', { talkTime: '10' }, { deadlineAt }),
      },
      {
        name: 'updateHoldOpen',
        isPopup: false,
        run: (s, deadlineAt) =>
          updateHoldOpen(
            s,
            '10001',
            [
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
                relays: { 0: true },
              },
            ],
            { deadlineAt },
          ),
      },
      {
        name: 'updateSecurityLevel',
        isPopup: false,
        run: (s, deadlineAt) =>
          updateSecurityLevel(
            s,
            '10001',
            {
              level: '02',
              timeZone: 1,
              description: 'Stalled',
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
              relays: { 0: true },
              floors: {},
            },
            { deadlineAt },
          ),
      },
      {
        name: 'updateAntiPassBack',
        isPopup: false,
        run: (s, deadlineAt) => updateAntiPassBack(s, '10001', { mode: 'Off' }, { deadlineAt }),
      },
      {
        name: 'updateRelays',
        isPopup: true,
        run: (s, deadlineAt) =>
          updateRelays(s, '10001', [{ index: 0, time: '05' }], {
            deadlineAt,
            verifyBefore: () => {},
          }),
      },
      {
        name: 'updateFacilityCodes',
        isPopup: true,
        run: (s, deadlineAt) => updateFacilityCodes(s, '10001', { enabled: false }, { deadlineAt }),
      },
      {
        name: 'updateHolidaySchedule',
        isPopup: true,
        run: (s, deadlineAt) => updateHolidaySchedule(s, '10001', { holidays: [] }, { deadlineAt }),
      },
      {
        name: 'updateSystemMessage',
        isPopup: true,
        run: (s, deadlineAt) =>
          updateSystemMessage(
            s,
            '10001',
            { mode: 'Single Line', singleLineMessage: 'Hi', singleLineInstructions: '' },
            { deadlineAt },
          ),
      },
      {
        name: 'updateRelayElevator',
        isPopup: true,
        run: (s, deadlineAt) =>
          updateRelayElevator(
            s,
            '10001',
            { matrix: { 0: { 1: true } } },
            {
              deadlineAt,
              verifyBefore: () => {},
            },
          ),
      },
      {
        name: 'updateElevatorReferences',
        isPopup: true,
        run: (s, deadlineAt) =>
          updateElevatorReferences(s, '10001', [{ index: 1, text: 'A', elevators: { 1: true } }], {
            deadlineAt,
            verifyBefore: () => {},
          }),
      },
    ];

    for (const c of cases) {
      const session = await openMockSession(browser, portal.baseUrl, 30_000);
      const originalGetPage = session.getPage.bind(session);
      const ctx = session.getContext();
      const originalNewPage = ctx.newPage.bind(ctx);
      try {
        let stallNow = !c.isPopup;
        let readerReached = false;
        const stallPage = (realPage: Page): Page => {
          const realEvaluate = realPage.evaluate.bind(realPage);
          return new Proxy(realPage, {
            get(target, prop, receiver) {
              if (prop === 'evaluate') {
                return async (fn: unknown, arg?: unknown): Promise<unknown> => {
                  if (!stallNow) {
                    return Reflect.apply(realEvaluate, target, [fn, arg]) as unknown;
                  }
                  readerReached = true;
                  return new Promise<never>(() => {});
                };
              }
              const value: unknown = Reflect.get(target, prop, receiver);
              if (typeof value === 'function') {
                return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
              }
              return value;
            },
          });
        };
        if (c.isPopup) {
          ctx.newPage = async () => {
            const popup = await originalNewPage();
            const originalGoto = popup.goto.bind(popup);
            const originalWait = popup.waitForSelector.bind(popup);
            const proxy = stallPage(popup);
            proxy.goto = originalGoto;
            const wrappedWait = async (
              ...args: Parameters<Page['waitForSelector']>
            ): Promise<Awaited<ReturnType<Page['waitForSelector']>>> => {
              const res = await originalWait(...args);
              // Stall only after popup readiness completes so the reader itself (not the login probe) is exercised.
              stallNow = true;
              return res;
            };
            proxy.waitForSelector = wrappedWait as Page['waitForSelector'];
            return proxy;
          };
        } else {
          const patched = stallPage(originalGetPage());
          session.getPage = () => patched;
        }
        const startedAt = Date.now();
        await assert.rejects(() => c.run(session, startedAt + 250), DkCloudTimeoutError, c.name);
        const elapsedMs = Date.now() - startedAt;
        assert.equal(readerReached, true, `${c.name} must reach stalled reader evaluate`);
        assert.ok(
          elapsedMs < 2_500,
          `${c.name} should fail at ~250ms step deadline (not 30s session), took ${elapsedMs}ms`,
        );
      } finally {
        ctx.newPage = originalNewPage;
        session.getPage = originalGetPage;
        await session.close();
      }
    }
  });

  test('FF-3: Tracker toggles and settings mutators reach the click for step limits 1s, 60s, 120s, and 1800s', async () => {
    const prevTracker = portal.state.trackerEnabled;
    const prevT1 = portal.state.tracker1Enabled;
    const prevT2 = portal.state.tracker2Enabled;
    const stepLimitsMs = [1_000, 60_000, 120_000, 1_800_000] as const;

    try {
      for (const stepTimeoutMs of stepLimitsMs) {
        portal.state.trackerEnabled = true;
        portal.state.tracker1Enabled = false;
        portal.state.tracker2Enabled = false;
        const session = await openMockSession(browser, portal.baseUrl, 30_000);
        try {
          const answerReserveMs = Math.min(session.timeoutMs, Math.floor(stepTimeoutMs / 4));
          const opts = () => ({
            deadlineAt: Date.now() + stepTimeoutMs,
            answerReserveMs,
          });
          let relayDispatches = 0;
          await updateRelays(session, '10001', [{ index: 0, time: '05' }], {
            tracker1Enabled: true,
            tracker2Enabled: true,
            ...opts(),
            onDispatch: () => {
              relayDispatches += 1;
            },
          });
          // Two Tracker toggle clicks + Save click.
          assert.equal(relayDispatches, 3, `updateRelays stepTimeoutMs=${stepTimeoutMs}`);

          const checkSingleClick = async (
            name: string,
            run: (o: {
              deadlineAt: number;
              answerReserveMs: number;
              onDispatch: () => void;
            }) => Promise<void>,
          ) => {
            let dispatched = 0;
            await run({
              ...opts(),
              onDispatch: () => {
                dispatched += 1;
              },
            });
            assert.ok(dispatched >= 1, `${name} stepTimeoutMs=${stepTimeoutMs} must dispatch`);
          };

          await checkSingleClick('updateSystemInfo', (o) =>
            updateSystemInfo(session, '10001', { talkTime: '10' }, o),
          );
          await checkSingleClick('updateHoldOpen', (o) =>
            updateHoldOpen(
              session,
              '10001',
              [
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
                  relays: { 0: true },
                },
              ],
              o,
            ),
          );
          await checkSingleClick('updateSecurityLevel', (o) =>
            updateSecurityLevel(
              session,
              '10001',
              {
                level: '02',
                timeZone: 1,
                description: 'FF3',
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
                relays: { 0: true },
                floors: {},
              },
              o,
            ),
          );
          await checkSingleClick('updateAntiPassBack', (o) =>
            updateAntiPassBack(session, '10001', { facilityCounter: '0' }, o),
          );
          await checkSingleClick('updateFacilityCodes', (o) =>
            updateFacilityCodes(session, '10001', { enabled: false }, o),
          );
          await checkSingleClick('updateHolidaySchedule', (o) =>
            updateHolidaySchedule(session, '10001', { holidays: [] }, o),
          );
          await checkSingleClick('updateSystemMessage', (o) =>
            updateSystemMessage(
              session,
              '10001',
              { mode: 'Single Line', singleLineMessage: 'FF3', singleLineInstructions: '' },
              o,
            ),
          );
          await checkSingleClick('updateRelayElevator', (o) =>
            updateRelayElevator(session, '10001', { matrix: { 0: { 1: true } } }, o),
          );
          await checkSingleClick('updateElevatorReferences', (o) =>
            updateElevatorReferences(
              session,
              '10001',
              [{ index: 1, text: 'A', elevators: { 1: true } }],
              o,
            ),
          );
        } finally {
          await session.close();
        }
      }
    } finally {
      portal.state.trackerEnabled = prevTracker;
      portal.state.tracker1Enabled = prevT1;
      portal.state.tracker2Enabled = prevT2;
    }
  });

  test('GG-2: updateRelays with both Trackers succeeds with 3 dispatches when total answer time exceeds popup deadline', async () => {
    const prevTracker = portal.state.trackerEnabled;
    const prevT1 = portal.state.tracker1Enabled;
    const prevT2 = portal.state.tracker2Enabled;
    portal.state.trackerEnabled = true;
    portal.state.tracker1Enabled = false;
    portal.state.tracker2Enabled = false;
    const session = await openMockSession(browser, portal.baseUrl, 2_000);
    try {
      await session.getContext().route('**/Relays.aspx*', async (route) => {
        const res = await route.fetch();
        const original = await res.text();
        // Force each of the 3 postbacks (Tracker 1, Tracker 2, Save) to take 900ms:
        // total 2,700ms > 2,000ms popup deadline, while each stays inside its own 2,000ms budget.
        const patched = original.replace(
          '</body>',
          `<script>
            (function () {
              var origFire = window.__fireEndRequest;
              window.__fireEndRequest = function (err, _delayMs, sourceEl) {
                return origFire(err, 900, sourceEl);
              };
            })();
          </script></body>`,
        );
        await route.fulfill({ response: res, body: patched });
      });

      let dispatches = 0;
      const startedAt = Date.now();
      await updateRelays(session, '10001', [{ index: 0, time: '07' }], {
        tracker1Enabled: true,
        tracker2Enabled: true,
        deadlineAt: startedAt + 20_000,
        answerReserveMs: 50,
        onDispatch: () => {
          dispatches += 1;
        },
      });
      const elapsedMs = Date.now() - startedAt;
      assert.equal(dispatches, 3);
      assert.ok(
        elapsedMs > 2_000,
        `expected total relay + tracker time to exceed the 2,000ms popup deadline, got ${elapsedMs}ms`,
      );
    } finally {
      await session.getContext().unroute('**/Relays.aspx*');
      portal.state.trackerEnabled = prevTracker;
      portal.state.tracker1Enabled = prevT1;
      portal.state.tracker2Enabled = prevT2;
      await session.close();
    }
  });

  test('HH-6: readDeviceAssociationsFromPage and readScheduledTransfersFromPage enforce deadlineAt on row reads', async () => {
    const session = await openMockSession(browser, portal.baseUrl, 2_000);
    try {
      const realPage = session.getPage();
      await realPage.evaluate(() => {
        const dev = document.createElement('input');
        dev.id = 'txtDevice_0';
        dev.value = '100';
        const from = document.createElement('input');
        from.id = 'txtFrom_0';
        from.value = '1';
        const to = document.createElement('input');
        to.id = 'txtTo_0';
        to.value = '2';
        const sched = document.createElement('div');
        sched.id = 'grdDataTransferSched';
        document.body.append(dev, from, to, sched);

        const origFind = window.$find;
        window.$find = (id: string) =>
          id === 'grdDataTransferSched'
            ? {
                get_columns: () => ({
                  get_length: () => 10,
                  get_column: (i: number) => ({
                    get_key: () =>
                      [
                        'EntrySystemID',
                        'Enabled',
                        'Name',
                        'Sched_A',
                        'Sched_B',
                        'Sched_C',
                        'Sched_D',
                        'LastActivity',
                        'ModifiedSince',
                        'LastReceived',
                      ][i] ?? '',
                    get_headerText: () => '',
                    get_hidden: () => false,
                  }),
                }),
                get_rows: () => ({
                  get_length: () => 0,
                  get_row: () => ({
                    get_dataKey: () => [],
                    get_element: () => document.body,
                    get_cellByColumnKey: () => null,
                  }),
                }),
                get_behaviors: () => ({ get_paging: () => null }),
              }
            : (origFind?.(id) ?? null);
      });

      const stallOnControl = (targetId: string) => {
        let reached = false;
        const realEvaluate = realPage.evaluate.bind(realPage);
        const page = new Proxy(realPage, {
          get(target, prop, receiver) {
            if (prop === 'evaluate') {
              return async (fn: unknown, arg?: unknown) => {
                if (
                  Array.isArray(arg) &&
                  arg.some(
                    (item: unknown) =>
                      typeof item === 'object' &&
                      item !== null &&
                      'id' in item &&
                      item.id === targetId,
                  )
                ) {
                  reached = true;
                  await new Promise<void>((resolve) => setTimeout(resolve, 900));
                }
                return Reflect.apply(realEvaluate, target, [fn, arg]) as unknown;
              };
            }
            const value: unknown = Reflect.get(target, prop, receiver);
            if (typeof value === 'function') {
              return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
            }
            return value;
          },
        });
        return { page, wasReached: () => reached };
      };

      const assoc = stallOnControl('txtDevice_0');
      const assocStart = Date.now();
      await assert.rejects(
        () =>
          readDeviceAssociationsFromPage(assoc.page, {
            deadlineAt: assocStart + 200,
            timeoutMs: 2_000,
            action: 'reading DeviceAssociation.aspx',
          }),
        DkCloudTimeoutError,
      );
      assert.equal(assoc.wasReached(), true);
      assert.ok(Date.now() - assocStart < 750);

      const sched = stallOnControl('chkDataTransferSched_A_Sun');
      const schedStart = Date.now();
      await assert.rejects(
        () => readScheduledTransfersFromPage(sched.page, 2_000, schedStart + 200),
        DkCloudTimeoutError,
      );
      assert.equal(sched.wasReached(), true);
      assert.ok(Date.now() - schedStart < 750);
    } finally {
      await session.close();
    }
  });

  test('SysInfo single-key resolver gates sensitive fields and Tracker toggle separately', async () => {
    const gatedContract: PortalContract = {
      ...PRODUCTION_PORTAL_CONTRACT,
      acceptedSuccessMessages: {
        ...PRODUCTION_PORTAL_CONTRACT.acceptedSuccessMessages,
        systemInfoSaved: { selector: '#lblMsg', text: '' },
        systemTrackerToggleSaved: null,
      },
    };
    const sensitivePatches = [
      { areaCodes: '10' },
      { antiPassBackEnabled: true },
      { transactionsEnabled: false },
      { interfaceWith: true },
      { multipleSystems: true },
      { serviceType: '1' },
      { baudRate: '9600' },
      { timeZone: '1' },
      { talkTime: '1:05', areaCodes: '10' },
    ];
    for (const patch of sensitivePatches) {
      const env = createFakeConfigEnv({ contract: gatedContract });
      await assert.rejects(
        () => updateSystemInfo(env.session, '10001', patch),
        (err: unknown) =>
          err instanceof DkCloudIncompleteReadError &&
          err.details?.reason === 'portal_contract_unverified' &&
          Array.isArray(err.details?.missing) &&
          err.details.missing.includes('acceptedSuccessMessages.systemSensitiveFieldsSaved'),
      );
      assert.equal(env.clicks.length, 0);
    }

    const mixedEnv = createFakeConfigEnv({ contract: gatedContract });
    await assert.rejects(
      () => updateSystemInfo(mixedEnv.session, '10001', { trackerEnabled: true, talkTime: '1:05' }),
      DkCloudValidationError,
    );
    assert.equal(mixedEnv.clicks.length, 0);

    const lockedTrackerEnv = createFakeConfigEnv({ contract: gatedContract });
    await assert.rejects(
      () => updateSystemInfo(lockedTrackerEnv.session, '10001', { trackerEnabled: true }),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError &&
        err.details?.reason === 'portal_contract_unverified' &&
        Array.isArray(err.details?.missing) &&
        err.details.missing.includes('acceptedSuccessMessages.systemTrackerToggleSaved'),
    );
    assert.equal(lockedTrackerEnv.clicks.length, 0);

    // talkTime alone passes when systemInfoSaved is set.
    const normalEnv = createFakeConfigEnv({ contract: gatedContract });
    await updateSystemInfo(normalEnv.session, '10001', { talkTime: '1:05' });
    assert.deepEqual(
      normalEnv.clicks.filter((c) => !c.trial).map((c) => c.selector),
      ['#btn_SysInfo_Save'],
    );
    const talkTimeEl = normalEnv.elements.get('txtSysInfoTalkTime');
    assert.ok(talkTimeEl instanceof FakeInput);
    assert.equal(talkTimeEl.value, '1:05');

    // trackerEnabled with explicit undefined talkTime routes through systemTrackerToggleSaved even with systemInfoSaved closed.
    const trackerOpenEnv = createFakeConfigEnv({
      contract: {
        ...PRODUCTION_PORTAL_CONTRACT,
        acceptedSuccessMessages: {
          ...PRODUCTION_PORTAL_CONTRACT.acceptedSuccessMessages,
          systemInfoSaved: null,
          systemTrackerToggleSaved: { selector: '#lblMsg', text: '' },
        },
      },
    });
    await updateSystemInfo(trackerOpenEnv.session, '10001', {
      trackerEnabled: true,
      talkTime: undefined,
    });
    assert.deepEqual(
      trackerOpenEnv.clicks.filter((c) => !c.trial).map((c) => c.selector),
      ['#btn_SysInfo_Save'],
    );
    const trackerEl = trackerOpenEnv.elements.get('chkSysInfoTracker');
    assert.ok(trackerEl instanceof FakeInput);
    assert.equal(trackerEl.checked, true);
  });

  test('updateRelays refuses locked Tracker switches before opening Relays.aspx', async () => {
    let opened = false;
    const lockedSession = {
      contract: {
        ...PRODUCTION_PORTAL_CONTRACT,
        allowedTrackerSwitches: { tracker1: false, tracker2: false },
        acceptedSuccessMessages: {
          ...PRODUCTION_PORTAL_CONTRACT.acceptedSuccessMessages,
          relaysSaved: { selector: '#lblMsg', text: 'Relays Saved' },
        },
      },
      buildPopupUrl: async () => {
        opened = true;
        throw new Error('Relays.aspx must not be opened for a locked Tracker switch');
      },
    } as unknown as DoorKingSession;

    for (const options of [
      { tracker1Enabled: true },
      { tracker1Enabled: false },
      { tracker2Enabled: true },
      { tracker2Enabled: false },
    ]) {
      const board =
        'tracker1Enabled' in options
          ? 'allowedTrackerSwitches.tracker1'
          : 'allowedTrackerSwitches.tracker2';
      await assert.rejects(
        () => updateRelays(lockedSession, '10001', [], options),
        (err: unknown) =>
          err instanceof DkCloudIncompleteReadError &&
          err.details?.reason === 'portal_contract_unverified' &&
          Array.isArray(err.details?.missing) &&
          err.details.missing.includes(board),
      );
    }
    assert.equal(opened, false);
  });

  test('assertTimeSpan rejects end before begin and allows valid/equal/unset windows', async () => {
    for (const [begin, end] of [
      ['01:00 PM', '12:00 AM'],
      ['12:30 PM', '12:15 AM'],
      ['08:05 AM', '08:00 AM'],
    ] as const) {
      assert.throws(
        () => assertTimeSpan('securityLevel.endTime', begin, end),
        (err: unknown) =>
          err instanceof DkCloudValidationError &&
          err.details?.fieldName === 'securityLevel.endTime' &&
          err.details?.reason === 'time_span_crosses_midnight',
        `${begin} -> ${end}`,
      );
    }
    for (const [begin, end] of [
      ['01:00 PM', '11:45 PM'],
      ['08:00 AM', '08:00 AM'],
      ['', '12:00 AM'],
      ['01:00 PM', ''],
      ['00:00 AM', '12:00 AM'],
      ['01:00 PM', '00:00 AM'],
      ['bad', '01:00 AM'],
    ] as const) {
      assert.doesNotThrow(
        () => assertTimeSpan('securityLevel.endTime', begin, end),
        `${begin} -> ${end}`,
      );
    }

    let openedPage = false;
    const fakeSession = {
      contract: PRODUCTION_PORTAL_CONTRACT,
      getPage: () => {
        openedPage = true;
        throw new Error('must not open a page for a midnight-crossing window');
      },
    } as unknown as DoorKingSession;
    await assert.rejects(
      () =>
        updateSecurityLevel(fakeSession, '10001', {
          level: '02',
          timeZone: 1,
          description: 'Night',
          beginTime: '01:00 PM',
          endTime: '12:00 AM',
          days: { sun: true, mon: true, tue: true, wed: true, thu: true, fri: true, sat: true },
          relays: {},
          floors: {},
        }),
      (err: unknown) =>
        err instanceof DkCloudValidationError &&
        err.details?.reason === 'time_span_crosses_midnight',
    );
    const days = {
      sun: false,
      mon: true,
      tue: false,
      wed: false,
      thu: false,
      fri: false,
      sat: false,
    };
    await assert.rejects(
      () =>
        updateHoldOpen(fakeSession, '10001', [
          { slot: 1, beginTime: '08:00 AM', endTime: '05:00 PM', days, relays: {} },
          { slot: 7, beginTime: '10:00 PM', endTime: '06:00 AM', days, relays: {} },
        ]),
      (err: unknown) =>
        err instanceof DkCloudValidationError &&
        err.details?.fieldName === 'holdOpen.7.endTime' &&
        err.details?.reason === 'time_span_crosses_midnight',
    );
    assert.equal(openedPage, false);
  });

  test('SysInfo trims single-space unset tones and blurs masked dialFirst on clear; sticky mask value still fails', async () => {
    const portal = await startMockPortal();
    try {
      const session = await openMockSession(
        browser,
        portal.baseUrl,
        10_000,
        PRODUCTION_PORTAL_CONTRACT,
      );
      try {
        const before = await getSystemInfo(session, '10001');
        // Mock serves unset tones on relay 1 as single spaces (' ').
        const relay1Before = before.relays.find((r) => r.relayIndex === 1);
        assert.equal(relay1Before?.momentary, '');
        assert.equal(relay1Before?.hold, '');
        assert.equal(relay1Before?.release, '');
        assert.equal(relay1Before?.hold1Hr, '');

        // Seed server state with dialFirst='1' and tone='5'.
        portal.state.seedSysInfo = {
          ...before,
          dialFirst: '1',
          relays: before.relays.map((r) => (r.relayIndex === 1 ? { ...r, momentary: '5' } : r)),
        };
      } finally {
        await session.close();
      }

      // Reopen a writer session so the browser actually loads '1' and '5' before clearing.
      const writerSession = await openMockSession(
        browser,
        portal.baseUrl,
        10_000,
        PRODUCTION_PORTAL_CONTRACT,
      );
      try {
        const seeded = await getSystemInfo(writerSession, '10001');
        assert.equal(seeded.dialFirst, '1');
        assert.equal(seeded.relays.find((r) => r.relayIndex === 1)?.momentary, '5');
        await updateSystemInfo(writerSession, '10001', {
          dialFirst: '',
          relays: [{ relayIndex: 1, momentary: '' }],
        });
      } finally {
        await writerSession.close();
      }

      // Verify dialFirst cleared and tone stayed empty in a fresh session.
      const verifySession = await openMockSession(
        browser,
        portal.baseUrl,
        10_000,
        PRODUCTION_PORTAL_CONTRACT,
      );
      try {
        const after = await getSystemInfo(verifySession, '10001');
        assert.equal(after.dialFirst, '');
        assert.equal(after.relays.find((r) => r.relayIndex === 1)?.momentary, '');

        // Confirm that a masked field keeping a wrong value after blur still fails strictly.
        const page = verifySession.getPage();
        await page.evaluate(() => {
          const el = document.getElementById('txtSysInfoDialFirst');
          if (el instanceof HTMLInputElement) {
            el.onchange = () => {
              if (el.value === '') el.value = '_';
            };
            el.onblur = () => {
              el.value = 'STUCK';
            };
          }
        });
        await assert.rejects(
          () => updateSystemInfo(verifySession, '10001', { dialFirst: '' }),
          (err: unknown) => err instanceof DkCloudValidationError,
        );
      } finally {
        await verifySession.close();
      }
    } finally {
      await portal.close();
    }
  });

  test('RelayElevator requires all 19x8 (152) boxes and rejects a single missing cell', async () => {
    const portal = await startMockPortal();
    try {
      const session = await openMockSession(browser, portal.baseUrl, 5_000);
      try {
        const full = await getRelayElevator(session, '10001');
        assert.equal(Object.keys(full.matrix).length, 19);
        assert.equal(Object.keys(full.matrix[5] ?? {}).length, 8);

        await session.getContext().route('**/RelayElevator.aspx*', async (route) => {
          const res = await route.fetch();
          const body = (await res.text()).replace('<input id="chk_5_4" type="checkbox" />', '');
          await route.fulfill({ response: res, body });
        });
        await assert.rejects(
          () => getRelayElevator(session, '10001'),
          (err: unknown) =>
            err instanceof DkCloudIncompleteReadError &&
            Array.isArray(err.details?.missingIds) &&
            err.details.missingIds.includes('chk_5_4'),
        );
      } finally {
        await session.close();
      }
    } finally {
      await portal.close();
    }
  });
});
