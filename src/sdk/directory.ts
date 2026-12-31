/**
 * @module sdk/directory
 * Tab-parameterized Residents, Vendors, and card/device CRUD plus strict
 * `extraDevices` parsing, contract-checked deletes, and CSV export.
 */

import type { Locator, Page } from 'playwright-core';
import {
  NO_FIELD_FINAL_CHECK,
  assertSafeExportResponse,
  assertWithinDeadline,
  cellBoolean,
  cellString,
  clearUpdateWarning,
  dispatchWrite,
  escapeCssAttrValue,
  isPageUnusable,
  navigateTree,
  readControls,
  readOnclickConfirmText,
  readWebDataGrid,
  readWebDataGridWithPages,
  selectGridRowByKey,
  setCheckboxValue,
  setGridCheckboxCell,
  setInputValue,
  toDispatchOptions,
  waitForAsyncPostBack,
  withCleanup,
  withPopupPage,
  writeFormControl,
  type ControlDescriptor,
  type FormFieldExpectation,
  type GridRowKey,
  type MutatorOptions,
  type WriteDispatchOptions,
} from './dom-helpers.ts';
import { DkCloudIncompleteReadError, DkCloudValidationError } from './errors.ts';
import {
  locatorClick,
  locatorCount,
  locatorGetAttribute,
  locatorIsVisible,
  pageClick,
  pageEvaluate,
  pageWaitForDownload,
  pageWaitForResponse,
  type PageBudget,
} from './page-io.ts';
import { assertElevatorRef, assertMaxLength, FIELD_LIMITS } from './limits.ts';
import { assertPortalContractVerified, type ConfirmDialogContract } from './portal-contract.ts';
import type { DoorKingSession } from './session.ts';
import type {
  DirectoryDevice,
  DirectoryTab,
  ParsedGridCards,
  Resident,
  ResidentDeviceInput,
  ResidentInput,
  ResidentSearchQuery,
  ResidentSettings,
  Vendor,
  VendorInput,
} from './types.ts';

/** Snapshot read from a loaded resident edit form and its attached device grid. */
export interface ResidentFormSnapshot {
  fields: Required<ResidentInput>;
  devices: DirectoryDevice[];
}

/** Snapshot read from a loaded vendor edit form and its attached device grid. */
export interface VendorFormSnapshot {
  fields: Required<VendorInput>;
  devices: DirectoryDevice[];
}

/** Snapshot read from a loaded owner form's directory code and attached device grid. */
export interface OwnerDevicesSnapshot {
  directoryCode: string;
  devices: DirectoryDevice[];
}

/** Full snapshot read from a loaded owner form; `devices` is `null` only if the device grid read failed. */
export interface OwnerFullSnapshot {
  fields: Required<ResidentInput> | Required<VendorInput>;
  devices: DirectoryDevice[] | null;
}

/** Options controlling directory listing reads. */
export interface DirectoryReadOptions {
  /** Optional absolute epoch-ms deadline bounding grid traversal and navigation. */
  deadlineAt?: number;
}

/** Options extending {@link MutatorOptions} with a cached grid page hint for direct lookup. */
export interface DirectoryMutatorOptions<TBefore> extends MutatorOptions<TBefore> {
  hintPageIndex?: number;
  /** When `true`, search only the hinted page and its two immediate neighbors (`±1`). */
  hintOnly?: boolean;
  onRowPageResolved?: (pageIndex: number) => void;
}

/** Directory listing paired with each row's observed 0-based grid page and slot index. */
export interface DirectoryRowsWithPages<TRow> {
  rows: Array<{ row: TRow; pageIndex: number; rowIndex: number }>;
  pageSize: number;
}

type OwnerFieldDef = readonly [
  key: keyof ResidentInput,
  id: string,
  kind: 'value' | 'checked',
  maxLength?: number,
  flag?: 'elevatorRef' | 'liveMax',
];

interface TabSelectors {
  tabSelector: string;
  gridId: string;
  gridColumns: readonly string[];
  gridNonNullColumns: readonly string[];
  deviceGridId: string;
  deviceGridColumns: readonly string[];
  deviceGridNonNullColumns: readonly string[];
  deviceOwnerColumn: 'ResidentID' | 'VendorID';
  deviceInputId: string;
  deviceNoteId: string;
  deviceAddBtnId: string;
  deviceDeleteBtnId: string;
  directoryCodeId: string;
  screen: string;
  saveBtnId: string;
  deleteBtnId: string;
  cancelBtnId: string;
  fields: readonly OwnerFieldDef[];
}

const OWNER_KEY: GridRowKey = { kind: 'column', name: 'ID' };
const DEVICE_KEY: GridRowKey = { kind: 'column', name: 'Device' };
const EXPORT_SYSTEM_KEY: GridRowKey = { kind: 'column', name: 'EntrySystemID' };

const RESIDENT_COLUMNS = [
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
] as const;

const VENDOR_COLUMNS = [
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
] as const;

/**
 * Decision columns that must be non-null in the resident grid.
 * Resident `Phone` may be `null` and reads as `''`; only the gate-binding `SystemPhone`
 * (in `entry-systems.ts`) is a strict non-null phone decision column.
 */
const RESIDENT_NON_NULL_COLUMNS = [
  'ID',
  'Hide',
  'DirectoryCode',
  'EntryCode',
  'SecurityLevel',
  'Device',
  'MultiDevice',
  'ExtraDevices',
] as const;

const VENDOR_NON_NULL_COLUMNS = [
  'ID',
  'DirectoryCode',
  'EntryCode',
  'SecurityLevel',
  'Device',
  'MultiDevice',
  'ExtraDevices',
] as const;

const RESIDENT_DEVICE_COLUMNS = [
  'ResidentID',
  'DeviceID',
  'DeviceType',
  'Device',
  'Notes',
] as const;
const RESIDENT_DEVICE_NON_NULL_COLUMNS = ['ResidentID', 'DeviceID', 'Device'] as const;
const VENDOR_DEVICE_COLUMNS = ['VendorID', 'DeviceID', 'DeviceType', 'Device', 'Notes'] as const;
const VENDOR_DEVICE_NON_NULL_COLUMNS = ['VendorID', 'DeviceID', 'Device'] as const;

const R_LIM = FIELD_LIMITS.resident;
const V_LIM = FIELD_LIMITS.vendor;

const RESIDENT_FIELDS: readonly OwnerFieldDef[] = [
  ['name', 'tc_tpResidents_txtResident_Name', 'value', R_LIM.name],
  ['hide', 'tc_tpResidents_chkResident_Hide', 'checked'],
  ['areaCode', 'tc_tpResidents_txtResident_AreaCode', 'value', R_LIM.areaCode],
  ['phone', 'tc_tpResidents_txtResident_PhoneNumber', 'value', R_LIM.phone],
  [
    'directoryCode',
    'tc_tpResidents_txtResident_DirectoryCode',
    'value',
    R_LIM.directoryCode,
    'liveMax',
  ],
  ['entryCode', 'tc_tpResidents_txtResident_EntryCode', 'value', R_LIM.entryCode],
  ['securityLevel', 'tc_tpResidents_txtResident_SecurityLevel', 'value', R_LIM.securityLevel],
  ['floor', 'tc_tpResidents_txtResident_Floor', 'value', R_LIM.floor],
  ['elevatorRefno', 'tc_tpResidents_txtResident_ElevatorRef', 'value', undefined, 'elevatorRef'],
  ['notes', 'tc_tpResidents_txtResident_Notes', 'value', R_LIM.notes],
];

const VENDOR_FIELDS: readonly OwnerFieldDef[] = [
  ['name', 'tc_tpVendors_txtVendor_Name', 'value', V_LIM.name],
  [
    'directoryCode',
    'tc_tpVendors_txtVendor_DirectoryCode',
    'value',
    V_LIM.directoryCode,
    'liveMax',
  ],
  ['entryCode', 'tc_tpVendors_txtVendor_EntryCode', 'value', V_LIM.entryCode],
  ['securityLevel', 'tc_tpVendors_txtVendor_SecurityLevel', 'value', V_LIM.securityLevel],
  ['floor', 'tc_tpVendors_txtVendor_Floor', 'value', V_LIM.floor],
  ['elevatorRefno', 'tc_tpVendors_txtVendor_ElevatorRef', 'value', undefined, 'elevatorRef'],
  ['notes', 'tc_tpVendors_txtVendor_Notes', 'value', V_LIM.notes],
];

const TAB_SELECTORS: Record<DirectoryTab, TabSelectors> = {
  resident: {
    tabSelector: '#__tab_tc_tpResidents',
    gridId: 'tc_tpResidents_grdResidents',
    gridColumns: RESIDENT_COLUMNS,
    gridNonNullColumns: RESIDENT_NON_NULL_COLUMNS,
    deviceGridId: 'tc_tpResidents_grdResidentDeviceList',
    deviceGridColumns: RESIDENT_DEVICE_COLUMNS,
    deviceGridNonNullColumns: RESIDENT_DEVICE_NON_NULL_COLUMNS,
    deviceOwnerColumn: 'ResidentID',
    deviceInputId: 'tc_tpResidents_txtResident_DeviceAdd',
    deviceNoteId: 'tc_tpResidents_txtResident_DeviceNote',
    deviceAddBtnId: 'tc_tpResidents_btn_Resident_DeviceAdd',
    deviceDeleteBtnId: 'tc_tpResidents_btn_Resident_DeviceDelete',
    directoryCodeId: 'tc_tpResidents_txtResident_DirectoryCode',
    screen: 'ResidentForm',
    saveBtnId: 'tc_tpResidents_btn_Resident_Save',
    deleteBtnId: 'tc_tpResidents_btn_Resident_Delete',
    cancelBtnId: 'tc_tpResidents_btn_Resident_Cancel',
    fields: RESIDENT_FIELDS,
  },
  vendor: {
    tabSelector: '#__tab_tc_tpVendors',
    gridId: 'tc_tpVendors_grdVendors',
    gridColumns: VENDOR_COLUMNS,
    gridNonNullColumns: VENDOR_NON_NULL_COLUMNS,
    deviceGridId: 'tc_tpVendors_grdVendorDeviceList',
    deviceGridColumns: VENDOR_DEVICE_COLUMNS,
    deviceGridNonNullColumns: VENDOR_DEVICE_NON_NULL_COLUMNS,
    deviceOwnerColumn: 'VendorID',
    deviceInputId: 'tc_tpVendors_txtVendor_DeviceAdd',
    deviceNoteId: 'tc_tpVendors_txtVendor_DeviceNote',
    deviceAddBtnId: 'tc_tpVendors_btn_Vendor_DeviceAdd',
    deviceDeleteBtnId: 'tc_tpVendors_btn_Vendor_DeviceDelete',
    directoryCodeId: 'tc_tpVendors_txtVendor_DirectoryCode',
    screen: 'VendorForm',
    saveBtnId: 'tc_tpVendors_btn_Vendor_Save',
    deleteBtnId: 'tc_tpVendors_btn_Vendor_Delete',
    cancelBtnId: 'tc_tpVendors_btn_Vendor_Cancel',
    fields: VENDOR_FIELDS,
  },
};

const SEARCH_FIELD_MAP: ReadonlyArray<readonly [keyof ResidentSearchQuery, string]> = [
  ['name', 'txtResidentNameSearch'],
  ['areaCode', 'txtAreaCodeSearch'],
  ['phone', 'txtPhoneNumberSearch'],
  ['directoryCode', 'txtDirectoryCodeSearch'],
  ['entryCode', 'txtEntryCodeSearch'],
  ['securityLevel', 'txtSecurityLevelSearch'],
  ['deviceType', 'txtTypeSearch'],
  ['deviceNumber', 'txtDeviceNumberSearch'],
  ['floor', 'txtFloorSearch'],
  ['elevatorRef', 'txtElevatorRefSearch'],
  ['notes', 'txtNoteSearch'],
];

const CSV_CONTENT_TYPES = ['text/csv', 'application/csv', 'application/octet-stream', 'text/plain'];

/**
 * Parses a directory grid row's primary device and `extraDevices` string
 * (`<1-char-type>\t+<device>` pairs separated by spaces/newlines), preserving
 * duplicate card entries as a multiset.
 *
 * Throws {@link DkCloudIncompleteReadError} if any character in `extraDevices`
 * is left unconsumed or if `multiDevice` is `'+'` with no extra cards parsed.
 */
export function parseGridExtraDevices(
  primaryDevice: string,
  extraDevices: string,
  multiDevice?: string,
): ParsedGridCards {
  const primary = primaryDevice.trim();
  const extra: string[] = [];
  const skipSep = /[ \r\n]+/y;
  const pairPattern = /([^ \t\r\n])\t+([A-Za-z0-9]+)(?=[ \r\n]|$)/y;

  let cursor = 0;
  while (cursor < extraDevices.length) {
    skipSep.lastIndex = cursor;
    if (skipSep.test(extraDevices)) {
      cursor = skipSep.lastIndex;
      if (cursor >= extraDevices.length) {
        break;
      }
    }
    pairPattern.lastIndex = cursor;
    const match = pairPattern.exec(extraDevices);
    const code = match?.[2]?.trim() ?? '';
    if (!match || code === '') {
      throw new DkCloudIncompleteReadError(`Unparseable extraDevices token at offset ${cursor}.`, {
        offset: cursor,
        length: extraDevices.length,
      });
    }
    extra.push(code);
    cursor = pairPattern.lastIndex;
  }

  if (multiDevice?.trim() === '+' && extra.length === 0) {
    throw new DkCloudIncompleteReadError(
      'Directory row indicates multiple devices ("+") but extraDevices contained no cards.',
      { reason: 'missing_extra_devices' },
    );
  }

  const all = primary !== '' ? [primary, ...extra] : [...extra];
  return { primary, extra, all };
}

function mapResidentRow(r: Record<string, unknown>): Resident {
  const device = cellString(r.Device);
  const extraDevices = cellString(r.ExtraDevices);
  const multiDevice = cellString(r.MultiDevice);
  return {
    id: cellString(r.ID),
    name: cellString(r.Name),
    hide: cellBoolean(r.Hide, TAB_SELECTORS.resident.gridId, 'Hide'),
    areaCode: cellString(r.AreaCode),
    phone: cellString(r.Phone),
    directoryCode: cellString(r.DirectoryCode),
    entryCode: cellString(r.EntryCode),
    securityLevel: cellString(r.SecurityLevel),
    deviceType: cellString(r.DeviceType),
    device,
    multiDevice,
    floor: cellString(r.Floor),
    elevatorRefno:
      typeof r.ElevatorRefno === 'number' ? r.ElevatorRefno : cellString(r.ElevatorRefno),
    notes: cellString(r.Notes),
    extraDevices,
    cards: parseGridExtraDevices(device, extraDevices, multiDevice).all.map((code) => ({
      device: code,
      notes: null,
    })),
  };
}

function mapVendorRow(r: Record<string, unknown>): Vendor {
  const device = cellString(r.Device);
  const extraDevices = cellString(r.ExtraDevices);
  const multiDevice = cellString(r.MultiDevice);
  return {
    id: cellString(r.ID),
    name: cellString(r.Name),
    directoryCode: cellString(r.DirectoryCode),
    entryCode: cellString(r.EntryCode),
    securityLevel: cellString(r.SecurityLevel),
    deviceType: cellString(r.DeviceType),
    device,
    multiDevice,
    floor: cellString(r.Floor),
    elevatorRefno:
      typeof r.ElevatorRefno === 'number' ? r.ElevatorRefno : cellString(r.ElevatorRefno),
    notes: cellString(r.Notes),
    extraDevices,
    cards: parseGridExtraDevices(device, extraDevices, multiDevice).all.map((code) => ({
      device: code,
      notes: null,
    })),
  };
}

/**
 * Verifies an element's inline `onclick` `confirm(...)` handler matches the portal contract
 * before clicking. Returns the exact prompt text for `{ kind: 'dialog' }` or `undefined`
 * for `{ kind: 'none' }`.
 */
export async function verifyOnclickConfirmContract(
  locator: Locator,
  expected: ConfirmDialogContract,
  selector: string,
  budgetOptions?: { deadlineAt?: number; timeoutMs?: number },
): Promise<string | undefined> {
  const budget: PageBudget = {
    deadlineAt: budgetOptions?.deadlineAt,
    timeoutMs: budgetOptions?.timeoutMs ?? 30_000,
    action: `reading onclick on "${selector}"`,
  };
  if (expected.kind === 'none') {
    const onclick = await locatorGetAttribute(locator, 'onclick', budget);
    if (onclick !== null && /\bconfirm\s*\(/i.test(onclick)) {
      throw new DkCloudIncompleteReadError(
        `Control "${selector}" unexpectedly declares a confirm() dialog.`,
        { reason: 'unexpected_confirm_text', selector },
      );
    }
    return undefined;
  }
  const actualConfirm = await readOnclickConfirmText(locator, budget);
  if (actualConfirm !== expected.text) {
    throw new DkCloudIncompleteReadError(
      `Control "${selector}" confirmation text does not match the portal contract.`,
      { reason: 'unexpected_confirm_text', selector },
    );
  }
  return expected.text;
}

function isMultisetAfterDelete(
  before: readonly DirectoryDevice[],
  after: readonly DirectoryDevice[],
  removedDevice: string,
): boolean {
  const expected = before.map((d) => d.device);
  const removeIdx = expected.indexOf(removedDevice);
  if (removeIdx < 0) {
    return false;
  }
  expected.splice(removeIdx, 1);
  if (after.length !== expected.length) {
    return false;
  }
  expected.sort();
  const actual = after.map((d) => d.device).sort();
  return expected.every((card, i) => card === actual[i]);
}

async function ensureDirectoryTab(
  session: DoorKingSession,
  tab: DirectoryTab,
  deadlineAt?: number,
): Promise<void> {
  assertWithinDeadline(deadlineAt, `opening ${tab} tab`);
  const page = session.getPage();
  const selector = TAB_SELECTORS[tab].tabSelector;
  const locator = page.locator(selector);
  const budget: PageBudget = {
    deadlineAt,
    timeoutMs: session.timeoutMs,
    action: `opening ${tab} tab`,
  };
  if ((await locatorCount(locator, budget)) === 0) {
    throw new DkCloudIncompleteReadError(`Directory tab "${selector}" was not found.`, {
      tab,
      selector,
    });
  }
  await locatorClick(locator, budget);
}

async function assertLiveInputMaxLength(
  page: Page,
  fieldName: string,
  inputId: string,
  value: string,
  budget: PageBudget,
): Promise<void> {
  const liveMax = await pageEvaluate(
    page,
    (id: string) => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      return el ? el.maxLength : -1;
    },
    inputId,
    budget,
  );
  if (liveMax > 0 && value.length > liveMax) {
    throw new DkCloudValidationError(
      `${fieldName} exceeds this entry system's live input maxLength of ${liveMax} characters (got ${value.length}).`,
      { fieldName, length: value.length, max: liveMax },
    );
  }
}

function validateOwnerInput(
  tab: DirectoryTab,
  input: ResidentInput,
  initialDevice?: ResidentDeviceInput,
): void {
  for (const [key, , , maxLength, flag] of TAB_SELECTORS[tab].fields) {
    const value = input[key];
    if (flag === 'elevatorRef' && (typeof value === 'string' || typeof value === 'number')) {
      assertElevatorRef(value);
    } else if (maxLength !== undefined && typeof value === 'string') {
      assertMaxLength(`${tab}.${key}`, value, maxLength);
    }
  }
  if (initialDevice !== undefined) {
    const limits = FIELD_LIMITS[tab];
    const prefix = tab === 'resident' ? 'device' : 'vendor';
    assertMaxLength(`${prefix}.device`, initialDevice.device, limits.device);
    assertMaxLength(
      tab === 'resident' ? 'device.notes' : 'vendor.deviceNotes',
      initialDevice.notes,
      limits.deviceNotes,
    );
  }
}

async function fillOwnerForm(
  tab: DirectoryTab,
  page: Page,
  input: ResidentInput,
  budget: PageBudget,
): Promise<FormFieldExpectation[]> {
  const expected: FormFieldExpectation[] = [];
  for (const [key, id, kind, , flag] of TAB_SELECTORS[tab].fields) {
    const value = input[key];
    if (value === undefined) {
      continue;
    }
    if (flag === 'liveMax' && typeof value === 'string') {
      await assertLiveInputMaxLength(page, `${tab}.${key}`, id, value, budget);
    }
    if (kind === 'checked') {
      const checked = Boolean(value);
      await setCheckboxValue(page, id, checked, budget);
      expected.push({ kind: 'checked', id, checked });
    } else {
      const text = String(value);
      await setInputValue(page, id, text, budget);
      expected.push({ kind: 'value', id, value: text });
    }
  }
  return expected;
}

async function readFormFields(
  page: Page,
  fields: readonly OwnerFieldDef[],
  screen: string,
  deadlineAt?: number,
  timeoutMs?: number,
): Promise<Record<string, string | boolean>> {
  const spec: Record<string, ControlDescriptor<'value' | 'checked'>> = {};
  for (const [key, id, kind] of fields) {
    spec[key] = { id, kind };
  }
  return readControls(page, spec, { screen, deadlineAt, timeoutMs });
}

function formString(values: Record<string, string | boolean>, key: string): string {
  const value = values[key];
  return typeof value === 'string' ? value : '';
}

async function readResidentsFromPage(
  page: Page,
  timeoutMs?: number,
  deadlineAt?: number,
): Promise<Resident[]> {
  const sel = TAB_SELECTORS.resident;
  const rows = await readWebDataGrid(page, sel.gridId, {
    columns: sel.gridColumns,
    nonNullColumns: sel.gridNonNullColumns,
    allPages: true,
    timeoutMs,
    deadlineAt,
  });
  return rows.map(mapResidentRow);
}

async function readVendorsFromPage(
  page: Page,
  timeoutMs?: number,
  deadlineAt?: number,
): Promise<Vendor[]> {
  const sel = TAB_SELECTORS.vendor;
  const rows = await readWebDataGrid(page, sel.gridId, {
    columns: sel.gridColumns,
    nonNullColumns: sel.gridNonNullColumns,
    allPages: true,
    timeoutMs,
    deadlineAt,
  });
  return rows.map(mapVendorRow);
}

async function readDirectoryDevicesFromPage(
  page: Page,
  tab: DirectoryTab,
  timeoutMs?: number,
  deadlineAt?: number,
): Promise<DirectoryDevice[]> {
  const sel = TAB_SELECTORS[tab];
  const rows = await readWebDataGrid(page, sel.deviceGridId, {
    columns: sel.deviceGridColumns,
    nonNullColumns: sel.deviceGridNonNullColumns,
    allPages: true,
    timeoutMs,
    deadlineAt,
  });
  return rows.map((r) => ({
    residentId: cellString(r[sel.deviceOwnerColumn]),
    deviceId: cellString(r.DeviceID),
    deviceType: cellString(r.DeviceType),
    device: cellString(r.Device),
    notes: typeof r.Notes === 'string' ? r.Notes : null,
  }));
}

async function readOwnerDevicesSnapshotFromPage(
  page: Page,
  tab: DirectoryTab,
  timeoutMs: number,
  deadlineAt?: number,
): Promise<OwnerDevicesSnapshot> {
  const sel = TAB_SELECTORS[tab];
  const { directoryCode } = await readControls(
    page,
    { directoryCode: { id: sel.directoryCodeId, kind: 'value' } },
    { screen: sel.screen, deadlineAt, timeoutMs },
  );
  const devices = await readDirectoryDevicesFromPage(page, tab, timeoutMs, deadlineAt);
  return { directoryCode, devices };
}

/** Reads all fields from an already loaded resident edit form, failing on any missing control. */
export async function readResidentFormFromPage(
  page: Page,
  deadlineAt?: number,
  timeoutMs?: number,
): Promise<Required<ResidentInput>> {
  const v = await readFormFields(page, RESIDENT_FIELDS, 'ResidentForm', deadlineAt, timeoutMs);
  return {
    name: formString(v, 'name'),
    hide: v.hide === true,
    areaCode: formString(v, 'areaCode'),
    phone: formString(v, 'phone'),
    directoryCode: formString(v, 'directoryCode'),
    entryCode: formString(v, 'entryCode'),
    securityLevel: formString(v, 'securityLevel'),
    floor: formString(v, 'floor'),
    elevatorRefno: formString(v, 'elevatorRefno'),
    notes: formString(v, 'notes'),
  };
}

/** Reads all fields from an already loaded vendor edit form, failing on any missing control. */
export async function readVendorFormFromPage(
  page: Page,
  deadlineAt?: number,
  timeoutMs?: number,
): Promise<Required<VendorInput>> {
  const v = await readFormFields(page, VENDOR_FIELDS, 'VendorForm', deadlineAt, timeoutMs);
  return {
    name: formString(v, 'name'),
    directoryCode: formString(v, 'directoryCode'),
    entryCode: formString(v, 'entryCode'),
    securityLevel: formString(v, 'securityLevel'),
    floor: formString(v, 'floor'),
    elevatorRefno: formString(v, 'elevatorRefno'),
    notes: formString(v, 'notes'),
  };
}

/** Reads custom column headers from an already loaded Resident Settings panel. */
export async function readResidentSettingsFromPage(
  page: Page,
  deadlineAt?: number,
  timeoutMs?: number,
): Promise<ResidentSettings> {
  return readControls(
    page,
    {
      residentHeader: { id: 'txtResidentHeader', kind: 'value' },
      vendorHeader: { id: 'txtVendorHeader', kind: 'value' },
    },
    { screen: 'ResidentSettings', deadlineAt, timeoutMs },
  );
}

async function readResidentSnapshotFromPage(
  page: Page,
  timeoutMs: number,
  deadlineAt?: number,
): Promise<ResidentFormSnapshot> {
  const fields = await readResidentFormFromPage(page, deadlineAt, timeoutMs);
  const devices = await readDirectoryDevicesFromPage(page, 'resident', timeoutMs, deadlineAt);
  return { fields, devices };
}

async function readVendorSnapshotFromPage(
  page: Page,
  timeoutMs: number,
  deadlineAt?: number,
): Promise<VendorFormSnapshot> {
  const fields = await readVendorFormFromPage(page, deadlineAt, timeoutMs);
  const devices = await readDirectoryDevicesFromPage(page, 'vendor', timeoutMs, deadlineAt);
  return { fields, devices };
}

async function commitDirectoryDeviceModal(
  page: Page,
  sel: TabSelectors,
  timeoutMs: number,
  options?: WriteDispatchOptions,
  expectedFields: readonly FormFieldExpectation[] = [],
): Promise<void> {
  const budgets = { startTimeoutMs: timeoutMs, answerTimeoutMs: timeoutMs };
  const deviceCheck = {
    finalCheck:
      expectedFields.length > 0
        ? { kind: 'form' as const, screen: sel.screen, fields: expectedFields }
        : NO_FIELD_FINAL_CHECK,
  };
  await dispatchWrite(
    page,
    { kind: 'click', locator: page.locator(`#${sel.deviceAddBtnId}`) },
    toDispatchOptions(`clicking #${sel.deviceAddBtnId}`, budgets, options, deviceCheck),
  );
  const saveBtn = page.locator(`#${sel.saveBtnId}`);
  if (
    (await locatorCount(saveBtn, {
      deadlineAt: options?.deadlineAt,
      timeoutMs,
      action: `checking #${sel.saveBtnId}`,
    })) === 0
  ) {
    throw new DkCloudIncompleteReadError(`Save button "#${sel.saveBtnId}" was not found.`, {
      missingIds: [sel.saveBtnId],
    });
  }
  await dispatchWrite(
    page,
    { kind: 'click', locator: saveBtn },
    toDispatchOptions(`clicking #${sel.saveBtnId}`, budgets, options, {
      finalCheck: NO_FIELD_FINAL_CHECK,
    }),
  );
}

async function addOwner<TRow>(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  input: ResidentInput,
  readRows: (page: Page, timeoutMs: number, deadlineAt?: number) => Promise<TRow[]>,
  initialDevice?: ResidentDeviceInput,
  options?: MutatorOptions<TRow[]>,
): Promise<void> {
  const sel = TAB_SELECTORS[tab];
  validateOwnerInput(tab, input, initialDevice);

  const page = session.getPage();
  await navigateTree(page, 'Resident', entrySystemId, {
    timeoutMs: session.timeoutMs,
    ...(options?.verifyBefore !== undefined ? { refresh: true } : {}),
    deadlineAt: options?.deadlineAt,
  });
  await ensureDirectoryTab(session, tab, options?.deadlineAt);
  if (options?.verifyBefore !== undefined) {
    await options.verifyBefore(await readRows(page, session.timeoutMs, options.deadlineAt));
  }
  const formBudget: PageBudget = {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
    action: `filling ${tab} form`,
  };
  await waitForAsyncPostBack(page, () => pageClick(page, '#btn_Resident_Add', formBudget), {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  const expectedFields = await fillOwnerForm(tab, page, input, formBudget);
  if (initialDevice !== undefined) {
    await setInputValue(page, sel.deviceInputId, initialDevice.device, formBudget);
    expectedFields.push({ kind: 'value', id: sel.deviceInputId, value: initialDevice.device });
    if (initialDevice.notes !== undefined) {
      await setInputValue(page, sel.deviceNoteId, initialDevice.notes, formBudget);
      expectedFields.push({ kind: 'value', id: sel.deviceNoteId, value: initialDevice.notes });
    }
  }
  await dispatchWrite(
    page,
    { kind: 'click', locator: page.locator(`#${sel.saveBtnId}`) },
    toDispatchOptions(
      `clicking #${sel.saveBtnId}`,
      { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
      options,
      {
        finalCheck:
          expectedFields.length > 0
            ? { kind: 'form', screen: sel.screen, fields: expectedFields }
            : NO_FIELD_FINAL_CHECK,
      },
    ),
  );
}

async function updateOwner<TSnapshot>(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  ownerId: string,
  patch: ResidentInput,
  readSnapshot: (page: Page, deadlineAt?: number) => Promise<TSnapshot>,
  options?: DirectoryMutatorOptions<TSnapshot>,
): Promise<void> {
  const sel = TAB_SELECTORS[tab];
  validateOwnerInput(tab, patch);

  const page = session.getPage();
  await navigateTree(page, 'Resident', entrySystemId, {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  await ensureDirectoryTab(session, tab, options?.deadlineAt);
  const resolvedPage = await selectGridRowByKey(
    page,
    sel.gridId,
    OWNER_KEY,
    ownerId,
    session.timeoutMs,
    options?.deadlineAt,
    options?.hintPageIndex,
    options?.hintOnly,
  );
  options?.onRowPageResolved?.(resolvedPage);
  if (options?.verifyBefore !== undefined) {
    await options.verifyBefore(await readSnapshot(page, options.deadlineAt));
  }
  const formBudget: PageBudget = {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
    action: `updating ${tab} form`,
  };
  const expectedFields = await fillOwnerForm(tab, page, patch, formBudget);
  await dispatchWrite(
    page,
    { kind: 'click', locator: page.locator(`#${sel.saveBtnId}`) },
    toDispatchOptions(
      `clicking #${sel.saveBtnId}`,
      { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
      options,
      {
        finalCheck:
          expectedFields.length > 0
            ? { kind: 'form', screen: sel.screen, fields: expectedFields }
            : NO_FIELD_FINAL_CHECK,
      },
    ),
  );
}

async function deleteDirectoryOwner<TSnapshot>(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  ownerId: string,
  readSnapshot: (page: Page, deadlineAt?: number) => Promise<TSnapshot>,
  options?: DirectoryMutatorOptions<TSnapshot>,
): Promise<void> {
  const sel = TAB_SELECTORS[tab];
  const expectedConfirm = assertPortalContractVerified(session.contract).deleteConfirmTexts[tab];
  const page = session.getPage();
  await navigateTree(page, 'Resident', entrySystemId, {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  await ensureDirectoryTab(session, tab, options?.deadlineAt);
  const resolvedPage = await selectGridRowByKey(
    page,
    sel.gridId,
    OWNER_KEY,
    ownerId,
    session.timeoutMs,
    options?.deadlineAt,
    options?.hintPageIndex,
    options?.hintOnly,
  );
  options?.onRowPageResolved?.(resolvedPage);
  if (options?.verifyBefore !== undefined) {
    await options.verifyBefore(await readSnapshot(page, options.deadlineAt));
  }
  const deleteBtn = page.locator(`#${sel.deleteBtnId}`);
  const confirmText = await verifyOnclickConfirmContract(
    deleteBtn,
    { kind: 'dialog', text: expectedConfirm },
    `#${sel.deleteBtnId}`,
    { deadlineAt: options?.deadlineAt, timeoutMs: session.timeoutMs },
  );
  await dispatchWrite(
    page,
    { kind: 'click', locator: deleteBtn },
    toDispatchOptions(
      `clicking #${sel.deleteBtnId}`,
      { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
      options,
      { confirmText, finalCheck: NO_FIELD_FINAL_CHECK },
    ),
  );
}

/** Reads all residents along with each row's observed grid page and slot index. */
export async function getResidentsWithPages(
  session: DoorKingSession,
  entrySystemId: string,
  options?: DirectoryReadOptions,
): Promise<DirectoryRowsWithPages<Resident>> {
  const page = session.getPage();
  const sel = TAB_SELECTORS.resident;
  await navigateTree(page, 'Resident', entrySystemId, {
    timeoutMs: session.timeoutMs,
    refresh: true,
    deadlineAt: options?.deadlineAt,
  });
  await ensureDirectoryTab(session, 'resident', options?.deadlineAt);
  const result = await readWebDataGridWithPages(page, sel.gridId, {
    columns: sel.gridColumns,
    nonNullColumns: sel.gridNonNullColumns,
    allPages: true,
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  return {
    rows: result.rows.map((entry) => ({
      row: mapResidentRow(entry.row),
      pageIndex: entry.pageIndex,
      rowIndex: entry.rowIndex,
    })),
    pageSize: result.pageSize,
  };
}

/** Reads all residents for an entry system including parsed card multisets from `extraDevices`. */
export async function getResidents(
  session: DoorKingSession,
  entrySystemId: string,
  options?: DirectoryReadOptions,
): Promise<Resident[]> {
  const page = session.getPage();
  await navigateTree(page, 'Resident', entrySystemId, {
    timeoutMs: session.timeoutMs,
    refresh: true,
    deadlineAt: options?.deadlineAt,
  });
  await ensureDirectoryTab(session, 'resident', options?.deadlineAt);
  return readResidentsFromPage(page, session.timeoutMs, options?.deadlineAt);
}

/** Reads all vendors along with each row's observed grid page and slot index. */
export async function getVendorsWithPages(
  session: DoorKingSession,
  entrySystemId: string,
  options?: DirectoryReadOptions,
): Promise<DirectoryRowsWithPages<Vendor>> {
  const page = session.getPage();
  const sel = TAB_SELECTORS.vendor;
  await navigateTree(page, 'Resident', entrySystemId, {
    timeoutMs: session.timeoutMs,
    refresh: true,
    deadlineAt: options?.deadlineAt,
  });
  await ensureDirectoryTab(session, 'vendor', options?.deadlineAt);
  const result = await readWebDataGridWithPages(page, sel.gridId, {
    columns: sel.gridColumns,
    nonNullColumns: sel.gridNonNullColumns,
    allPages: true,
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  return {
    rows: result.rows.map((entry) => ({
      row: mapVendorRow(entry.row),
      pageIndex: entry.pageIndex,
      rowIndex: entry.rowIndex,
    })),
    pageSize: result.pageSize,
  };
}

/** Reads all vendors for an entry system including parsed card multisets from `extraDevices`. */
export async function getVendors(
  session: DoorKingSession,
  entrySystemId: string,
  options?: DirectoryReadOptions,
): Promise<Vendor[]> {
  const page = session.getPage();
  await navigateTree(page, 'Resident', entrySystemId, {
    timeoutMs: session.timeoutMs,
    refresh: true,
    deadlineAt: options?.deadlineAt,
  });
  await ensureDirectoryTab(session, 'vendor', options?.deadlineAt);
  return readVendorsFromPage(page, session.timeoutMs, options?.deadlineAt);
}

async function withOwnerDevicePanel<T>(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  ownerId: string,
  options:
    | {
        deadlineAt?: number;
        hintPageIndex?: number;
        hintOnly?: boolean;
        onRowPageResolved?: (pageIndex: number) => void;
      }
    | undefined,
  read: (page: Page) => Promise<T>,
): Promise<T> {
  const page = session.getPage();
  const sel = TAB_SELECTORS[tab];
  await navigateTree(page, 'Resident', entrySystemId, {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  await ensureDirectoryTab(session, tab, options?.deadlineAt);
  const resolvedPage = await selectGridRowByKey(
    page,
    sel.gridId,
    OWNER_KEY,
    ownerId,
    session.timeoutMs,
    options?.deadlineAt,
    options?.hintPageIndex,
    options?.hintOnly,
  );
  options?.onRowPageResolved?.(resolvedPage);

  return withCleanup(
    () => read(page),
    async () => {
      if (
        page.isClosed() ||
        isPageUnusable(page) ||
        (options?.deadlineAt !== undefined && Date.now() >= options.deadlineAt)
      ) {
        return;
      }
      const cancelBudget: PageBudget = {
        deadlineAt: options?.deadlineAt,
        timeoutMs: session.timeoutMs,
        action: `closing ${tab} device panel`,
      };
      const cancelBtn = page.locator(`#${sel.cancelBtnId}`);
      if (
        (await locatorCount(cancelBtn, cancelBudget)) > 0 &&
        (await locatorIsVisible(cancelBtn, cancelBudget))
      ) {
        await clearUpdateWarning(page, cancelBudget);
        await waitForAsyncPostBack(page, () => locatorClick(cancelBtn, cancelBudget), {
          timeoutMs: session.timeoutMs,
          deadlineAt: options?.deadlineAt,
        });
      }
    },
  );
}

/** Reads an owner's `directoryCode` and attached device grid, optionally jumping directly to `hintPageIndex`. */
export async function getDirectoryDevicesSnapshot(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  ownerId: string,
  options?: {
    deadlineAt?: number;
    hintPageIndex?: number;
    hintOnly?: boolean;
    onRowPageResolved?: (pageIndex: number) => void;
  },
): Promise<OwnerDevicesSnapshot> {
  return withOwnerDevicePanel(session, tab, entrySystemId, ownerId, options, (page) =>
    readOwnerDevicesSnapshotFromPage(page, tab, session.timeoutMs, options?.deadlineAt),
  );
}

/**
 * Reads an owner's full form fields and attached device grid without forcing a tab reload.
 * Returns `devices: null` only when the owner panel opened and its form read succeeded,
 * but reading the attached device grid threw {@link DkCloudIncompleteReadError}.
 */
export async function getOwnerFullSnapshot(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  ownerId: string,
  options?: {
    deadlineAt?: number;
    hintPageIndex?: number;
    hintOnly?: boolean;
    onRowPageResolved?: (pageIndex: number) => void;
  },
): Promise<OwnerFullSnapshot> {
  return withOwnerDevicePanel(session, tab, entrySystemId, ownerId, options, async (page) => {
    const fields =
      tab === 'resident'
        ? await readResidentFormFromPage(page, options?.deadlineAt, session.timeoutMs)
        : await readVendorFormFromPage(page, options?.deadlineAt, session.timeoutMs);
    let devices: DirectoryDevice[] | null;
    try {
      devices = await readDirectoryDevicesFromPage(
        page,
        tab,
        session.timeoutMs,
        options?.deadlineAt,
      );
    } catch (err) {
      if (!(err instanceof DkCloudIncompleteReadError)) {
        throw err;
      }
      devices = null;
    }
    return { fields, devices };
  });
}

/** Reads all card/device entries attached to a resident or vendor via the modal device grid. */
export async function getDirectoryDevices(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  ownerId: string,
  options?: {
    deadlineAt?: number;
    hintPageIndex?: number;
    onRowPageResolved?: (pageIndex: number) => void;
  },
): Promise<DirectoryDevice[]> {
  return withOwnerDevicePanel(session, tab, entrySystemId, ownerId, options, (page) =>
    readDirectoryDevicesFromPage(page, tab, session.timeoutMs, options?.deadlineAt),
  );
}

/** Adds a card/device to a resident or vendor using the tab-parameterized device modal. */
export async function addDirectoryDevice(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  ownerId: string,
  device: ResidentDeviceInput,
  options?: DirectoryMutatorOptions<OwnerDevicesSnapshot>,
): Promise<void> {
  const limits = FIELD_LIMITS[tab];
  assertMaxLength('device.device', device.device, limits.device);
  assertMaxLength('device.notes', device.notes, limits.deviceNotes);

  const page = session.getPage();
  const sel = TAB_SELECTORS[tab];
  await navigateTree(page, 'Resident', entrySystemId, {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  await ensureDirectoryTab(session, tab, options?.deadlineAt);
  const resolvedPage = await selectGridRowByKey(
    page,
    sel.gridId,
    OWNER_KEY,
    ownerId,
    session.timeoutMs,
    options?.deadlineAt,
    options?.hintPageIndex,
    options?.hintOnly,
  );
  options?.onRowPageResolved?.(resolvedPage);
  if (options?.verifyBefore !== undefined) {
    await options.verifyBefore(
      await readOwnerDevicesSnapshotFromPage(page, tab, session.timeoutMs, options.deadlineAt),
    );
  }
  const devBudget: PageBudget = {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
    action: `adding ${tab} device`,
  };
  await waitForAsyncPostBack(page, () => pageClick(page, '#btn_Resident_DevAdd', devBudget), {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  const expectedFields: FormFieldExpectation[] = [
    { kind: 'value', id: sel.deviceInputId, value: device.device },
  ];
  await setInputValue(page, sel.deviceInputId, device.device, devBudget);
  if (device.notes !== undefined) {
    await setInputValue(page, sel.deviceNoteId, device.notes, devBudget);
    expectedFields.push({ kind: 'value', id: sel.deviceNoteId, value: device.notes });
  }
  await commitDirectoryDeviceModal(page, sel, session.timeoutMs, options, expectedFields);
}

/** Updates an existing card/device on a resident or vendor matched by the `Device` column. */
export async function updateDirectoryDevice(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  ownerId: string,
  deviceNumber: string,
  patch: Partial<ResidentDeviceInput>,
  options?: WriteDispatchOptions,
): Promise<void> {
  const limits = FIELD_LIMITS[tab];
  assertMaxLength('device.device', patch.device, limits.device);
  assertMaxLength('device.notes', patch.notes, limits.deviceNotes);

  const page = session.getPage();
  const sel = TAB_SELECTORS[tab];
  await navigateTree(page, 'Resident', entrySystemId, {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  await ensureDirectoryTab(session, tab, options?.deadlineAt);
  await selectGridRowByKey(
    page,
    sel.gridId,
    OWNER_KEY,
    ownerId,
    session.timeoutMs,
    options?.deadlineAt,
  );
  await selectGridRowByKey(
    page,
    sel.deviceGridId,
    DEVICE_KEY,
    deviceNumber,
    session.timeoutMs,
    options?.deadlineAt,
  );
  const devBudget: PageBudget = {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
    action: `updating ${tab} device`,
  };
  const expectedFields: FormFieldExpectation[] = [];
  if (patch.device !== undefined) {
    await setInputValue(page, sel.deviceInputId, patch.device, devBudget);
    expectedFields.push({ kind: 'value', id: sel.deviceInputId, value: patch.device });
  }
  if (patch.notes !== undefined) {
    await setInputValue(page, sel.deviceNoteId, patch.notes, devBudget);
    expectedFields.push({ kind: 'value', id: sel.deviceNoteId, value: patch.notes });
  }
  await commitDirectoryDeviceModal(page, sel, session.timeoutMs, options, expectedFields);
}

/**
 * Deletes a card/device from a resident or vendor matched by the `Device` column.
 * Verifies the delete button's `onclick` prompt matches the portal contract before clicking,
 * scopes any in-page "Yes" button to the active tab, and asserts the resulting card multiset
 * equals the original minus exactly one occurrence of `deviceNumber`.
 */
export async function deleteDirectoryDevice(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  ownerId: string,
  deviceNumber: string,
  options?: DirectoryMutatorOptions<OwnerDevicesSnapshot>,
): Promise<void> {
  const sel = TAB_SELECTORS[tab];
  const { confirm, panel } = assertPortalContractVerified(session.contract).deviceDeletes[tab];
  const page = session.getPage();
  await navigateTree(page, 'Resident', entrySystemId, {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  await ensureDirectoryTab(session, tab, options?.deadlineAt);
  const resolvedPage = await selectGridRowByKey(
    page,
    sel.gridId,
    OWNER_KEY,
    ownerId,
    session.timeoutMs,
    options?.deadlineAt,
    options?.hintPageIndex,
    options?.hintOnly,
  );
  options?.onRowPageResolved?.(resolvedPage);
  const beforeSnapshot = await readOwnerDevicesSnapshotFromPage(
    page,
    tab,
    session.timeoutMs,
    options?.deadlineAt,
  );
  if (options?.verifyBefore !== undefined) {
    await options.verifyBefore(beforeSnapshot);
  }
  await selectGridRowByKey(
    page,
    sel.deviceGridId,
    DEVICE_KEY,
    deviceNumber,
    session.timeoutMs,
    options?.deadlineAt,
  );

  const deleteBtn = page.locator(`#${sel.deviceDeleteBtnId}`);
  const confirmText = await verifyOnclickConfirmContract(
    deleteBtn,
    confirm,
    `#${sel.deviceDeleteBtnId}`,
    { deadlineAt: options?.deadlineAt, timeoutMs: session.timeoutMs },
  );
  await dispatchWrite(
    page,
    { kind: 'click', locator: deleteBtn },
    toDispatchOptions(
      `clicking #${sel.deviceDeleteBtnId}`,
      { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
      options,
      {
        finalCheck: NO_FIELD_FINAL_CHECK,
        ...(confirmText !== undefined ? { confirmText } : {}),
      },
    ),
  );

  if (panel.kind === 'button') {
    const confirmYes = page.locator(`[id="${escapeCssAttrValue(panel.id)}"]`);
    const confirmBudget: PageBudget = {
      deadlineAt: options?.deadlineAt,
      timeoutMs: session.timeoutMs,
      action: `checking #${panel.id}`,
    };
    if (
      (await locatorCount(confirmYes, confirmBudget)) > 0 &&
      (await locatorIsVisible(confirmYes, confirmBudget))
    ) {
      await dispatchWrite(
        page,
        { kind: 'click', locator: confirmYes },
        toDispatchOptions(
          `clicking #${panel.id}`,
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          options,
          { finalCheck: NO_FIELD_FINAL_CHECK },
        ),
      );
    }
  }

  // A timeout here happens after dispatch, so the step stays indeterminate.
  const afterDevices = await readDirectoryDevicesFromPage(
    page,
    tab,
    session.timeoutMs,
    options?.deadlineAt,
  );
  if (!isMultisetAfterDelete(beforeSnapshot.devices, afterDevices, deviceNumber)) {
    throw new DkCloudIncompleteReadError(
      `Device delete on ${tab} tab did not remove exactly one occurrence of the requested card.`,
      {
        reason: 'device_delete_not_confirmed',
        tab,
        deviceNumber,
        expectedCount: beforeSnapshot.devices.length - 1,
        actualCount: afterDevices.length,
      },
    );
  }

  if (
    isPageUnusable(page) ||
    (options?.deadlineAt !== undefined && Date.now() >= options.deadlineAt)
  ) {
    return;
  }
  const cancelBudget: PageBudget = {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
    action: `closing ${tab} delete panel`,
  };
  const cancelBtn = page.locator(`#${sel.cancelBtnId}`);
  if (
    (await locatorCount(cancelBtn, cancelBudget)) > 0 &&
    (await locatorIsVisible(cancelBtn, cancelBudget))
  ) {
    await clearUpdateWarning(page, cancelBudget);
    await waitForAsyncPostBack(page, () => locatorClick(cancelBtn, cancelBudget), {
      timeoutMs: session.timeoutMs,
      deadlineAt: options?.deadlineAt,
    });
  }
}

/** Validates inputs before opening the modal, then creates a new resident. */
export async function addResident(
  session: DoorKingSession,
  entrySystemId: string,
  input: ResidentInput,
  initialDevice?: ResidentDeviceInput,
  options?: MutatorOptions<Resident[]>,
): Promise<void> {
  await addOwner(
    session,
    'resident',
    entrySystemId,
    input,
    readResidentsFromPage,
    initialDevice,
    options,
  );
}

/** Validates inputs and updates an existing resident record matched by `ID`. */
export async function updateResident(
  session: DoorKingSession,
  entrySystemId: string,
  residentId: string,
  patch: ResidentInput,
  options?: DirectoryMutatorOptions<ResidentFormSnapshot>,
): Promise<void> {
  await updateOwner(
    session,
    'resident',
    entrySystemId,
    residentId,
    patch,
    (page, deadlineAt) => readResidentSnapshotFromPage(page, session.timeoutMs, deadlineAt),
    options,
  );
}

/** Deletes a resident record matched by `ID` after checking the contract confirmation prompt. */
export async function deleteResident(
  session: DoorKingSession,
  entrySystemId: string,
  residentId: string,
  options?: DirectoryMutatorOptions<ResidentFormSnapshot>,
): Promise<void> {
  await deleteDirectoryOwner(
    session,
    'resident',
    entrySystemId,
    residentId,
    (page, deadlineAt) => readResidentSnapshotFromPage(page, session.timeoutMs, deadlineAt),
    options,
  );
}

async function clearResidentSearchInputs(page: Page, budget: PageBudget): Promise<void> {
  await writeFormControl(
    page,
    { kind: 'clearInputs', ids: SEARCH_FIELD_MAP.map(([, id]) => id) },
    budget,
  );
}

/**
 * Searches residents cleanly: clears all search inputs before querying, reads the
 * results grid fail-closed, and clears/exits search state in `finally`.
 */
export async function searchResidents(
  session: DoorKingSession,
  entrySystemId: string,
  query: ResidentSearchQuery,
): Promise<Resident[]> {
  const page = session.getPage();
  const searchBudget: PageBudget = { timeoutMs: session.timeoutMs, action: 'searching residents' };
  await navigateTree(page, 'Resident', entrySystemId, { timeoutMs: session.timeoutMs });
  await ensureDirectoryTab(session, 'resident');
  await waitForAsyncPostBack(
    page,
    () => pageClick(page, '#btn_Resident_Search', searchBudget),
    session.timeoutMs,
  );

  return withCleanup(
    async () => {
      await clearResidentSearchInputs(page, searchBudget);
      for (const [key, id] of SEARCH_FIELD_MAP) {
        const value = query[key];
        if (value !== undefined) {
          await setInputValue(page, id, value, searchBudget);
        }
      }

      await waitForAsyncPostBack(
        page,
        () => pageClick(page, '#btnResidentSearch', searchBudget),
        session.timeoutMs,
      );

      const gridId = await pageEvaluate(
        page,
        () => {
          const comps = window.Sys?.Application?.getComponents() ?? [];
          const found = comps.find((c) => c.get_id().toLowerCase().includes('search'));
          return found?.get_id() ?? 'tc_tpResidents_grdResidents';
        },
        searchBudget,
      );

      const rows = await readWebDataGrid(page, gridId, {
        columns: RESIDENT_COLUMNS,
        nonNullColumns: RESIDENT_NON_NULL_COLUMNS,
        allPages: true,
        timeoutMs: session.timeoutMs,
      });
      return rows.map(mapResidentRow);
    },
    async () => {
      if (page.isClosed() || isPageUnusable(page)) {
        return;
      }
      const closeBtn = page.locator('#btnResidentSearchClose, #btnResidentSearchCancel').first();
      const resetBtn = page.locator('#btnResidentSearchClear, #btnResidentSearchReset').first();
      await clearResidentSearchInputs(page, searchBudget);
      if (
        (await locatorCount(resetBtn, searchBudget)) > 0 &&
        (await locatorIsVisible(resetBtn, searchBudget))
      ) {
        await waitForAsyncPostBack(
          page,
          () => locatorClick(resetBtn, searchBudget),
          session.timeoutMs,
        );
      }
      if (
        (await locatorCount(closeBtn, searchBudget)) > 0 &&
        (await locatorIsVisible(closeBtn, searchBudget))
      ) {
        await waitForAsyncPostBack(
          page,
          () => locatorClick(closeBtn, searchBudget),
          session.timeoutMs,
        );
      }
    },
  );
}

/** Reads custom column headers for the Residents and Vendors tabs. */
export async function getResidentSettings(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { deadlineAt?: number },
): Promise<ResidentSettings> {
  const page = session.getPage();
  const settingsBudget: PageBudget = {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
    action: 'reading resident settings',
  };
  await navigateTree(page, 'Resident', entrySystemId, {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  await waitForAsyncPostBack(
    page,
    () => pageClick(page, '#btn_Resident_Settings', settingsBudget),
    {
      timeoutMs: session.timeoutMs,
      deadlineAt: options?.deadlineAt,
    },
  );
  return withCleanup(
    () => readResidentSettingsFromPage(page, options?.deadlineAt, session.timeoutMs),
    async () => {
      if (
        page.isClosed() ||
        isPageUnusable(page) ||
        (options?.deadlineAt !== undefined && Date.now() >= options.deadlineAt)
      ) {
        return;
      }
      const closeBtn = page.locator('#btnResidentSettingsClose');
      if ((await locatorCount(closeBtn, settingsBudget)) > 0) {
        await waitForAsyncPostBack(page, () => locatorClick(closeBtn, settingsBudget), {
          timeoutMs: session.timeoutMs,
          deadlineAt: options?.deadlineAt,
        });
      }
    },
  );
}

/** Updates custom column headers for the Residents and Vendors tabs. */
export async function updateResidentSettings(
  session: DoorKingSession,
  entrySystemId: string,
  patch: Partial<ResidentSettings>,
  options?: WriteDispatchOptions,
): Promise<void> {
  assertMaxLength(
    'residentSettings.residentHeader',
    patch.residentHeader,
    FIELD_LIMITS.residentSettings.residentHeader,
  );
  assertMaxLength(
    'residentSettings.vendorHeader',
    patch.vendorHeader,
    FIELD_LIMITS.residentSettings.vendorHeader,
  );
  const page = session.getPage();
  const settingsBudget: PageBudget = {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
    action: 'updating resident settings',
  };
  await navigateTree(page, 'Resident', entrySystemId, {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  await waitForAsyncPostBack(
    page,
    () => pageClick(page, '#btn_Resident_Settings', settingsBudget),
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
  const expectedFields: FormFieldExpectation[] = [];
  if (patch.residentHeader !== undefined) {
    await setInputValue(page, 'txtResidentHeader', patch.residentHeader, settingsBudget);
    expectedFields.push({ kind: 'value', id: 'txtResidentHeader', value: patch.residentHeader });
  }
  if (patch.vendorHeader !== undefined) {
    await setInputValue(page, 'txtVendorHeader', patch.vendorHeader, settingsBudget);
    expectedFields.push({ kind: 'value', id: 'txtVendorHeader', value: patch.vendorHeader });
  }
  await dispatchWrite(
    page,
    { kind: 'click', locator: page.locator('#btnResidentSettingsSave') },
    toDispatchOptions(
      'clicking #btnResidentSettingsSave',
      { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
      options,
      {
        finalCheck:
          expectedFields.length > 0
            ? { kind: 'form', screen: 'ResidentSettings', fields: expectedFields }
            : NO_FIELD_FINAL_CHECK,
      },
    ),
  );
}

/** Validates inputs before opening the modal, then creates a new vendor. */
export async function addVendor(
  session: DoorKingSession,
  entrySystemId: string,
  input: VendorInput,
  initialDevice?: ResidentDeviceInput,
  options?: MutatorOptions<Vendor[]>,
): Promise<void> {
  await addOwner(
    session,
    'vendor',
    entrySystemId,
    input,
    readVendorsFromPage,
    initialDevice,
    options,
  );
}

/** Validates inputs and updates an existing vendor record matched by `ID`. */
export async function updateVendor(
  session: DoorKingSession,
  entrySystemId: string,
  vendorId: string,
  patch: VendorInput,
  options?: DirectoryMutatorOptions<VendorFormSnapshot>,
): Promise<void> {
  await updateOwner(
    session,
    'vendor',
    entrySystemId,
    vendorId,
    patch,
    (page, deadlineAt) => readVendorSnapshotFromPage(page, session.timeoutMs, deadlineAt),
    options,
  );
}

/** Deletes a vendor record matched by `ID` after checking the contract confirmation prompt. */
export async function deleteVendor(
  session: DoorKingSession,
  entrySystemId: string,
  vendorId: string,
  options?: DirectoryMutatorOptions<VendorFormSnapshot>,
): Promise<void> {
  await deleteDirectoryOwner(
    session,
    'vendor',
    entrySystemId,
    vendorId,
    (page, deadlineAt) => readVendorSnapshotFromPage(page, session.timeoutMs, deadlineAt),
    options,
  );
}

/**
 * Exports residents CSV for one or more entry systems via `ExportResidentsCSV.aspx`,
 * enforcing origin, redirect, and `Content-Type` verification.
 */
export async function exportResidentsCsv(
  session: DoorKingSession,
  entrySystemIds: string | string[],
): Promise<Buffer> {
  const ids = Array.isArray(entrySystemIds) ? entrySystemIds.map(String) : [String(entrySystemIds)];
  const meta = await session.getSessionContext();
  const url = await session.buildPopupUrl('ExportResidentsCSV.aspx', { tz: meta.timezone });

  return withPopupPage(
    session.getContext(),
    url,
    '#grdExportResidents',
    async (popup, remainingMs, popupDeadlineAt) => {
      const clearBtn = popup.locator('#btnClearAll');
      const exportBudget: PageBudget = {
        deadlineAt: popupDeadlineAt,
        action: 'clearing ExportResidentsCSV.aspx selection',
      };
      if ((await locatorCount(clearBtn, exportBudget)) === 0) {
        throw new DkCloudIncompleteReadError(
          'Missing required control "#btnClearAll" on ExportResidentsCSV.aspx.',
          { missingIds: ['btnClearAll'], screen: 'ExportResidentsCSV.aspx' },
        );
      }
      await waitForAsyncPostBack(popup, () => locatorClick(clearBtn, exportBudget), {
        timeoutMs: remainingMs(),
        deadlineAt: popupDeadlineAt,
      });

      for (const id of ids) {
        await setGridCheckboxCell(
          popup,
          'grdExportResidents',
          EXPORT_SYSTEM_KEY,
          id,
          'Export',
          true,
          {
            commit: true,
            timeoutMs: session.timeoutMs,
            answerTimeoutMs: session.timeoutMs,
            deadlineAt: popupDeadlineAt,
          },
        );
      }

      const downloadBudget: PageBudget = {
        deadlineAt: popupDeadlineAt,
        action: 'exporting residents CSV',
      };
      const downloadPromise = pageWaitForDownload(popup, downloadBudget);
      // Attach rejection sink immediately so fast-failing on bad HTTP status never leaks unhandled rejection.
      let downloadFailed = false;
      const safeDownload = downloadPromise.catch((err: unknown) => {
        downloadFailed = true;
        return err instanceof Error ? err : new Error(cellString(err) || 'CSV download failed.');
      });

      const [response] = await Promise.all([
        pageWaitForResponse(
          popup,
          (res) =>
            res.url().toLowerCase().includes('exportresidentscsvdownload') ||
            res.url().toLowerCase().includes('exportresidentscsv') ||
            (res.headers()['content-disposition'] ?? '').toLowerCase().includes('attachment'),
          downloadBudget,
        ),
        pageClick(popup, '#btnOK', downloadBudget),
      ]);

      assertSafeExportResponse(response, session.baseUrl, CSV_CONTENT_TYPES);

      const download = await safeDownload;
      if (downloadFailed || download instanceof Error) {
        throw download instanceof Error ? download : new Error('CSV download did not complete.');
      }

      const stream = await download.createReadStream();
      if (!stream) {
        throw new DkCloudIncompleteReadError('Failed to read exported residents CSV stream.');
      }
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        if (chunk instanceof Uint8Array) {
          chunks.push(Buffer.from(chunk));
        } else {
          chunks.push(Buffer.from(String(chunk)));
        }
      }
      return Buffer.concat(chunks);
    },
    { timeoutMs: session.timeoutMs },
  );
}
