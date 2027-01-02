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
import {
  DkCloudConflictError,
  DkCloudIncompleteReadError,
  DkCloudValidationError,
} from './errors.ts';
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
import { getStatistics } from './entry-systems.ts';
import { assertElevatorRef, assertMaxLength, assertStagedFloor, FIELD_LIMITS } from './limits.ts';
import {
  assertDeleteConfirmContract,
  assertDeviceDeleteContract,
  assertSuccessMessageContract,
  type ConfirmDialogContract,
  type PostWriteMessageContract,
} from './portal-contract.ts';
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

/** Options extending {@link MutatorOptions} for owner add mutations. */
export interface AddOwnerOptions<TBefore> extends MutatorOptions<TBefore> {
  /**
   * When `false`, skips the immediate post-Save owner-list read-back because the caller
   * batches a full-tab reload right after the final add on this tab.
   */
  verifyAfter?: boolean;
}

/** Options extending {@link MutatorOptions} with a cached grid page hint for direct lookup. */
export interface DirectoryMutatorOptions<TBefore> extends MutatorOptions<TBefore> {
  hintPageIndex?: number;
  /** When `true`, search only the hinted page and its two immediate neighbors (`±1`). */
  hintOnly?: boolean;
  onRowPageResolved?: (pageIndex: number) => void;
  /**
   * When `false`, skips the immediate full owner-list read-back after the write (used by
   * batched multi-page plans that verify state once via `reloadTabIndex` / post-apply read-back).
   */
  verifyAfter?: boolean;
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
  ownerIdHiddenId: string;
  deviceIdHiddenId: string;
  deviceNoHiddenId: string;
  saveBtnId: string;
  deleteBtnId: string;
  cancelBtnId: string;
  fields: readonly OwnerFieldDef[];
}

type AddOwnerDefault = '' | false | 'required';

/**
 * Expected initial state of each owner field after clicking Add.
 * Fields the live portal prefills (`directoryCode`, `securityLevel: '01'`, `elevatorRefno: '1'`)
 * are marked `'required'` so they are never saved silently.
 */
const ADD_OWNER_DEFAULTS: Record<DirectoryTab, Readonly<Record<string, AddOwnerDefault>>> = {
  resident: {
    name: '',
    hide: false,
    areaCode: '',
    phone: '',
    directoryCode: 'required',
    entryCode: '',
    securityLevel: 'required',
    floor: '',
    elevatorRefno: 'required',
    notes: '',
  },
  vendor: {
    name: '',
    directoryCode: 'required',
    entryCode: '',
    securityLevel: 'required',
    floor: '',
    elevatorRefno: 'required',
    notes: '',
  },
};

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
    ownerIdHiddenId: 'tc_tpResidents_hdnResidentID',
    deviceIdHiddenId: 'tc_tpResidents_hdnResidentDeviceID',
    deviceNoHiddenId: 'tc_tpResidents_hdnResidentDeviceNo',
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
    ownerIdHiddenId: 'tc_tpVendors_hdnVendorID',
    deviceIdHiddenId: 'tc_tpVendors_hdnVendorDeviceID',
    deviceNoHiddenId: 'tc_tpVendors_hdnVendorDeviceNo',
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

const EXTRA_DEVICE_TYPE_PATTERN = /^[A-Za-z]?$/;
const EXTRA_DEVICE_CODE_PATTERN = /^[A-Za-z0-9]+$/;

/**
 * Parses a directory grid row's primary device and `extraDevices` string.
 * Each extra card occupies one CRLF-terminated line: `<type>\t\t<device>\t\t<note>\r\n`,
 * where `<type>` is empty or one ASCII letter, `<device>` is non-empty alphanumeric,
 * and `<note>` is free text containing no tabs or line breaks. Duplicate cards are
 * preserved as a multiset.
 *
 * Throws {@link DkCloudIncompleteReadError} on any structural mismatch, including
 * `multiDevice === '+'` with no extra lines or extra lines without `multiDevice === '+'`.
 */
export function parseGridExtraDevices(
  primaryDevice: string,
  extraDevices: string,
  multiDevice?: string,
): ParsedGridCards {
  const primary = primaryDevice.trim();
  const extra: string[] = [];

  if (extraDevices.length > 0) {
    if (!extraDevices.endsWith('\r\n')) {
      throw new DkCloudIncompleteReadError('extraDevices must end with CRLF ("\\r\\n").', {
        reason: 'missing_line_end',
        length: extraDevices.length,
      });
    }
    const lines = extraDevices.slice(0, -2).split('\r\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      if (line.includes('\r') || line.includes('\n')) {
        throw new DkCloudIncompleteReadError(
          `extraDevices line ${i} contains a stray CR or LF character.`,
          { reason: 'stray_line_break', lineIndex: i },
        );
      }
      const fields = line.split('\t\t');
      if (fields.length !== 3) {
        throw new DkCloudIncompleteReadError(
          `extraDevices line ${i} must have exactly 3 double-tab-separated fields.`,
          { reason: 'invalid_field_count', lineIndex: i, fieldCount: fields.length },
        );
      }
      const deviceType = fields[0] ?? '';
      const code = fields[1] ?? '';
      const note = fields[2] ?? '';
      if (deviceType.includes('\t') || code.includes('\t') || note.includes('\t')) {
        throw new DkCloudIncompleteReadError(
          `extraDevices line ${i} contains an unexpected tab character.`,
          { reason: 'unexpected_tab', lineIndex: i },
        );
      }
      if (!EXTRA_DEVICE_TYPE_PATTERN.test(deviceType)) {
        throw new DkCloudIncompleteReadError(`extraDevices line ${i} has invalid device type.`, {
          reason: 'invalid_device_type',
          lineIndex: i,
        });
      }
      if (!EXTRA_DEVICE_CODE_PATTERN.test(code)) {
        throw new DkCloudIncompleteReadError(`extraDevices line ${i} has invalid device code.`, {
          reason: 'invalid_device_code',
          lineIndex: i,
        });
      }
      extra.push(code);
    }
  }

  const isMulti = multiDevice === '+';
  if (isMulti && extra.length === 0) {
    throw new DkCloudIncompleteReadError(
      'Directory row indicates multiple devices ("+") but extraDevices contained no cards.',
      { reason: 'missing_extra_devices' },
    );
  }
  if (extra.length > 0 && multiDevice !== undefined && !isMulti) {
    throw new DkCloudIncompleteReadError(
      'Directory row contains extraDevices lines but multiDevice is not "+".',
      { reason: 'unexpected_extra_devices' },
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

function isMultisetAfterAdd(
  before: readonly DirectoryDevice[],
  after: readonly DirectoryDevice[],
  addedDevice: string,
  addedNotes: string,
): boolean {
  if (after.length !== before.length + 1) {
    return false;
  }
  const addIdx = after.findIndex((d) => d.device === addedDevice && (d.notes ?? '') === addedNotes);
  if (addIdx < 0) {
    return false;
  }
  const remaining = after
    .filter((_d, i) => i !== addIdx)
    .map((d) => d.device)
    .sort();
  const expected = before.map((d) => d.device).sort();
  return expected.every((card, i) => card === remaining[i]);
}

function normalizeOwnerCode(code: string): string {
  const trimmed = code.trim();
  if (/^\d+$/.test(trimmed)) {
    return trimmed.replace(/^0+(?=\d)/, '');
  }
  return trimmed;
}

function ownerFieldMismatches(
  tab: DirectoryTab,
  row: Resident | Vendor,
  input: ResidentInput,
): string[] {
  const mismatches: string[] = [];
  const checkStr = (key: keyof ResidentInput, actual: string): void => {
    const expected = input[key];
    if (typeof expected === 'string' && actual.trim() !== expected.trim()) {
      mismatches.push(key);
    }
  };
  checkStr('name', row.name);
  if (
    typeof input.directoryCode === 'string' &&
    normalizeOwnerCode(row.directoryCode) !== normalizeOwnerCode(input.directoryCode)
  ) {
    mismatches.push('directoryCode');
  }
  checkStr('entryCode', row.entryCode);
  checkStr('securityLevel', row.securityLevel);
  checkStr('floor', row.floor);
  if (input.elevatorRefno !== undefined) {
    const actualElev = String(row.elevatorRefno ?? '').trim();
    const expectedElev = String(input.elevatorRefno).trim();
    if (actualElev !== expectedElev) {
      mismatches.push('elevatorRefno');
    }
  }
  checkStr('notes', row.notes);
  if (tab === 'resident') {
    const res = row as Resident;
    if (input.hide !== undefined && res.hide !== input.hide) {
      mismatches.push('hide');
    }
    checkStr('areaCode', res.areaCode);
    checkStr('phone', res.phone);
  }
  return mismatches;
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
  requireDefaults = false,
): void {
  const defaults = ADD_OWNER_DEFAULTS[tab];
  for (const [key, , , maxLength, flag] of TAB_SELECTORS[tab].fields) {
    const value = input[key];
    if (
      requireDefaults &&
      defaults[key] === 'required' &&
      (value === undefined || String(value) === '')
    ) {
      throw new DkCloudValidationError(
        `${tab}.${key} must be explicitly supplied when adding a ${tab}.`,
        { fieldName: `${tab}.${key}`, reason: 'required_on_add' },
      );
    }
    if (key === 'floor' && typeof value === 'string') {
      assertStagedFloor(value);
    } else if (flag === 'elevatorRef' && (typeof value === 'string' || typeof value === 'number')) {
      assertElevatorRef(value);
    } else if (maxLength !== undefined && typeof value === 'string') {
      assertMaxLength(`${tab}.${key}`, value, maxLength);
    }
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

async function ensureFreshDirectoryTree(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { refresh?: boolean; deadlineAt?: number },
): Promise<void> {
  const shouldRefresh = options?.refresh === true || session.isDirectoryStale();
  await navigateTree(session.getPage(), 'Resident', entrySystemId, {
    timeoutMs: session.timeoutMs,
    ...(shouldRefresh ? { refresh: true } : {}),
    deadlineAt: options?.deadlineAt,
  });
  if (shouldRefresh) {
    session.clearDirectoryStale();
  }
}

async function ensureFreshOwnerPanel(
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
): Promise<number> {
  const page = session.getPage();
  const sel = TAB_SELECTORS[tab];
  // Clicking an already-selected owner row emits no postback on the live portal, and skipping
  // the click would read stale DOM state. Force a tree refresh so the selection is cleared and
  // the subsequent row click performs a fresh server round-trip.
  let forceRefresh = session.isDirectoryStale();
  if (!forceRefresh) {
    const selectedId = await pageEvaluate(
      page,
      (hiddenId: string) => {
        const el = document.getElementById(hiddenId) as HTMLInputElement | null;
        return el?.value.trim() ?? '';
      },
      sel.ownerIdHiddenId,
      {
        deadlineAt: options?.deadlineAt,
        timeoutMs: session.timeoutMs,
        action: `checking selected ${tab} owner`,
      },
    );
    forceRefresh = selectedId === ownerId;
  }
  await ensureFreshDirectoryTree(session, entrySystemId, {
    refresh: forceRefresh,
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
    { hiddenId: sel.ownerIdHiddenId, expectedValue: ownerId },
  );
  options?.onRowPageResolved?.(resolvedPage);
  return resolvedPage;
}

function withStaleOnDispatch(
  session: DoorKingSession,
  tab: DirectoryTab,
  options?: WriteDispatchOptions,
): WriteDispatchOptions {
  const prevOnDispatch = options?.onDispatch;
  return {
    ...(options ?? {}),
    onDispatch: () => {
      session.markDirectoryStale(tab);
      prevOnDispatch?.();
    },
  };
}

async function readDirectoryTabWithPages<TRow extends Resident | Vendor>(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  options?: DirectoryReadOptions,
): Promise<DirectoryRowsWithPages<TRow>> {
  const page = session.getPage();
  const sel = TAB_SELECTORS[tab];
  await ensureFreshDirectoryTree(session, entrySystemId, {
    refresh: true,
    deadlineAt: options?.deadlineAt,
  });
  await ensureDirectoryTab(session, tab, options?.deadlineAt);
  const result = await readWebDataGridWithPages(page, sel.gridId, {
    columns: sel.gridColumns,
    nonNullColumns: sel.gridNonNullColumns,
    allPages: true,
    allowUnboundEmpty: true,
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  if (result.rows.length === 0) {
    const stats = await getStatistics(session, entrySystemId, {
      deadlineAt: options?.deadlineAt,
    });
    const expectedCount = tab === 'resident' ? stats.residents : stats.vendors;
    if (expectedCount !== 0) {
      throw new DkCloudIncompleteReadError(
        `Directory ${tab} list appeared empty, but EntrySystemStatistics reported ${expectedCount}.`,
        {
          reason: 'statistics_count_mismatch',
          tab,
          ...(tab === 'resident'
            ? { actualResidents: 0, expectedResidents: stats.residents }
            : { actualVendors: 0, expectedVendors: stats.vendors }),
        },
      );
    }
  }
  const mapper = tab === 'resident' ? mapResidentRow : mapVendorRow;
  return {
    rows: result.rows.map((entry) => ({
      row: mapper(entry.row) as TRow,
      pageIndex: entry.pageIndex,
      rowIndex: entry.rowIndex,
    })),
    pageSize: result.pageSize,
  };
}

async function readDirectoryDevicesFromPage(
  page: Page,
  tab: DirectoryTab,
  timeoutMs?: number,
  deadlineAt?: number,
  expectedOwnerId?: string,
): Promise<DirectoryDevice[]> {
  const sel = TAB_SELECTORS[tab];
  const rows = await readWebDataGrid(page, sel.deviceGridId, {
    columns: sel.deviceGridColumns,
    nonNullColumns: sel.deviceGridNonNullColumns,
    allPages: true,
    allowUnboundEmpty: true,
    timeoutMs,
    deadlineAt,
  });
  if (rows.length === 0) {
    const ownerCheck = await pageEvaluate(
      page,
      ({
        gridId,
        hiddenId,
        expectedId,
      }: {
        gridId: string;
        hiddenId: string;
        expectedId: string | null;
      }) => {
        const hiddenEl = document.getElementById(hiddenId) as HTMLInputElement | null;
        const ownerId = hiddenEl?.value.trim() ?? '';
        if (ownerId === '' || ownerId === '0') {
          return 'missing_owner_id';
        }
        if (expectedId !== null && ownerId !== expectedId) {
          return 'owner_id_mismatch';
        }
        const grid = window.$find?.(gridId);
        if (!grid) {
          return 'missing_owner_grid';
        }
        const toText = (value: unknown): string =>
          typeof value === 'string' || typeof value === 'number' ? String(value) : '';
        const ownerRows = grid.get_rows();
        for (let i = 0; i < ownerRows.get_length(); i++) {
          const row = ownerRows.get_row(i);
          const idCell = row.get_cellByColumnKey('ID');
          if (!idCell) {
            return 'missing_id_column';
          }
          const idVal = idCell.get_value();
          if (typeof idVal !== 'string' && typeof idVal !== 'number') {
            return 'unreadable_id_cell';
          }
          if (String(idVal) !== ownerId) {
            continue;
          }
          const devCell = row.get_cellByColumnKey('Device');
          const extraCell = row.get_cellByColumnKey('ExtraDevices');
          if (!devCell || !extraCell) {
            return 'missing_card_columns';
          }
          const devVal = devCell.get_value();
          const extraVal = extraCell.get_value();
          if (
            (typeof devVal !== 'string' && typeof devVal !== 'number') ||
            (typeof extraVal !== 'string' && typeof extraVal !== 'number')
          ) {
            return 'unreadable_card_cells';
          }
          const dev = toText(devVal).trim();
          const extra = toText(extraVal).trim();
          return dev !== '' || extra !== '' ? 'owner_lists_cards' : 'confirmed_empty';
        }
        return 'owner_row_not_found';
      },
      {
        gridId: sel.gridId,
        hiddenId: sel.ownerIdHiddenId,
        expectedId: expectedOwnerId ?? null,
      },
      deadlineAt !== undefined
        ? { deadlineAt, timeoutMs, action: `cross-checking empty ${sel.deviceGridId}` }
        : { timeoutMs: timeoutMs ?? 30_000, action: `cross-checking empty ${sel.deviceGridId}` },
    );
    if (ownerCheck !== 'confirmed_empty') {
      throw new DkCloudIncompleteReadError(
        ownerCheck === 'owner_lists_cards'
          ? `Device grid "${sel.deviceGridId}" was empty although the selected ${tab} row lists cards.`
          : `Device grid "${sel.deviceGridId}" was empty and could not be confirmed against the selected ${tab} row (${ownerCheck}).`,
        {
          gridId: sel.deviceGridId,
          reason:
            ownerCheck === 'owner_lists_cards'
              ? 'device_grid_empty_mismatch'
              : 'device_grid_empty_unconfirmed',
        },
      );
    }
  }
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
  expectedOwnerId?: string,
): Promise<OwnerDevicesSnapshot> {
  const sel = TAB_SELECTORS[tab];
  const { directoryCode } = await readControls(
    page,
    { directoryCode: { id: sel.directoryCodeId, kind: 'value' } },
    { screen: sel.screen, deadlineAt, timeoutMs },
  );
  const devices = await readDirectoryDevicesFromPage(
    page,
    tab,
    timeoutMs,
    deadlineAt,
    expectedOwnerId,
  );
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
  tab: DirectoryTab,
  sel: TabSelectors,
  expectedSuccessMessage: PostWriteMessageContract,
  timeoutMs: number,
  options?: WriteDispatchOptions,
  expectedFields: readonly FormFieldExpectation[] = [],
): Promise<void> {
  const budgets = { startTimeoutMs: timeoutMs, answerTimeoutMs: timeoutMs };
  await dispatchWrite(
    page,
    { kind: 'click', locator: page.locator(`#${sel.deviceAddBtnId}`) },
    toDispatchOptions(`clicking #${sel.deviceAddBtnId} (${tab})`, budgets, options, {
      expectedSuccessMessage,
      finalCheck:
        expectedFields.length > 0
          ? { kind: 'form' as const, screen: sel.screen, fields: expectedFields }
          : NO_FIELD_FINAL_CHECK,
    }),
  );
}

async function addOwner<TRow extends Resident | Vendor>(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  input: ResidentInput,
  options?: AddOwnerOptions<TRow[]>,
): Promise<void> {
  const sel = TAB_SELECTORS[tab];
  const defaults = ADD_OWNER_DEFAULTS[tab];
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    tab === 'resident' ? 'residentSaved' : 'vendorSaved',
  );
  validateOwnerInput(tab, input, true);

  const page = session.getPage();
  if (options?.verifyBefore !== undefined) {
    const before = await readDirectoryTabWithPages<TRow>(session, tab, entrySystemId, {
      deadlineAt: options.deadlineAt,
    });
    await options.verifyBefore(before.rows.map((entry) => entry.row));
  } else {
    await ensureFreshDirectoryTree(session, entrySystemId, {
      deadlineAt: options?.deadlineAt,
    });
    await ensureDirectoryTab(session, tab, options?.deadlineAt);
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

  // Verify the Add form opened on a new, unselected record with unsupplied fields at their defaults.
  const addStartState = await readControls(
    page,
    {
      ownerId: { id: sel.ownerIdHiddenId, kind: 'value' },
      deviceId: { id: sel.deviceIdHiddenId, kind: 'value' },
      deviceAdd: { id: sel.deviceInputId, kind: 'value' },
      deviceNote: { id: sel.deviceNoteId, kind: 'value' },
    },
    { screen: sel.screen, deadlineAt: options?.deadlineAt, timeoutMs: session.timeoutMs },
  );
  if (addStartState.ownerId !== '0') {
    throw new DkCloudConflictError(
      `Add ${tab} form did not open as a new record (${sel.ownerIdHiddenId} was not "0").`,
      { details: { reason: 'owner_selected' } },
    );
  }
  if (
    addStartState.deviceId !== '0' ||
    addStartState.deviceAdd !== '' ||
    addStartState.deviceNote !== ''
  ) {
    throw new DkCloudConflictError(`Add ${tab} form left stale card fields before Save.`, {
      details: { reason: 'unexpected_form_default' },
    });
  }
  const delBtn = page.locator(`#${sel.deleteBtnId}`);
  const delCheckBudget: PageBudget = {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
    action: `checking #${sel.deleteBtnId} is hidden`,
  };
  if (
    (await locatorCount(delBtn, delCheckBudget)) > 0 &&
    (await locatorIsVisible(delBtn, delCheckBudget))
  ) {
    throw new DkCloudConflictError(`Add ${tab} form left the delete button visible before Save.`, {
      details: { reason: 'owner_selected' },
    });
  }

  const unsuppliedFields = sel.fields.filter(([key]) => input[key] === undefined);
  const unsuppliedValues =
    unsuppliedFields.length > 0
      ? await readFormFields(
          page,
          unsuppliedFields,
          sel.screen,
          options?.deadlineAt,
          session.timeoutMs,
        )
      : {};
  for (const [key] of unsuppliedFields) {
    const expectedDefault = defaults[key];
    if (expectedDefault === 'required') {
      throw new DkCloudValidationError(
        `${tab}.${key} must be explicitly supplied when adding a ${tab}.`,
        { fieldName: `${tab}.${key}`, reason: 'required_on_add' },
      );
    }
    const actual = unsuppliedValues[key];
    if (actual !== expectedDefault) {
      throw new DkCloudConflictError(
        `Add ${tab} form field "${key}" was not at its expected default before Save.`,
        { details: { fieldName: `${tab}.${key}`, reason: 'unexpected_form_default' } },
      );
    }
  }

  const expectedFields = await fillOwnerForm(tab, page, input, formBudget);
  await dispatchWrite(
    page,
    { kind: 'click', locator: page.locator(`#${sel.saveBtnId}`) },
    toDispatchOptions(
      `clicking #${sel.saveBtnId}`,
      { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
      withStaleOnDispatch(session, tab, options),
      {
        expectedSuccessMessage,
        finalCheck: {
          kind: 'form',
          screen: sel.screen,
          fields: expectedFields,
          newOwner: { hiddenOwnerId: sel.ownerIdHiddenId, deleteBtnId: sel.deleteBtnId },
        },
      },
    ),
  );

  if (options?.verifyAfter !== false) {
    const afterRows = (
      await readDirectoryTabWithPages<TRow>(session, tab, entrySystemId, {
        deadlineAt: options?.deadlineAt,
      })
    ).rows.map((entry) => entry.row);
    const targetCode = normalizeOwnerCode(input.directoryCode ?? '');
    const matches = afterRows.filter((row) => normalizeOwnerCode(row.directoryCode) === targetCode);
    if (matches.length !== 1 || matches[0] === undefined) {
      throw new DkCloudIncompleteReadError(
        `Added ${tab} with directoryCode "${input.directoryCode ?? ''}" was not confirmed in the owner list (matches: ${matches.length}).`,
        { reason: 'owner_add_not_confirmed' },
      );
    }
    const mismatches = ownerFieldMismatches(tab, matches[0], input);
    if (mismatches.length > 0) {
      throw new DkCloudIncompleteReadError(
        `Added ${tab} read-back did not match supplied field(s): ${mismatches.join(', ')}.`,
        { reason: 'owner_add_not_confirmed' },
      );
    }
  }
}

async function updateOwner<TSnapshot, TRow extends Resident | Vendor>(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  ownerId: string,
  patch: ResidentInput,
  readSnapshot: (page: Page, deadlineAt?: number) => Promise<TSnapshot>,
  options?: DirectoryMutatorOptions<TSnapshot>,
): Promise<void> {
  const sel = TAB_SELECTORS[tab];
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    tab === 'resident' ? 'residentSaved' : 'vendorSaved',
  );
  validateOwnerInput(tab, patch);

  const page = session.getPage();
  await ensureFreshOwnerPanel(session, tab, entrySystemId, ownerId, options);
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
      withStaleOnDispatch(session, tab, options),
      {
        expectedSuccessMessage,
        finalCheck:
          expectedFields.length > 0
            ? { kind: 'form', screen: sel.screen, fields: expectedFields }
            : NO_FIELD_FINAL_CHECK,
      },
    ),
  );

  if (options?.verifyAfter !== false) {
    const afterRows = (
      await readDirectoryTabWithPages<TRow>(session, tab, entrySystemId, {
        deadlineAt: options?.deadlineAt,
      })
    ).rows.map((entry) => entry.row);
    const updated = afterRows.find((row) => row.id === ownerId);
    if (updated === undefined) {
      throw new DkCloudIncompleteReadError(
        `Updated ${tab} "${ownerId}" was not found in the owner list read-back.`,
        { reason: 'owner_update_not_confirmed' },
      );
    }
    const mismatches = ownerFieldMismatches(tab, updated, patch);
    if (mismatches.length > 0) {
      throw new DkCloudIncompleteReadError(
        `Updated ${tab} read-back did not match supplied field(s): ${mismatches.join(', ')}.`,
        { reason: 'owner_update_not_confirmed' },
      );
    }
  }
}

async function deleteDirectoryOwner<TSnapshot, TRow extends Resident | Vendor>(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  ownerId: string,
  readSnapshot: (page: Page, deadlineAt?: number) => Promise<TSnapshot>,
  options?: DirectoryMutatorOptions<TSnapshot>,
): Promise<void> {
  const sel = TAB_SELECTORS[tab];
  const expectedConfirm = assertDeleteConfirmContract(session.contract, tab);
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    tab === 'resident' ? 'residentDeleted' : 'vendorDeleted',
  );
  const page = session.getPage();
  await ensureFreshOwnerPanel(session, tab, entrySystemId, ownerId, options);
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
      withStaleOnDispatch(session, tab, options),
      { confirmText, expectedSuccessMessage, finalCheck: NO_FIELD_FINAL_CHECK },
    ),
  );

  if (options?.verifyAfter !== false) {
    const afterRows = (
      await readDirectoryTabWithPages<TRow>(session, tab, entrySystemId, {
        deadlineAt: options?.deadlineAt,
      })
    ).rows.map((entry) => entry.row);
    if (afterRows.some((row) => row.id === ownerId)) {
      throw new DkCloudIncompleteReadError(
        `Deleted ${tab} "${ownerId}" is still present in the owner list read-back.`,
        { reason: 'owner_delete_not_confirmed' },
      );
    }
  }
}

/** Reads all residents along with each row's observed grid page and slot index. */
export async function getResidentsWithPages(
  session: DoorKingSession,
  entrySystemId: string,
  options?: DirectoryReadOptions,
): Promise<DirectoryRowsWithPages<Resident>> {
  return readDirectoryTabWithPages<Resident>(session, 'resident', entrySystemId, options);
}

/** Reads all residents for an entry system including parsed card multisets from `extraDevices`. */
export async function getResidents(
  session: DoorKingSession,
  entrySystemId: string,
  options?: DirectoryReadOptions,
): Promise<Resident[]> {
  return (
    await readDirectoryTabWithPages<Resident>(session, 'resident', entrySystemId, options)
  ).rows.map((entry) => entry.row);
}

/** Reads all vendors along with each row's observed grid page and slot index. */
export async function getVendorsWithPages(
  session: DoorKingSession,
  entrySystemId: string,
  options?: DirectoryReadOptions,
): Promise<DirectoryRowsWithPages<Vendor>> {
  return readDirectoryTabWithPages<Vendor>(session, 'vendor', entrySystemId, options);
}

/** Reads all vendors for an entry system including parsed card multisets from `extraDevices`. */
export async function getVendors(
  session: DoorKingSession,
  entrySystemId: string,
  options?: DirectoryReadOptions,
): Promise<Vendor[]> {
  return (
    await readDirectoryTabWithPages<Vendor>(session, 'vendor', entrySystemId, options)
  ).rows.map((entry) => entry.row);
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
  await ensureFreshOwnerPanel(session, tab, entrySystemId, ownerId, options);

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
    readOwnerDevicesSnapshotFromPage(page, tab, session.timeoutMs, options?.deadlineAt, ownerId),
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
        ownerId,
      );
    } catch (err) {
      if (
        !(err instanceof DkCloudIncompleteReadError) ||
        err.details?.reason === 'device_grid_empty_mismatch'
      ) {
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
    readDirectoryDevicesFromPage(page, tab, session.timeoutMs, options?.deadlineAt, ownerId),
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
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    tab === 'resident' ? 'residentDeviceSaved' : 'vendorDeviceSaved',
  );

  const page = session.getPage();
  const sel = TAB_SELECTORS[tab];
  await ensureFreshOwnerPanel(session, tab, entrySystemId, ownerId, options);
  const beforeSnapshot = await readOwnerDevicesSnapshotFromPage(
    page,
    tab,
    session.timeoutMs,
    options?.deadlineAt,
    ownerId,
  );
  if (options?.verifyBefore !== undefined) {
    await options.verifyBefore(beforeSnapshot);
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
  const devStart = await readControls(
    page,
    {
      deviceId: { id: sel.deviceIdHiddenId, kind: 'value' },
      deviceAdd: { id: sel.deviceInputId, kind: 'value' },
      deviceNote: { id: sel.deviceNoteId, kind: 'value' },
    },
    { screen: sel.screen, deadlineAt: options?.deadlineAt, timeoutMs: session.timeoutMs },
  );
  if (devStart.deviceId !== '0' || devStart.deviceAdd !== '' || devStart.deviceNote !== '') {
    throw new DkCloudConflictError(
      `Add ${tab} device form did not start empty and unselected before Save.`,
      { details: { reason: 'unexpected_form_default' } },
    );
  }
  const expectedFields: FormFieldExpectation[] = [
    { kind: 'value', id: sel.deviceInputId, value: device.device },
  ];
  await setInputValue(page, sel.deviceInputId, device.device, devBudget);
  if (device.notes !== undefined) {
    await setInputValue(page, sel.deviceNoteId, device.notes, devBudget);
    expectedFields.push({ kind: 'value', id: sel.deviceNoteId, value: device.notes });
  }
  await commitDirectoryDeviceModal(
    page,
    tab,
    sel,
    expectedSuccessMessage,
    session.timeoutMs,
    withStaleOnDispatch(session, tab, options),
    expectedFields,
  );

  // Confirm from a freshly loaded owner list so stale rows on the page cannot mask a failed write.
  await ensureFreshDirectoryTree(session, entrySystemId, {
    refresh: true,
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
    options?.hintPageIndex,
    options?.hintOnly,
  );
  const afterDevices = await readDirectoryDevicesFromPage(
    page,
    tab,
    session.timeoutMs,
    options?.deadlineAt,
    ownerId,
  );
  if (
    !isMultisetAfterAdd(beforeSnapshot.devices, afterDevices, device.device, device.notes ?? '')
  ) {
    throw new DkCloudIncompleteReadError(
      `Device add on ${tab} tab did not confirm exactly one added card "${device.device}" with matching notes.`,
      {
        reason: 'device_add_not_confirmed',
        tab,
        expectedCount: beforeSnapshot.devices.length + 1,
        actualCount: afterDevices.length,
      },
    );
  }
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
  const { confirm, panel } = assertDeviceDeleteContract(session.contract, tab);
  const deleteSuccessMessage = assertSuccessMessageContract(
    session.contract,
    tab === 'resident' ? 'residentDeviceDeleted' : 'vendorDeviceDeleted',
  );
  const page = session.getPage();
  await ensureFreshOwnerPanel(session, tab, entrySystemId, ownerId, options);
  const beforeSnapshot = await readOwnerDevicesSnapshotFromPage(
    page,
    tab,
    session.timeoutMs,
    options?.deadlineAt,
    ownerId,
  );
  if (options?.verifyBefore !== undefined) {
    await options.verifyBefore(beforeSnapshot);
  }
  const matchingDeviceIds = beforeSnapshot.devices
    .filter((d) => d.device === deviceNumber)
    .map((d) => d.deviceId)
    .filter((id) => id !== '');
  await selectGridRowByKey(
    page,
    sel.deviceGridId,
    DEVICE_KEY,
    deviceNumber,
    session.timeoutMs,
    options?.deadlineAt,
    undefined,
    undefined,
    {
      hiddenId: sel.deviceNoHiddenId,
      expectedValue: deviceNumber,
      nonZeroHiddenId: sel.deviceIdHiddenId,
      ownerHiddenId: sel.ownerIdHiddenId,
      expectedOwnerValue: ownerId,
      ...(matchingDeviceIds.length > 0 ? { allowedSecondaryValues: matchingDeviceIds } : {}),
    },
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
      withStaleOnDispatch(session, tab, options),
      {
        expectedSuccessMessage:
          panel.kind === 'panel'
            ? { selector: deleteSuccessMessage.selector, text: '' }
            : deleteSuccessMessage,
        finalCheck: NO_FIELD_FINAL_CHECK,
        ...(confirmText !== undefined ? { confirmText } : {}),
      },
    ),
  );

  if (panel.kind === 'panel') {
    const confirmBudget: PageBudget = {
      deadlineAt: options?.deadlineAt,
      timeoutMs: session.timeoutMs,
      action: `checking #${panel.panelId}`,
    };
    const panelCheck = await pageEvaluate(
      page,
      ({
        panelId,
        expectedText,
        confirmButtonId,
        confirmButtonLabel,
        cancelButtonId,
        cancelButtonLabel,
      }: {
        panelId: string;
        expectedText: string;
        confirmButtonId: string;
        confirmButtonLabel: string;
        cancelButtonId: string;
        cancelButtonLabel: string;
      }) => {
        const isVisible = (el: Element | null): boolean => {
          if (!el || !(el instanceof HTMLElement)) {
            return false;
          }
          if (typeof el.checkVisibility === 'function') {
            return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
          }
          let cur: HTMLElement | null = el;
          while (cur !== null) {
            const style =
              typeof window.getComputedStyle === 'function'
                ? window.getComputedStyle(cur)
                : cur.style;
            if (style.display === 'none' || style.visibility === 'hidden') {
              return false;
            }
            cur = cur.parentElement;
          }
          return true;
        };
        const normalizePanelText = (el: Element | null): string => {
          if (!el) {
            return '';
          }
          const clone = el.cloneNode(true) as Element;
          for (const br of clone.querySelectorAll('br')) {
            br.replaceWith(' ');
          }
          return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
        };
        const isSubmitWithLabel = (el: Element | null, expectedLabel: string): boolean =>
          el instanceof HTMLInputElement &&
          el.type === 'submit' &&
          el.value.trim().toLowerCase() === expectedLabel.trim().toLowerCase();
        const panelEl = document.getElementById(panelId);
        const confirmEl = document.getElementById(confirmButtonId);
        const cancelEl = document.getElementById(cancelButtonId);
        const rawText = normalizePanelText(panelEl);
        const panelVisible = isVisible(panelEl);
        const confirmVisible = Boolean(
          panelEl && confirmEl && panelEl.contains(confirmEl) && isVisible(confirmEl),
        );
        const cancelVisible = Boolean(
          panelEl && cancelEl && panelEl.contains(cancelEl) && isVisible(cancelEl),
        );
        const confirmMatches = isSubmitWithLabel(confirmEl, confirmButtonLabel);
        const cancelMatches = isSubmitWithLabel(cancelEl, cancelButtonLabel);
        if (
          panelVisible &&
          rawText === expectedText &&
          confirmVisible &&
          cancelVisible &&
          confirmMatches &&
          cancelMatches
        ) {
          return {
            matched: true as const,
            cancelSelector: null as string | null,
            cancelIsSubmit: false,
          };
        }
        if (cancelVisible && cancelMatches) {
          return {
            matched: false as const,
            cancelSelector: `#${cancelButtonId}`,
            cancelIsSubmit: true,
          };
        }
        const fallbackCancel = Array.from(
          document.querySelectorAll(
            '[id*="DeviceDelete"] input[type="submit"], [id*="DeviceDelete"] input[type="button"]',
          ),
        ).find((el) => {
          if (!(el instanceof HTMLInputElement) || !isVisible(el)) {
            return false;
          }
          return el.value.trim().toLowerCase() === 'cancel';
        });
        return {
          matched: false as const,
          cancelSelector: fallbackCancel?.id ? `#${fallbackCancel.id}` : null,
          cancelIsSubmit:
            fallbackCancel instanceof HTMLInputElement && fallbackCancel.type === 'submit',
        };
      },
      {
        panelId: panel.panelId,
        expectedText: panel.expectedText,
        confirmButtonId: panel.confirmButtonId,
        confirmButtonLabel: panel.confirmButtonLabel,
        cancelButtonId: panel.cancelButtonId,
        cancelButtonLabel: panel.cancelButtonLabel,
      },
      confirmBudget,
    );
    const cancelUnexpectedPanelAndReport = async (
      cancelSelector: string | null,
      cancelIsSubmit: boolean,
    ): Promise<never> => {
      let stillPresent: boolean | null = null;
      let recheckError: string | undefined;
      try {
        if (cancelSelector !== null && !isPageUnusable(page)) {
          if (cancelIsSubmit) {
            await waitForAsyncPostBack(page, () => pageClick(page, cancelSelector, confirmBudget), {
              timeoutMs: session.timeoutMs,
              deadlineAt: options?.deadlineAt,
            });
          } else {
            await pageClick(page, cancelSelector, confirmBudget);
          }
        }
        await ensureFreshDirectoryTree(session, entrySystemId, {
          refresh: true,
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
          options?.hintPageIndex,
          options?.hintOnly,
        );
        const afterCancelDevices = await readDirectoryDevicesFromPage(
          page,
          tab,
          session.timeoutMs,
          options?.deadlineAt,
          ownerId,
        );
        stillPresent =
          afterCancelDevices.filter((d) => d.device === deviceNumber).length ===
          beforeSnapshot.devices.filter((d) => d.device === deviceNumber).length;
      } catch (err) {
        recheckError = err instanceof Error ? err.message : String(err);
      }
      const presenceText = stillPresent === null ? 'unknown' : String(stillPresent);
      throw new DkCloudIncompleteReadError(
        `Card delete for ${tab} directory code "${beforeSnapshot.directoryCode}" card "${deviceNumber}" did not show the expected confirmation panel "#${panel.panelId}" (card still present: ${presenceText}). Delete it manually in DK Cloud if needed.`,
        {
          reason: 'unexpected_device_delete_panel',
          tab,
          directoryCode: beforeSnapshot.directoryCode,
          deviceNumber,
          stillPresent,
          ...(recheckError !== undefined ? { recheckError } : {}),
          conflicts: [
            {
              kind: 'card',
              directoryCode: beforeSnapshot.directoryCode,
              fields: ['device'],
            },
          ],
        },
      );
    };
    if (!panelCheck.matched) {
      await cancelUnexpectedPanelAndReport(panelCheck.cancelSelector, panelCheck.cancelIsSubmit);
    }
    const confirmBtn = page.locator(`[id="${escapeCssAttrValue(panel.confirmButtonId)}"]`);
    try {
      await dispatchWrite(
        page,
        { kind: 'click', locator: confirmBtn },
        toDispatchOptions(
          `clicking #${panel.confirmButtonId}`,
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          withStaleOnDispatch(session, tab, options),
          {
            expectedSuccessMessage: deleteSuccessMessage,
            finalCheck: {
              kind: 'deviceDeletePanel',
              panelId: panel.panelId,
              expectedText: panel.expectedText,
              confirmButtonId: panel.confirmButtonId,
              confirmButtonLabel: panel.confirmButtonLabel,
              cancelButtonId: panel.cancelButtonId,
              cancelButtonLabel: panel.cancelButtonLabel,
            },
          },
        ),
      );
    } catch (err) {
      if (
        err instanceof DkCloudIncompleteReadError &&
        err.details?.reason === 'unexpected_device_delete_panel' &&
        !isPageUnusable(page) &&
        (options?.deadlineAt === undefined || Date.now() < options.deadlineAt)
      ) {
        const fallback = await pageEvaluate(
          page,
          (cancelBtnId: string) => {
            const btn = document.getElementById(cancelBtnId);
            if (btn instanceof HTMLInputElement && btn.value.trim().toLowerCase() === 'cancel') {
              return { selector: `#${cancelBtnId}`, isSubmit: btn.type === 'submit' };
            }
            const alt = Array.from(
              document.querySelectorAll(
                '[id*="DeviceDelete"] input[type="submit"], [id*="DeviceDelete"] input[type="button"]',
              ),
            ).find(
              (el): el is HTMLInputElement =>
                el instanceof HTMLInputElement && el.value.trim().toLowerCase() === 'cancel',
            );
            return alt?.id
              ? { selector: `#${alt.id}`, isSubmit: alt.type === 'submit' }
              : { selector: null, isSubmit: false };
          },
          panel.cancelButtonId,
          confirmBudget,
        );
        await cancelUnexpectedPanelAndReport(fallback.selector, fallback.isSubmit);
      }
      throw err;
    }
  }

  // Confirm from a freshly loaded owner list so a stale owner row cannot block last-card delete or mask drift.
  await ensureFreshDirectoryTree(session, entrySystemId, {
    refresh: true,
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
    options?.hintPageIndex,
    options?.hintOnly,
  );
  // A timeout here happens after dispatch, so the step stays indeterminate.
  const afterDevices = await readDirectoryDevicesFromPage(
    page,
    tab,
    session.timeoutMs,
    options?.deadlineAt,
    ownerId,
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
  options?: AddOwnerOptions<Resident[]>,
): Promise<void> {
  await addOwner(session, 'resident', entrySystemId, input, options);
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
  await ensureFreshDirectoryTree(session, entrySystemId, { deadlineAt: options?.deadlineAt });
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
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    'residentSettingsSaved',
  );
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
  await ensureFreshDirectoryTree(session, entrySystemId, { deadlineAt: options?.deadlineAt });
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
        expectedSuccessMessage,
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
  options?: AddOwnerOptions<Vendor[]>,
): Promise<void> {
  await addOwner(session, 'vendor', entrySystemId, input, options);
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
