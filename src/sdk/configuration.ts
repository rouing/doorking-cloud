/**
 * @module sdk/configuration
 * Readers and writers for DK Cloud system configuration, schedules, relays,
 * holidays, display messages, elevator tables, transactions, and logs.
 */

import type { Page } from 'playwright-core';
import { verifyOnclickConfirmContract } from './directory.ts';
import {
  HOLIDAY_TOGGLE_ONCLICK_PATTERN,
  NO_FIELD_FINAL_CHECK,
  assertSafeExportResponse,
  assertWithinDeadline,
  cellBoolean,
  cellString,
  dispatchWrite,
  extractConfirmPrompt,
  navigateScheduledTransfers,
  navigateTree,
  readControls,
  readSelectLabels,
  readWebDataGrid,
  setCheckboxValue,
  setGridCheckboxCell,
  setInputValue,
  setSelectByLabel,
  toDispatchOptions,
  waitForAsyncPostBack,
  withPopupPage,
  writeFormControl,
  type FormFieldExpectation,
  type GridRowKey,
  type MutatorOptions,
  type WriteDispatchOptions,
} from './dom-helpers.ts';
import {
  isPageUnusable,
  locatorClick,
  locatorCount,
  locatorIsChecked,
  locatorIsDisabled,
  pageClick,
  pageEvaluate,
  pageSelectOption,
  type PageBudget,
} from './page-io.ts';
import { getEntrySystems } from './entry-systems.ts';
import {
  DkCloudIncompleteReadError,
  DkCloudTransportError,
  DkCloudValidationError,
} from './errors.ts';
import {
  assertAntiPassBackExclusivity,
  assertHolidaySeq,
  assertIntegerRange,
  assertMaxLength,
  assertPreferencesHistoryEntries,
  assertRelayIndex,
  assertSecurityLevel,
  FIELD_LIMITS,
} from './limits.ts';
import {
  assertHolidayToggleContract,
  assertSuccessMessageContract,
  assertTrackerSwitchContract,
} from './portal-contract.ts';
import type { DoorKingSession } from './session.ts';
import type {
  AllowUploadResult,
  AntiPassBackConfig,
  AntiPassBackUpdate,
  ChangeLogEntry,
  ChangePhoneMasterCodeInput,
  DataCommHistoryEntry,
  DaysOfWeek,
  DeviceAssociationEntry,
  ElevatorReferenceEntry,
  EntrySystem,
  FacilityCodesConfig,
  HolidayEntry,
  HolidayScheduleConfig,
  HoldOpenSlot,
  PreferencesConfig,
  RelayConfig,
  RelayControlState,
  RelayElevatorMatrix,
  RelaysPageConfig,
  RelayToneConfig,
  ScheduledTransfersData,
  ScheduledTransferSlot,
  ScheduledTransferSystem,
  SecurityLevelConfig,
  ServerMessageResult,
  SystemInfo,
  SystemInfoUpdate,
  SystemMessageConfig,
  SystemMessageUpdate,
  TransactionRecord,
  UpdateRelaysOptions,
} from './types.ts';

const DAY_ENTRIES: ReadonlyArray<readonly [keyof DaysOfWeek, string]> = [
  ['sun', 'Sun'],
  ['mon', 'Mon'],
  ['tue', 'Tue'],
  ['wed', 'Wed'],
  ['thu', 'Thu'],
  ['fri', 'Fri'],
  ['sat', 'Sat'],
];

const HOLD_OPEN_SLOTS: ReadonlyArray<1 | 2 | 3 | 4 | 5 | 6 | 7 | 999> = [1, 2, 3, 4, 5, 6, 7, 999];
const SCHEDULE_SLOT_LETTERS: ReadonlyArray<'A' | 'B' | 'C' | 'D'> = ['A', 'B', 'C', 'D'];
const SCHED_SYSTEM_KEY: GridRowKey = { kind: 'column', name: 'EntrySystemID' };
const SCHED_REQUIRED_COLUMNS = [
  'EntrySystemID',
  'Enabled',
  'Sched_A',
  'Sched_B',
  'Sched_C',
  'Sched_D',
] as const;
const ALLOW_UPLOAD_KEY: GridRowKey = { kind: 'column', name: 'EntrySystemID' };
const TRANSACTION_REQUIRED_COLUMNS = [
  'SEQ',
  'EntrySystemName',
  'TranDate',
  'TranTime',
  'Event',
  'Device',
  'Name',
  'Access',
  'Relay',
  'APB',
] as const;
const TRANSACTION_NON_NULL_COLUMNS = ['SEQ'] as const;

const EXPORT_CONTENT_TYPES = [
  'text/csv',
  'application/csv',
  'application/octet-stream',
  'text/plain',
  'application/vnd.ms-excel',
];

/**
 * Reads boolean checkboxes for relay indices `minIdx..maxIdx`.
 * When `required` is `true`, throws {@link DkCloudIncompleteReadError} on any missing box;
 * otherwise omits absent controls. Also throws if a matching element is not a checkbox/radio.
 */
async function readSparseCheckboxes(
  page: Page,
  idPrefix: string,
  minIdx: number,
  maxIdx: number,
  screen: string,
  idSuffix = '',
  budget: PageBudget = { timeoutMs: 30_000, action: `reading checkboxes on ${screen}` },
  required = false,
): Promise<Record<number, boolean>> {
  const result = await pageEvaluate(
    page,
    ({
      prefix,
      suffix,
      min,
      max,
      requireAll,
    }: {
      prefix: string;
      suffix: string;
      min: number;
      max: number;
      requireAll: boolean;
    }) => {
      const missingIds: string[] = [];
      const invalidIds: string[] = [];
      const values: Record<number, boolean> = {};
      for (let i = min; i <= max; i++) {
        const id = `${prefix}${i}${suffix}`;
        const el = document.getElementById(id);
        if (!el) {
          if (requireAll) {
            missingIds.push(id);
          }
          continue;
        }
        if (!(el instanceof HTMLInputElement) || (el.type !== 'checkbox' && el.type !== 'radio')) {
          invalidIds.push(id);
          continue;
        }
        values[i] = el.checked;
      }
      return { missingIds, invalidIds, values };
    },
    { prefix: idPrefix, suffix: idSuffix, min: minIdx, max: maxIdx, requireAll: required },
    budget,
  );
  if (result.missingIds.length > 0) {
    throw new DkCloudIncompleteReadError(
      `Missing required checkbox control(s) on ${screen}: ${result.missingIds.join(', ')}.`,
      { missingIds: result.missingIds, screen },
    );
  }
  if (result.invalidIds.length > 0) {
    throw new DkCloudIncompleteReadError(
      `Invalid portal control(s) on ${screen}: ${result.invalidIds.join(', ')}.`,
      { missingIds: result.invalidIds, screen },
    );
  }
  return result.values;
}

/**
 * Returns active send-enabled schedule slot names (`'A'..'D'`) enrolled for `entrySystemId`.
 * Requires exactly one matching row in `sched.systems`; throws {@link DkCloudIncompleteReadError} otherwise.
 */
export function getActiveSendSlots(sched: ScheduledTransfersData, entrySystemId: string): string[] {
  const matches = sched.systems.filter((s) => s.entrySystemId === entrySystemId);
  const system = matches[0];
  if (matches.length !== 1 || system === undefined) {
    throw new DkCloudIncompleteReadError(
      matches.length === 0
        ? `ScheduledTransfers row for entry system "${entrySystemId}" was not found.`
        : `ScheduledTransfers matched ${matches.length} rows for entry system "${entrySystemId}".`,
      {
        entrySystemId,
        reason: matches.length === 0 ? 'missing_row' : 'duplicate_row',
        matchCount: matches.length,
      },
    );
  }
  if (!system.enabled) {
    return [];
  }
  const slotMap: Record<'A' | 'B' | 'C' | 'D', boolean> = {
    A: system.schedA,
    B: system.schedB,
    C: system.schedC,
    D: system.schedD,
  };
  const active: string[] = [];
  for (const slotDef of sched.slots) {
    if (slotDef.sendData && slotMap[slotDef.slot]) {
      active.push(slotDef.slot);
    }
  }
  return active;
}

/** Reads `SysInfo` controls from an already loaded `SysInfo` view, failing on any missing control. */
export async function readSystemInfoFromPage(
  page: Page,
  budgetOptions?: { deadlineAt?: number; timeoutMs?: number },
): Promise<SystemInfo> {
  const readOpts = {
    screen: 'SysInfo',
    deadlineAt: budgetOptions?.deadlineAt,
    timeoutMs: budgetOptions?.timeoutMs,
  };
  const selectBudget: PageBudget = {
    deadlineAt: budgetOptions?.deadlineAt,
    timeoutMs: budgetOptions?.timeoutMs ?? 30_000,
    action: 'reading SysInfo select',
  };
  const base = await readControls(
    page,
    {
      talkTime: { id: 'txtSysInfoTalkTime', kind: 'value' },
      digitsInDirCode: { id: 'ddlSysInfoDigitsInDirCode', kind: 'value' },
      antiPassBackEnabled: { id: 'chkSysInfoAntiPassBack', kind: 'checked' },
      dialFirst: { id: 'txtSysInfoDialFirst', kind: 'value' },
      transactionsEnabled: { id: 'chkSysInfoTransactions', kind: 'checked' },
      interfaceWith: { id: 'chkSysInfoInterfaceWith', kind: 'checked' },
      trackerEnabled: { id: 'chkSysInfoTracker', kind: 'checked' },
      multipleSystems: { id: 'chkSysInfoMultipleSystems', kind: 'checked' },
    },
    readOpts,
  );
  const memory = await readSelectLabels(page, 'ddlSysInfoMemory', 'SysInfo', false, selectBudget);
  const serviceType = await readSelectLabels(
    page,
    'ddlSysInfoServiceType',
    'SysInfo',
    false,
    selectBudget,
  );
  const modelNumber = await readSelectLabels(
    page,
    'ddlSysInfoModelNumber',
    'SysInfo',
    false,
    selectBudget,
  );
  const areaCodes = await readSelectLabels(
    page,
    'ddlSysInfoAreaCodes',
    'SysInfo',
    true,
    selectBudget,
  );
  const baudRate = await readSelectLabels(
    page,
    'ddlSysInfoBaudRate',
    'SysInfo',
    false,
    selectBudget,
  );
  const timeZone = await readSelectLabels(
    page,
    'ddlSysInfoTimeZone',
    'SysInfo',
    false,
    selectBudget,
  );

  const relays: RelayToneConfig[] = [];
  for (const i of [0, 1, 2] as const) {
    const r = await readControls(
      page,
      {
        momentary: { id: `txtSysInfoMomentary_${i}`, kind: 'value' },
        hold: { id: `txtSysInfoHold_${i}`, kind: 'value' },
        release: { id: `txtSysInfoRelease_${i}`, kind: 'value' },
        hold1Hr: { id: `txtSysInfoHold1Hr_${i}`, kind: 'value' },
        postal: { id: `chkSysInfoPostal${i}`, kind: 'checked' },
        rotary: { id: `chkSysInfoRotary${i}`, kind: 'checked' },
        entryCodeFrom: { id: `txtSysInfoEntryCodeFrom${i}`, kind: 'value' },
        entryCodeTo: { id: `txtSysInfoEntryCodeTo${i}`, kind: 'value' },
      },
      readOpts,
    );
    relays.push({
      relayIndex: i,
      momentary: r.momentary.trim(),
      hold: r.hold.trim(),
      release: r.release.trim(),
      hold1Hr: r.hold1Hr.trim(),
      postal: r.postal,
      rotary: r.rotary,
      entryCodeFrom: r.entryCodeFrom.trim(),
      entryCodeTo: r.entryCodeTo.trim(),
    });
  }

  return {
    ...base,
    memory: memory.selected,
    serviceType: serviceType.selected,
    modelNumber: modelNumber.selected,
    areaCodes: areaCodes.selected,
    areaCodesOptions: areaCodes.options,
    baudRate: baudRate.selected,
    timeZone: timeZone.selected,
    relays,
  };
}

/** Reads `SysInfo` hardware and behavior settings for an entry system. */
export async function getSystemInfo(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { deadlineAt?: number },
): Promise<SystemInfo> {
  const page = session.getPage();
  await navigateTree(page, 'SysInfo', entrySystemId, {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  return readSystemInfoFromPage(page, {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
  });
}

const SYSTEM_INFO_ORDINARY_FIELDS: Record<string, true> = {
  talkTime: true,
  dialFirst: true,
  relays: true,
};

/**
 * Resolves the single {@link WriteAnswerKey} governing an `update_system_info` patch.
 * Throws {@link DkCloudValidationError} when `trackerEnabled` is combined with any other defined field.
 */
export function resolveSystemInfoAnswerKey(
  patch: SystemInfoUpdate,
): 'systemTrackerToggleSaved' | 'systemSensitiveFieldsSaved' | 'systemInfoSaved' {
  const otherDefinedKeys = Object.entries(patch)
    .filter(([key, value]) => key !== 'trackerEnabled' && value !== undefined)
    .map(([key]) => key);
  if (patch.trackerEnabled !== undefined) {
    if (otherDefinedKeys.length > 0) {
      throw new DkCloudValidationError(
        'Cannot combine trackerEnabled with other SysInfo fields in one update_system_info step.',
      );
    }
    return 'systemTrackerToggleSaved';
  }
  if (otherDefinedKeys.some((key) => !Object.hasOwn(SYSTEM_INFO_ORDINARY_FIELDS, key))) {
    return 'systemSensitiveFieldsSaved';
  }
  return 'systemInfoSaved';
}

/** Updates `SysInfo` fields and saves through `dispatchWrite`. */
export async function updateSystemInfo(
  session: DoorKingSession,
  entrySystemId: string,
  patch: SystemInfoUpdate,
  options?: MutatorOptions<SystemInfo>,
): Promise<void> {
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    resolveSystemInfoAnswerKey(patch),
  );
  if (patch.relays) {
    for (const r of patch.relays) {
      const i = r.relayIndex;
      assertMaxLength(
        `systemInfo.relays[${i}].momentary`,
        r.momentary,
        FIELD_LIMITS.systemInfo.toneDigit,
      );
      assertMaxLength(`systemInfo.relays[${i}].hold`, r.hold, FIELD_LIMITS.systemInfo.toneDigit);
      assertMaxLength(
        `systemInfo.relays[${i}].release`,
        r.release,
        FIELD_LIMITS.systemInfo.toneDigit,
      );
      assertMaxLength(
        `systemInfo.relays[${i}].hold1Hr`,
        r.hold1Hr,
        FIELD_LIMITS.systemInfo.toneDigit,
      );
      assertMaxLength(
        `systemInfo.relays[${i}].entryCodeFrom`,
        r.entryCodeFrom,
        FIELD_LIMITS.systemInfo.entryCodeRange,
      );
      assertMaxLength(
        `systemInfo.relays[${i}].entryCodeTo`,
        r.entryCodeTo,
        FIELD_LIMITS.systemInfo.entryCodeRange,
      );
    }
  }

  const page = session.getPage();
  await navigateTree(page, 'SysInfo', entrySystemId, {
    timeoutMs: session.timeoutMs,
    refresh: true,
    deadlineAt: options?.deadlineAt,
  });
  if (options?.verifyBefore !== undefined) {
    await options.verifyBefore(
      await readSystemInfoFromPage(page, {
        deadlineAt: options.deadlineAt,
        timeoutMs: session.timeoutMs,
      }),
    );
  }

  const fieldBudget: PageBudget = {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
    action: 'updating SysInfo fields',
  };
  const expectedFields: FormFieldExpectation[] = [];
  const selectInputs: ReadonlyArray<readonly [string, string | undefined]> = [
    ['ddlSysInfoServiceType', patch.serviceType],
    ['ddlSysInfoAreaCodes', patch.areaCodes],
    ['ddlSysInfoBaudRate', patch.baudRate],
    ['ddlSysInfoTimeZone', patch.timeZone],
  ];
  for (const [id, label] of selectInputs) {
    if (label !== undefined) {
      await setSelectByLabel(page, id, label, 'SysInfo', fieldBudget);
      expectedFields.push({ kind: 'select', id, label });
    }
  }
  const scalarInputs: ReadonlyArray<readonly [string, string | undefined]> = [
    ['txtSysInfoTalkTime', patch.talkTime],
    ['txtSysInfoDialFirst', patch.dialFirst],
  ];
  for (const [id, val] of scalarInputs) {
    if (val !== undefined) {
      await setInputValue(page, id, val, fieldBudget);
      expectedFields.push({ kind: 'value', id, value: val });
    }
  }

  const checkboxInputs: ReadonlyArray<readonly [string, boolean | undefined]> = [
    ['chkSysInfoAntiPassBack', patch.antiPassBackEnabled],
    ['chkSysInfoTransactions', patch.transactionsEnabled],
    ['chkSysInfoInterfaceWith', patch.interfaceWith],
    ['chkSysInfoTracker', patch.trackerEnabled],
    ['chkSysInfoMultipleSystems', patch.multipleSystems],
  ];
  for (const [id, val] of checkboxInputs) {
    if (val !== undefined) {
      await setCheckboxValue(page, id, val, fieldBudget);
      expectedFields.push({ kind: 'checked', id, checked: val });
    }
  }

  if (patch.relays) {
    for (const r of patch.relays) {
      const i = r.relayIndex;
      const relayValues: ReadonlyArray<readonly [string, string | undefined]> = [
        [`txtSysInfoMomentary_${i}`, r.momentary],
        [`txtSysInfoHold_${i}`, r.hold],
        [`txtSysInfoRelease_${i}`, r.release],
        [`txtSysInfoHold1Hr_${i}`, r.hold1Hr],
        [`txtSysInfoEntryCodeFrom${i}`, r.entryCodeFrom],
        [`txtSysInfoEntryCodeTo${i}`, r.entryCodeTo],
      ];
      for (const [id, val] of relayValues) {
        if (val !== undefined) {
          await setInputValue(page, id, val, fieldBudget);
          expectedFields.push({ kind: 'value', id, value: val });
        }
      }
      if (r.postal !== undefined) {
        await setCheckboxValue(page, `chkSysInfoPostal${i}`, r.postal, fieldBudget);
        expectedFields.push({ kind: 'checked', id: `chkSysInfoPostal${i}`, checked: r.postal });
      }
      if (r.rotary !== undefined) {
        await setCheckboxValue(page, `chkSysInfoRotary${i}`, r.rotary, fieldBudget);
        expectedFields.push({ kind: 'checked', id: `chkSysInfoRotary${i}`, checked: r.rotary });
      }
    }
  }

  await dispatchWrite(
    page,
    { kind: 'click', locator: page.locator('#btn_SysInfo_Save') },
    toDispatchOptions(
      'clicking #btn_SysInfo_Save',
      { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
      options,
      {
        expectedSuccessMessage,
        finalCheck:
          expectedFields.length > 0
            ? { kind: 'form', screen: 'SysInfo', fields: expectedFields }
            : NO_FIELD_FINAL_CHECK,
      },
    ),
  );
}

/**
 * Reads hold-open schedule slots (`1..7`, `999` holiday) from an already loaded `HoldOpen` view.
 * Every relay checkbox `0..18` is required on every present slot.
 * Throws {@link DkCloudIncompleteReadError} if no slot exists or a present slot lacks required fields.
 */
export async function readHoldOpenFromPage(
  page: Page,
  budget: PageBudget = { timeoutMs: 30_000, action: 'reading HoldOpen slots' },
): Promise<HoldOpenSlot[]> {
  const presentSlots = await pageEvaluate(
    page,
    (slotIds: ReadonlyArray<number>) => {
      const found: number[] = [];
      for (const s of slotIds) {
        if (document.getElementById(`txtHoldOpenBeginTime_${s}`)) {
          found.push(s);
        }
      }
      return found;
    },
    HOLD_OPEN_SLOTS,
    budget,
  );

  if (presentSlots.length === 0) {
    throw new DkCloudIncompleteReadError('No HoldOpen schedule slots were found on HoldOpen.', {
      missingIds: ['txtHoldOpenBeginTime_1'],
      screen: 'HoldOpen',
    });
  }

  const results: HoldOpenSlot[] = [];
  for (const s of presentSlots as Array<1 | 2 | 3 | 4 | 5 | 6 | 7 | 999>) {
    const fields = await readControls(
      page,
      {
        beginTime: { id: `txtHoldOpenBeginTime_${s}`, kind: 'value' },
        endTime: { id: `txtHoldOpenEndTime_${s}`, kind: 'value' },
        sun: { id: `chkHoldOpen_Sun_${s}`, kind: 'checked' },
        mon: { id: `chkHoldOpen_Mon_${s}`, kind: 'checked' },
        tue: { id: `chkHoldOpen_Tue_${s}`, kind: 'checked' },
        wed: { id: `chkHoldOpen_Wed_${s}`, kind: 'checked' },
        thu: { id: `chkHoldOpen_Thu_${s}`, kind: 'checked' },
        fri: { id: `chkHoldOpen_Fri_${s}`, kind: 'checked' },
        sat: { id: `chkHoldOpen_Sat_${s}`, kind: 'checked' },
      },
      { screen: 'HoldOpen', deadlineAt: budget.deadlineAt, timeoutMs: budget.timeoutMs },
    );
    const relays = await readSparseCheckboxes(
      page,
      'chkHoldOpen_Relay_',
      0,
      FIELD_LIMITS.relay.maxIndex,
      'HoldOpen',
      `_${s}`,
      budget,
      true,
    );
    results.push({
      slot: s,
      beginTime: fields.beginTime,
      endTime: fields.endTime,
      days: {
        sun: fields.sun,
        mon: fields.mon,
        tue: fields.tue,
        wed: fields.wed,
        thu: fields.thu,
        fri: fields.fri,
        sat: fields.sat,
      },
      relays,
    });
  }
  return results;
}

/** Reads hold-open schedule slots (`1..7`, `999` holiday). */
export async function getHoldOpen(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { deadlineAt?: number },
): Promise<HoldOpenSlot[]> {
  const page = session.getPage();
  await navigateTree(page, 'HoldOpen', entrySystemId, {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  return readHoldOpenFromPage(page, {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
    action: 'reading HoldOpen slots',
  });
}

/** Minutes since midnight of `h:mm AM/PM`; `null` when unset (`""`, `00:00 AM`) or unreadable. */
function parseTimeMinutes(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === '' || /^00:00\s*AM$/i.test(trimmed)) {
    return null;
  }
  const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(trimmed);
  if (match === null) {
    return null;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 1 || hour > 12 || minute > 59) {
    return null;
  }
  const isPm = match[3]?.toUpperCase() === 'PM';
  return ((hour % 12) + (isPm ? 12 : 0)) * 60 + minute;
}

/**
 * Rejects a time window whose end is before its begin, when both are set. The portal refuses these on
 * security levels and hold-open rows: "Time Span cannot cross midnight hour." (verified 2027-01-01).
 */
export function assertTimeSpan(fieldName: string, beginTime: string, endTime: string): void {
  const begin = parseTimeMinutes(beginTime);
  const end = parseTimeMinutes(endTime);
  if (begin !== null && end !== null && end < begin) {
    throw new DkCloudValidationError(
      `End time "${endTime}" cannot precede begin time "${beginTime}": the portal refuses windows that cross midnight.`,
      { fieldName, reason: 'time_span_crosses_midnight' },
    );
  }
}

/** Updates one or more hold-open schedule slots, failing closed on any missing control. */
export async function updateHoldOpen(
  session: DoorKingSession,
  entrySystemId: string,
  slots: HoldOpenSlot[],
  options?: MutatorOptions<HoldOpenSlot[]>,
): Promise<void> {
  const expectedSuccessMessage = assertSuccessMessageContract(session.contract, 'holdOpenSaved');
  for (const s of slots) {
    assertTimeSpan(`holdOpen.${s.slot}.endTime`, s.beginTime, s.endTime);
  }
  const page = session.getPage();
  await navigateTree(page, 'HoldOpen', entrySystemId, {
    timeoutMs: session.timeoutMs,
    refresh: true,
    deadlineAt: options?.deadlineAt,
  });
  if (options?.verifyBefore !== undefined) {
    await options.verifyBefore(
      await readHoldOpenFromPage(page, {
        deadlineAt: options.deadlineAt,
        timeoutMs: session.timeoutMs,
        action: 'reading HoldOpen slots',
      }),
    );
  }
  const fieldBudget: PageBudget = {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
    action: 'updating HoldOpen fields',
  };
  const expectedFields: FormFieldExpectation[] = [];
  for (const s of slots) {
    const k = s.slot;
    await setInputValue(page, `txtHoldOpenBeginTime_${k}`, s.beginTime, fieldBudget);
    expectedFields.push({ kind: 'value', id: `txtHoldOpenBeginTime_${k}`, value: s.beginTime });
    await setInputValue(page, `txtHoldOpenEndTime_${k}`, s.endTime, fieldBudget);
    expectedFields.push({ kind: 'value', id: `txtHoldOpenEndTime_${k}`, value: s.endTime });
    for (const [prop, label] of DAY_ENTRIES) {
      const id = `chkHoldOpen_${label}_${k}`;
      await setCheckboxValue(page, id, s.days[prop], fieldBudget);
      expectedFields.push({ kind: 'checked', id, checked: s.days[prop] });
    }
    for (const [relayIdx, enabled] of Object.entries(s.relays)) {
      const id = `chkHoldOpen_Relay_${relayIdx}_${k}`;
      await setCheckboxValue(page, id, enabled, fieldBudget);
      expectedFields.push({ kind: 'checked', id, checked: enabled });
    }
  }
  await dispatchWrite(
    page,
    { kind: 'click', locator: page.locator('#btn_HoldOpen_Save') },
    toDispatchOptions(
      'clicking #btn_HoldOpen_Save',
      { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
      options,
      {
        expectedSuccessMessage,
        finalCheck:
          expectedFields.length > 0
            ? { kind: 'form', screen: 'HoldOpen', fields: expectedFields }
            : NO_FIELD_FINAL_CHECK,
      },
    ),
  );
}

/** Reads all editable security level options from an already loaded `Security` view. */
async function readAvailableSecurityLevelsFromPage(
  page: Page,
  budgetOptions?: { deadlineAt?: number; timeoutMs?: number },
): Promise<string[]> {
  const { levels } = await readControls(
    page,
    { levels: { id: 'ddlSecurityLevel', kind: 'options' } },
    {
      screen: 'Security',
      deadlineAt: budgetOptions?.deadlineAt,
      timeoutMs: budgetOptions?.timeoutMs,
    },
  );
  if (levels.length === 0) {
    throw new DkCloudIncompleteReadError('No security level options found on Security.', {
      missingIds: ['ddlSecurityLevel'],
      screen: 'Security',
    });
  }
  return levels.map((o) => o.value);
}

/** Returns all editable security level options (e.g. `['02', '03', ...]`). */
export async function getAvailableSecurityLevels(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { deadlineAt?: number },
): Promise<string[]> {
  const page = session.getPage();
  await navigateTree(page, 'Security', entrySystemId, {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  return readAvailableSecurityLevelsFromPage(page, {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
  });
}

async function selectSecurityLevelAndTimeZone(
  session: DoorKingSession,
  entrySystemId: string,
  level: string,
  timeZone: 1 | 2 | 3 | 4,
  refresh = false,
  deadlineAt?: number,
): Promise<string> {
  assertSecurityLevel(level);
  const page = session.getPage();
  await navigateTree(page, 'Security', entrySystemId, {
    timeoutMs: session.timeoutMs,
    refresh,
    deadlineAt,
  });
  const normalized = String(level).padStart(2, '0');
  const available = await readAvailableSecurityLevelsFromPage(page, {
    deadlineAt,
    timeoutMs: session.timeoutMs,
  });
  if (!available.includes(normalized)) {
    throw new DkCloudValidationError(
      `Security level "${normalized}" is not editable in DK Cloud (available levels: ${available.join(', ')}).`,
      { level: normalized },
    );
  }
  const { currentLevel } = await readControls(
    page,
    { currentLevel: { id: 'ddlSecurityLevel', kind: 'value' } },
    { screen: 'Security', deadlineAt, timeoutMs: session.timeoutMs },
  );
  const secBudget: PageBudget = {
    deadlineAt,
    timeoutMs: session.timeoutMs,
    action: `selecting security level ${normalized}`,
  };
  if (currentLevel !== normalized) {
    assertWithinDeadline(deadlineAt, `selecting security level ${normalized}`);
    await waitForAsyncPostBack(
      page,
      async () => {
        await pageSelectOption(page, '#ddlSecurityLevel', normalized, secBudget);
      },
      { timeoutMs: session.timeoutMs, deadlineAt },
    );
  }
  assertWithinDeadline(deadlineAt, `selecting security level time zone ${timeZone}`);
  await waitForAsyncPostBack(
    page,
    () =>
      pageClick(page, `#btn_SecurityLevel_TZ_${timeZone}`, {
        deadlineAt,
        timeoutMs: session.timeoutMs,
        action: `selecting security level time zone ${timeZone}`,
      }),
    {
      timeoutMs: session.timeoutMs,
      deadlineAt,
    },
  );
  return normalized;
}

/**
 * Reads a security-level time zone from an already loaded `Security` view.
 * Every relay checkbox `0..18` is required; sparse floor rows are omitted instead of defaulted.
 */
export async function readSecurityLevelFromPage(
  page: Page,
  level: string,
  timeZone: 1 | 2 | 3 | 4,
  budgetOptions?: { deadlineAt?: number; timeoutMs?: number },
): Promise<SecurityLevelConfig> {
  const normalized = String(level).padStart(2, '0');
  const base = await readControls(
    page,
    {
      description: { id: 'txtSecurityLevelDescription', kind: 'value' },
      beginTime: { id: 'txtSecurityLevelBeginTime', kind: 'value' },
      endTime: { id: 'txtSecurityLevelEndTime', kind: 'value' },
      sun: { id: 'chkSecurityLevelTime_Sun', kind: 'checked' },
      mon: { id: 'chkSecurityLevelTime_Mon', kind: 'checked' },
      tue: { id: 'chkSecurityLevelTime_Tue', kind: 'checked' },
      wed: { id: 'chkSecurityLevelTime_Wed', kind: 'checked' },
      thu: { id: 'chkSecurityLevelTime_Thu', kind: 'checked' },
      fri: { id: 'chkSecurityLevelTime_Fri', kind: 'checked' },
      sat: { id: 'chkSecurityLevelTime_Sat', kind: 'checked' },
    },
    {
      screen: 'Security',
      deadlineAt: budgetOptions?.deadlineAt,
      timeoutMs: budgetOptions?.timeoutMs,
    },
  );

  const secReadBudget: PageBudget = {
    deadlineAt: budgetOptions?.deadlineAt,
    timeoutMs: budgetOptions?.timeoutMs ?? 30_000,
    action: 'reading Security level',
  };
  const tzLabel = await pageEvaluate(
    page,
    (tz: number) => {
      const el = document.getElementById(`btn_SecurityLevel_TZ_${tz}`);
      if (!el) {
        return null;
      }
      if (el instanceof HTMLInputElement) {
        return el.value.trim();
      }
      return (el.getAttribute('value') ?? el.textContent ?? '').trim();
    },
    timeZone,
    secReadBudget,
  );
  if (tzLabel === null) {
    throw new DkCloudIncompleteReadError(
      `Missing required portal control(s) on Security: btn_SecurityLevel_TZ_${timeZone}.`,
      { missingIds: [`btn_SecurityLevel_TZ_${timeZone}`], screen: 'Security' },
    );
  }

  const relays = await readSparseCheckboxes(
    page,
    'chkSecurityLevelRelay_',
    0,
    FIELD_LIMITS.relay.maxIndex,
    'Security',
    '',
    secReadBudget,
    true,
  );

  const floorResult = await pageEvaluate(
    page,
    () => {
      const missingIds: string[] = [];
      const floors: Record<number, { label: string; enabled: boolean }> = {};
      for (let f = 1; f <= 64; f++) {
        const pad = String(f).padStart(2, '0');
        const labelId = `txtSecurityLevelFloor_${pad}`;
        const chkId = `chkSecurityLevelFloor_${pad}`;
        const labelEl = document.getElementById(labelId);
        if (!labelEl) {
          continue;
        }
        if (!(labelEl instanceof HTMLInputElement)) {
          missingIds.push(labelId);
          continue;
        }
        const chkEl = document.getElementById(chkId);
        if (!(chkEl instanceof HTMLInputElement) || chkEl.type !== 'checkbox') {
          missingIds.push(chkId);
          continue;
        }
        floors[f] = { label: labelEl.value, enabled: chkEl.checked };
      }
      return { missingIds, floors };
    },
    secReadBudget,
  );
  if (floorResult.missingIds.length > 0) {
    throw new DkCloudIncompleteReadError(
      `Missing or invalid floor control(s) on Security: ${floorResult.missingIds.join(', ')}.`,
      { missingIds: floorResult.missingIds, screen: 'Security' },
    );
  }

  return {
    level: normalized,
    timeZone,
    timeZoneLabel: tzLabel,
    isHolidayMode: timeZone === 4 && tzLabel.toUpperCase() === 'HOL',
    description: base.description,
    beginTime: base.beginTime,
    endTime: base.endTime,
    days: {
      sun: base.sun,
      mon: base.mon,
      tue: base.tue,
      wed: base.wed,
      thu: base.thu,
      fri: base.fri,
      sat: base.sat,
    },
    relays,
    floors: floorResult.floors,
  };
}

/** Reads a single security-level time zone (`"02".."30"`, TZ `1..4`). */
export async function getSecurityLevel(
  session: DoorKingSession,
  entrySystemId: string,
  level: string,
  timeZone: 1 | 2 | 3 | 4 = 1,
  options?: { deadlineAt?: number },
): Promise<SecurityLevelConfig> {
  const normalized = await selectSecurityLevelAndTimeZone(
    session,
    entrySystemId,
    level,
    timeZone,
    false,
    options?.deadlineAt,
  );
  return readSecurityLevelFromPage(session.getPage(), normalized, timeZone, {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
  });
}

/**
 * Updates a security-level time zone, failing closed when any targeted relay/floor/day
 * control is absent on the DOM.
 */
export async function updateSecurityLevel(
  session: DoorKingSession,
  entrySystemId: string,
  config: SecurityLevelConfig,
  options?: MutatorOptions<SecurityLevelConfig>,
): Promise<void> {
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    'securityLevelSaved',
  );
  assertSecurityLevel(config.level);
  assertTimeSpan('securityLevel.endTime', config.beginTime, config.endTime);
  assertMaxLength(
    'securityLevel.description',
    config.description,
    FIELD_LIMITS.securityLevel.description,
  );
  for (const [f, info] of Object.entries(config.floors)) {
    assertMaxLength(
      `securityLevel.floors[${f}].label`,
      info.label,
      FIELD_LIMITS.securityLevel.floorLabel,
    );
  }

  const page = session.getPage();
  const normalized = await selectSecurityLevelAndTimeZone(
    session,
    entrySystemId,
    config.level,
    config.timeZone,
    true,
    options?.deadlineAt,
  );
  if (options?.verifyBefore !== undefined) {
    await options.verifyBefore(
      await readSecurityLevelFromPage(page, normalized, config.timeZone, {
        deadlineAt: options.deadlineAt,
        timeoutMs: session.timeoutMs,
      }),
    );
  }
  const fieldBudget: PageBudget = {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
    action: 'updating Security fields',
  };
  const expectedFields: FormFieldExpectation[] = [
    { kind: 'value', id: 'txtSecurityLevelDescription', value: config.description },
    { kind: 'value', id: 'txtSecurityLevelBeginTime', value: config.beginTime },
    { kind: 'value', id: 'txtSecurityLevelEndTime', value: config.endTime },
  ];
  await setInputValue(page, 'txtSecurityLevelDescription', config.description, fieldBudget);
  await setInputValue(page, 'txtSecurityLevelBeginTime', config.beginTime, fieldBudget);
  await setInputValue(page, 'txtSecurityLevelEndTime', config.endTime, fieldBudget);

  for (const [prop, label] of DAY_ENTRIES) {
    const id = `chkSecurityLevelTime_${label}`;
    await setCheckboxValue(page, id, config.days[prop], fieldBudget);
    expectedFields.push({ kind: 'checked', id, checked: config.days[prop] });
  }
  for (const [r, enabled] of Object.entries(config.relays)) {
    assertRelayIndex(Number(r));
    const id = `chkSecurityLevelRelay_${r}`;
    await setCheckboxValue(page, id, enabled, fieldBudget);
    expectedFields.push({ kind: 'checked', id, checked: enabled });
  }
  for (const [f, info] of Object.entries(config.floors)) {
    const pad = String(f).padStart(2, '0');
    await setInputValue(page, `txtSecurityLevelFloor_${pad}`, info.label, fieldBudget);
    expectedFields.push({ kind: 'value', id: `txtSecurityLevelFloor_${pad}`, value: info.label });
    await setCheckboxValue(page, `chkSecurityLevelFloor_${pad}`, info.enabled, fieldBudget);
    expectedFields.push({
      kind: 'checked',
      id: `chkSecurityLevelFloor_${pad}`,
      checked: info.enabled,
    });
  }

  await dispatchWrite(
    page,
    { kind: 'click', locator: page.locator('#btn_SecurityLevel_Save') },
    toDispatchOptions(
      'clicking #btn_SecurityLevel_Save',
      { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
      options,
      {
        expectedSuccessMessage,
        finalCheck: { kind: 'form', screen: 'Security', fields: expectedFields },
      },
    ),
  );
}

/**
 * Reads Anti-Pass Back configuration from an already loaded `AntiPass` view.
 * Every IN and OUT relay checkbox `0..18` is required.
 */
export async function readAntiPassBackFromPage(
  page: Page,
  budgetOptions?: { deadlineAt?: number; timeoutMs?: number },
): Promise<AntiPassBackConfig> {
  const apbBudget: PageBudget = {
    deadlineAt: budgetOptions?.deadlineAt,
    timeoutMs: budgetOptions?.timeoutMs ?? 30_000,
    action: 'reading AntiPassBack',
  };
  const base = await readControls(
    page,
    {
      resyncAllDevices: { id: 'chkResyncAllDevices', kind: 'checked' },
      enableResyncList: { id: 'chkEnableResyncList', kind: 'checked' },
      resync1: { id: 'txtResyncList_1', kind: 'value' },
      resync2: { id: 'txtResyncList_2', kind: 'value' },
      resync3: { id: 'txtResyncList_3', kind: 'value' },
      resync4: { id: 'txtResyncList_4', kind: 'value' },
      resync5: { id: 'txtResyncList_5', kind: 'value' },
      resetFacilityCounter: { id: 'chkResetFacilityCounter', kind: 'checked' },
      facilityCounter: { id: 'txtFacilityCounter', kind: 'value' },
      enableScheduledResyncAll: { id: 'chkEnableScheduledResyncAll', kind: 'checked' },
      sun: { id: 'chkEnableScheduledResync_Sun', kind: 'checked' },
      mon: { id: 'chkEnableScheduledResync_Mon', kind: 'checked' },
      tue: { id: 'chkEnableScheduledResync_Tue', kind: 'checked' },
      wed: { id: 'chkEnableScheduledResync_Wed', kind: 'checked' },
      thu: { id: 'chkEnableScheduledResync_Thu', kind: 'checked' },
      fri: { id: 'chkEnableScheduledResync_Fri', kind: 'checked' },
      sat: { id: 'chkEnableScheduledResync_Sat', kind: 'checked' },
      scheduledResyncTime: { id: 'txtEnableScheduledResyncTime', kind: 'value' },
    },
    {
      screen: 'AntiPassBack',
      deadlineAt: budgetOptions?.deadlineAt,
      timeoutMs: budgetOptions?.timeoutMs,
    },
  );
  const relaysIn = await readSparseCheckboxes(
    page,
    'chkAntiPassRelayIN_',
    0,
    FIELD_LIMITS.relay.maxIndex,
    'AntiPassBack',
    '',
    apbBudget,
    true,
  );
  const relaysOut = await readSparseCheckboxes(
    page,
    'chkAntiPassRelayOUT_',
    0,
    FIELD_LIMITS.relay.maxIndex,
    'AntiPassBack',
    '',
    apbBudget,
    true,
  );

  const mode = await readSelectLabels(page, 'ddlTrueAntiPassBack', 'AntiPassBack', true, apbBudget);
  const recordFacilityCounterEvery = await readSelectLabels(
    page,
    'ddlRecordFacilityCounterEvery',
    'AntiPassBack',
    true,
    apbBudget,
  );

  return {
    mode: mode.selected,
    modeOptions: mode.options,
    recordFacilityCounterEvery: recordFacilityCounterEvery.selected,
    recordFacilityCounterEveryOptions: recordFacilityCounterEvery.options,
    relaysIn,
    relaysOut,
    resyncAllDevices: base.resyncAllDevices,
    enableResyncList: base.enableResyncList,
    resyncList: [base.resync1, base.resync2, base.resync3, base.resync4, base.resync5],
    resetFacilityCounter: base.resetFacilityCounter,
    facilityCounter: base.facilityCounter,
    enableScheduledResyncAll: base.enableScheduledResyncAll,
    scheduledResyncDays: {
      sun: base.sun,
      mon: base.mon,
      tue: base.tue,
      wed: base.wed,
      thu: base.thu,
      fri: base.fri,
      sat: base.sat,
    },
    scheduledResyncTime: base.scheduledResyncTime,
  };
}

/** Reads Anti-Pass Back configuration for an entry system. */
export async function getAntiPassBack(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { deadlineAt?: number },
): Promise<AntiPassBackConfig> {
  const page = session.getPage();
  await navigateTree(page, 'AntiPass', entrySystemId, {
    timeoutMs: session.timeoutMs,
    deadlineAt: options?.deadlineAt,
  });
  return readAntiPassBackFromPage(page, {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
  });
}

/**
 * Updates Anti-Pass Back configuration, rejecting mutually exclusive
 * `resyncAllDevices && enableResyncList` instead of silently overriding either flag.
 */
export async function updateAntiPassBack(
  session: DoorKingSession,
  entrySystemId: string,
  patch: AntiPassBackUpdate,
  options?: MutatorOptions<AntiPassBackConfig>,
): Promise<void> {
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    'antiPassBackSaved',
  );
  if (patch.resyncAllDevices !== undefined && patch.enableResyncList !== undefined) {
    assertAntiPassBackExclusivity(patch.resyncAllDevices, patch.enableResyncList);
  }
  if (patch.resyncList) {
    for (let i = 0; i < 5; i++) {
      assertMaxLength(
        `antiPassBack.resyncList[${i}]`,
        patch.resyncList[i] ?? '',
        FIELD_LIMITS.antiPassBack.resyncDevice,
      );
    }
  }
  if (patch.facilityCounter !== undefined) {
    assertMaxLength(
      'antiPassBack.facilityCounter',
      patch.facilityCounter,
      FIELD_LIMITS.antiPassBack.facilityCounter,
    );
  }

  const page = session.getPage();
  await navigateTree(page, 'AntiPass', entrySystemId, {
    timeoutMs: session.timeoutMs,
    refresh: true,
    deadlineAt: options?.deadlineAt,
  });

  let loaded: AntiPassBackConfig | undefined;
  if (options?.verifyBefore !== undefined) {
    loaded = await readAntiPassBackFromPage(page, {
      deadlineAt: options.deadlineAt,
      timeoutMs: session.timeoutMs,
    });
    await options.verifyBefore(loaded);
  }

  // Check effective exclusivity against current DOM state when only one flag is supplied.
  if (
    (patch.resyncAllDevices === true && patch.enableResyncList === undefined) ||
    (patch.enableResyncList === true && patch.resyncAllDevices === undefined)
  ) {
    const flags =
      loaded !== undefined
        ? { all: loaded.resyncAllDevices, list: loaded.enableResyncList }
        : await readControls(
            page,
            {
              all: { id: 'chkResyncAllDevices', kind: 'checked' },
              list: { id: 'chkEnableResyncList', kind: 'checked' },
            },
            {
              screen: 'AntiPassBack',
              deadlineAt: options?.deadlineAt,
              timeoutMs: session.timeoutMs,
            },
          );
    assertAntiPassBackExclusivity(
      patch.resyncAllDevices ?? flags.all,
      patch.enableResyncList ?? flags.list,
    );
  }

  const fieldBudget: PageBudget = {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
    action: 'updating AntiPassBack fields',
  };
  const expectedFields: FormFieldExpectation[] = [];
  if (patch.mode !== undefined) {
    await setSelectByLabel(page, 'ddlTrueAntiPassBack', patch.mode, 'AntiPassBack', fieldBudget);
    expectedFields.push({ kind: 'select', id: 'ddlTrueAntiPassBack', label: patch.mode });
  }
  if (patch.recordFacilityCounterEvery !== undefined) {
    await setSelectByLabel(
      page,
      'ddlRecordFacilityCounterEvery',
      patch.recordFacilityCounterEvery,
      'AntiPassBack',
      fieldBudget,
    );
    expectedFields.push({
      kind: 'select',
      id: 'ddlRecordFacilityCounterEvery',
      label: patch.recordFacilityCounterEvery,
    });
  }
  if (patch.relaysIn) {
    for (const [r, v] of Object.entries(patch.relaysIn)) {
      const id = `chkAntiPassRelayIN_${r}`;
      await setCheckboxValue(page, id, v, fieldBudget);
      expectedFields.push({ kind: 'checked', id, checked: v });
    }
  }
  if (patch.relaysOut) {
    for (const [r, v] of Object.entries(patch.relaysOut)) {
      const id = `chkAntiPassRelayOUT_${r}`;
      await setCheckboxValue(page, id, v, fieldBudget);
      expectedFields.push({ kind: 'checked', id, checked: v });
    }
  }
  if (patch.resyncAllDevices !== undefined) {
    await setCheckboxValue(page, 'chkResyncAllDevices', patch.resyncAllDevices, fieldBudget);
    expectedFields.push({
      kind: 'checked',
      id: 'chkResyncAllDevices',
      checked: patch.resyncAllDevices,
    });
  }
  if (patch.enableResyncList !== undefined) {
    await setCheckboxValue(page, 'chkEnableResyncList', patch.enableResyncList, fieldBudget);
    expectedFields.push({
      kind: 'checked',
      id: 'chkEnableResyncList',
      checked: patch.enableResyncList,
    });
  }
  if (patch.resyncList) {
    for (let i = 0; i < 5; i++) {
      const idx = i + 1;
      const val = patch.resyncList[i] ?? '';
      await writeFormControl(
        page,
        { kind: 'input', id: `txtResyncList_${idx}`, value: val, unlockReadOnly: true },
        fieldBudget,
      );
      expectedFields.push({ kind: 'value', id: `txtResyncList_${idx}`, value: val });
    }
  }
  if (patch.resetFacilityCounter !== undefined) {
    await setCheckboxValue(
      page,
      'chkResetFacilityCounter',
      patch.resetFacilityCounter,
      fieldBudget,
    );
    expectedFields.push({
      kind: 'checked',
      id: 'chkResetFacilityCounter',
      checked: patch.resetFacilityCounter,
    });
  }
  if (patch.facilityCounter !== undefined) {
    await writeFormControl(
      page,
      {
        kind: 'input',
        id: 'txtFacilityCounter',
        value: patch.facilityCounter,
        unlockReadOnly: true,
      },
      fieldBudget,
    );
    expectedFields.push({ kind: 'value', id: 'txtFacilityCounter', value: patch.facilityCounter });
  }
  if (patch.enableScheduledResyncAll !== undefined) {
    await setCheckboxValue(
      page,
      'chkEnableScheduledResyncAll',
      patch.enableScheduledResyncAll,
      fieldBudget,
    );
    expectedFields.push({
      kind: 'checked',
      id: 'chkEnableScheduledResyncAll',
      checked: patch.enableScheduledResyncAll,
    });
  }
  if (patch.scheduledResyncDays) {
    for (const [prop, label] of DAY_ENTRIES) {
      const id = `chkEnableScheduledResync_${label}`;
      await setCheckboxValue(page, id, patch.scheduledResyncDays[prop], fieldBudget);
      expectedFields.push({ kind: 'checked', id, checked: patch.scheduledResyncDays[prop] });
    }
  }
  if (patch.scheduledResyncTime !== undefined) {
    await setInputValue(
      page,
      'txtEnableScheduledResyncTime',
      patch.scheduledResyncTime,
      fieldBudget,
    );
    expectedFields.push({
      kind: 'value',
      id: 'txtEnableScheduledResyncTime',
      value: patch.scheduledResyncTime,
    });
  }

  await dispatchWrite(
    page,
    { kind: 'click', locator: page.locator('#btn_AntiPassBack_Save') },
    toDispatchOptions(
      'clicking #btn_AntiPassBack_Save',
      { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
      options,
      {
        expectedSuccessMessage,
        finalCheck:
          expectedFields.length > 0
            ? { kind: 'form', screen: 'AntiPassBack', fields: expectedFields }
            : NO_FIELD_FINAL_CHECK,
      },
    ),
  );
}

/** Reads `ScheduledTransfers` systems and slot definitions (`A..D`) from an already loaded view. */
export async function readScheduledTransfersFromPage(
  page: Page,
  timeoutMs?: number,
  deadlineAt?: number,
): Promise<ScheduledTransfersData> {
  const rows = await readWebDataGrid(page, 'grdDataTransferSched', {
    columns: SCHED_REQUIRED_COLUMNS,
    nonNullColumns: SCHED_REQUIRED_COLUMNS,
    allPages: true,
    timeoutMs,
    deadlineAt,
  });
  const systems: ScheduledTransferSystem[] = rows.map((r) => ({
    entrySystemId: cellString(r.EntrySystemID),
    enabled: cellBoolean(r.Enabled, 'grdDataTransferSched', 'Enabled'),
    name: cellString(r.Name),
    schedA: cellBoolean(r.Sched_A, 'grdDataTransferSched', 'Sched_A'),
    schedB: cellBoolean(r.Sched_B, 'grdDataTransferSched', 'Sched_B'),
    schedC: cellBoolean(r.Sched_C, 'grdDataTransferSched', 'Sched_C'),
    schedD: cellBoolean(r.Sched_D, 'grdDataTransferSched', 'Sched_D'),
    lastActivity: r.LastActivity ? cellString(r.LastActivity) : null,
    modifiedSince: cellString(r.ModifiedSince),
    lastReceived: r.LastReceived ? cellString(r.LastReceived) : null,
  }));

  const slots: ScheduledTransferSlot[] = [];
  for (const s of SCHEDULE_SLOT_LETTERS) {
    const c = await readControls(
      page,
      {
        sun: { id: `chkDataTransferSched_${s}_Sun`, kind: 'checked' },
        mon: { id: `chkDataTransferSched_${s}_Mon`, kind: 'checked' },
        tue: { id: `chkDataTransferSched_${s}_Tue`, kind: 'checked' },
        wed: { id: `chkDataTransferSched_${s}_Wed`, kind: 'checked' },
        thu: { id: `chkDataTransferSched_${s}_Thu`, kind: 'checked' },
        fri: { id: `chkDataTransferSched_${s}_Fri`, kind: 'checked' },
        sat: { id: `chkDataTransferSched_${s}_Sat`, kind: 'checked' },
        sendData: { id: `chkDataTransferSched_${s}_SndDta`, kind: 'checked' },
        receiveTransactions: { id: `chkDataTransferSched_${s}_RcvTran`, kind: 'checked' },
        repeat: { id: `chkDataTransferSched_${s}_Repeat`, kind: 'checked' },
        time: { id: `txtDataTransferSched_${s}_Time`, kind: 'value' },
      },
      { screen: 'ScheduledTransfers', timeoutMs, deadlineAt },
    );
    slots.push({
      slot: s,
      days: {
        sun: c.sun,
        mon: c.mon,
        tue: c.tue,
        wed: c.wed,
        thu: c.thu,
        fri: c.fri,
        sat: c.sat,
      },
      sendData: c.sendData,
      receiveTransactions: c.receiveTransactions,
      repeat: c.repeat,
      time: c.time,
    });
  }

  return { systems, slots };
}

/** Reads `ScheduledTransfers` systems and slot definitions (`A..D`) for `entrySystemId`. */
export async function getScheduledTransfers(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { deadlineAt?: number },
): Promise<ScheduledTransfersData> {
  const page = session.getPage();
  await navigateScheduledTransfers(page, entrySystemId, {
    timeoutMs: session.timeoutMs,
    refresh: true,
    deadlineAt: options?.deadlineAt,
  });
  return readScheduledTransfersFromPage(page, session.timeoutMs, options?.deadlineAt);
}

/** Updates `ScheduledTransfers` enrollment flags and/or slot definitions for `entrySystemId`. */
export async function updateScheduledTransfers(
  session: DoorKingSession,
  entrySystemId: string,
  update: {
    systems?: Array<{
      entrySystemId: string;
      enabled?: boolean;
      schedA?: boolean;
      schedB?: boolean;
      schedC?: boolean;
      schedD?: boolean;
    }>;
    slots?: ScheduledTransferSlot[];
  },
  options?: WriteDispatchOptions,
): Promise<void> {
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    'scheduledTransfersSaved',
  );
  const page = session.getPage();
  await navigateScheduledTransfers(page, entrySystemId, {
    timeoutMs: session.timeoutMs,
    refresh: true,
    deadlineAt: options?.deadlineAt,
  });

  if (update.systems) {
    for (const sys of update.systems) {
      const pairs: ReadonlyArray<readonly [string, boolean | undefined]> = [
        ['Enabled', sys.enabled],
        ['Sched_A', sys.schedA],
        ['Sched_B', sys.schedB],
        ['Sched_C', sys.schedC],
        ['Sched_D', sys.schedD],
      ];
      for (const [col, val] of pairs) {
        if (val !== undefined) {
          await setGridCheckboxCell(
            page,
            'grdDataTransferSched',
            SCHED_SYSTEM_KEY,
            sys.entrySystemId,
            col,
            val,
            { commit: false, timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
          );
        }
      }
    }
    await dispatchWrite(
      page,
      { kind: 'commit', gridId: 'grdDataTransferSched' },
      toDispatchOptions(
        'committing grdDataTransferSched',
        { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
        options,
        {
          expectedSuccessMessage,
          finalCheck: {
            kind: 'form',
            screen: 'ScheduledTransfers',
            fields: [{ kind: 'editingCore', gridId: 'grdDataTransferSched' }],
          },
        },
      ),
    );
  }

  const slotBudget: PageBudget = {
    deadlineAt: options?.deadlineAt,
    timeoutMs: session.timeoutMs,
    action: 'updating ScheduledTransfers slots',
  };
  const expectedSlotFields: FormFieldExpectation[] = [];
  if (update.slots) {
    for (const s of update.slots) {
      const k = s.slot;
      for (const [prop, label] of DAY_ENTRIES) {
        const id = `chkDataTransferSched_${k}_${label}`;
        await setCheckboxValue(page, id, s.days[prop], slotBudget);
        expectedSlotFields.push({ kind: 'checked', id, checked: s.days[prop] });
      }
      await setCheckboxValue(page, `chkDataTransferSched_${k}_SndDta`, s.sendData, slotBudget);
      expectedSlotFields.push({
        kind: 'checked',
        id: `chkDataTransferSched_${k}_SndDta`,
        checked: s.sendData,
      });
      await setCheckboxValue(
        page,
        `chkDataTransferSched_${k}_RcvTran`,
        s.receiveTransactions,
        slotBudget,
      );
      expectedSlotFields.push({
        kind: 'checked',
        id: `chkDataTransferSched_${k}_RcvTran`,
        checked: s.receiveTransactions,
      });
      await setCheckboxValue(page, `chkDataTransferSched_${k}_Repeat`, s.repeat, slotBudget);
      expectedSlotFields.push({
        kind: 'checked',
        id: `chkDataTransferSched_${k}_Repeat`,
        checked: s.repeat,
      });
      const timeId = `txtDataTransferSched_${k}_Time`;
      const { currentTime } = await readControls(
        page,
        { currentTime: { id: timeId, kind: 'value' } },
        {
          screen: 'ScheduledTransfers',
          timeoutMs: session.timeoutMs,
          deadlineAt: options?.deadlineAt,
        },
      );
      if (s.time !== currentTime) {
        await setInputValue(page, timeId, s.time, slotBudget);
        expectedSlotFields.push({ kind: 'value', id: timeId, value: s.time });
      }
    }
  }

  await dispatchWrite(
    page,
    { kind: 'click', locator: page.locator('#btn_SchedTrans_Save') },
    toDispatchOptions(
      'clicking #btn_SchedTrans_Save',
      { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
      options,
      {
        expectedSuccessMessage,
        finalCheck:
          expectedSlotFields.length > 0
            ? { kind: 'form', screen: 'ScheduledTransfers', fields: expectedSlotFields }
            : NO_FIELD_FINAL_CHECK,
      },
    ),
  );
}

/**
 * Reads relays and Tracker expansion board state from an already loaded `Relays.aspx` page.
 * Fails closed if no relay rows exist, if a present relay lacks required controls, or if a
 * primary relay (`0..2`) lacks `txtRelayTime_{i}` or `chkRelayHoldOpen_{i}`.
 */
export async function readRelaysConfigFromPage(
  page: Page,
  budget: PageBudget = { timeoutMs: 30_000, action: 'reading Relays.aspx' },
): Promise<RelaysPageConfig> {
  const meta = await pageEvaluate(
    page,
    (maxRelay: number) => {
      const readOptionalCheckbox = (
        id: string,
      ): { present: boolean; checked: boolean; ok: boolean } => {
        const el = document.getElementById(id);
        if (!el) {
          return { present: false, checked: false, ok: true };
        }
        if (!(el instanceof HTMLInputElement) || el.type !== 'checkbox') {
          return { present: true, checked: false, ok: false };
        }
        return { present: true, checked: el.checked, ok: true };
      };
      const t1 = readOptionalCheckbox('chkAddlRelaysTracker_1');
      const t2 = readOptionalCheckbox('chkAddlRelaysTracker_2');
      const invalidIds: string[] = [];
      if (!t1.ok) {
        invalidIds.push('chkAddlRelaysTracker_1');
      }
      if (!t2.ok) {
        invalidIds.push('chkAddlRelaysTracker_2');
      }
      const indices: number[] = [];
      for (let i = 0; i <= maxRelay; i++) {
        if (document.getElementById(`txtRelayDescription_${i}`)) {
          indices.push(i);
        }
      }
      return { t1, t2, invalidIds, indices };
    },
    FIELD_LIMITS.relay.maxIndex,
    budget,
  );

  if (meta.invalidIds.length > 0) {
    throw new DkCloudIncompleteReadError(
      `Invalid Tracker control(s) on Relays.aspx: ${meta.invalidIds.join(', ')}.`,
      { missingIds: meta.invalidIds, screen: 'Relays.aspx' },
    );
  }
  if (meta.indices.length === 0) {
    throw new DkCloudIncompleteReadError('No relay rows found on Relays.aspx.', {
      missingIds: ['txtRelayDescription_0'],
      screen: 'Relays.aspx',
    });
  }

  const relays: RelayConfig[] = [];
  for (const i of meta.indices) {
    const row = await readControls(
      page,
      {
        header: { id: `txtRelay_${i}_Hdr`, kind: 'value' },
        description: { id: `txtRelayDescription_${i}`, kind: 'value' },
      },
      { screen: 'Relays.aspx', deadlineAt: budget.deadlineAt, timeoutMs: budget.timeoutMs },
    );
    let time: string;
    // Tracker rows have no hold-open indicator (3-10 verified 2027-01-01, 11-18 assumed the same).
    let holdOpen = false;
    if (i <= 2) {
      const primary = await readControls(
        page,
        {
          holdOpen: { id: `chkRelayHoldOpen_${i}`, kind: 'checked' },
          time: { id: `txtRelayTime_${i}`, kind: 'value' },
        },
        { screen: 'Relays.aspx', deadlineAt: budget.deadlineAt, timeoutMs: budget.timeoutMs },
      );
      holdOpen = primary.holdOpen;
      time = primary.time;
    } else {
      const optTime = await pageEvaluate(
        page,
        (idx: number) => {
          const el = document.getElementById(`txtRelayTime_${idx}`);
          if (!el) {
            return { ok: true, value: '' };
          }
          if (!(el instanceof HTMLInputElement)) {
            return { ok: false, value: '' };
          }
          return { ok: true, value: el.value };
        },
        i,
        budget,
      );
      if (!optTime.ok) {
        throw new DkCloudIncompleteReadError(
          `Invalid relay time control on Relays.aspx: txtRelayTime_${i}.`,
          { missingIds: [`txtRelayTime_${i}`], screen: 'Relays.aspx' },
        );
      }
      time = optTime.value;
    }
    relays.push({
      index: i,
      header: row.header,
      holdOpen,
      description: row.description,
      time,
    });
  }

  return {
    relays,
    tracker1Available: meta.t1.present,
    tracker1Enabled: meta.t1.checked,
    tracker2Available: meta.t2.present,
    tracker2Enabled: meta.t2.checked,
  };
}

/** Reads relays and Tracker expansion board availability/state from `Relays.aspx`. */
export async function getRelaysConfig(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { deadlineAt?: number },
): Promise<RelaysPageConfig> {
  const url = await session.buildPopupUrl('Relays.aspx', { id: entrySystemId });
  return withPopupPage(
    session.getContext(),
    url,
    '#txtRelayDescription_0',
    (popup, _remainingMs, popupDeadlineAt) =>
      readRelaysConfigFromPage(popup, {
        deadlineAt: popupDeadlineAt,
        action: 'reading Relays.aspx',
      }),
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/**
 * Sets a Tracker expansion board checkbox through `dispatchWrite`.
 * Requesting `false` when the control is absent counts as already
 * satisfied (the live portal hides Tracker 1/2 when the master switch is off),
 * while requesting `true` with no control throws {@link DkCloudIncompleteReadError}.
 */
async function setTrackerBoardState(
  popup: Page,
  boardIndex: 1 | 2,
  desired: boolean,
  startTimeoutMs: number,
  answerTimeoutMs: number,
  readDeadlineAt: number | undefined,
  options?: WriteDispatchOptions,
): Promise<void> {
  const id = `chkAddlRelaysTracker_${boardIndex}`;
  const locator = popup.locator(`#${id}`);
  const budget: PageBudget = {
    deadlineAt: readDeadlineAt,
    timeoutMs: startTimeoutMs,
    action: `checking #${id}`,
  };
  if ((await locatorCount(locator, budget)) === 0) {
    if (desired) {
      throw new DkCloudIncompleteReadError(
        `Tracker expansion board ${boardIndex} control "#${id}" is absent on Relays.aspx.`,
        { missingIds: [id], screen: 'Relays.aspx' },
      );
    }
    return;
  }
  const current = await locatorIsChecked(locator, budget);
  if (current === desired) {
    return;
  }
  await dispatchWrite(
    popup,
    { kind: 'click', locator },
    toDispatchOptions(`toggling #${id}`, { startTimeoutMs, answerTimeoutMs }, options, {
      expectedSuccessMessage: { selector: '#lblMsg', text: '' },
      finalCheck: NO_FIELD_FINAL_CHECK,
    }),
  );
}

/** Updates relays and optional Tracker expansion boards on `Relays.aspx`. */
export async function updateRelays(
  session: DoorKingSession,
  entrySystemId: string,
  relays: Array<Partial<RelayConfig> & { index: number }>,
  options: UpdateRelaysOptions & MutatorOptions<RelaysPageConfig> = {},
): Promise<void> {
  if (options.tracker1Enabled !== undefined) {
    assertTrackerSwitchContract(session.contract, 'tracker1');
  }
  if (options.tracker2Enabled !== undefined) {
    assertTrackerSwitchContract(session.contract, 'tracker2');
  }
  const expectedSuccessMessage = assertSuccessMessageContract(session.contract, 'relaysSaved');
  for (const r of relays) {
    assertRelayIndex(r.index);
    const hasValue =
      r.holdOpen !== undefined || r.description !== undefined || r.time !== undefined;
    if (hasValue && options.tracker2Enabled === false && r.index >= 3 && r.index <= 10) {
      throw new DkCloudValidationError(
        `Cannot set values on relay ${r.index} while Tracker board 2 is being switched off.`,
      );
    }
    if (hasValue && options.tracker1Enabled === false && r.index >= 11 && r.index <= 18) {
      throw new DkCloudValidationError(
        `Cannot set values on relay ${r.index} while Tracker board 1 is being switched off.`,
      );
    }
    assertMaxLength(`relay[${r.index}].description`, r.description, FIELD_LIMITS.relay.description);
    assertMaxLength(`relay[${r.index}].time`, r.time, FIELD_LIMITS.relay.timeDigits);
  }
  const url = await session.buildPopupUrl('Relays.aspx', { id: entrySystemId });
  await withPopupPage(
    session.getContext(),
    url,
    '#txtRelayDescription_0',
    async (popup, _remainingMs, popupDeadlineAt) => {
      if (options.verifyBefore !== undefined) {
        await options.verifyBefore(
          await readRelaysConfigFromPage(popup, {
            deadlineAt: popupDeadlineAt,
            action: 'reading Relays.aspx',
          }),
        );
      }
      // Settle every Tracker AutoPostBack before filling any relay field so postbacks cannot clobber edits.
      // Popup deadline bounds opening and the initial read only; each subsequent read, edit, and click
      // gets min(now + session timeout, step deadline).
      for (const board of [1, 2] as const) {
        const desired = board === 1 ? options.tracker1Enabled : options.tracker2Enabled;
        if (desired !== undefined) {
          await setTrackerBoardState(
            popup,
            board,
            desired,
            session.timeoutMs,
            session.timeoutMs,
            options.deadlineAt,
            options,
          );
        }
      }
      const expectedFields: FormFieldExpectation[] = [];
      const relayBudget: PageBudget = {
        deadlineAt: options.deadlineAt,
        timeoutMs: session.timeoutMs,
        action: 'updating Relays.aspx fields',
      };
      for (const r of relays) {
        if (r.holdOpen !== undefined) {
          await setCheckboxValue(popup, `chkRelayHoldOpen_${r.index}`, r.holdOpen, relayBudget);
          expectedFields.push({
            kind: 'checked',
            id: `chkRelayHoldOpen_${r.index}`,
            checked: r.holdOpen,
          });
        }
        if (r.description !== undefined) {
          await setInputValue(popup, `txtRelayDescription_${r.index}`, r.description, relayBudget);
          expectedFields.push({
            kind: 'value',
            id: `txtRelayDescription_${r.index}`,
            value: r.description,
          });
        }
        if (r.time !== undefined) {
          await setInputValue(popup, `txtRelayTime_${r.index}`, r.time, relayBudget);
          expectedFields.push({ kind: 'value', id: `txtRelayTime_${r.index}`, value: r.time });
        }
      }
      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnSave') },
        toDispatchOptions(
          'clicking #btnSave on Relays.aspx',
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          options,
          {
            expectedSuccessMessage,
            finalCheck:
              expectedFields.length > 0
                ? { kind: 'form', screen: 'Relays.aspx', fields: expectedFields }
                : NO_FIELD_FINAL_CHECK,
          },
        ),
      );
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options.deadlineAt },
  );
}

async function getRelayControlUrl(
  session: DoorKingSession,
  entrySystemId: string,
  entrySystem?: EntrySystem,
): Promise<string> {
  const sys = entrySystem ?? (await getEntrySystems(session)).find((s) => s.id === entrySystemId);
  if (!sys) {
    throw new DkCloudIncompleteReadError(`Entry system ${entrySystemId} not found.`);
  }
  const meta = await session.getSessionContext();
  return session.buildPopupUrl('RelayControl.aspx', {
    id: sys.id,
    mc: sys.masterCode,
    tz: meta.timezone,
    pn: sys.systemPhone,
  });
}

/** Reads live relay control state from an already loaded `RelayControl.aspx` page. */
async function readRelayControlFromPage(
  popup: Page,
  budgetOptions?: { deadlineAt?: number; timeoutMs?: number },
): Promise<RelayControlState> {
  const controls = await readControls(
    popup,
    {
      autoRefresh: { id: 'chkAutoRefresh', kind: 'checked' },
      message: { id: 'lblMsg', kind: 'text' },
    },
    {
      screen: 'RelayControl.aspx',
      deadlineAt: budgetOptions?.deadlineAt,
      timeoutMs: budgetOptions?.timeoutMs,
    },
  );

  const raw = await pageEvaluate(
    popup,
    () => {
      const missingIds: string[] = [];
      const actives = Array.from(
        document.querySelectorAll<HTMLInputElement>('input[id^="chkActive_"]'),
      );
      const relays = actives.map((a) => {
        const parts = a.id.split('_');
        const relayCode = parts[1] ?? '';
        const inactiveId = a.id.replace('chkActive_', 'chkInactive_');
        const inactive = document.getElementById(inactiveId);
        if (!(inactive instanceof HTMLInputElement) || inactive.type !== 'checkbox') {
          missingIds.push(inactiveId);
        }
        const rowText = a.closest('tr')?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
        return {
          relayCode,
          rowText,
          active: a.checked,
          inactive: inactive instanceof HTMLInputElement ? inactive.checked : false,
        };
      });
      return { missingIds, relays };
    },
    {
      deadlineAt: budgetOptions?.deadlineAt,
      timeoutMs: budgetOptions?.timeoutMs ?? 30_000,
      action: 'reading RelayControl.aspx',
    },
  );

  if (raw.missingIds.length > 0) {
    throw new DkCloudIncompleteReadError(
      `Missing required control(s) on RelayControl.aspx: ${raw.missingIds.join(', ')}.`,
      { missingIds: raw.missingIds, screen: 'RelayControl.aspx' },
    );
  }

  // Strip the literal relay code prefix without constructing a dynamic RegExp.
  return {
    relays: raw.relays.map((item) => {
      const description =
        item.relayCode !== '' && item.rowText.startsWith(item.relayCode)
          ? item.rowText.slice(item.relayCode.length).trim()
          : item.rowText.trim();
      return {
        relayCode: item.relayCode,
        description,
        active: item.active,
        inactive: item.inactive,
      };
    }),
    autoRefresh: controls.autoRefresh,
    message: controls.message || undefined,
  };
}

/** Reads live relay states from `RelayControl.aspx`. */
export async function getRelayControl(
  session: DoorKingSession,
  entrySystemId: string,
  entrySystem?: EntrySystem,
): Promise<RelayControlState> {
  const url = await getRelayControlUrl(session, entrySystemId, entrySystem);
  return withPopupPage(
    session.getContext(),
    url,
    '#chkAutoRefresh',
    (popup, _remainingMs, popupDeadlineAt) =>
      readRelayControlFromPage(popup, {
        deadlineAt: popupDeadlineAt,
        timeoutMs: session.timeoutMs,
      }),
    { timeoutMs: session.timeoutMs },
  );
}

/** Triggers relay check (`#btnCheck`) on `RelayControl.aspx`. */
export async function checkRelays(
  session: DoorKingSession,
  entrySystemId: string,
  options?: WriteDispatchOptions,
): Promise<RelayControlState> {
  const url = await getRelayControlUrl(session, entrySystemId);
  return withPopupPage(
    session.getContext(),
    url,
    '#chkAutoRefresh',
    async (popup) => {
      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnCheck') },
        toDispatchOptions(
          'clicking #btnCheck on RelayControl.aspx',
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          options,
          { deferMessageCheck: true, finalCheck: NO_FIELD_FINAL_CHECK },
        ),
      );
      return readRelayControlFromPage(popup, {
        deadlineAt: options?.deadlineAt,
        timeoutMs: session.timeoutMs,
      });
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/** Sets active/inactive relay states on `RelayControl.aspx`, dispatching `input`/`change` events. */
export async function setRelayControl(
  session: DoorKingSession,
  entrySystemId: string,
  commands: Array<{ relayCode: string; active: boolean }>,
  options?: WriteDispatchOptions,
): Promise<RelayControlState> {
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    'relayControlApplied',
  );
  const url = await getRelayControlUrl(session, entrySystemId);
  return withPopupPage(
    session.getContext(),
    url,
    '#chkAutoRefresh',
    async (popup) => {
      const expectedFields: FormFieldExpectation[] = [];
      for (const cmd of commands) {
        const code = cmd.relayCode.padStart(2, '0');
        const resolved = await writeFormControl(
          popup,
          { kind: 'relayPair', relayCode: code, active: cmd.active },
          {
            deadlineAt: options?.deadlineAt,
            timeoutMs: session.timeoutMs,
            action: `toggling relay ${code}`,
          },
          'RelayControl.aspx',
        );
        if (resolved?.kind !== 'relayPair') {
          throw new DkCloudIncompleteReadError(
            `Relay code "${code}" not found on RelayControl.aspx.`,
            { relayCode: code },
          );
        }
        expectedFields.push(
          { kind: 'checked', id: resolved.activeId, checked: cmd.active },
          { kind: 'checked', id: resolved.inactiveId, checked: !cmd.active },
        );
      }
      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnApply') },
        toDispatchOptions(
          'clicking #btnApply on RelayControl.aspx',
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          options,
          {
            expectedSuccessMessage,
            finalCheck:
              expectedFields.length > 0
                ? { kind: 'form', screen: 'RelayControl.aspx', fields: expectedFields }
                : NO_FIELD_FINAL_CHECK,
          },
        ),
      );
      return readRelayControlFromPage(popup, {
        deadlineAt: options?.deadlineAt,
        timeoutMs: session.timeoutMs,
      });
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/**
 * Reads mass-enabled device associations from an already loaded `DeviceAssociation.aspx` page,
 * continuing past sparse index gaps while requiring `txtFrom_i`/`txtTo_i` for each present row.
 */
export async function readDeviceAssociationsFromPage(
  page: Page,
  budget: PageBudget = { timeoutMs: 30_000, action: 'reading DeviceAssociation.aspx' },
): Promise<DeviceAssociationEntry[]> {
  const presentIndices = await pageEvaluate(
    page,
    () => {
      const indices: number[] = [];
      for (let i = 0; i < 20; i++) {
        if (document.getElementById(`txtDevice_${i}`)) {
          indices.push(i);
        }
      }
      return indices;
    },
    budget,
  );

  const entries: DeviceAssociationEntry[] = [];
  for (const i of presentIndices) {
    const row = await readControls(
      page,
      {
        device: { id: `txtDevice_${i}`, kind: 'value' },
        from: { id: `txtFrom_${i}`, kind: 'value' },
        to: { id: `txtTo_${i}`, kind: 'value' },
      },
      {
        screen: 'DeviceAssociation.aspx',
        deadlineAt: budget.deadlineAt,
        timeoutMs: budget.timeoutMs,
      },
    );
    entries.push({ index: i, ...row });
  }
  return entries;
}

/** Reads mass-enabled device associations, continuing past index gaps. */
export async function getDeviceAssociations(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { deadlineAt?: number },
): Promise<DeviceAssociationEntry[]> {
  const url = await session.buildPopupUrl('DeviceAssociation.aspx', { id: entrySystemId });
  return withPopupPage(
    session.getContext(),
    url,
    '#btnSave',
    (popup, _remainingMs, popupDeadlineAt) =>
      readDeviceAssociationsFromPage(popup, {
        deadlineAt: popupDeadlineAt,
        timeoutMs: session.timeoutMs,
        action: 'reading DeviceAssociation.aspx',
      }),
    {
      timeoutMs: session.timeoutMs,
      deadlineAt: options?.deadlineAt,
    },
  );
}

/** Updates mass-enabled device associations on `DeviceAssociation.aspx`. */
export async function updateDeviceAssociations(
  session: DoorKingSession,
  entrySystemId: string,
  entries: DeviceAssociationEntry[],
  options?: WriteDispatchOptions,
): Promise<void> {
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    'deviceAssociationsSaved',
  );
  for (const e of entries) {
    assertMaxLength(
      `deviceAssociation[${e.index}].device`,
      e.device,
      FIELD_LIMITS.deviceAssociation.device,
    );
    assertMaxLength(
      `deviceAssociation[${e.index}].from`,
      e.from,
      FIELD_LIMITS.deviceAssociation.range,
    );
    assertMaxLength(`deviceAssociation[${e.index}].to`, e.to, FIELD_LIMITS.deviceAssociation.range);
  }
  const url = await session.buildPopupUrl('DeviceAssociation.aspx', { id: entrySystemId });
  await withPopupPage(
    session.getContext(),
    url,
    '#btnSave',
    async (popup) => {
      const assocBudget: PageBudget = {
        deadlineAt: options?.deadlineAt,
        timeoutMs: session.timeoutMs,
        action: 'updating DeviceAssociation.aspx',
      };
      const expectedFields: FormFieldExpectation[] = [];
      for (const e of entries) {
        await setInputValue(popup, `txtDevice_${e.index}`, e.device, assocBudget);
        await setInputValue(popup, `txtFrom_${e.index}`, e.from, assocBudget);
        await setInputValue(popup, `txtTo_${e.index}`, e.to, assocBudget);
        expectedFields.push(
          { kind: 'value', id: `txtDevice_${e.index}`, value: e.device },
          { kind: 'value', id: `txtFrom_${e.index}`, value: e.from },
          { kind: 'value', id: `txtTo_${e.index}`, value: e.to },
        );
      }
      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnSave') },
        toDispatchOptions(
          'clicking #btnSave on DeviceAssociation.aspx',
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          options,
          {
            expectedSuccessMessage,
            finalCheck:
              expectedFields.length > 0
                ? { kind: 'form', screen: 'DeviceAssociation.aspx', fields: expectedFields }
                : NO_FIELD_FINAL_CHECK,
          },
        ),
      );
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/** Reads facility codes from an already loaded `FacilityCodes.aspx` page. */
async function readFacilityCodesFromPage(
  page: Page,
  budgetOptions?: { deadlineAt?: number; timeoutMs?: number },
): Promise<FacilityCodesConfig> {
  const { enabled } = await readControls(
    page,
    { enabled: { id: 'chkEnableFacilityCode', kind: 'checked' } },
    {
      screen: 'FacilityCodes.aspx',
      deadlineAt: budgetOptions?.deadlineAt,
      timeoutMs: budgetOptions?.timeoutMs,
    },
  );
  const result = await pageEvaluate(
    page,
    () => {
      const invalidIds: string[] = [];
      const codes: Array<{ index: number; value: string }> = [];
      for (let i = 1; i <= 10; i++) {
        const id = `txtFC_${i}`;
        const el = document.getElementById(id);
        if (!el) {
          continue;
        }
        if (!(el instanceof HTMLInputElement)) {
          invalidIds.push(id);
          continue;
        }
        codes.push({ index: i, value: el.value });
      }
      return { invalidIds, codes };
    },
    {
      deadlineAt: budgetOptions?.deadlineAt,
      timeoutMs: budgetOptions?.timeoutMs ?? 30_000,
      action: 'reading FacilityCodes.aspx',
    },
  );
  if (result.invalidIds.length > 0) {
    throw new DkCloudIncompleteReadError(
      `Invalid facility code control(s) on FacilityCodes.aspx: ${result.invalidIds.join(', ')}.`,
      { missingIds: result.invalidIds, screen: 'FacilityCodes.aspx' },
    );
  }
  return { enabled, codes: result.codes };
}

/** Reads facility codes from `FacilityCodes.aspx`. */
export async function getFacilityCodes(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { deadlineAt?: number },
): Promise<FacilityCodesConfig> {
  const url = await session.buildPopupUrl('FacilityCodes.aspx', { id: entrySystemId });
  return withPopupPage(
    session.getContext(),
    url,
    '#chkEnableFacilityCode',
    (popup, _remainingMs, popupDeadlineAt) =>
      readFacilityCodesFromPage(popup, {
        deadlineAt: popupDeadlineAt,
        timeoutMs: session.timeoutMs,
      }),
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/** Updates facility codes on `FacilityCodes.aspx`. */
export async function updateFacilityCodes(
  session: DoorKingSession,
  entrySystemId: string,
  config: Partial<FacilityCodesConfig>,
  options?: MutatorOptions<FacilityCodesConfig>,
): Promise<void> {
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    'facilityCodesSaved',
  );
  if (config.codes) {
    for (const c of config.codes) {
      assertMaxLength(
        `facilityCode[${c.index}]`,
        c.value.trim(),
        FIELD_LIMITS.facilityCode.codeDigits,
      );
    }
  }
  const url = await session.buildPopupUrl('FacilityCodes.aspx', { id: entrySystemId });
  await withPopupPage(
    session.getContext(),
    url,
    '#chkEnableFacilityCode',
    async (popup, _remainingMs, popupDeadlineAt) => {
      const current = await readFacilityCodesFromPage(popup, {
        deadlineAt: popupDeadlineAt,
        timeoutMs: session.timeoutMs,
      });
      if (options?.verifyBefore !== undefined) {
        await options.verifyBefore(current);
      }
      if (config.enabled !== undefined && current.enabled !== config.enabled) {
        await dispatchWrite(
          popup,
          { kind: 'click', locator: popup.locator('#chkEnableFacilityCode') },
          toDispatchOptions(
            'toggling #chkEnableFacilityCode',
            { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
            options,
            { expectedSuccessMessage, finalCheck: NO_FIELD_FINAL_CHECK },
          ),
        );
      }
      const expectedFields: FormFieldExpectation[] = [];
      if (config.codes) {
        for (const c of config.codes) {
          const padded = c.value.trim() ? c.value.trim().padStart(3, '0') : '';
          await setInputValue(popup, `txtFC_${c.index}`, padded, {
            deadlineAt: options?.deadlineAt,
            timeoutMs: session.timeoutMs,
            action: 'setting facility code',
          });
          expectedFields.push({ kind: 'value', id: `txtFC_${c.index}`, value: padded });
        }
      }
      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnSave') },
        toDispatchOptions(
          'clicking #btnSave on FacilityCodes.aspx',
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          options,
          {
            expectedSuccessMessage,
            finalCheck:
              expectedFields.length > 0
                ? { kind: 'form', screen: 'FacilityCodes.aspx', fields: expectedFields }
                : NO_FIELD_FINAL_CHECK,
          },
        ),
      );
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/**
 * Reads holiday schedule entries from an already loaded `HolidaySchedule.aspx` page,
 * continuing past sparse index gaps while requiring `ddlMonth_i`/`ddlDay_i` for each present row.
 */
export async function readHolidayScheduleFromPage(
  page: Page,
  budgetOptions?: { deadlineAt?: number; timeoutMs?: number },
): Promise<HolidayScheduleConfig> {
  const readOpts = {
    screen: 'HolidaySchedule.aspx',
    deadlineAt: budgetOptions?.deadlineAt,
    timeoutMs: budgetOptions?.timeoutMs,
  };
  const { holidaysForSecurityLevels } = await readControls(
    page,
    { holidaysForSecurityLevels: { id: 'chkHolidaysForSecurityLevels', kind: 'checked' } },
    readOpts,
  );
  const presentSeqs = await pageEvaluate(
    page,
    () => {
      const seqs: number[] = [];
      for (let i = 1; i <= 40; i++) {
        if (document.getElementById(`txtHoliday_${i}`)) {
          seqs.push(i);
        }
      }
      return seqs;
    },
    {
      deadlineAt: budgetOptions?.deadlineAt,
      timeoutMs: budgetOptions?.timeoutMs ?? 30_000,
      action: 'reading HolidaySchedule.aspx',
    },
  );

  const holidays: HolidayEntry[] = [];
  for (const seq of presentSeqs) {
    const row = await readControls(
      page,
      {
        name: { id: `txtHoliday_${seq}`, kind: 'value' },
        month: { id: `ddlMonth_${seq}`, kind: 'value' },
        day: { id: `ddlDay_${seq}`, kind: 'value' },
      },
      readOpts,
    );
    holidays.push({ seq, ...row });
  }
  return { holidaysForSecurityLevels, holidays };
}

/** Reads holiday schedule entries, continuing past index gaps. */
export async function getHolidaySchedule(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { deadlineAt?: number },
): Promise<HolidayScheduleConfig> {
  const url = await session.buildPopupUrl('HolidaySchedule.aspx', { id: entrySystemId });
  return withPopupPage(
    session.getContext(),
    url,
    '#chkHolidaysForSecurityLevels',
    (popup, _remainingMs, popupDeadlineAt) =>
      readHolidayScheduleFromPage(popup, {
        deadlineAt: popupDeadlineAt,
        timeoutMs: session.timeoutMs,
      }),
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/** Updates holiday entries and/or `holidaysForSecurityLevels` on `HolidaySchedule.aspx`. */
export async function updateHolidaySchedule(
  session: DoorKingSession,
  entrySystemId: string,
  update: HolidayEntry[] | Partial<HolidayScheduleConfig>,
  options?: MutatorOptions<HolidayScheduleConfig>,
): Promise<void> {
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    'holidayScheduleSaved',
  );
  const holidays = Array.isArray(update) ? update : (update.holidays ?? []);
  const holidaysForSecurityLevels = Array.isArray(update)
    ? undefined
    : update.holidaysForSecurityLevels;

  for (const h of holidays) {
    assertHolidaySeq(h.seq);
    assertMaxLength(`holiday[${h.seq}].name`, h.name, FIELD_LIMITS.holiday.name);
  }
  const url = await session.buildPopupUrl('HolidaySchedule.aspx', { id: entrySystemId });
  await withPopupPage(
    session.getContext(),
    url,
    '#chkHolidaysForSecurityLevels',
    async (popup, _remainingMs, popupDeadlineAt) => {
      const current = await readHolidayScheduleFromPage(popup, {
        deadlineAt: popupDeadlineAt,
        timeoutMs: session.timeoutMs,
      });
      if (options?.verifyBefore !== undefined) {
        await options.verifyBefore(current);
      }
      if (
        holidaysForSecurityLevels !== undefined &&
        current.holidaysForSecurityLevels !== holidaysForSecurityLevels
      ) {
        const expectedConfirm = assertHolidayToggleContract(session.contract);
        const toggle = popup.locator('#chkHolidaysForSecurityLevels');
        let confirmText: string | undefined;
        let finalCheck = NO_FIELD_FINAL_CHECK;
        if (expectedConfirm.kind === 'function') {
          const checkBudget: PageBudget = {
            deadlineAt: options?.deadlineAt,
            timeoutMs: session.timeoutMs,
            action: 'verifying holiday toggle handler before click',
          };
          const liveHandler = await pageEvaluate(
            popup,
            (fnName: string) => {
              const el = document.getElementById('chkHolidaysForSecurityLevels');
              const fn = (window as unknown as Record<string, unknown>)[fnName];
              return {
                onclick: el?.getAttribute('onclick') ?? null,
                fnSource: typeof fn === 'function' ? Function.prototype.toString.call(fn) : null,
              };
            },
            expectedConfirm.functionName,
            checkBudget,
          );
          const match =
            liveHandler.onclick !== null
              ? HOLIDAY_TOGGLE_ONCLICK_PATTERN.exec(liveHandler.onclick.trim())
              : null;
          const callsFn = match !== null && match[1] === expectedConfirm.functionName;
          const prompt =
            liveHandler.fnSource !== null ? extractConfirmPrompt(liveHandler.fnSource) : null;
          if (!callsFn || prompt === null || !expectedConfirm.enableConfirmPattern.test(prompt)) {
            throw new DkCloudIncompleteReadError(
              'Holiday toggle handler or confirmation wording does not match the portal contract.',
              { reason: 'unexpected_confirm_text', selector: '#chkHolidaysForSecurityLevels' },
            );
          }
          confirmText = holidaysForSecurityLevels ? prompt : undefined;
          finalCheck = {
            kind: 'holidayToggle',
            elementId: 'chkHolidaysForSecurityLevels',
            functionName: expectedConfirm.functionName,
            expectedPrompt: prompt,
          };
        } else {
          confirmText = await verifyOnclickConfirmContract(
            toggle,
            expectedConfirm,
            '#chkHolidaysForSecurityLevels',
            { deadlineAt: options?.deadlineAt, timeoutMs: session.timeoutMs },
          );
        }
        await dispatchWrite(
          popup,
          { kind: 'click', locator: toggle },
          toDispatchOptions(
            'toggling #chkHolidaysForSecurityLevels',
            { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
            options,
            {
              expectedSuccessMessage: assertSuccessMessageContract(
                session.contract,
                'holidayToggleSaved',
              ),
              finalCheck,
              ...(confirmText !== undefined ? { confirmText } : {}),
            },
          ),
        );
        const checkedAfter = await locatorIsChecked(toggle, {
          deadlineAt: options?.deadlineAt,
          timeoutMs: session.timeoutMs,
          action: 'reading back #chkHolidaysForSecurityLevels',
          markOnPreExpiry: true,
        });
        if (checkedAfter !== holidaysForSecurityLevels) {
          throw new DkCloudTransportError(
            `#chkHolidaysForSecurityLevels read back as ${String(checkedAfter)}, expected ${String(holidaysForSecurityLevels)}.`,
            { screen: 'HolidaySchedule.aspx', reason: 'holiday_toggle_mismatch' },
          );
        }
      }
      const expectedFields: FormFieldExpectation[] = [];
      for (const h of holidays) {
        const monthVal = h.month.trim() ? h.month.trim().padStart(2, '0') : '';
        const dayVal = h.day.trim() ? h.day.trim().padStart(2, '0') : '';
        const holBudget: PageBudget = {
          deadlineAt: options?.deadlineAt,
          timeoutMs: session.timeoutMs,
          action: 'updating HolidaySchedule.aspx',
        };
        await setInputValue(popup, `txtHoliday_${h.seq}`, h.name, holBudget);
        expectedFields.push({ kind: 'value', id: `txtHoliday_${h.seq}`, value: h.name });
        await writeFormControl(
          popup,
          { kind: 'holidayDate', seq: h.seq, month: monthVal, day: dayVal },
          holBudget,
          'HolidaySchedule.aspx',
        );
        expectedFields.push({ kind: 'value', id: `ddlMonth_${h.seq}`, value: monthVal });
        if (monthVal !== '' && dayVal !== '') {
          expectedFields.push({ kind: 'value', id: `ddlDay_${h.seq}`, value: dayVal });
        }
      }
      await pageEvaluate(
        popup,
        () => {
          const orig = window.setSecurityLevelHdr;
          window.setSecurityLevelHdr = () => {
            if (window.opener && orig) {
              orig();
            }
          };
        },
        {
          deadlineAt: options?.deadlineAt,
          timeoutMs: session.timeoutMs,
          action: 'guarding HolidaySchedule opener callback',
        },
      );
      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnSave') },
        toDispatchOptions(
          'clicking #btnSave on HolidaySchedule.aspx',
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          options,
          {
            expectedSuccessMessage,
            finalCheck:
              expectedFields.length > 0
                ? {
                    kind: 'form',
                    screen: 'HolidaySchedule.aspx',
                    fields: expectedFields,
                  }
                : NO_FIELD_FINAL_CHECK,
          },
        ),
      );
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

const SYS_MSG_MODE_CONTROLS = {
  singleLine: { id: 'rblLines_0', kind: 'checked' },
  eightLine: { id: 'rblLines_1', kind: 'checked' },
} as const;

const SYS_MSG_SINGLE_CONTROLS = {
  singleLineMessage: { id: 'txtSingleLineMessage', kind: 'value' },
  singleLineInstructions: { id: 'txtSingleLineInstructions', kind: 'value' },
} as const;

const SYS_MSG_EIGHT_CONTROLS = {
  m1: { id: 'txt8LineMsg1', kind: 'value' },
  m2: { id: 'txt8LineMsg2', kind: 'value' },
  m3: { id: 'txt8LineMsg3', kind: 'value' },
  m4: { id: 'txt8LineMsg4', kind: 'value' },
  i1: { id: 'txt8LineInstr1', kind: 'value' },
  i2: { id: 'txt8LineInstr2', kind: 'value' },
  i3: { id: 'txt8LineInstr3', kind: 'value' },
  i4: { id: 'txt8LineInstr4', kind: 'value' },
} as const;

/**
 * Reads `SysMsg.aspx` from an already loaded page, returning the active mode plus
 * both single-line and 8-line text sets. When the inactive set is not rendered on
 * the page, switches to its mode radio (which only swaps rendered fields and saves
 * nothing), reads it, switches back, and verifies the active mode was restored.
 */
export async function readSystemMessageFromPage(
  page: Page,
  options?: { timeoutMs?: number; deadlineAt?: number },
): Promise<SystemMessageConfig> {
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const deadlineAt = options?.deadlineAt;
  const readOpts = { screen: 'SysMsg.aspx', timeoutMs, deadlineAt };

  const modeFlags = await readControls(page, SYS_MSG_MODE_CONTROLS, readOpts);
  if (modeFlags.singleLine === modeFlags.eightLine) {
    throw new DkCloudIncompleteReadError(
      'SysMsg.aspx mode radio buttons are in an indeterminate state.',
      { missingIds: ['rblLines_0', 'rblLines_1'], screen: 'SysMsg.aspx' },
    );
  }
  const mode: SystemMessageConfig['mode'] = modeFlags.eightLine ? '8 Line' : 'Single Line';
  const otherMode: SystemMessageConfig['mode'] = mode === '8 Line' ? 'Single Line' : '8 Line';
  const otherIds: string[] =
    mode === '8 Line'
      ? Object.values(SYS_MSG_SINGLE_CONTROLS).map((c) => c.id)
      : Object.values(SYS_MSG_EIGHT_CONTROLS).map((c) => c.id);
  const otherRadio = mode === '8 Line' ? '#rblLines_0' : '#rblLines_1';
  const origRadio = mode === '8 Line' ? '#rblLines_1' : '#rblLines_0';

  const readEight = async (): Promise<
    Pick<SystemMessageConfig, 'eightLineMessages' | 'eightLineInstructions'>
  > => {
    const c = await readControls(page, SYS_MSG_EIGHT_CONTROLS, readOpts);
    return {
      eightLineMessages: [c.m1, c.m2, c.m3, c.m4],
      eightLineInstructions: [c.i1, c.i2, c.i3, c.i4],
    };
  };

  const switchMode = async (
    selector: string,
    target: SystemMessageConfig['mode'],
  ): Promise<void> => {
    assertWithinDeadline(deadlineAt, `switching SysMsg.aspx to ${target}`);
    await waitForAsyncPostBack(
      page,
      () =>
        pageClick(page, selector, {
          deadlineAt,
          timeoutMs,
          action: `switching SysMsg.aspx to ${target}`,
        }),
      { timeoutMs, deadlineAt },
    );
  };

  const readInactive = async <T>(
    readFn: () => Promise<T>,
  ): Promise<{ value: T; switched: boolean }> => {
    const hasOtherSet = await pageEvaluate(
      page,
      (ids: string[]) => ids.every((id) => document.getElementById(id) !== null),
      otherIds,
      { deadlineAt, timeoutMs, action: 'checking SysMsg.aspx fields' },
    );
    if (hasOtherSet) {
      return { value: await readFn(), switched: false };
    }
    await switchMode(otherRadio, otherMode);
    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, value: await readFn() };
    } catch (error) {
      outcome = { ok: false, error };
    }
    if (!outcome.ok) {
      if (!isPageUnusable(page) && (deadlineAt === undefined || Date.now() < deadlineAt)) {
        await switchMode(origRadio, mode).catch(() => undefined);
      }
      throw outcome.error;
    }
    await switchMode(origRadio, mode);
    const restored = await readControls(page, SYS_MSG_MODE_CONTROLS, readOpts);
    if (
      restored.singleLine !== modeFlags.singleLine ||
      restored.eightLine !== modeFlags.eightLine
    ) {
      throw new DkCloudIncompleteReadError(
        `SysMsg.aspx did not restore mode "${mode}" after reading inactive fields.`,
        { expectedMode: mode, screen: 'SysMsg.aspx' },
      );
    }
    return { value: outcome.value, switched: true };
  };

  if (mode === '8 Line') {
    const eight = await readEight();
    const single = await readInactive(() => readControls(page, SYS_MSG_SINGLE_CONTROLS, readOpts));
    const finalEight = single.switched ? await readEight() : eight;
    return { mode, ...single.value, ...finalEight };
  }
  const single = await readControls(page, SYS_MSG_SINGLE_CONTROLS, readOpts);
  const eight = await readInactive(readEight);
  const finalSingle = eight.switched
    ? await readControls(page, SYS_MSG_SINGLE_CONTROLS, readOpts)
    : single;
  return { mode, ...finalSingle, ...eight.value };
}

/**
 * Reads `SysMsg.aspx` returning its active mode and both text sets (single-line
 * and the two groups of four 8-line inputs: `txt8LineMsg1..4` and `txt8LineInstr1..4`).
 * Never clicks any save control.
 */
export async function getSystemMessage(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { deadlineAt?: number },
): Promise<SystemMessageConfig> {
  const url = await session.buildPopupUrl('SysMsg.aspx', { id: entrySystemId });
  return withPopupPage(
    session.getContext(),
    url,
    '#rblLines_0',
    (popup, _remainingMs, popupDeadlineAt) =>
      readSystemMessageFromPage(popup, {
        timeoutMs: session.timeoutMs,
        deadlineAt: popupDeadlineAt,
      }),
    {
      timeoutMs: session.timeoutMs,
      deadlineAt: options?.deadlineAt,
    },
  );
}

function validateSystemMessageUpdate(config: SystemMessageUpdate): void {
  const raw = config as Record<string, unknown>;
  if (config.mode === 'Single Line') {
    if (raw.eightLineMessages !== undefined || raw.eightLineInstructions !== undefined) {
      throw new DkCloudValidationError(
        'Cannot supply 8 Line system message fields with mode "Single Line".',
        { requestedMode: config.mode },
      );
    }
    assertMaxLength(
      'systemMessage.singleLineMessage',
      config.singleLineMessage,
      FIELD_LIMITS.systemMessage.singleLineMessage,
    );
    assertMaxLength(
      'systemMessage.singleLineInstructions',
      config.singleLineInstructions,
      FIELD_LIMITS.systemMessage.singleLineInstructions,
    );
    return;
  }
  if (raw.singleLineMessage !== undefined || raw.singleLineInstructions !== undefined) {
    throw new DkCloudValidationError(
      'Cannot supply Single Line system message fields with mode "8 Line".',
      { requestedMode: config.mode },
    );
  }
  if (config.eightLineMessages) {
    for (let i = 0; i < 4; i++) {
      assertMaxLength(
        `systemMessage.eightLineMessages[${i}]`,
        config.eightLineMessages[i],
        FIELD_LIMITS.systemMessage.eightLineMax,
      );
    }
  }
  if (config.eightLineInstructions) {
    for (let i = 0; i < 4; i++) {
      assertMaxLength(
        `systemMessage.eightLineInstructions[${i}]`,
        config.eightLineInstructions[i],
        FIELD_LIMITS.systemMessage.eightLineMax,
      );
    }
  }
}

/**
 * Updates `SysMsg.aspx` using a mode-discriminated payload WITHOUT ever implicitly
 * switching between `'Single Line'` and `'8 Line'` display modes.
 */
export async function updateSystemMessage(
  session: DoorKingSession,
  entrySystemId: string,
  config: SystemMessageUpdate,
  options?: MutatorOptions<SystemMessageConfig>,
): Promise<void> {
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    'systemMessageSaved',
  );
  validateSystemMessageUpdate(config);

  const url = await session.buildPopupUrl('SysMsg.aspx', { id: entrySystemId });
  await withPopupPage(
    session.getContext(),
    url,
    '#rblLines_0',
    async (popup, _remainingMs, popupDeadlineAt) => {
      const current = await readSystemMessageFromPage(popup, {
        timeoutMs: session.timeoutMs,
        deadlineAt: popupDeadlineAt,
      });
      if (config.mode !== current.mode) {
        throw new DkCloudValidationError(
          `Cannot implicitly switch SysMsg display mode from "${current.mode}" to "${config.mode}".`,
          { currentMode: current.mode, requestedMode: config.mode },
        );
      }
      if (options?.verifyBefore !== undefined) {
        await options.verifyBefore(current);
      }

      const msgBudget: PageBudget = {
        deadlineAt: options?.deadlineAt,
        timeoutMs: session.timeoutMs,
        action: 'updating SysMsg.aspx',
      };
      const expectedFields: FormFieldExpectation[] = [];
      if (config.mode === '8 Line') {
        if (config.eightLineMessages) {
          for (let i = 0; i < 4; i++) {
            const val = config.eightLineMessages[i] ?? '';
            await setInputValue(popup, `txt8LineMsg${i + 1}`, val, msgBudget);
            expectedFields.push({ kind: 'value', id: `txt8LineMsg${i + 1}`, value: val });
          }
        }
        if (config.eightLineInstructions) {
          for (let i = 0; i < 4; i++) {
            const val = config.eightLineInstructions[i] ?? '';
            await setInputValue(popup, `txt8LineInstr${i + 1}`, val, msgBudget);
            expectedFields.push({ kind: 'value', id: `txt8LineInstr${i + 1}`, value: val });
          }
        }
      } else {
        if (config.singleLineMessage !== undefined) {
          await setInputValue(popup, 'txtSingleLineMessage', config.singleLineMessage, msgBudget);
          expectedFields.push({
            kind: 'value',
            id: 'txtSingleLineMessage',
            value: config.singleLineMessage,
          });
        }
        if (config.singleLineInstructions !== undefined) {
          await setInputValue(
            popup,
            'txtSingleLineInstructions',
            config.singleLineInstructions,
            msgBudget,
          );
          expectedFields.push({
            kind: 'value',
            id: 'txtSingleLineInstructions',
            value: config.singleLineInstructions,
          });
        }
      }

      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnSave') },
        toDispatchOptions(
          'clicking #btnSave on SysMsg.aspx',
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          options,
          {
            expectedSuccessMessage,
            finalCheck:
              expectedFields.length > 0
                ? { kind: 'form', screen: 'SysMsg.aspx', fields: expectedFields }
                : NO_FIELD_FINAL_CHECK,
          },
        ),
      );
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/** Reads the relay-to-elevator permission matrix from an already loaded `RelayElevator.aspx` page. */
async function readRelayElevatorFromPage(
  page: Page,
  budgetOptions?: { deadlineAt?: number; timeoutMs?: number },
): Promise<RelayElevatorMatrix> {
  const { matrix, count } = await pageEvaluate(
    page,
    () => {
      const result: Record<number, Record<number, boolean>> = {};
      let boxCount = 0;
      const boxes = Array.from(
        document.querySelectorAll<HTMLInputElement>('input[type="checkbox"][id^="chk_"]'),
      );
      for (const b of boxes) {
        const m = /^chk_(\d+)_(\d+)$/.exec(b.id);
        if (!m) {
          continue;
        }
        const relay = Number(m[1]);
        const elev = Number(m[2]);
        const row = (result[relay] ??= {});
        row[elev] = b.checked;
        boxCount += 1;
      }
      return { matrix: result, count: boxCount };
    },
    {
      deadlineAt: budgetOptions?.deadlineAt,
      timeoutMs: budgetOptions?.timeoutMs ?? 30_000,
      action: 'reading RelayElevator.aspx',
    },
  );
  if (count === 0) {
    throw new DkCloudIncompleteReadError(
      'No relay-elevator checkboxes found on RelayElevator.aspx.',
      { missingIds: ['chk_0_1'], screen: 'RelayElevator.aspx' },
    );
  }
  const missingIds: string[] = [];
  for (let r = 0; r <= FIELD_LIMITS.relay.maxIndex; r++) {
    const row = matrix[r];
    for (let e = 1; e <= 8; e++) {
      if (row === undefined || !Object.hasOwn(row, e)) {
        missingIds.push(`chk_${r}_${e}`);
      }
    }
  }
  if (missingIds.length > 0) {
    throw new DkCloudIncompleteReadError(
      `Missing required checkbox control(s) on RelayElevator.aspx: ${missingIds.join(', ')}.`,
      { missingIds, screen: 'RelayElevator.aspx' },
    );
  }
  return { matrix };
}

/** Reads the relay-to-elevator permission matrix from `RelayElevator.aspx`. */
export async function getRelayElevator(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { deadlineAt?: number },
): Promise<RelayElevatorMatrix> {
  const url = await session.buildPopupUrl('RelayElevator.aspx', { id: entrySystemId });
  return withPopupPage(
    session.getContext(),
    url,
    '#btnSave',
    (popup, _remainingMs, popupDeadlineAt) =>
      readRelayElevatorFromPage(popup, {
        deadlineAt: popupDeadlineAt,
        timeoutMs: session.timeoutMs,
      }),
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/** Updates the relay-to-elevator permission matrix on `RelayElevator.aspx`. */
export async function updateRelayElevator(
  session: DoorKingSession,
  entrySystemId: string,
  data: RelayElevatorMatrix,
  options?: MutatorOptions<RelayElevatorMatrix>,
): Promise<void> {
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    'relayElevatorSaved',
  );
  const url = await session.buildPopupUrl('RelayElevator.aspx', { id: entrySystemId });
  await withPopupPage(
    session.getContext(),
    url,
    '#btnSave',
    async (popup, _remainingMs, popupDeadlineAt) => {
      if (options?.verifyBefore !== undefined) {
        await options.verifyBefore(
          await readRelayElevatorFromPage(popup, {
            deadlineAt: popupDeadlineAt,
            timeoutMs: session.timeoutMs,
          }),
        );
      }
      const elevBudget: PageBudget = {
        deadlineAt: options?.deadlineAt,
        timeoutMs: session.timeoutMs,
        action: 'updating RelayElevator.aspx',
      };
      const expectedFields: FormFieldExpectation[] = [];
      for (const [relay, elevs] of Object.entries(data.matrix)) {
        for (const [elev, checked] of Object.entries(elevs)) {
          const id = `chk_${relay}_${elev}`;
          await setCheckboxValue(popup, id, checked, elevBudget);
          expectedFields.push({ kind: 'checked', id, checked });
        }
      }
      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnSave') },
        toDispatchOptions(
          'clicking #btnSave on RelayElevator.aspx',
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          options,
          {
            expectedSuccessMessage,
            finalCheck:
              expectedFields.length > 0
                ? { kind: 'form', screen: 'RelayElevator.aspx', fields: expectedFields }
                : NO_FIELD_FINAL_CHECK,
          },
        ),
      );
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/**
 * Reads elevator reference rows from an already loaded `ElevatorReference.aspx` page,
 * continuing past sparse index gaps.
 */
export async function readElevatorReferencesFromPage(
  page: Page,
  budgetOptions?: { deadlineAt?: number; timeoutMs?: number },
): Promise<ElevatorReferenceEntry[]> {
  const elevBudget: PageBudget = {
    deadlineAt: budgetOptions?.deadlineAt,
    timeoutMs: budgetOptions?.timeoutMs ?? 30_000,
    action: 'reading ElevatorReference.aspx',
  };
  const presentIndices = await pageEvaluate(
    page,
    () => {
      const indices: number[] = [];
      for (let i = 1; i <= 16; i++) {
        if (document.getElementById(`txt_${i}`)) {
          indices.push(i);
        }
      }
      return indices;
    },
    elevBudget,
  );
  if (presentIndices.length === 0) {
    throw new DkCloudIncompleteReadError(
      'No elevator reference rows found on ElevatorReference.aspx.',
      { missingIds: ['txt_1'], screen: 'ElevatorReference.aspx' },
    );
  }

  const refs: ElevatorReferenceEntry[] = [];
  for (const i of presentIndices) {
    const { text } = await readControls(
      page,
      { text: { id: `txt_${i}`, kind: 'value' } },
      {
        screen: 'ElevatorReference.aspx',
        deadlineAt: budgetOptions?.deadlineAt,
        timeoutMs: budgetOptions?.timeoutMs,
      },
    );
    const elevators = await readSparseCheckboxes(
      page,
      `chk_${i}_`,
      1,
      8,
      'ElevatorReference.aspx',
      '',
      elevBudget,
    );
    refs.push({ index: i, text, elevators });
  }
  return refs;
}

/** Reads elevator reference rows, continuing past index gaps. */
export async function getElevatorReferences(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { deadlineAt?: number },
): Promise<ElevatorReferenceEntry[]> {
  const url = await session.buildPopupUrl('ElevatorReference.aspx', { id: entrySystemId });
  return withPopupPage(
    session.getContext(),
    url,
    '#btnSave',
    (popup, _remainingMs, popupDeadlineAt) =>
      readElevatorReferencesFromPage(popup, {
        deadlineAt: popupDeadlineAt,
        timeoutMs: session.timeoutMs,
      }),
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/** Validates and updates elevator reference rows on `ElevatorReference.aspx`. */
export async function updateElevatorReferences(
  session: DoorKingSession,
  entrySystemId: string,
  refs: ElevatorReferenceEntry[],
  options?: MutatorOptions<ElevatorReferenceEntry[]>,
): Promise<void> {
  const expectedSuccessMessage = assertSuccessMessageContract(
    session.contract,
    'elevatorReferencesSaved',
  );
  for (const ref of refs) {
    assertIntegerRange('elevatorReference.index', ref.index, 1, 16);
    assertMaxLength(
      `elevatorReference[${ref.index}].text`,
      ref.text,
      FIELD_LIMITS.elevatorReference.textMax,
    );
    for (const elevKey of Object.keys(ref.elevators)) {
      assertIntegerRange('elevatorReference.elevator', Number(elevKey), 1, 8);
    }
  }
  const url = await session.buildPopupUrl('ElevatorReference.aspx', { id: entrySystemId });
  await withPopupPage(
    session.getContext(),
    url,
    '#btnSave',
    async (popup, _remainingMs, popupDeadlineAt) => {
      if (options?.verifyBefore !== undefined) {
        await options.verifyBefore(
          await readElevatorReferencesFromPage(popup, {
            deadlineAt: popupDeadlineAt,
            timeoutMs: session.timeoutMs,
          }),
        );
      }
      const refBudget: PageBudget = {
        deadlineAt: options?.deadlineAt,
        timeoutMs: session.timeoutMs,
        action: 'updating ElevatorReference.aspx',
      };
      const expectedFields: FormFieldExpectation[] = [];
      for (const ref of refs) {
        await setInputValue(popup, `txt_${ref.index}`, ref.text, refBudget);
        expectedFields.push({ kind: 'value', id: `txt_${ref.index}`, value: ref.text });
        for (const [e, checked] of Object.entries(ref.elevators)) {
          const id = `chk_${ref.index}_${e}`;
          await setCheckboxValue(popup, id, checked, refBudget);
          expectedFields.push({ kind: 'checked', id, checked });
        }
      }
      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnSave') },
        toDispatchOptions(
          'clicking #btnSave on ElevatorReference.aspx',
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          options,
          {
            expectedSuccessMessage,
            finalCheck:
              expectedFields.length > 0
                ? { kind: 'form', screen: 'ElevatorReference.aspx', fields: expectedFields }
                : NO_FIELD_FINAL_CHECK,
          },
        ),
      );
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/** Reads transaction log records for an entry system. */
export async function getTransactions(
  session: DoorKingSession,
  entrySystemId: string,
  options: { type?: 'regular' | 'gate'; allPages?: boolean } = {},
): Promise<TransactionRecord[]> {
  const page = session.getPage();
  await navigateTree(page, 'Transactions', entrySystemId, { timeoutMs: session.timeoutMs });
  const btnSelector =
    options.type === 'gate' ? '#btn_Transactions_Gate' : '#btn_Transactions_Regular';
  const txBudget: PageBudget = { timeoutMs: session.timeoutMs, action: 'loading transactions' };
  const btn = page.locator(btnSelector);
  if ((await locatorCount(btn, txBudget)) > 0 && !(await locatorIsDisabled(btn, txBudget))) {
    await waitForAsyncPostBack(page, () => locatorClick(btn, txBudget), session.timeoutMs);
  }
  const gridId = await pageEvaluate(
    page,
    () => {
      const comps = window.Sys?.Application?.getComponents() ?? [];
      const found = comps.find((c) => c.get_id().toLowerCase().includes('transaction'));
      return found?.get_id() ?? 'grdTransactions';
    },
    txBudget,
  );
  const rows = await readWebDataGrid(page, gridId, {
    columns: TRANSACTION_REQUIRED_COLUMNS,
    nonNullColumns: TRANSACTION_NON_NULL_COLUMNS,
    allPages: options.allPages ?? true,
    allowUnboundEmpty: true,
    timeoutMs: session.timeoutMs,
  });
  return rows.map((r) => ({
    seq: cellString(r.SEQ),
    entrySystemName: cellString(r.EntrySystemName),
    tranDate: cellString(r.TranDate),
    tranTime: cellString(r.TranTime),
    event: cellString(r.Event),
    device: cellString(r.Device),
    name: cellString(r.Name),
    access: cellString(r.Access),
    relay: cellString(r.Relay),
    apb: cellString(r.APB),
  }));
}

/**
 * Exports transactions with `maxRedirects: 0`, origin check, non-login check,
 * and `Content-Type` validation.
 */
export async function exportTransactions(
  session: DoorKingSession,
  entrySystemId: string,
): Promise<Buffer> {
  await navigateTree(session.getPage(), 'Transactions', entrySystemId, {
    timeoutMs: session.timeoutMs,
  });
  const res = await session.getContext().request.get(`${session.baseUrl}/TransactionExport.aspx`, {
    timeout: session.timeoutMs,
    maxRedirects: 0,
  });
  assertSafeExportResponse(res, session.baseUrl, EXPORT_CONTENT_TYPES);
  return Buffer.from(await res.body());
}

/** Reads DataComm history records. */
export async function getDataCommHistory(
  session: DoorKingSession,
  options: { allPages?: boolean } = {},
): Promise<DataCommHistoryEntry[]> {
  const meta = await session.getSessionContext();
  const url = await session.buildPopupUrl('DataCommHistory.aspx', { tz: meta.timezone });
  return withPopupPage(
    session.getContext(),
    url,
    '#grdDataCommHist',
    async (popup, _remainingMs, popupDeadlineAt) => {
      const rows = await readWebDataGrid(popup, 'grdDataCommHist', {
        columns: [],
        allPages: options.allPages ?? false,
        allowUnboundEmpty: true,
        timeoutMs: session.timeoutMs,
        deadlineAt: popupDeadlineAt,
      });
      return rows.map((r) => {
        const vals = Object.values(r);
        return {
          date: cellString(r.Date ?? r.CommDate ?? vals[0]),
          time: cellString(r.Time ?? r.CommTime ?? vals[1]),
          dataCommType: cellString(r.DataCommType ?? r.CommType ?? vals[2]),
          raw: r,
        };
      });
    },
    { timeoutMs: session.timeoutMs },
  );
}

/** Reads portal server message status and message log rows. */
export async function getServerMessages(session: DoorKingSession): Promise<ServerMessageResult> {
  const meta = await session.getSessionContext();
  const status = await pageEvaluate(
    session.getPage(),
    ({ guid, userId }: { guid: string; userId: string }) => {
      const { promise, resolve } = Promise.withResolvers<string>();
      if (!window.PageMethods?.getServerMsgStatus) {
        resolve('Unknown');
        return promise;
      }
      window.PageMethods.getServerMsgStatus(
        guid,
        userId,
        (res) => resolve(res),
        () => resolve('Unknown'),
      );
      return promise;
    },
    { guid: meta.guid, userId: meta.userId },
    { timeoutMs: session.timeoutMs, action: 'reading server message status' },
  );

  const url = await session.buildPopupUrl('ServerMessages.aspx');
  const messages = await withPopupPage(
    session.getContext(),
    url,
    '#grdMessageLog',
    (popup, _remainingMs, popupDeadlineAt) =>
      readWebDataGrid(popup, 'grdMessageLog', {
        columns: [],
        allPages: true,
        allowUnboundEmpty: true,
        timeoutMs: session.timeoutMs,
        deadlineAt: popupDeadlineAt,
      }),
    { timeoutMs: session.timeoutMs },
  );
  return { status, messages };
}

/** Reads resident change log entries from `ChangeLog.aspx`. */
export async function getChangeLog(
  session: DoorKingSession,
  entrySystemId: string,
  entrySystemName = '',
): Promise<ChangeLogEntry[]> {
  const meta = await session.getSessionContext();
  const url = await session.buildPopupUrl('ChangeLog.aspx', {
    type: 'residents',
    id: entrySystemId,
    name: entrySystemName,
    tz: meta.timezone,
  });
  return withPopupPage(
    session.getContext(),
    url,
    'body',
    (popup, _remainingMs, popupDeadlineAt) =>
      pageEvaluate(
        popup,
        () => {
          const headers = Array.from(document.querySelectorAll('.accordionHeader'));
          return headers.map((hdr) => {
            const content = hdr.nextElementSibling;
            const changes: Array<{ fieldName: string; oldValue: string; newValue: string }> = [];
            if (content) {
              const trs = Array.from(content.querySelectorAll('tr')).slice(1);
              for (const tr of trs) {
                const tds = Array.from(tr.querySelectorAll('td')).map(
                  (td) => td.textContent?.replace(/\u00a0/g, '').trim() ?? '',
                );
                if (tds.length >= 3) {
                  changes.push({
                    fieldName: tds[0] ?? '',
                    oldValue: tds[1] ?? '',
                    newValue: tds[2] ?? '',
                  });
                }
              }
            }
            const headerSpans = Array.from(hdr.querySelectorAll('span'))
              .map((sp) => sp.textContent?.replace(/\s+/g, ' ').trim() ?? '')
              .filter(Boolean);
            const cleanHeader =
              headerSpans.length > 0
                ? headerSpans.join(' | ')
                : (hdr.textContent?.replace(/\s+/g, ' ').trim() ?? '');
            return {
              header: cleanHeader,
              timestamp: headerSpans[0],
              targetName: headerSpans[1],
              action: headerSpans[2],
              changes,
            };
          });
        },
        { deadlineAt: popupDeadlineAt, action: 'reading ChangeLog.aspx' },
      ),
    { timeoutMs: session.timeoutMs },
  );
}

/** Reads portal display preferences from an already loaded `Preferences.aspx` page. */
export async function readPreferencesFromPage(
  page: Page,
  budgetOptions?: { deadlineAt?: number; timeoutMs?: number },
): Promise<PreferencesConfig> {
  const { raw } = await readControls(
    page,
    { raw: { id: 'txtHistoryEntries', kind: 'value' } },
    {
      screen: 'Preferences.aspx',
      deadlineAt: budgetOptions?.deadlineAt,
      timeoutMs: budgetOptions?.timeoutMs,
    },
  );
  const historyEntries = raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(historyEntries)) {
    throw new DkCloudIncompleteReadError(
      'Preferences.aspx txtHistoryEntries did not contain a valid number.',
      { missingIds: ['txtHistoryEntries'], screen: 'Preferences.aspx' },
    );
  }
  return { historyEntries };
}

/** Reads portal display preferences from `Preferences.aspx`. */
export async function getPreferences(session: DoorKingSession): Promise<PreferencesConfig> {
  const url = await session.buildPopupUrl('Preferences.aspx');
  return withPopupPage(
    session.getContext(),
    url,
    '#txtHistoryEntries',
    (popup, _remainingMs, popupDeadlineAt) =>
      readPreferencesFromPage(popup, {
        deadlineAt: popupDeadlineAt,
        timeoutMs: session.timeoutMs,
      }),
    {
      timeoutMs: session.timeoutMs,
    },
  );
}

/** Validates and updates portal display preferences (`1..9999`). */
export async function updatePreferences(
  session: DoorKingSession,
  historyEntries: number,
  options?: WriteDispatchOptions,
): Promise<void> {
  const expectedSuccessMessage = assertSuccessMessageContract(session.contract, 'preferencesSaved');
  assertPreferencesHistoryEntries(historyEntries);
  const url = await session.buildPopupUrl('Preferences.aspx');
  await withPopupPage(
    session.getContext(),
    url,
    '#txtHistoryEntries',
    async (popup) => {
      const val = String(historyEntries);
      await setInputValue(popup, 'txtHistoryEntries', val, {
        deadlineAt: options?.deadlineAt,
        timeoutMs: session.timeoutMs,
        action: 'setting txtHistoryEntries',
      });
      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnSave') },
        toDispatchOptions(
          'clicking #btnSave on Preferences.aspx',
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          options,
          {
            expectedSuccessMessage,
            finalCheck: {
              kind: 'form',
              screen: 'Preferences.aspx',
              fields: [{ kind: 'value', id: 'txtHistoryEntries', value: val }],
            },
          },
        ),
      );
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/** Triggers Allow Upload for one or more entry systems via `AllowUpload.aspx`. */
export async function allowUpload(
  session: DoorKingSession,
  entrySystemIds: string | string[],
  options?: WriteDispatchOptions,
): Promise<AllowUploadResult> {
  const ids = Array.isArray(entrySystemIds) ? entrySystemIds.map(String) : [String(entrySystemIds)];
  const url = await session.buildPopupUrl('AllowUpload.aspx');
  return withPopupPage(
    session.getContext(),
    url,
    '#grdAllowUpload',
    async (popup, _remainingMs, popupDeadlineAt) => {
      const clearBtn = popup.locator('#btnClear');
      const clearCheckBudget: PageBudget = {
        deadlineAt: popupDeadlineAt,
        action: 'checking #btnClear on AllowUpload.aspx',
      };
      if ((await locatorCount(clearBtn, clearCheckBudget)) === 0) {
        throw new DkCloudIncompleteReadError(
          'Missing required control "#btnClear" on AllowUpload.aspx.',
          { missingIds: ['btnClear'], screen: 'AllowUpload.aspx' },
        );
      }
      const clearClickBudget: PageBudget = {
        deadlineAt: options?.deadlineAt,
        timeoutMs: session.timeoutMs,
        action: 'clearing AllowUpload.aspx selection',
      };
      await waitForAsyncPostBack(popup, () => locatorClick(clearBtn, clearClickBudget), {
        timeoutMs: session.timeoutMs,
        deadlineAt: options?.deadlineAt,
      });
      for (const id of ids) {
        await setGridCheckboxCell(
          popup,
          'grdAllowUpload',
          ALLOW_UPLOAD_KEY,
          id,
          'AllowUpload',
          true,
          {
            commit: true,
            timeoutMs: session.timeoutMs,
            answerTimeoutMs: session.timeoutMs,
            deadlineAt: options?.deadlineAt,
            onDispatch: options?.onDispatch,
          },
        );
      }
      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnOK') },
        toDispatchOptions(
          'clicking #btnOK on AllowUpload.aspx',
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          options,
          { deferMessageCheck: true, finalCheck: NO_FIELD_FINAL_CHECK },
        ),
      );
      const { message } = await readControls(
        popup,
        { message: { id: 'lblMsg', kind: 'text' } },
        {
          screen: 'AllowUpload.aspx',
          timeoutMs: session.timeoutMs,
          deadlineAt: options?.deadlineAt,
          markOnPreExpiry: true,
        },
      );
      return { entrySystemIds: ids, message };
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/** Changes an entry system's phone number and/or master code via `EntrySystemChangePhoneMC.aspx`. */
export async function changePhoneOrMasterCode(
  session: DoorKingSession,
  input: ChangePhoneMasterCodeInput,
  options?: WriteDispatchOptions,
): Promise<string> {
  const meta = await session.getSessionContext();
  const url = await session.buildPopupUrl('EntrySystemChangePhoneMC.aspx', {
    tz: meta.timezone,
    tzid: meta.timezoneId,
  });
  return withPopupPage(
    session.getContext(),
    url,
    '#btnChangePhoneMC',
    async (popup) => {
      const phoneBudget: PageBudget = {
        deadlineAt: options?.deadlineAt,
        timeoutMs: session.timeoutMs,
        action: 'filling EntrySystemChangePhoneMC.aspx',
      };
      const expectedFields: FormFieldExpectation[] = [
        { kind: 'value', id: 'txtExistingPhone', value: input.existingPhone },
        { kind: 'value', id: 'txtExistingMasterCode', value: input.existingMasterCode },
        { kind: 'value', id: 'txtNewPhone', value: input.newPhone },
        { kind: 'value', id: 'txtNewMasterCode', value: input.newMasterCode },
        { kind: 'value', id: 'txtLoginID', value: input.loginId },
        { kind: 'value', id: 'txtPassword', value: input.password },
      ];
      for (const field of expectedFields) {
        if (field.kind === 'value') {
          await setInputValue(popup, field.id, field.value, phoneBudget);
        }
      }
      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnChangePhoneMC') },
        toDispatchOptions(
          'clicking #btnChangePhoneMC on EntrySystemChangePhoneMC.aspx',
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          options,
          {
            allowRedirect: true,
            deferMessageCheck: true,
            finalCheck: {
              kind: 'form',
              screen: 'EntrySystemChangePhoneMC.aspx',
              fields: expectedFields,
            },
          },
        ),
      );
      const { message } = await readControls(
        popup,
        { message: { id: 'lblMsg', kind: 'text' } },
        {
          screen: 'EntrySystemChangePhoneMC.aspx',
          timeoutMs: session.timeoutMs,
          deadlineAt: options?.deadlineAt,
          markOnPreExpiry: true,
        },
      );
      if (message === '') {
        throw new DkCloudTransportError(
          'EntrySystemChangePhoneMC.aspx did not render a confirmation message.',
        );
      }
      return message;
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}

/** Resets the last transaction address via `ResetLastTransactionAddress.aspx`. */
export async function resetLastTransactionAddress(
  session: DoorKingSession,
  phone: string,
  masterCode: string,
  options?: WriteDispatchOptions,
): Promise<string> {
  const meta = await session.getSessionContext();
  const url = await session.buildPopupUrl('ResetLastTransactionAddress.aspx', {
    tz: meta.timezone,
    tzid: meta.timezoneId,
    lu: meta.localUser ? 'True' : 'False',
  });
  return withPopupPage(
    session.getContext(),
    url,
    '#btnReset',
    async (popup) => {
      const resetBudget: PageBudget = {
        deadlineAt: options?.deadlineAt,
        timeoutMs: session.timeoutMs,
        action: 'filling ResetLastTransactionAddress.aspx',
      };
      const expectedFields: FormFieldExpectation[] = [
        { kind: 'value', id: 'txtPhone', value: phone },
        { kind: 'value', id: 'txtMasterCode', value: masterCode },
      ];
      await setInputValue(popup, 'txtPhone', phone, resetBudget);
      await setInputValue(popup, 'txtMasterCode', masterCode, resetBudget);
      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnReset') },
        toDispatchOptions(
          'clicking #btnReset on ResetLastTransactionAddress.aspx',
          { startTimeoutMs: session.timeoutMs, answerTimeoutMs: session.timeoutMs },
          options,
          {
            allowRedirect: true,
            deferMessageCheck: true,
            finalCheck: {
              kind: 'form',
              screen: 'ResetLastTransactionAddress.aspx',
              fields: expectedFields,
            },
          },
        ),
      );
      const { message } = await readControls(
        popup,
        { message: { id: 'lblMsg', kind: 'text' } },
        {
          screen: 'ResetLastTransactionAddress.aspx',
          timeoutMs: session.timeoutMs,
          deadlineAt: options?.deadlineAt,
          markOnPreExpiry: true,
        },
      );
      return message;
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options?.deadlineAt },
  );
}
