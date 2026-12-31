/**
 * @module test/directory
 * Tests for extraDevices parsing, gate binding verification, tab-parameterized
 * Resident/Vendor device CRUD, Wave 1 Round 1/2 regressions (W-1, W-2, W-4,
 * W-12, W-13, W-21, X-6, X-13, X-14, X-18), and defects D-12, D-13, D-15.
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { Browser, Locator, Page } from 'playwright-core';
import {
  addDirectoryDevice,
  addResident,
  deleteDirectoryDevice,
  deleteResident,
  deleteVendor,
  exportResidentsCsv,
  getDirectoryDevices,
  getResidents,
  getVendors,
  parseGridExtraDevices,
  readResidentFormFromPage,
  readResidentSettingsFromPage,
  readVendorFormFromPage,
  searchResidents,
  updateDirectoryDevice,
  updateResident,
} from '../src/sdk/directory.ts';
import { verifyGateBinding } from '../src/sdk/entry-systems.ts';
import {
  DkCloudConflictError,
  DkCloudIncompleteReadError,
  DkCloudOperationError,
  DkCloudSessionExpiredError,
  DkCloudTimeoutError,
  DkCloudTransportError,
  DkCloudValidationError,
} from '../src/sdk/errors.ts';
import { PRODUCTION_PORTAL_CONTRACT, type PortalContract } from '../src/sdk/portal-contract.ts';
import type { DoorKingSession } from '../src/sdk/session.ts';
import type { EntrySystem } from '../src/sdk/types.ts';
import {
  launchTestBrowser,
  openMockSession,
  startMockPortal,
  type MockPortalServer,
} from './fixtures/mock-portal.ts';
import { SYNTHETIC_PORTAL_CONTRACT } from './fixtures/portal-contract.ts';

const RESIDENT_COLS = [
  'ID',
  'Name',
  'Hide',
  'AreaCode',
  'Phone',
  'DirectoryCode',
  'EntryCode',
  'SecurityLevel',
  'DeviceType',
  'Device',
  'MultiDevice',
  'Floor',
  'ElevatorRefno',
  'Notes',
  'ExtraDevices',
];

const VENDOR_COLS = [
  'ID',
  'Name',
  'DirectoryCode',
  'EntryCode',
  'SecurityLevel',
  'DeviceType',
  'Device',
  'MultiDevice',
  'Floor',
  'ElevatorRefno',
  'Notes',
  'ExtraDevices',
];

interface FakeInputConfig {
  type?: string;
  value?: string;
  checked?: boolean;
  maxLength?: number;
  onclick?: string | null;
  onClick?: () => void;
}

class FakeInput {
  tagName = 'INPUT';
  type: string;
  value: string;
  checked: boolean;
  maxLength: number;
  onclick: string | null;
  private onClick?: () => void;
  className = '';
  textContent = '';
  id: string;
  constructor(id: string, opts: FakeInputConfig = {}) {
    this.id = id;
    this.type = opts.type ?? 'text';
    this.value = opts.value ?? '';
    this.checked = opts.checked ?? false;
    this.maxLength = opts.maxLength ?? -1;
    this.onclick = opts.onclick ?? null;
    this.onClick = opts.onClick;
  }
  dispatchEvent(_ev: Event): boolean {
    return true;
  }
  click(): void {
    this.onClick?.();
  }
  getAttribute(name: string): string | null {
    if (name === 'onclick') {
      return this.onclick;
    }
    return null;
  }
  querySelectorAll(): FakeInput[] {
    return [];
  }
}

interface FakeGridDef {
  cols: string[];
  rows: Array<Record<string, unknown>>;
}

function createFakeDirectoryEnv(opts?: {
  missingIds?: string[];
  grids?: Record<string, FakeGridDef>;
  ownerFields?: Record<string, FakeInputConfig>;
  contract?: PortalContract;
  onClick?: (selector: string, trial: boolean, elements: Map<string, FakeInput>) => void;
}): {
  session: DoorKingSession;
  page: Page;
  clicks: Array<{ selector: string; trial: boolean }>;
  elements: Map<string, FakeInput>;
} {
  const missing = new Set(opts?.missingIds ?? []);
  const clicks: Array<{ selector: string; trial: boolean }> = [];
  const elements = new Map<string, FakeInput>();

  const defaults: Record<string, FakeInputConfig> = {
    hdnUpdateWarning: { value: 'n' },
    hdnEntrySystemID: { value: '10001' },
    tvw_SelectedNode: { value: 'tvw_2' },
    tvw_2: { type: 'button', onClick: () => fireEndRequest(elements.get('tvw_2') ?? null) },
    __tab_tc_tpResidents: { type: 'button' },
    __tab_tc_tpVendors: { type: 'button' },
    btn_Resident_Add: { type: 'button' },
    btn_Resident_DevAdd: { type: 'button' },
    btn_Resident_Settings: { type: 'button' },
    btnResidentSettingsSave: { type: 'button' },
    btnResidentSettingsClose: { type: 'button' },
    txtResidentHeader: { value: 'Resident' },
    txtVendorHeader: { value: 'Vendor' },
    tc_tpResidents_grdResidents: { type: 'button' },
    tc_tpResidents_txtResident_Name: { value: 'Alice' },
    tc_tpResidents_chkResident_Hide: { type: 'checkbox', checked: false },
    tc_tpResidents_txtResident_AreaCode: { value: '555' },
    tc_tpResidents_txtResident_PhoneNumber: { value: '0101' },
    tc_tpResidents_txtResident_DirectoryCode: { value: '101', maxLength: 4 },
    tc_tpResidents_txtResident_EntryCode: { value: '1234' },
    tc_tpResidents_txtResident_SecurityLevel: { value: '02' },
    tc_tpResidents_txtResident_Floor: { value: '' },
    tc_tpResidents_txtResident_ElevatorRef: { value: '' },
    tc_tpResidents_txtResident_Notes: { value: '' },
    tc_tpResidents_txtResident_DeviceAdd: { value: '' },
    tc_tpResidents_txtResident_DeviceNote: { value: '' },
    tc_tpResidents_btn_Resident_DeviceAdd: { type: 'button' },
    tc_tpResidents_btn_Resident_DeviceDelete: {
      type: 'button',
      onclick: "if (confirm('Delete device?')) { return true; }",
    },
    tc_tpResidents_btnNonEnabledDeviceDelete_Yes: { type: 'button' },
    tc_tpResidents_btn_Resident_Save: { type: 'button' },
    tc_tpResidents_btn_Resident_Delete: {
      type: 'button',
      onclick: "return confirm('Delete resident?');",
    },
    tc_tpResidents_btn_Resident_Cancel: { type: 'button' },
    tc_tpVendors_grdVendors: { type: 'button' },
    tc_tpVendors_txtVendor_Name: { value: 'Acme' },
    tc_tpVendors_txtVendor_DirectoryCode: { value: '900', maxLength: 4 },
    tc_tpVendors_txtVendor_EntryCode: { value: '4321' },
    tc_tpVendors_txtVendor_SecurityLevel: { value: '02' },
    tc_tpVendors_txtVendor_Floor: { value: '' },
    tc_tpVendors_txtVendor_ElevatorRef: { value: '' },
    tc_tpVendors_txtVendor_Notes: { value: '' },
    tc_tpVendors_txtVendor_DeviceAdd: { value: '' },
    tc_tpVendors_txtVendor_DeviceNote: { value: '' },
    tc_tpVendors_btn_Vendor_DeviceAdd: { type: 'button' },
    tc_tpVendors_btn_Vendor_DeviceDelete: {
      type: 'button',
      onclick: "if (confirm('Delete vendor device?')) { return true; }",
    },
    tc_tpVendors_btnNonEnabledDeviceDelete_Yes: { type: 'button' },
    tc_tpVendors_btn_Vendor_Save: { type: 'button' },
    tc_tpVendors_btn_Vendor_Delete: {
      type: 'button',
      onclick: "return confirm('Delete vendor?');",
    },
    tc_tpVendors_btn_Vendor_Cancel: { type: 'button' },
    ...opts?.ownerFields,
  };
  for (const [id, cfg] of Object.entries(defaults)) {
    if (!missing.has(id)) {
      elements.set(id, new FakeInput(id, cfg));
    }
  }

  const grids = opts?.grids ?? {
    tc_tpResidents_grdResidents: {
      cols: RESIDENT_COLS,
      rows: [
        {
          ID: 'r1',
          Name: 'Alice',
          Hide: false,
          AreaCode: '555',
          Phone: '0101',
          DirectoryCode: '101',
          EntryCode: '1234',
          SecurityLevel: '02',
          DeviceType: 'C',
          Device: '12345',
          MultiDevice: '+',
          Floor: '',
          ElevatorRefno: '',
          Notes: '',
          ExtraDevices: 'C\t\t23456 ',
        },
        {
          ID: '12345',
          Name: 'Colliding',
          Hide: false,
          AreaCode: '555',
          Phone: '0102',
          DirectoryCode: '102',
          EntryCode: '5678',
          SecurityLevel: '02',
          DeviceType: 'C',
          Device: '99999',
          MultiDevice: '',
          Floor: '',
          ElevatorRefno: '',
          Notes: '',
          ExtraDevices: '',
        },
      ],
    },
    tc_tpResidents_grdResidentDeviceList: {
      cols: ['ResidentID', 'DeviceID', 'DeviceType', 'Device', 'Notes'],
      rows: [
        {
          ResidentID: 'r1',
          DeviceID: 'rd1',
          DeviceType: 'C',
          Device: '12345',
          Notes: 'Primary',
        },
      ],
    },
    tc_tpVendors_grdVendors: {
      cols: VENDOR_COLS,
      rows: [
        {
          ID: 'v1',
          Name: 'Acme',
          DirectoryCode: '900',
          EntryCode: '4321',
          SecurityLevel: '02',
          DeviceType: 'C',
          Device: '54321',
          MultiDevice: '',
          Floor: '',
          ElevatorRefno: '',
          Notes: '',
          ExtraDevices: '',
        },
      ],
    },
    tc_tpVendors_grdVendorDeviceList: {
      cols: ['VendorID', 'DeviceID', 'DeviceType', 'Device', 'Notes'],
      rows: [
        {
          VendorID: 'v1',
          DeviceID: 'vd1',
          DeviceType: 'C',
          Device: '54321',
          Notes: 'Vendor card',
        },
      ],
    },
  };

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

  const fakeWindow = {
    Page_IsValid: true,
    Page_Validators: [],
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
              get_dataKey: () => [row.ID ?? ''],
              get_element: () => ({
                getAttribute: (name: string) => {
                  if (name !== 'data-rowkey') {
                    return null;
                  }
                  const key = row.ID ?? row.DeviceID;
                  return typeof key === 'string' ? key : String(r);
                },
                querySelectorAll: () => [{ offsetWidth: 10 }],
              }),
              get_cellByColumnKey: (k: string) => ({
                get_value: () => row[k],
                set_value: (v: unknown) => {
                  row[k] = v;
                },
              }),
            };
          },
        }),
        get_behaviors: () => ({
          get_paging: () => null,
          get_editingCore: () => null,
        }),
      };
    },
  };

  const fakeDocument = {
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelector: (selector: string) => {
      const m = /^#([A-Za-z0-9_]+)$/.exec(selector);
      return m?.[1] ? (elements.get(m[1]) ?? null) : null;
    },
    querySelectorAll: (selector: string) => {
      if (selector === '#tvw a[href]') {
        return [
          {
            id: 'tvw_2',
            textContent: 'Residents',
            getAttribute: () => "javascript:__doPostBack('tvw','Resident_10001_1')",
          },
        ];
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
    g.HTMLSelectElement = class FakeSelect {};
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

  const resolveElement = (selector: string): FakeInput | null => {
    const idHash = /^#([A-Za-z0-9_]+)$/.exec(selector);
    if (idHash?.[1]) {
      return elements.get(idHash[1]) ?? null;
    }
    const idAttr = /^\[id="([^"]+)"\]$/.exec(selector);
    if (idAttr?.[1]) {
      return elements.get(idAttr[1]) ?? null;
    }
    return null;
  };

  const makeLocator = (selector: string): Locator => {
    const runRealClick = (el: FakeInput | null): void => {
      clicks.push({ selector, trial: false });
      opts?.onClick?.(selector, false, elements);
      fireEndRequest(el);
    };
    const loc = {
      page: () => fakePage,
      count: async () => (resolveElement(selector) !== null ? 1 : 0),
      isVisible: async () => false,
      getAttribute: async (name: string) => resolveElement(selector)?.getAttribute(name) ?? null,
      elementHandle: async () => {
        const el = resolveElement(selector);
        if (!el) {
          return null;
        }
        return Object.assign(el, {
          isConnected: true,
          click: () => runRealClick(el),
          dispose: async () => {},
        });
      },
      scrollIntoViewIfNeeded: async () => {},
      locator: (sub: string) => makeLocator(`${selector} ${sub}`),
      nth: (idx: number) => makeLocator(`${selector}:nth(${idx})`),
      first: () => loc,
      click: async (clickOpts?: { trial?: boolean; timeout?: number }) => {
        const trial = Boolean(clickOpts?.trial);
        if (trial) {
          clicks.push({ selector, trial: true });
          opts?.onClick?.(selector, true, elements);
          return;
        }
        runRealClick(resolveElement(selector));
      },
    };
    return loc as unknown as Locator;
  };

  const fakePage = {
    url: () => 'https://access.doorking.com/EntrySystemManager.aspx',
    isClosed: () => false,
    on: () => {},
    off: () => {},
    evaluate: async (fn: (...args: unknown[]) => unknown, arg?: unknown) =>
      withGlobals(() => fn(arg)),
    locator: (selector: string) => makeLocator(selector),
    click: async (selector: string) => {
      clicks.push({ selector, trial: false });
      opts?.onClick?.(selector, false, elements);
      fireEndRequest(resolveElement(selector));
    },
  } as unknown as Page;

  const session = {
    baseUrl: 'https://access.doorking.com',
    timeoutMs: 5_000,
    contract: opts?.contract ?? SYNTHETIC_PORTAL_CONTRACT,
    getPage: () => fakePage,
  } as unknown as DoorKingSession;

  return { session, page: fakePage, clicks, elements };
}

describe('directory unit regressions (W-1, W-2, W-4, W-12, W-13, W-21)', () => {
  test('W-21: parseGridExtraDevices parses valid pairs and rejects leftovers or empty "+"', () => {
    const parsed = parseGridExtraDevices('12345', 'C\t\t23456 C\t\t12345 R\t\t00421 ', '+');
    assert.deepEqual(parsed, {
      primary: '12345',
      extra: ['23456', '12345', '00421'],
      all: ['12345', '23456', '12345', '00421'],
    });
    assert.deepEqual(parseGridExtraDevices('', 'C\t\t54321 '), {
      primary: '',
      extra: ['54321'],
      all: ['54321'],
    });

    assert.throws(() => parseGridExtraDevices('12345', ' \t\t23456 '), DkCloudIncompleteReadError);
    assert.throws(() => parseGridExtraDevices('12345', 'C 23456'), DkCloudIncompleteReadError);
    assert.throws(
      () => parseGridExtraDevices('12345', 'C\t\t23456 garbage'),
      DkCloudIncompleteReadError,
    );
    assert.throws(() => parseGridExtraDevices('12345', '', '+'), DkCloudIncompleteReadError);
  });

  test('W-12: page-level readers throw CLOUD_INCOMPLETE_READ on missing controls', async () => {
    const env1 = createFakeDirectoryEnv({ missingIds: ['tc_tpResidents_txtResident_Name'] });
    await assert.rejects(
      () => readResidentFormFromPage(env1.page),
      (err: unknown) => {
        assert.ok(err instanceof DkCloudIncompleteReadError);
        assert.match(err.message, /tc_tpResidents_txtResident_Name/);
        return true;
      },
    );

    const env2 = createFakeDirectoryEnv({ missingIds: ['tc_tpVendors_txtVendor_EntryCode'] });
    await assert.rejects(
      () => readVendorFormFromPage(env2.page),
      (err: unknown) => {
        assert.ok(err instanceof DkCloudIncompleteReadError);
        assert.match(err.message, /tc_tpVendors_txtVendor_EntryCode/);
        return true;
      },
    );

    const env3 = createFakeDirectoryEnv({ missingIds: ['txtVendorHeader'] });
    await assert.rejects(
      () => readResidentSettingsFromPage(env3.page),
      (err: unknown) => {
        assert.ok(err instanceof DkCloudIncompleteReadError);
        assert.match(err.message, /txtVendorHeader/);
        return true;
      },
    );

    const env4 = createFakeDirectoryEnv({ missingIds: ['__tab_tc_tpResidents'] });
    await assert.rejects(() => getResidents(env4.session, '10001'), DkCloudIncompleteReadError);
  });

  test('W-2: verifyBefore runs on the loaded form and aborts with zero writes when it throws', async () => {
    let dispatched = 0;
    const env = createFakeDirectoryEnv();
    await assert.rejects(
      () =>
        updateResident(
          env.session,
          '10001',
          'r1',
          { name: 'Bob' },
          {
            onDispatch: () => {
              dispatched += 1;
            },
            verifyBefore: (current) => {
              assert.equal(current.fields.name, 'Alice');
              assert.equal(current.devices[0]?.device, '12345');
              throw new DkCloudConflictError('drifted resident');
            },
          },
        ),
      DkCloudConflictError,
    );
    assert.equal(dispatched, 0);
    assert.equal(
      env.clicks.some((c) => c.selector.includes('btn_Resident_Save')),
      false,
    );

    await assert.rejects(
      () =>
        deleteResident(env.session, '10001', 'r1', {
          onDispatch: () => {
            dispatched += 1;
          },
          verifyBefore: () => {
            throw new DkCloudConflictError('drifted before delete');
          },
        }),
      DkCloudConflictError,
    );
    assert.equal(dispatched, 0);
    assert.equal(
      env.clicks.some((c) => c.selector.includes('btn_Resident_Delete')),
      false,
    );

    await assert.rejects(
      () =>
        addResident(env.session, '10001', { name: 'New', directoryCode: '202' }, undefined, {
          onDispatch: () => {
            dispatched += 1;
          },
          verifyBefore: (rows) => {
            assert.equal(rows.length, 2);
            throw new DkCloudConflictError('code already exists');
          },
        }),
      DkCloudConflictError,
    );
    assert.equal(dispatched, 0);
    assert.equal(
      env.clicks.some((c) => c.selector === '#btn_Resident_Add'),
      false,
    );
  });

  test('W-1 & W-13: addDirectoryDevice forwards dispatch hooks to both write clicks and enforces deadlineAt', async () => {
    const dispatchedActions: string[] = [];
    const env = createFakeDirectoryEnv({
      onClick: (selector, trial) => {
        if (!trial) {
          dispatchedActions.push(selector);
        }
      },
    });
    let dispatchCalls = 0;
    await addDirectoryDevice(
      env.session,
      'resident',
      '10001',
      'r1',
      { device: '77777', notes: 'Spare' },
      {
        deadlineAt: Date.now() + 5_000,
        onDispatch: () => {
          dispatchCalls += 1;
        },
      },
    );
    assert.equal(dispatchCalls, 2);
    assert.equal(dispatchedActions.includes('#tc_tpResidents_btn_Resident_DeviceAdd'), true);
    assert.equal(dispatchedActions.includes('#tc_tpResidents_btn_Resident_Save'), true);

    const expiredEnv = createFakeDirectoryEnv();
    let expiredDispatches = 0;
    await assert.rejects(
      () =>
        addDirectoryDevice(
          expiredEnv.session,
          'resident',
          '10001',
          'r1',
          { device: '77777' },
          {
            deadlineAt: Date.now() - 10,
            onDispatch: () => {
              expiredDispatches += 1;
            },
          },
        ),
      DkCloudTimeoutError,
    );
    assert.equal(expiredDispatches, 0);

    const missingSaveEnv = createFakeDirectoryEnv({
      missingIds: ['tc_tpResidents_btn_Resident_Save'],
    });
    await assert.rejects(
      () =>
        addDirectoryDevice(missingSaveEnv.session, 'resident', '10001', 'r1', {
          device: '77777',
        }),
      DkCloudIncompleteReadError,
    );
  });

  test('W-4: owner and device selection use explicit ID and Device columns', async () => {
    const env = createFakeDirectoryEnv({
      grids: {
        tc_tpResidents_grdResidents: {
          cols: RESIDENT_COLS,
          rows: [
            {
              ID: 'r1',
              Name: 'Alice',
              Hide: false,
              AreaCode: '555',
              Phone: '0101',
              DirectoryCode: '101',
              EntryCode: '1234',
              SecurityLevel: '02',
              DeviceType: 'C',
              Device: 'r2',
              MultiDevice: '',
              Floor: '',
              ElevatorRefno: '',
              Notes: '',
              ExtraDevices: '',
            },
            {
              ID: 'r2',
              Name: 'Bob',
              Hide: false,
              AreaCode: '555',
              Phone: '0102',
              DirectoryCode: '102',
              EntryCode: '5678',
              SecurityLevel: '02',
              DeviceType: 'C',
              Device: '22222',
              MultiDevice: '',
              Floor: '',
              ElevatorRefno: '',
              Notes: '',
              ExtraDevices: '',
            },
          ],
        },
        tc_tpResidents_grdResidentDeviceList: {
          cols: ['ResidentID', 'DeviceID', 'DeviceType', 'Device', 'Notes'],
          rows: [
            {
              ResidentID: 'r2',
              DeviceID: '77777',
              DeviceType: 'C',
              Device: '11111',
              Notes: 'Wrong row if matched by DeviceID',
            },
            {
              ResidentID: 'r2',
              DeviceID: 'dev-b',
              DeviceType: 'C',
              Device: '77777',
              Notes: 'Target card',
            },
          ],
        },
      },
    });
    await updateDirectoryDevice(env.session, 'resident', '10001', 'r2', '77777', {
      notes: 'Updated',
    });
    const selectedOwner = env.clicks.find(
      (c) => !c.trial && c.selector.includes('tc_tpResidents_grdResidents'),
    );
    assert.ok(selectedOwner);
    assert.match(selectedOwner.selector, /data-rowkey="r2"/);

    const selectedDevice = env.clicks.find(
      (c) => !c.trial && c.selector.includes('tc_tpResidents_grdResidentDeviceList'),
    );
    assert.ok(selectedDevice);
    assert.match(selectedDevice.selector, /data-rowkey="dev-b"/);
  });

  test("device step conflicts when the loaded owner's code changed", async () => {
    for (const tab of ['resident', 'vendor'] as const) {
      const ownerId = tab === 'resident' ? 'r1' : 'v1';
      const expectedCode: string = tab === 'resident' ? '101' : '900';
      const driftedCode: string = tab === 'resident' ? '102' : '901';
      const dirCodeInputId =
        tab === 'resident'
          ? 'tc_tpResidents_txtResident_DirectoryCode'
          : 'tc_tpVendors_txtVendor_DirectoryCode';
      const deviceNumber = tab === 'resident' ? '12345' : '54321';

      const simulateDrift = (selector: string, trial: boolean, els: Map<string, FakeInput>) => {
        if (!trial && selector.includes('data-rowkey="' + ownerId + '"')) {
          const input = els.get(dirCodeInputId);
          if (input) {
            input.value = driftedCode;
          }
        }
      };

      let addDispatched = 0;
      const addEnv = createFakeDirectoryEnv({ onClick: simulateDrift });
      await assert.rejects(
        () =>
          addDirectoryDevice(
            addEnv.session,
            tab,
            '10001',
            ownerId,
            { device: '77777' },
            {
              onDispatch: () => {
                addDispatched += 1;
              },
              verifyBefore: (snapshot) => {
                assert.equal(snapshot.directoryCode, driftedCode);
                assert.equal(snapshot.devices[0]?.device, deviceNumber);
                if (snapshot.directoryCode !== expectedCode) {
                  throw new DkCloudConflictError('owner directoryCode drifted');
                }
              },
            },
          ),
        DkCloudConflictError,
      );
      assert.equal(addDispatched, 0);
      assert.equal(
        addEnv.clicks.some((c) => c.selector.includes('DeviceAdd') || c.selector.includes('Save')),
        false,
      );

      let delDispatched = 0;
      const delEnv = createFakeDirectoryEnv({ onClick: simulateDrift });
      await assert.rejects(
        () =>
          deleteDirectoryDevice(delEnv.session, tab, '10001', ownerId, deviceNumber, {
            onDispatch: () => {
              delDispatched += 1;
            },
            verifyBefore: (snapshot) => {
              assert.equal(snapshot.directoryCode, driftedCode);
              assert.equal(snapshot.devices[0]?.device, deviceNumber);
              if (snapshot.directoryCode !== expectedCode) {
                throw new DkCloudConflictError('owner directoryCode drifted');
              }
            },
          }),
        DkCloudConflictError,
      );
      assert.equal(delDispatched, 0);
      assert.equal(
        delEnv.clicks.some((c) => c.selector.includes('DeviceDelete')),
        false,
      );
    }
  });

  test('delete with unexpected confirm text never clicks', async () => {
    const cases: Array<{
      label: string;
      contract: PortalContract;
      ownerFields?: Record<string, FakeInputConfig>;
      run: (session: DoorKingSession, onDispatch: () => void) => Promise<void>;
      buttonSubstring: string;
      expectedReason: string;
    }> = [
      {
        label: 'resident owner mismatched onclick',
        contract: SYNTHETIC_PORTAL_CONTRACT,
        ownerFields: {
          tc_tpResidents_btn_Resident_Delete: {
            type: 'button',
            onclick: "return confirm('Different resident prompt?');",
          },
        },
        run: (s, onDispatch) => deleteResident(s, '10001', 'r1', { onDispatch }),
        buttonSubstring: 'btn_Resident_Delete',
        expectedReason: 'unexpected_confirm_text',
      },
      {
        label: 'vendor owner missing onclick',
        contract: SYNTHETIC_PORTAL_CONTRACT,
        ownerFields: {
          tc_tpVendors_btn_Vendor_Delete: { type: 'button', onclick: null },
        },
        run: (s, onDispatch) => deleteVendor(s, '10001', 'v1', { onDispatch }),
        buttonSubstring: 'btn_Vendor_Delete',
        expectedReason: 'unexpected_confirm_text',
      },
      {
        label: 'resident device mismatched dialog text',
        contract: SYNTHETIC_PORTAL_CONTRACT,
        ownerFields: {
          tc_tpResidents_btn_Resident_DeviceDelete: {
            type: 'button',
            onclick: "return confirm('Remove something else?');",
          },
        },
        run: (s, onDispatch) =>
          deleteDirectoryDevice(s, 'resident', '10001', 'r1', '12345', { onDispatch }),
        buttonSubstring: 'btn_Resident_DeviceDelete',
        expectedReason: 'unexpected_confirm_text',
      },
      {
        label: 'vendor device declares confirm when contract expects none',
        contract: {
          ...SYNTHETIC_PORTAL_CONTRACT,
          deviceDeletes: {
            ...SYNTHETIC_PORTAL_CONTRACT.deviceDeletes,
            vendor: {
              confirm: { kind: 'none' },
              panel: { kind: 'button', id: 'tc_tpVendors_btnNonEnabledDeviceDelete_Yes' },
            },
          },
        },
        ownerFields: {
          tc_tpVendors_btn_Vendor_DeviceDelete: {
            type: 'button',
            onclick: 'if (confirm(dynamicPrompt)) { return true; }',
          },
        },
        run: (s, onDispatch) =>
          deleteDirectoryDevice(s, 'vendor', '10001', 'v1', '54321', { onDispatch }),
        buttonSubstring: 'btn_Vendor_DeviceDelete',
        expectedReason: 'unexpected_confirm_text',
      },
      {
        label: 'unset production contract refuses before clicking',
        contract: PRODUCTION_PORTAL_CONTRACT,
        run: (s, onDispatch) => deleteResident(s, '10001', 'r1', { onDispatch }),
        buttonSubstring: 'btn_Resident_Delete',
        expectedReason: 'portal_contract_unverified',
      },
    ];

    for (const c of cases) {
      let dispatched = 0;
      const env = createFakeDirectoryEnv({
        contract: c.contract,
        ownerFields: c.ownerFields,
      });
      await assert.rejects(
        () =>
          c.run(env.session, () => {
            dispatched += 1;
          }),
        (err: unknown) => {
          assert.ok(err instanceof DkCloudIncompleteReadError, c.label);
          assert.equal(err.details?.reason, c.expectedReason, c.label);
          return true;
        },
      );
      assert.equal(dispatched, 0, c.label);
      assert.equal(
        env.clicks.some((click) => click.selector.includes(c.buttonSubstring)),
        false,
        c.label,
      );
    }
  });

  test('missing device columns fail closed', async () => {
    const resEnv = createFakeDirectoryEnv({
      grids: {
        tc_tpResidents_grdResidents: {
          cols: RESIDENT_COLS,
          rows: [
            {
              ID: 'r1',
              Name: 'Alice',
              Hide: false,
              AreaCode: '555',
              Phone: '0101',
              DirectoryCode: '101',
              EntryCode: '1234',
              SecurityLevel: '02',
              DeviceType: 'C',
              Device: '12345',
              MultiDevice: '',
              Floor: '',
              ElevatorRefno: '',
              Notes: '',
              ExtraDevices: '',
            },
          ],
        },
        tc_tpResidents_grdResidentDeviceList: {
          cols: ['ResidentID', 'DeviceID', 'DeviceType', 'Notes'],
          rows: [{ ResidentID: 'r1', DeviceID: 'rd1', DeviceType: 'C', Notes: 'No Device col' }],
        },
      },
    });
    await assert.rejects(
      () => getDirectoryDevices(resEnv.session, 'resident', '10001', 'r1'),
      (err: unknown) => err instanceof DkCloudIncompleteReadError && err.message.includes('Device'),
    );

    const venEnv = createFakeDirectoryEnv({
      grids: {
        tc_tpVendors_grdVendors: {
          cols: VENDOR_COLS,
          rows: [
            {
              ID: 'v1',
              Name: 'Acme',
              DirectoryCode: '900',
              EntryCode: '4321',
              SecurityLevel: '02',
              DeviceType: 'C',
              Device: '54321',
              MultiDevice: '',
              Floor: '',
              ElevatorRefno: '',
              Notes: '',
              ExtraDevices: '',
            },
          ],
        },
        tc_tpVendors_grdVendorDeviceList: {
          cols: ['DeviceID', 'DeviceType', 'Device', 'Notes'],
          rows: [{ DeviceID: 'vd1', DeviceType: 'C', Device: '54321', Notes: 'No VendorID col' }],
        },
      },
    });
    await assert.rejects(
      () =>
        addDirectoryDevice(
          venEnv.session,
          'vendor',
          '10001',
          'v1',
          { device: '77777' },
          { verifyBefore: () => {} },
        ),
      (err: unknown) =>
        err instanceof DkCloudIncompleteReadError && err.message.includes('VendorID'),
    );

    const badHideEnv = createFakeDirectoryEnv({
      grids: {
        tc_tpResidents_grdResidents: {
          cols: RESIDENT_COLS,
          rows: [
            {
              ID: 'r1',
              Name: 'Alice',
              Hide: 'false',
              AreaCode: '555',
              Phone: '0101',
              DirectoryCode: '101',
              EntryCode: '1234',
              SecurityLevel: '02',
              DeviceType: 'C',
              Device: '12345',
              MultiDevice: '',
              Floor: '',
              ElevatorRefno: '',
              Notes: '',
              ExtraDevices: '',
            },
          ],
        },
      },
    });
    await assert.rejects(
      () => getResidents(badHideEnv.session, '10001'),
      (err: unknown) => err instanceof DkCloudIncompleteReadError && err.message.includes('Hide'),
    );
  });

  test('Y-9: optional text columns may be null while decision columns fail closed', async () => {
    const nullTextEnv = createFakeDirectoryEnv({
      grids: {
        tc_tpResidents_grdResidents: {
          cols: RESIDENT_COLS,
          rows: [
            {
              ID: 'r1',
              Name: null,
              Hide: false,
              AreaCode: null,
              Phone: null,
              DirectoryCode: '101',
              EntryCode: '1234',
              SecurityLevel: '02',
              DeviceType: null,
              Device: '12345',
              MultiDevice: '',
              Floor: null,
              ElevatorRefno: null,
              Notes: null,
              ExtraDevices: '',
            },
          ],
        },
        tc_tpResidents_grdResidentDeviceList: {
          cols: ['ResidentID', 'DeviceID', 'DeviceType', 'Device', 'Notes'],
          rows: [
            { ResidentID: 'r1', DeviceID: 'rd1', DeviceType: null, Device: '12345', Notes: null },
          ],
        },
        tc_tpVendors_grdVendors: {
          cols: VENDOR_COLS,
          rows: [
            {
              ID: 'v1',
              Name: null,
              DirectoryCode: '900',
              EntryCode: '4321',
              SecurityLevel: '02',
              DeviceType: null,
              Device: '54321',
              MultiDevice: '',
              Floor: null,
              ElevatorRefno: null,
              Notes: null,
              ExtraDevices: '',
            },
          ],
        },
      },
    });
    const residents = await getResidents(nullTextEnv.session, '10001');
    assert.equal(residents[0]?.name, '');
    assert.equal(residents[0]?.notes, '');
    assert.equal(residents[0]?.areaCode, '');
    assert.equal(residents[0]?.phone, '');
    assert.equal(residents[0]?.floor, '');
    assert.equal(residents[0]?.elevatorRefno, '');

    const devices = await getDirectoryDevices(nullTextEnv.session, 'resident', '10001', 'r1');
    assert.equal(devices[0]?.deviceType, '');
    assert.equal(devices[0]?.notes, null);

    const vendors = await getVendors(nullTextEnv.session, '10001');
    assert.equal(vendors[0]?.name, '');
    assert.equal(vendors[0]?.notes, '');

    for (const col of [
      'ID',
      'Hide',
      'DirectoryCode',
      'EntryCode',
      'SecurityLevel',
      'Device',
      'MultiDevice',
      'ExtraDevices',
    ] as const) {
      const baseRow: Record<string, unknown> = {
        ID: 'r1',
        Name: 'Alice',
        Hide: false,
        AreaCode: '555',
        Phone: '0101',
        DirectoryCode: '101',
        EntryCode: '1234',
        SecurityLevel: '02',
        DeviceType: 'C',
        Device: '12345',
        MultiDevice: '',
        Floor: '',
        ElevatorRefno: '',
        Notes: '',
        ExtraDevices: '',
      };
      baseRow[col] = null;
      const badEnv = createFakeDirectoryEnv({
        grids: { tc_tpResidents_grdResidents: { cols: RESIDENT_COLS, rows: [baseRow] } },
      });
      await assert.rejects(
        () => getResidents(badEnv.session, '10001'),
        (err: unknown) => err instanceof DkCloudIncompleteReadError && err.message.includes(col),
        `null ${col} must fail closed`,
      );
    }

    for (const col of ['ResidentID', 'DeviceID', 'Device'] as const) {
      const devRow: Record<string, unknown> = {
        ResidentID: 'r1',
        DeviceID: 'rd1',
        DeviceType: 'C',
        Device: '12345',
        Notes: '',
      };
      devRow[col] = null;
      const badDevEnv = createFakeDirectoryEnv({
        grids: {
          tc_tpResidents_grdResidents: {
            cols: RESIDENT_COLS,
            rows: [
              {
                ID: 'r1',
                Name: 'Alice',
                Hide: false,
                AreaCode: '555',
                Phone: '0101',
                DirectoryCode: '101',
                EntryCode: '1234',
                SecurityLevel: '02',
                DeviceType: 'C',
                Device: '12345',
                MultiDevice: '',
                Floor: '',
                ElevatorRefno: '',
                Notes: '',
                ExtraDevices: '',
              },
            ],
          },
          tc_tpResidents_grdResidentDeviceList: {
            cols: ['ResidentID', 'DeviceID', 'DeviceType', 'Device', 'Notes'],
            rows: [devRow],
          },
        },
      });
      await assert.rejects(
        () => getDirectoryDevices(badDevEnv.session, 'resident', '10001', 'r1'),
        (err: unknown) => err instanceof DkCloudIncompleteReadError && err.message.includes(col),
        `null device ${col} must fail closed`,
      );
    }
  });

  test('Y-5: deleteDirectoryDevice compares full card multiset including order and duplicates', async () => {
    for (const mode of ['reordered-ok', 'wrong-card', 'duplicate-replaced'] as const) {
      const deviceRows: Array<Record<string, unknown>> = [
        { ResidentID: 'r1', DeviceID: 'rd1', DeviceType: 'C', Device: '12345', Notes: 'A' },
        { ResidentID: 'r1', DeviceID: 'rd2', DeviceType: 'C', Device: '23456', Notes: 'B' },
        { ResidentID: 'r1', DeviceID: 'rd3', DeviceType: 'C', Device: '34567', Notes: 'C' },
      ];
      let dialogHandler:
        | ((d: {
            type: () => string;
            accept: () => Promise<void>;
            dismiss: () => Promise<void>;
            message: () => string;
          }) => void)
        | null = null;

      const env = createFakeDirectoryEnv({
        contract: {
          ...SYNTHETIC_PORTAL_CONTRACT,
          deviceDeletes: {
            ...SYNTHETIC_PORTAL_CONTRACT.deviceDeletes,
            resident: {
              confirm: { kind: 'dialog', text: 'Delete device?' },
              panel: { kind: 'none' },
            },
          },
        },
        grids: {
          tc_tpResidents_grdResidents: {
            cols: RESIDENT_COLS,
            rows: [
              {
                ID: 'r1',
                Name: 'Alice',
                Hide: false,
                AreaCode: '555',
                Phone: '0101',
                DirectoryCode: '101',
                EntryCode: '1234',
                SecurityLevel: '02',
                DeviceType: 'C',
                Device: '12345',
                MultiDevice: '+',
                Floor: '',
                ElevatorRefno: '',
                Notes: '',
                ExtraDevices: 'C\t\t23456 C\t\t34567',
              },
            ],
          },
          tc_tpResidents_grdResidentDeviceList: {
            cols: ['ResidentID', 'DeviceID', 'DeviceType', 'Device', 'Notes'],
            rows: deviceRows,
          },
        },
        onClick: (selector, trial) => {
          if (!trial && selector === '#tc_tpResidents_btn_Resident_DeviceDelete') {
            dialogHandler?.({
              type: () => 'confirm',
              message: () => 'Delete device?',
              accept: async () => {},
              dismiss: async () => {},
            });

            if (mode === 'reordered-ok') {
              deviceRows.splice(
                0,
                deviceRows.length,
                { ResidentID: 'r1', DeviceID: 'rd3', DeviceType: 'C', Device: '34567', Notes: 'C' },
                { ResidentID: 'r1', DeviceID: 'rd2', DeviceType: 'C', Device: '23456', Notes: 'B' },
              );
            } else if (mode === 'wrong-card') {
              deviceRows.splice(1, 1);
            } else {
              deviceRows.splice(
                0,
                deviceRows.length,
                { ResidentID: 'r1', DeviceID: 'rd2', DeviceType: 'C', Device: '23456', Notes: 'B' },
                { ResidentID: 'r1', DeviceID: 'rd4', DeviceType: 'C', Device: '23456', Notes: 'D' },
              );
            }
          }
        },
      });

      const fakePage = env.page as unknown as {
        on: (
          ev: string,
          fn: (d: {
            type: () => string;
            accept: () => Promise<void>;
            dismiss: () => Promise<void>;
            message: () => string;
          }) => void,
        ) => void;
        off: (ev: string, fn: unknown) => void;
      };
      fakePage.on = (ev, fn) => {
        if (ev === 'dialog') {
          dialogHandler = fn;
        }
      };
      fakePage.off = (ev) => {
        if (ev === 'dialog') {
          dialogHandler = null;
        }
      };
      let dispatched = 0;
      if (mode === 'reordered-ok') {
        await deleteDirectoryDevice(env.session, 'resident', '10001', 'r1', '12345', {
          onDispatch: () => {
            dispatched += 1;
          },
        });
        assert.equal(dispatched, 1);
      } else {
        await assert.rejects(
          () =>
            deleteDirectoryDevice(env.session, 'resident', '10001', 'r1', '12345', {
              onDispatch: () => {
                dispatched += 1;
              },
            }),
          (err: unknown) =>
            err instanceof DkCloudIncompleteReadError &&
            err.details?.reason === 'device_delete_not_confirmed',
          mode,
        );
        assert.equal(dispatched, 1, mode);
      }
    }
  });
});

describe('directory & entry-systems (D-12, D-13, D-15, extraDevices, binding)', () => {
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

  test('verifyGateBinding validates exact id, phone digits, masterCode, status, and permission', () => {
    const systems: EntrySystem[] = [
      {
        id: '10001',
        entrySystemName: 'Synthetic Gate',
        contactName: 'Ops',
        contactPhone: '5550100',
        systemPhone: '(555) 0100',
        masterCode: '1234',
        permission: 'Full Access',
        status: 'Active',
        ownerName: 'Owner',
      },
    ];
    const matched = verifyGateBinding(
      systems,
      {
        entrySystemId: '10001',
        wirePhone: '5550100',
        masterCode: '1234',
      },
      SYNTHETIC_PORTAL_CONTRACT,
    );
    assert.equal(matched.id, '10001');

    assert.throws(
      () =>
        verifyGateBinding(
          systems,
          {
            entrySystemId: '10001',
            wirePhone: '5550100',
            masterCode: '9999',
          },
          SYNTHETIC_PORTAL_CONTRACT,
        ),
      (err: unknown) => {
        assert.ok(err instanceof DkCloudOperationError);
        assert.equal(err.code, 'BINDING_MISMATCH');
        assert.equal(err.message.includes('9999'), false);
        assert.equal(err.message.includes('1234'), false);
        return true;
      },
    );

    assert.throws(
      () =>
        verifyGateBinding(
          [{ ...(systems[0] as EntrySystem), permission: 'Read Only' }],
          {
            entrySystemId: '10001',
            wirePhone: '5550100',
            masterCode: '1234',
          },
          SYNTHETIC_PORTAL_CONTRACT,
        ),
      DkCloudOperationError,
    );
  });

  test('getResidents & getVendors populate cards from single-pass grid reads', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const residents = await getResidents(session, '10001');
      assert.equal(residents.length, 2);
      assert.deepEqual(residents[0]?.cards, [
        { device: '12345', notes: null },
        { device: '23456', notes: null },
        { device: '34567', notes: null },
      ]);
      const vendors = await getVendors(session, '10001');
      assert.equal(vendors.length, 1);
      assert.deepEqual(vendors[0]?.cards, [{ device: '54321', notes: null }]);
    } finally {
      await session.close();
    }
  });

  test('vendor card delete confirms on the vendor tab', async () => {
    const modes: Array<{
      name: string;
      deviceDeleteDialog: boolean;
      deviceDeletePanel: boolean;
    }> = [
      { name: 'dialog only', deviceDeleteDialog: true, deviceDeletePanel: false },
      { name: 'panel only', deviceDeleteDialog: false, deviceDeletePanel: true },
      { name: 'dialog then panel', deviceDeleteDialog: true, deviceDeletePanel: true },
    ];

    try {
      for (const mode of modes) {
        portal.state.deviceDeleteDialog = mode.deviceDeleteDialog;
        portal.state.deviceDeletePanel = mode.deviceDeletePanel;

        const contract: PortalContract = mode.deviceDeleteDialog
          ? SYNTHETIC_PORTAL_CONTRACT
          : {
              ...SYNTHETIC_PORTAL_CONTRACT,
              deviceDeletes: {
                resident: {
                  ...SYNTHETIC_PORTAL_CONTRACT.deviceDeletes.resident,
                  confirm: { kind: 'none' },
                },
                vendor: {
                  ...SYNTHETIC_PORTAL_CONTRACT.deviceDeletes.vendor,
                  confirm: { kind: 'none' },
                },
              },
            };

        const session = await openMockSession(browser, portal.baseUrl, 5000, contract);
        try {
          for (const tab of ['resident', 'vendor'] as const) {
            const ownerId = tab === 'resident' ? 'r1' : 'v1';
            const initialCards = tab === 'resident' ? ['12345', '23456', '34567'] : ['54321'];
            await addDirectoryDevice(session, tab, '10001', ownerId, {
              device: '88888',
              notes: mode.name,
            });
            const before = await getDirectoryDevices(session, tab, '10001', ownerId);
            assert.equal(before.length, initialCards.length + 1, `${tab} ${mode.name} setup`);

            let dispatched = 0;
            await deleteDirectoryDevice(session, tab, '10001', ownerId, '88888', {
              onDispatch: () => {
                dispatched += 1;
              },
            });
            assert.equal(
              dispatched,
              mode.deviceDeletePanel ? 2 : 1,
              `${tab} ${mode.name} dispatched count`,
            );

            const after = await getDirectoryDevices(session, tab, '10001', ownerId);
            assert.deepEqual(
              after.map((d) => d.device),
              initialCards,
              `${tab} ${mode.name} remaining card`,
            );
          }
        } finally {
          await session.close();
        }
      }
      // Y-5: mock deletes a DIFFERENT card in both tabs and all three confirmation modes.
      for (const mode of modes) {
        portal.state.deviceDeleteDialog = mode.deviceDeleteDialog;
        portal.state.deviceDeletePanel = mode.deviceDeletePanel;
        const contract: PortalContract = mode.deviceDeleteDialog
          ? SYNTHETIC_PORTAL_CONTRACT
          : {
              ...SYNTHETIC_PORTAL_CONTRACT,
              deviceDeletes: {
                resident: {
                  ...SYNTHETIC_PORTAL_CONTRACT.deviceDeletes.resident,
                  confirm: { kind: 'none' },
                },
                vendor: {
                  ...SYNTHETIC_PORTAL_CONTRACT.deviceDeletes.vendor,
                  confirm: { kind: 'none' },
                },
              },
            };
        const session = await openMockSession(browser, portal.baseUrl, 5000, contract);
        try {
          for (const tab of ['resident', 'vendor'] as const) {
            const ownerId = tab === 'resident' ? 'r1' : 'v1';
            await addDirectoryDevice(session, tab, '10001', ownerId, {
              device: '77771',
              notes: 'wrong card target',
            });
            await addDirectoryDevice(session, tab, '10001', ownerId, {
              device: '88881',
              notes: 'requested target',
            });
            const before = await getDirectoryDevices(session, tab, '10001', ownerId);
            const wrongDeviceId = before.find((d) => d.device === '77771')?.deviceId;
            assert.ok(wrongDeviceId, `Y-5 ${tab} ${mode.name} setup found 77771`);

            // Redirect __delDevice to remove 77771's row via __selectedDeviceId so count drops by 1.
            await session.getPage().evaluate(
              ({ t, targetId }: { t: string; targetId: string }) => {
                const w = window as unknown as {
                  __delDevice?: (tabName: string) => void;
                  __selectedDeviceId?: Record<string, string>;
                };
                const orig = w.__delDevice;
                w.__delDevice = (tabName: string) => {
                  if (tabName === t && w.__selectedDeviceId) {
                    w.__selectedDeviceId[tabName] = targetId;
                    w.__delDevice = orig;
                  }
                  orig?.(tabName);
                };
              },
              { t: tab, targetId: wrongDeviceId },
            );

            let dispatched = 0;
            await assert.rejects(
              () =>
                deleteDirectoryDevice(session, tab, '10001', ownerId, '88881', {
                  onDispatch: () => {
                    dispatched += 1;
                  },
                }),
              (err: unknown) =>
                err instanceof DkCloudIncompleteReadError &&
                err.details?.reason === 'device_delete_not_confirmed' &&
                err.details?.actualCount === before.length - 1 &&
                err.details?.actualCount === err.details?.expectedCount,
              `Y-5 ${tab} ${mode.name} wrong-card delete must fail even though count dropped by 1`,
            );
            assert.equal(
              dispatched,
              mode.deviceDeletePanel ? 2 : 1,
              `Y-5 ${tab} ${mode.name} dispatched`,
            );

            const after = await getDirectoryDevices(session, tab, '10001', ownerId);
            assert.equal(after.length, before.length - 1, `Y-5 ${tab} ${mode.name} count - 1`);
            assert.equal(
              after.some((d) => d.device === '88881'),
              true,
              `Y-5 ${tab} ${mode.name} requested card still present`,
            );
            assert.equal(
              after.some((d) => d.device === '77771'),
              false,
              `Y-5 ${tab} ${mode.name} wrong card actually deleted`,
            );
          }
        } finally {
          await session.close();
        }
      }

      // Y-10: panel: { kind: 'none' } never clicks the Yes button even if visible.
      portal.state.deviceDeleteDialog = false;
      portal.state.deviceDeletePanel = true;
      const noPanelContract: PortalContract = {
        ...SYNTHETIC_PORTAL_CONTRACT,
        deviceDeletes: {
          resident: { confirm: { kind: 'none' }, panel: { kind: 'none' } },
          vendor: { confirm: { kind: 'none' }, panel: { kind: 'none' } },
        },
      };
      const noPanelSession = await openMockSession(browser, portal.baseUrl, 5000, noPanelContract);
      try {
        for (const tab of ['resident', 'vendor'] as const) {
          const ownerId = tab === 'resident' ? 'r1' : 'v1';
          const yesId =
            tab === 'resident'
              ? 'tc_tpResidents_btnNonEnabledDeviceDelete_Yes'
              : 'tc_tpVendors_btnNonEnabledDeviceDelete_Yes';
          await addDirectoryDevice(noPanelSession, tab, '10001', ownerId, {
            device: '88882',
            notes: 'no panel',
          });
          await noPanelSession.getPage().evaluate((id: string) => {
            const yes = document.getElementById(id);
            if (yes) {
              yes.addEventListener('click', () => {
                Object.assign(window, { __panelClicked: true });
              });
            }
          }, yesId);
          await assert.rejects(
            () => deleteDirectoryDevice(noPanelSession, tab, '10001', ownerId, '88882'),
            (err: unknown) =>
              err instanceof DkCloudIncompleteReadError &&
              err.details?.reason === 'device_delete_not_confirmed',
          );
          const clicked = await noPanelSession
            .getPage()
            .evaluate(() => '__panelClicked' in window && Boolean(window.__panelClicked));
          assert.equal(clicked, false, `Y-10 ${tab} panel:none must not click Yes`);
        }
      } finally {
        await noPanelSession.close();
      }

      // Rule 3: refusal on the panel click must not withdraw the first click's dispatch evidence.
      portal.state.deviceDeleteDialog = false;
      portal.state.deviceDeletePanel = true;
      const panelOnlyContract: PortalContract = {
        ...SYNTHETIC_PORTAL_CONTRACT,
        deviceDeletes: {
          ...SYNTHETIC_PORTAL_CONTRACT.deviceDeletes,
          vendor: {
            ...SYNTHETIC_PORTAL_CONTRACT.deviceDeletes.vendor,
            confirm: { kind: 'none' },
          },
        },
      };
      const session = await openMockSession(browser, portal.baseUrl, 5000, panelOnlyContract);
      try {
        await addDirectoryDevice(session, 'vendor', '10001', 'v1', {
          device: '88889',
          notes: 'panel fail',
        });
        await session.getPage().evaluate(() => {
          const yes = document.getElementById('tc_tpVendors_btnNonEnabledDeviceDelete_Yes');
          if (yes) {
            yes.setAttribute('onclick', 'window.Page_IsValid = false;');
          }
        });
        let dispatched = 0;
        await assert.rejects(
          () =>
            deleteDirectoryDevice(session, 'vendor', '10001', 'v1', '88889', {
              onDispatch: () => {
                dispatched += 1;
              },
            }),
          DkCloudValidationError,
        );
        assert.equal(dispatched, 2);
      } finally {
        await session.close();
      }
    } finally {
      portal.state.deviceDeleteDialog = true;
      portal.state.deviceDeletePanel = false;
    }
  });

  test('tab-parameterized device CRUD works for both resident and vendor tabs', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      for (const tab of ['resident', 'vendor'] as const) {
        const ownerId = tab === 'resident' ? 'r1' : 'v1';
        const initialCount = tab === 'resident' ? 3 : 1;
        const before = await getDirectoryDevices(session, tab, '10001', ownerId);
        assert.equal(before.length, initialCount);
        await addDirectoryDevice(session, tab, '10001', ownerId, {
          device: '77777',
          notes: 'Spare',
        });
        const afterAdd = await getDirectoryDevices(session, tab, '10001', ownerId);
        assert.equal(afterAdd.length, initialCount + 1);
        await updateDirectoryDevice(session, tab, '10001', ownerId, '77777', {
          notes: 'Updated',
        });
        await deleteDirectoryDevice(session, tab, '10001', ownerId, '77777');
        const afterDelete = await getDirectoryDevices(session, tab, '10001', ownerId);
        assert.equal(afterDelete.length, initialCount);
      }
    } finally {
      await session.close();
    }
  });

  test('non-last-row device edit and delete operate on the selected record in both tabs', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      for (const tab of ['resident', 'vendor'] as const) {
        const ownerId = tab === 'resident' ? 'r1' : 'v1';
        const initialCards = tab === 'resident' ? ['12345', '23456', '34567'] : ['54321'];
        const firstCard = tab === 'resident' ? '12345' : '54321';
        await addDirectoryDevice(session, tab, '10001', ownerId, {
          device: '77777',
          notes: 'Second card',
        });
        const withAdded = await getDirectoryDevices(session, tab, '10001', ownerId);
        assert.deepEqual(
          withAdded.map((d) => d.device),
          [...initialCards, '77777'],
        );

        await updateDirectoryDevice(session, tab, '10001', ownerId, firstCard, {
          notes: 'First updated',
        });
        const afterEdit = await getDirectoryDevices(session, tab, '10001', ownerId);
        assert.equal(afterEdit.length, initialCards.length + 1);
        assert.equal(afterEdit.find((d) => d.device === firstCard)?.notes, 'First updated');
        assert.equal(afterEdit.find((d) => d.device === '77777')?.notes, 'Second card');

        await deleteDirectoryDevice(session, tab, '10001', ownerId, firstCard);
        const afterDelete = await getDirectoryDevices(session, tab, '10001', ownerId);
        assert.deepEqual(
          afterDelete.map((d) => d.device),
          [...initialCards.slice(1), '77777'],
        );
        assert.equal(afterDelete.find((d) => d.device === '77777')?.notes, 'Second card');
      }
    } finally {
      await session.close();
    }
  });

  test('non-last-row resident update preserves the other resident row', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      await updateResident(session, '10001', 'r1', { name: 'Alice Two', notes: 'Edited' });
      const residents = await getResidents(session, '10001');
      assert.equal(residents.length, 2);
      assert.equal(residents[0]?.id, 'r1');
      assert.equal(residents[0]?.name, 'Alice Two');
      assert.equal(residents[0]?.notes, 'Edited');
      assert.equal(residents[1]?.name, 'Special');
    } finally {
      await session.close();
    }
  });

  test('D-12: searchResidents clears stale inputs and exits search cleanly', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    const exitsBefore = portal.state.searchExitCount;
    try {
      const results = await searchResidents(session, '10001', { name: 'Alice' });
      assert.equal(results.length, 2);
      const searchState = await session.getPage().evaluate(() => ({
        lastSearch: window.__lastSearch,
        lastSearchPhone: window.__lastSearchPhone,
        remainingName:
          (document.getElementById('txtResidentNameSearch') as HTMLInputElement | null)?.value ??
          '',
      }));
      assert.equal(searchState.lastSearch, 'Alice');
      assert.equal(searchState.lastSearchPhone, '');
      assert.equal(searchState.remainingName, '');
      assert.equal(portal.state.searchExitCount, exitsBefore + 1);
    } finally {
      await session.close();
    }
  });

  test('D-13: addResident validates fields before opening modal', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    portal.state.addResidentModalOpened = false;
    try {
      await assert.rejects(
        () => addResident(session, '10001', { name: 'THIS NAME IS WAY TOO LONG FOR DOORKING' }),
        DkCloudValidationError,
      );
      assert.equal(portal.state.addResidentModalOpened, false);
    } finally {
      await session.close();
    }
  });

  test('D-15: exportResidentsCsv validates Content-Type and rejects login redirects', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      portal.state.exportMode = 'csv';
      const csv = await exportResidentsCsv(session, '10001');
      assert.match(csv.toString('utf8'), /Alice,101/);

      portal.state.exportMode = 'html-error';
      await assert.rejects(() => exportResidentsCsv(session, '10001'), DkCloudTransportError);

      portal.state.exportMode = 'redirect-login';
      await assert.rejects(() => exportResidentsCsv(session, '10001'), DkCloudSessionExpiredError);
    } finally {
      portal.state.exportMode = 'csv';
      await session.close();
    }
  });

  test('DD-1: abort between device delete and its confirmation button prevents confirmation click', async () => {
    portal.state.deviceDeleteDialog = false;
    portal.state.deviceDeletePanel = true;
    try {
      const panelOnlyContract: PortalContract = {
        ...SYNTHETIC_PORTAL_CONTRACT,
        deviceDeletes: {
          ...SYNTHETIC_PORTAL_CONTRACT.deviceDeletes,
          vendor: {
            ...SYNTHETIC_PORTAL_CONTRACT.deviceDeletes.vendor,
            confirm: { kind: 'none' },
          },
        },
      };
      const session = await openMockSession(browser, portal.baseUrl, 5_000, panelOnlyContract);
      try {
        await addDirectoryDevice(session, 'vendor', '10001', 'v1', {
          device: '88990',
          notes: 'dd1 confirm abort',
        });
        await session.getPage().evaluate(() => {
          const yes = document.getElementById('tc_tpVendors_btnNonEnabledDeviceDelete_Yes');
          if (yes) {
            yes.addEventListener('click', () => {
              document.body.dataset.dd1ConfirmClicked = 'true';
            });
          }
        });
        const controller = new AbortController();
        let dispatched = 0;
        await assert.rejects(
          () =>
            deleteDirectoryDevice(session, 'vendor', '10001', 'v1', '88990', {
              signal: controller.signal,
              onDispatch: () => {
                dispatched += 1;
                controller.abort(new Error('stopped before confirm'));
              },
            }),
          /stopped before confirm/,
        );
        assert.equal(dispatched, 1);
        assert.equal(
          await session.getPage().evaluate(() => document.body.dataset.dd1ConfirmClicked ?? ''),
          '',
        );
      } finally {
        await session.close();
      }
    } finally {
      portal.state.deviceDeleteDialog = true;
      portal.state.deviceDeletePanel = false;
    }
  });

  test('DD-7: page-level form, settings, and delete-button onclick readers enforce deadlineAt', async () => {
    const expired = Date.now() - 1;
    const env = createFakeDirectoryEnv();
    await assert.rejects(() => readResidentFormFromPage(env.page, expired), DkCloudTimeoutError);
    await assert.rejects(() => readVendorFormFromPage(env.page, expired), DkCloudTimeoutError);
    await assert.rejects(
      () => readResidentSettingsFromPage(env.page, expired),
      DkCloudTimeoutError,
    );

    // Stalled delete-button onclick read must time out at options.deadlineAt instead of 30s.
    const slowSession = await openMockSession(browser, portal.baseUrl, 30_000);
    const originalGetPage = slowSession.getPage.bind(slowSession);
    try {
      const realPage = originalGetPage();
      const realLocator = realPage.locator.bind(realPage);
      const patchedPage = new Proxy(realPage, {
        get(target, prop, receiver) {
          if (prop === 'locator') {
            return (selector: string) => {
              const loc = realLocator(selector);
              if (selector !== '#tc_tpResidents_btn_Resident_Delete') {
                return loc;
              }
              return new Proxy(loc, {
                get(locTarget, locProp, locReceiver) {
                  if (locProp === 'getAttribute') {
                    return async () => new Promise<string | null>(() => {});
                  }
                  const value: unknown = Reflect.get(locTarget, locProp, locReceiver);
                  if (typeof value === 'function') {
                    return (...args: unknown[]): unknown => Reflect.apply(value, locTarget, args);
                  }
                  return value;
                },
              });
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          if (typeof value === 'function') {
            return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
          }
          return value;
        },
      });
      slowSession.getPage = () => patchedPage;
      const startedAt = Date.now();
      await assert.rejects(
        () =>
          deleteResident(slowSession, '10001', 'r1', {
            deadlineAt: startedAt + 250,
          }),
        DkCloudTimeoutError,
      );
      const elapsedMs = Date.now() - startedAt;
      assert.ok(elapsedMs < 3_000, `Expected onclick read timeout near 250ms, took ${elapsedMs}ms`);
    } finally {
      slowSession.getPage = originalGetPage;
      await slowSession.close();
    }
  });

  test('MM-3: addOwner refreshes the Resident tree when verifyBefore is provided', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const page = session.getPage();
      await page.goto(`${portal.baseUrl}/EntrySystemManager.aspx`, {
        waitUntil: 'domcontentloaded',
      });
      await page.evaluate(() => {
        const win = window as unknown as { __mm3Refreshes?: number };
        win.__mm3Refreshes = 0;
        const nav = document.getElementById('tvw_2');
        if (nav) {
          nav.addEventListener('click', () => {
            win.__mm3Refreshes = (win.__mm3Refreshes ?? 0) + 1;
          });
        }
      });

      let verifyCalled = false;
      await addResident(
        session,
        '10001',
        { name: 'Refresh Check', directoryCode: '701', securityLevel: '02' },
        undefined,
        {
          verifyBefore: () => {
            verifyCalled = true;
          },
        },
      );
      assert.equal(verifyCalled, true);
      const refreshesWithVerify = await page.evaluate(
        () => (window as unknown as { __mm3Refreshes?: number }).__mm3Refreshes ?? 0,
      );
      assert.equal(refreshesWithVerify, 1);

      await addResident(session, '10001', {
        name: 'No Refresh',
        directoryCode: '702',
        securityLevel: '02',
      });
      const refreshesWithoutVerify = await page.evaluate(
        () => (window as unknown as { __mm3Refreshes?: number }).__mm3Refreshes ?? 0,
      );
      assert.equal(refreshesWithoutVerify, 1);
    } finally {
      await session.close();
    }
  });
});
