/**
 * @module sdk/transfer
 * Send Data, Receive Transactions, SessionLog idle polling, staged transmit
 * settlement, full portal projection reads, and ordered `CloudStep` execution.
 */

import type { Page } from 'playwright-core';
import { canonicalJson } from './canonical-json.ts';
import { locatorClick, locatorCount, pageEvaluate, type PageBudget } from './page-io.ts';
import {
  getActiveSendSlots,
  getAntiPassBack,
  getAvailableSecurityLevels,
  getDeviceAssociations,
  getElevatorReferences,
  getFacilityCodes,
  getHolidaySchedule,
  getHoldOpen,
  getRelayElevator,
  getRelaysConfig,
  getScheduledTransfers,
  assertTimeSpan,
  getSecurityLevel,
  getSystemInfo,
  getSystemMessage,
  resolveSystemInfoAnswerKey,
  updateAntiPassBack,
  updateElevatorReferences,
  updateFacilityCodes,
  updateHolidaySchedule,
  updateHoldOpen,
  updateRelayElevator,
  updateRelays,
  updateSecurityLevel,
  updateSystemInfo,
  updateSystemMessage,
} from './configuration.ts';
import {
  addDirectoryDevice,
  addResident,
  addVendor,
  deleteDirectoryDevice,
  deleteResident,
  deleteVendor,
  getDirectoryDevicesSnapshot,
  getOwnerFullSnapshot,
  getResidentsWithPages,
  getResidentSettings,
  getVendorsWithPages,
  updateResident,
  updateVendor,
  type DirectoryRowsWithPages,
  type OwnerDevicesSnapshot,
} from './directory.ts';
import {
  NO_FIELD_FINAL_CHECK,
  assertWithinDeadline,
  cellBoolean,
  cellString,
  dispatchWrite,
  readControls,
  readWebDataGrid,
  setGridCheckboxCell,
  waitForAsyncPostBack,
  withPopupPage,
  type WriteDispatchOptions,
} from './dom-helpers.ts';
import { getEntrySystems, getStatistics, verifyGateBinding } from './entry-systems.ts';
import { assertStagedFloor } from './limits.ts';
import {
  DkCloudBusyError,
  DkCloudConflictError,
  DkCloudError,
  DkCloudIncompleteReadError,
  DkCloudOperationError,
  DkCloudSessionExpiredError,
  DkCloudTimeoutError,
  DkCloudTransportError,
  DkCloudValidationError,
} from './errors.ts';
import {
  assertDeleteConfirmContract,
  assertDeviceDeleteContract,
  assertHolidayToggleContract,
  assertSendGridContract,
  assertSendSessionEventContract,
  assertSuccessMessageContract,
  assertTrackerSwitchContract,
  type SendGridRowKey,
  type WriteAnswerKey,
} from './portal-contract.ts';
import type { DoorKingSession } from './session.ts';
import type {
  CardNotesOwnerRequest,
  CardNotesOwnerResult,
  CloudStep,
  DirectoryDevice,
  DirectoryTab,
  GateBinding,
  PlannedOwnerBefore,
  PortalCard,
  PortalProjection,
  ReceiveTransactionsResult,
  RelaysExpectedBefore,
  RelaysPageConfig,
  SecurityLevelConfig,
  SendDataOptions,
  SendDataResult,
  SessionLogEntry,
  StagedResidentInput,
  StagedVendorInput,
  TrackerRange,
  TransmitExecutionOptions,
  WaitForIdleOptions,
} from './types.ts';

/** Unified classification of a `SessionLog` entry (unknown words default to `'running'`). */
export type SessionLogStatus = 'running' | 'succeeded' | 'failed';

/** Options controlling {@link executeApplyPlan}. */
export interface ExecuteApplyPlanOptions {
  /** Planned transfer mode validated before any portal write (`'delta'` or `'full'`). */
  transferMode?: 'delta' | 'full';
  /** Absolute epoch-ms fallback deadline when start hooks are not supplied. */
  deadlineAt?: number;
  /**
   * Configured per-step timeout in milliseconds used to derive the click answer reserve
   * `min(session.timeoutMs, floor(stepTimeoutMs / 4))`.
   */
  stepTimeoutMs?: number;
  /**
   * Preflight directory index captured during the same read as the operation's projection.
   * Every person on both tabs (touched and untouched) is compared against it before any write
   * and after every reload.
   */
  expectedDirectory: ProjectionDirectoryIndex;
  /** Optional abort signal checked before the directory read and each step. */
  signal?: AbortSignal;
  /** Called before any directory grid read or reload; may wait for grant fit and return its deadline. */
  onGridReadStart?: (label?: string) => Promise<number> | number;
  /** Called after a directory grid read or reload finishes. */
  onGridReadComplete?: () => void;
  /** Called right before each step starts; may wait for grant fit and return the step deadline. */
  onStepStart?: (step: CloudStep) => Promise<number> | number;
  /** Called immediately before the step's mutating portal action is dispatched. */
  onDispatch?: (step: CloudStep) => void;
  /** Called after each step finishes (`'applied'` or `'skipped_idempotent'`). */
  onStepComplete?: (step: CloudStep, status: 'applied' | 'skipped_idempotent') => void;
}

/**
 * Normalizes a directory code for width-independent equality matching, aligned with
 * `api`'s `normalizeDirectoryCode`: trims whitespace and strips leading zeros on numeric codes.
 */
export function normalizeDirectoryCodeKey(raw: string): string {
  const trimmed = raw.trim();
  return /^\d+$/.test(trimmed) ? trimmed.replace(/^0+(?=\d)/, '') : trimmed;
}

const TERMINAL_ERROR_PATTERN =
  /\b(fail|failed|failure|error|errors|abort|aborted|cancel|canceled|cancelled|timeout|timed out)\b/i;
const RECEIVE_SYSTEM_KEY_COLUMN = 'EntrySystemID';
const MAX_SESSION_LOG_CHARS = 16_384;
const MAX_SESSION_LOG_LAST_LINE_CHARS = 300;

/**
 * Classifies a `SessionLog` entry as `'running' | 'succeeded' | 'failed'`.
 * Evaluates failure wording in `status` first, then exact `'Succeeded'` (final even
 * when older growing-log lines contain an incomplete percentage); everything else
 * stays `'running'`.
 */
export function classifySessionLogEntry(entry: SessionLogEntry): SessionLogStatus {
  const status = entry.status.trim();
  if (TERMINAL_ERROR_PATTERN.test(status)) {
    return 'failed';
  }
  if (status === 'Succeeded') {
    return 'succeeded';
  }
  return 'running';
}

type FieldNormalizer = (value: unknown) => unknown;

const trimScalar: FieldNormalizer = (value) =>
  typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';

function byNumericKey(key: string): FieldNormalizer {
  return (value) => {
    if (!Array.isArray(value)) {
      return value;
    }
    const items: unknown[] = value;
    return [...items].sort((a, b) => {
      const aRec = a as Record<string, unknown>;
      const bRec = b as Record<string, unknown>;
      return Number(aRec[key]) - Number(bRec[key]);
    });
  };
}

/**
 * Compares live cards against `expected`. Entries where `expected.notes === null`
 * match any live note (used for cards a step does not delete); non-null expected
 * notes must match strictly.
 */
function cardsMatchExpected(
  actual: readonly PortalCard[],
  expected: readonly PortalCard[],
): boolean {
  if (actual.length !== expected.length) {
    return false;
  }
  const actualByDevice = new Map<string, Array<string | null>>();
  for (const c of actual) {
    const list = actualByDevice.get(c.device) ?? [];
    list.push(c.notes);
    actualByDevice.set(c.device, list);
  }
  const expectedByDevice = new Map<string, Array<string | null>>();
  for (const c of expected) {
    const list = expectedByDevice.get(c.device) ?? [];
    list.push(c.notes);
    expectedByDevice.set(c.device, list);
  }
  if (actualByDevice.size !== expectedByDevice.size) {
    return false;
  }
  for (const [device, expNotes] of expectedByDevice) {
    const actNotes = actualByDevice.get(device);
    if (!actNotes || actNotes.length !== expNotes.length) {
      return false;
    }
    const remaining = [...actNotes];
    for (const exp of expNotes) {
      if (exp === null) {
        continue;
      }
      const matchIdx = remaining.indexOf(exp);
      if (matchIdx < 0) {
        return false;
      }
      remaining.splice(matchIdx, 1);
    }
  }
  return true;
}

/**
 * Reads per-device notes for the specified owners directly from the stored phase projection's
 * directory index (making no grid read of its own unless an owner moved out of its hint window).
 * Opens each owner by ID, compares all scalar fields and the card multiset against the projection
 * row (throwing `CLOUD_STATE_CONFLICT` on any drift, missing row, or duplicate row), and returns
 * the panel's devices with notes (`notes: null` only if reading the device grid itself failed).
 */
export async function readCardNotes(
  session: DoorKingSession,
  entrySystemId: string,
  owners: readonly CardNotesOwnerRequest[],
  directoryIndex: ProjectionDirectoryIndex,
  options: {
    deadlineAt?: number;
    signal?: AbortSignal;
    onGridReadStart?: (label?: string) => Promise<number> | number;
    onGridReadComplete?: () => void;
    onOwnerStart?: (owner: CardNotesOwnerRequest, index: number) => Promise<number> | number;
    onProgress?: (completed: number) => void;
  } = {},
): Promise<CardNotesOwnerResult[]> {
  const throwIfAborted = (): void => {
    if (options.signal?.aborted) {
      throw new DkCloudBusyError('Card notes read aborted.');
    }
  };
  const workingIndex: ProjectionDirectoryIndex = {
    resident: cloneLiveTabIndex(directoryIndex.resident),
    vendor: cloneLiveTabIndex(directoryIndex.vendor),
  };
  const expectedByTab: Record<DirectoryTab, Map<string, ExpectedGridOwner>> = {
    resident: expectedMapFromIndex('readCardNotes', 'resident', directoryIndex.resident),
    vendor: expectedMapFromIndex('readCardNotes', 'vendor', directoryIndex.vendor),
  };
  const reloadedTabs = new Set<DirectoryTab>();

  const reindexTab = async (tab: DirectoryTab): Promise<void> => {
    throwIfAborted();
    const reloadDeadlineAt = options.onGridReadStart
      ? await options.onGridReadStart(tab)
      : options.deadlineAt;
    let refreshed: LiveTabIndex;
    try {
      assertWithinDeadline(reloadDeadlineAt, `readCardNotes:reload_${tab}`);
      const grid =
        tab === 'resident'
          ? await getResidentsWithPages(session, entrySystemId, { deadlineAt: reloadDeadlineAt })
          : await getVendorsWithPages(session, entrySystemId, { deadlineAt: reloadDeadlineAt });
      refreshed = buildLiveTabIndex(grid);
    } finally {
      options.onGridReadComplete?.();
    }
    assertTabMatchesExpected('readCardNotes', tab, refreshed, expectedByTab[tab]);
    workingIndex[tab] = refreshed;
  };

  const results: CardNotesOwnerResult[] = [];
  for (let i = 0; i < owners.length; i++) {
    const owner = owners[i];
    if (owner === undefined) {
      continue;
    }
    throwIfAborted();
    const ownerDeadlineAt = options.onOwnerStart
      ? await options.onOwnerStart(owner, i)
      : options.deadlineAt;
    assertWithinDeadline(ownerDeadlineAt, `readCardNotes:${owner.tab}:${owner.directoryCode}`);
    const normCode = normalizeDirectoryCodeKey(owner.directoryCode);
    const lookupUnique = (): LiveOwnerEntry => {
      const matches = workingIndex[owner.tab].byCode.get(normCode) ?? [];
      const first = matches[0];
      if (normCode === '' || matches.length !== 1 || first === undefined) {
        throwConflict('readCardNotes', owner.tab, ['directoryCode'], owner.directoryCode);
      }
      return first;
    };

    let match = lookupUnique();
    const openAndRead = (entry: LiveOwnerEntry, deadlineAt: number | undefined) =>
      getOwnerFullSnapshot(session, owner.tab, entrySystemId, entry.id, {
        ...(deadlineAt !== undefined ? { deadlineAt } : {}),
        hintPageIndex: entry.pageIndex >= 0 ? entry.pageIndex : undefined,
        hintOnly: entry.pageIndex >= 0,
        onRowPageResolved: (pageIndex) => {
          entry.pageIndex = pageIndex;
        },
      });

    const isRowLookupConflict = (err: unknown): boolean =>
      err instanceof DkCloudIncompleteReadError &&
      (err.details?.reason === 'missing_row' ||
        err.details?.reason === 'duplicate_row' ||
        isReloadableIndexError(err));

    let snapshot;
    try {
      snapshot = await openAndRead(match, ownerDeadlineAt);
    } catch (err) {
      if (
        err instanceof DkCloudIncompleteReadError &&
        err.details?.reason === 'device_grid_empty_mismatch'
      ) {
        throwConflict('readCardNotes', owner.tab, ['cards'], owner.directoryCode);
      }
      if (!isReloadableIndexError(err) || reloadedTabs.has(owner.tab)) {
        if (isRowLookupConflict(err)) {
          throwConflict('readCardNotes', owner.tab, ['directoryCode'], owner.directoryCode);
        }
        throw err;
      }
      reloadedTabs.add(owner.tab);
      await reindexTab(owner.tab);
      match = lookupUnique();
      // Grant a fresh owner deadline after a tab reload, matching executeApplyPlan retries.
      const retryDeadlineAt = options.onOwnerStart
        ? await options.onOwnerStart(owner, i)
        : options.deadlineAt;
      assertWithinDeadline(
        retryDeadlineAt,
        `readCardNotes:${owner.tab}:${owner.directoryCode}:retry`,
      );
      try {
        snapshot = await openAndRead(match, retryDeadlineAt);
      } catch (retryErr) {
        if (
          retryErr instanceof DkCloudIncompleteReadError &&
          retryErr.details?.reason === 'device_grid_empty_mismatch'
        ) {
          throwConflict('readCardNotes', owner.tab, ['cards'], owner.directoryCode);
        }
        if (isRowLookupConflict(retryErr)) {
          throwConflict('readCardNotes', owner.tab, ['directoryCode'], owner.directoryCode);
        }
        throw retryErr;
      }
    }

    const fieldDiffs = diffRecords(snapshot.fields, match.fields, {
      normalize: { elevatorRefno: trimScalar, directoryCode: normalizeCodeField },
    });
    if (fieldDiffs.length > 0) {
      throwConflict('readCardNotes', owner.tab, fieldDiffs, owner.directoryCode);
    }
    if (snapshot.devices === null) {
      results.push({
        tab: owner.tab,
        directoryCode: owner.directoryCode,
        cards: match.cardDevices.map((device) => ({ device, notes: null })),
      });
    } else {
      const panelDevices = snapshot.devices.map((d) => d.device).sort();
      const expectedDevices = [...match.cardDevices].sort();
      if (canonicalJson(panelDevices) !== canonicalJson(expectedDevices)) {
        throwConflict('readCardNotes', owner.tab, ['cards'], owner.directoryCode);
      }
      results.push({
        tab: owner.tab,
        directoryCode: owner.directoryCode,
        cards: snapshot.devices.map((d) => ({ device: d.device, notes: d.notes })),
      });
    }
    options.onProgress?.(results.length);
  }
  return results;
}

function diffRecords<T extends object>(
  actual: T,
  expected: T,
  options: {
    ignoreUndefinedExpected?: readonly string[];
    omitKeys?: readonly string[];
    normalize?: Record<string, FieldNormalizer>;
  } = {},
): string[] {
  const act = actual as Record<string, unknown>;
  const exp = expected as Record<string, unknown>;
  const optional = new Set(options.ignoreUndefinedExpected ?? []);
  const omitted = new Set(options.omitKeys ?? []);
  const fields: string[] = [];
  for (const key of new Set([...Object.keys(act), ...Object.keys(exp)])) {
    if (omitted.has(key)) {
      continue;
    }
    if (optional.has(key) && exp[key] === undefined) {
      continue;
    }
    const norm = options.normalize?.[key];
    const aVal = norm ? norm(act[key]) : act[key];
    const eVal = norm ? norm(exp[key]) : exp[key];
    if (canonicalJson(aVal) !== canonicalJson(eVal)) {
      fields.push(key);
    }
  }
  return fields;
}

function isInToggledTrackerRange(
  relayIndex: number,
  ranges: readonly TrackerRange[] | undefined,
): boolean {
  if (ranges === undefined || ranges.length === 0) {
    return false;
  }
  if (relayIndex >= 3 && relayIndex <= 10 && ranges.includes('tracker2')) {
    return true;
  }
  if (relayIndex >= 11 && relayIndex <= 18 && ranges.includes('tracker1')) {
    return true;
  }
  return false;
}

function diffRelayBoolMap(
  actual: Record<number, boolean>,
  expected: Record<number, boolean>,
  toggledRanges: readonly TrackerRange[] | undefined,
  prefix: string,
): string[] {
  const fields: string[] = [];
  for (const key of new Set([...Object.keys(actual), ...Object.keys(expected)])) {
    const idx = Number(key);
    const hasActual = Object.hasOwn(actual, key);
    const hasExpected = Object.hasOwn(expected, key);
    if (hasActual !== hasExpected && isInToggledTrackerRange(idx, toggledRanges)) {
      continue;
    }
    if (actual[idx] !== expected[idx]) {
      fields.push(`${prefix}:${key}`);
    }
  }
  return fields;
}

function diffRelayElevatorMatrix(
  actual: Record<number, Record<number, boolean>>,
  expected: Record<number, Record<number, boolean>>,
  toggledRanges: readonly TrackerRange[] | undefined,
): string[] {
  const fields: string[] = [];
  for (const key of new Set([...Object.keys(actual), ...Object.keys(expected)])) {
    const idx = Number(key);
    const hasActual = Object.hasOwn(actual, key);
    const hasExpected = Object.hasOwn(expected, key);
    if (hasActual !== hasExpected && isInToggledTrackerRange(idx, toggledRanges)) {
      continue;
    }
    if (canonicalJson(actual[idx]) !== canonicalJson(expected[idx])) {
      fields.push(`relay:${key}`);
    }
  }
  return fields;
}

function diffKeyedList<T>(
  actual: readonly T[],
  expected: readonly T[],
  keyOf: (item: T) => number,
  prefix: string,
): string[] {
  const actMap = new Map(actual.map((item) => [keyOf(item), item]));
  const expMap = new Map(expected.map((item) => [keyOf(item), item]));
  const fields: string[] = [];
  for (const key of new Set([...actMap.keys(), ...expMap.keys()])) {
    if (canonicalJson(actMap.get(key)) !== canonicalJson(expMap.get(key))) {
      fields.push(`${prefix}:${key}`);
    }
  }
  return fields;
}

function diffRelaysBefore(actual: RelaysPageConfig, expected: RelaysExpectedBefore): string[] {
  const omitHidden =
    expected.tracker1Available === undefined ||
    expected.tracker2Available === undefined ||
    expected.tracker1Enabled === undefined ||
    expected.tracker2Enabled === undefined;
  const fields: string[] = [];
  if (
    expected.tracker1Available !== undefined &&
    actual.tracker1Available !== expected.tracker1Available
  ) {
    fields.push('tracker1Available');
  }
  if (
    expected.tracker1Enabled !== undefined &&
    actual.tracker1Enabled !== expected.tracker1Enabled
  ) {
    fields.push('tracker1Enabled');
  }
  if (
    expected.tracker2Available !== undefined &&
    actual.tracker2Available !== expected.tracker2Available
  ) {
    fields.push('tracker2Available');
  }
  if (
    expected.tracker2Enabled !== undefined &&
    actual.tracker2Enabled !== expected.tracker2Enabled
  ) {
    fields.push('tracker2Enabled');
  }
  // holdOpen indicators on Relays.aspx are derived from Hold Open slots.
  const actualRows = actual.relays.map(({ index, header, description, time }) => ({
    index,
    header,
    description,
    time,
  }));
  const actByIndex = new Map(actualRows.map((row) => [row.index, row]));
  const expByIndex = new Map(expected.relays.map((row) => [row.index, row]));
  const keys = omitHidden
    ? new Set(expByIndex.keys())
    : new Set([...actByIndex.keys(), ...expByIndex.keys()]);
  for (const index of keys) {
    const actRow = actByIndex.get(index);
    const expRow = expByIndex.get(index);
    if (actRow === undefined || expRow === undefined) {
      fields.push(`relay:${index}`);
      continue;
    }
    // Omitted `time` skips pre-write time check when hidden Tracker child state is unknown.
    const rowDiff = diffRecords(actRow, expRow, { ignoreUndefinedExpected: ['time'] });
    if (rowDiff.length > 0) {
      fields.push(`relay:${index}`);
    }
  }
  return fields;
}

const normalizeCodeField: FieldNormalizer = (value) =>
  typeof value === 'string' || typeof value === 'number'
    ? normalizeDirectoryCodeKey(String(value))
    : '';

function diffDirectorySnapshot(
  actual: { fields: object; devices: DirectoryDevice[] },
  expected: { fields: object; cards: PortalCard[] },
): string[] {
  const fields = diffRecords(actual.fields, expected.fields, {
    normalize: { elevatorRefno: trimScalar, directoryCode: normalizeCodeField },
  });
  if (
    !cardsMatchExpected(
      actual.devices.map((d) => ({ device: d.device, notes: d.notes })),
      expected.cards,
    )
  ) {
    fields.push('cards');
  }
  return fields;
}

function throwConflict(
  action: string,
  kind: 'resident' | 'vendor' | 'card' | 'setting',
  fields: string[],
  directoryCode?: string,
): never {
  throw new DkCloudConflictError(`Portal state conflicted before ${action}.`, {
    conflicts: [
      {
        kind,
        ...(directoryCode !== undefined ? { directoryCode } : {}),
        fields: [...new Set(fields)].sort(),
      },
    ],
  });
}

function assertSettingMatches(action: string, fields: string[]): void {
  if (fields.length > 0) {
    throwConflict(action, 'setting', fields);
  }
}

function assertCardNotesReadableForDelete(
  action: string,
  actual: readonly DirectoryDevice[],
  expected: readonly PortalCard[],
  targetDevice?: string,
): void {
  const targetActual =
    targetDevice !== undefined ? actual.filter((d) => d.device === targetDevice) : actual;
  const targetExpected =
    targetDevice !== undefined ? expected.filter((c) => c.device === targetDevice) : expected;
  if (targetActual.some((d) => d.notes === null) || targetExpected.some((c) => c.notes === null)) {
    throw new DkCloudIncompleteReadError(
      `Refusing ${action} because one or more card notes could not be read reliably.`,
      {
        reason: 'unreadable_card_note',
        ...(targetDevice !== undefined ? { device: targetDevice } : {}),
      },
    );
  }
}

function assertOwnerDevicesMatch(
  action: string,
  tab: DirectoryTab,
  expectedDirectoryCode: string,
  actual: OwnerDevicesSnapshot,
  expectedCards: PortalCard[],
): void {
  const fields: string[] = [];
  if (
    normalizeDirectoryCodeKey(actual.directoryCode) !==
    normalizeDirectoryCodeKey(expectedDirectoryCode)
  ) {
    fields.push('directoryCode');
  }
  if (
    !cardsMatchExpected(
      actual.devices.map((d) => ({ device: d.device, notes: d.notes })),
      expectedCards,
    )
  ) {
    fields.push('cards');
  }
  if (fields.length > 0) {
    throwConflict(
      action,
      fields.includes('directoryCode') ? tab : 'card',
      fields,
      expectedDirectoryCode,
    );
  }
}

function readSingleDataKey(dataKey: unknown[]): string {
  if (dataKey.length !== 1) {
    throw new DkCloudIncompleteReadError(
      `SendData.aspx row returned ${dataKey.length} dataKey component(s); expected exactly 1.`,
      { gridId: 'grdSendData', reason: 'invalid_data_key', keyLength: dataKey.length },
    );
  }
  const keyVal = dataKey[0];
  if (
    typeof keyVal !== 'string' &&
    typeof keyVal !== 'number' &&
    typeof keyVal !== 'boolean' &&
    typeof keyVal !== 'bigint'
  ) {
    throw new DkCloudIncompleteReadError(
      'SendData.aspx row returned a non-scalar dataKey component.',
      { gridId: 'grdSendData', reason: 'invalid_data_key' },
    );
  }
  return String(keyVal);
}

function boundSessionLogText(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalized.length <= MAX_SESSION_LOG_CHARS) {
    return normalized;
  }
  const cutStart = normalized.length - MAX_SESSION_LOG_CHARS;
  if (normalized[cutStart - 1] === '\n') {
    return normalized.slice(cutStart);
  }
  const nextNewline = normalized.indexOf('\n', cutStart);
  return nextNewline >= 0 && nextNewline < normalized.length - 1
    ? normalized.slice(nextNewline + 1)
    : normalized.slice(cutStart);
}

function withSessionLogMatched(err: unknown, matched: boolean): unknown {
  if (!(err instanceof DkCloudError) || err.details?.sessionLogMatched !== undefined) {
    return err;
  }
  const details = { ...err.details, sessionLogMatched: matched };
  if (err instanceof DkCloudSessionExpiredError) {
    return new DkCloudSessionExpiredError(err.message, details, err.cause ?? err);
  }
  if (err instanceof DkCloudIncompleteReadError) {
    return new DkCloudIncompleteReadError(err.message, details, err.cause ?? err);
  }
  if (err instanceof DkCloudBusyError) {
    return new DkCloudBusyError(err.message, details, err.cause ?? err);
  }
  return new DkCloudError(err.message, {
    code: err.code,
    statusCode: err.statusCode,
    details,
    cause: err.cause ?? err,
  });
}

async function assertSendDataSelection(
  popup: Page,
  sendGridRowKey: SendGridRowKey,
  expectedIds: readonly string[],
  timeoutMs: number,
  deadlineAt: number | undefined,
): Promise<void> {
  // Read back the entire grid so retained selections for any other gate abort before #btnOK.
  let tickedIds: string[];
  if (sendGridRowKey.kind === 'column') {
    const rows = await readWebDataGrid(popup, 'grdSendData', {
      columns: [sendGridRowKey.name, 'SendNow'],
      allPages: true,
      timeoutMs,
      deadlineAt,
    });
    tickedIds = rows
      .filter((row) => cellBoolean(row.SendNow, 'grdSendData', 'SendNow'))
      .map((row) => cellString(row[sendGridRowKey.name]))
      .sort();
  } else {
    const rows = await readWebDataGrid(popup, 'grdSendData', {
      columns: ['SendNow'],
      includeDataKey: true,
      allPages: true,
      timeoutMs,
      deadlineAt,
    });
    tickedIds = rows
      .map(({ cells, dataKey }) => ({
        id: readSingleDataKey(dataKey),
        sendNow: cellBoolean(cells.SendNow, 'grdSendData', 'SendNow'),
      }))
      .filter((row) => row.sendNow)
      .map((row) => row.id)
      .sort();
  }
  if (
    tickedIds.length !== expectedIds.length ||
    tickedIds.some((id, idx) => id !== expectedIds[idx])
  ) {
    throw new DkCloudOperationError(
      'BINDING_MISMATCH',
      'SendData.aspx selected gates do not match the requested target exactly.',
      { reason: 'selection_mismatch' },
    );
  }
}

function lastSessionLogLine(raw: string, fallback: string): string {
  const lines = raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const line = lines.at(-1) ?? fallback.trim();
  return line.length > MAX_SESSION_LOG_LAST_LINE_CHARS
    ? line.slice(0, MAX_SESSION_LOG_LAST_LINE_CHARS)
    : line;
}

function sleepAbortable(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DkCloudBusyError('Sidecar is shutting down.'));
  }
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  const onAbort = (): void => {
    clearTimeout(timer);
    reject(new DkCloudBusyError('Sidecar is shutting down.'));
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  return promise;
}

/** Reads `SessionLog.aspx` rows for an entry system. */
export async function getSessionLog(
  session: DoorKingSession,
  entrySystemId: string,
  options: { allPages?: boolean; timeoutMs?: number; deadlineAt?: number } = {},
): Promise<SessionLogEntry[]> {
  const timeoutMs = options.timeoutMs ?? session.timeoutMs;
  assertWithinDeadline(options.deadlineAt, 'getSessionLog');
  const meta = await session.getSessionContext();
  const url = await session.buildPopupUrl('SessionLog.aspx', {
    id: entrySystemId,
    tz: meta.timezone,
  });
  return withPopupPage(
    session.getContext(),
    url,
    '#grdSessionLog',
    async (popup, remainingMs, popupDeadlineAt) => {
      let rows: Record<string, unknown>[];
      try {
        rows = await readWebDataGrid(popup, 'grdSessionLog', {
          columns: [
            'SessionDate',
            'SessionTime',
            'SessionID',
            'SessionEvent',
            'SessionEventID',
            'SessionStatus',
            'SessionLog',
          ],
          nonNullColumns: ['SessionID'],
          allPages: options.allPages ?? false,
          allowUnboundEmpty: true,
          timeoutMs,
          deadlineAt: popupDeadlineAt,
        });
      } catch (err) {
        if (!(err instanceof DkCloudTimeoutError) && !(err instanceof DkCloudSessionExpiredError)) {
          remainingMs();
        }
        throw err;
      }
      return rows.map((r) => ({
        date: cellString(r.SessionDate),
        time: cellString(r.SessionTime),
        session: cellString(r.SessionID),
        event: cellString(r.SessionEvent),
        status: cellString(r.SessionStatus),
        log: cellString(r.SessionLog),
      }));
    },
    { timeoutMs, deadlineAt: options.deadlineAt },
  );
}

/**
 * Read-only validation of `SendData.aspx` shape shared by the pre-write check and `sendData`.
 * Never clicks, ticks, or triggers any postback.
 */
async function verifySendDataPageShape(
  popup: Page,
  entrySystemIds: readonly string[],
  sendGridRowKey: SendGridRowKey,
  deadlineAt?: number,
  timeoutMs = 30_000,
): Promise<void> {
  const budget: PageBudget = {
    deadlineAt,
    timeoutMs,
    action: 'checking SendData.aspx shape',
  };
  const buttonCheck = await pageEvaluate(
    popup,
    () => {
      const inspect = (id: string) => {
        const matches = document.querySelectorAll(`[id="${id}"]`);
        if (matches.length !== 1) {
          return { ok: false as const, issue: matches.length === 0 ? 'missing' : 'duplicate' };
        }
        const el = matches[0];
        if (!(el instanceof HTMLInputElement) || el.type !== 'submit') {
          return { ok: false as const, issue: 'not_submit' };
        }
        const onclick = el.getAttribute('onclick');
        if (onclick !== null && onclick.trim() !== '') {
          return { ok: false as const, issue: 'has_onclick' };
        }
        return { ok: true as const };
      };
      return {
        btnClear: inspect('btnClear'),
        btnOK: inspect('btnOK'),
      };
    },
    budget,
  );
  for (const [id, result] of [
    ['btnClear', buttonCheck.btnClear],
    ['btnOK', buttonCheck.btnOK],
  ] as const) {
    if (!result.ok) {
      const detail =
        result.issue === 'missing'
          ? `Missing required control "#${id}" on SendData.aspx.`
          : result.issue === 'duplicate'
            ? `Found multiple "#${id}" controls on SendData.aspx.`
            : result.issue === 'not_submit'
              ? `Control "#${id}" on SendData.aspx is not a submit input.`
              : `Control "#${id}" on SendData.aspx has an unexpected onclick handler.`;
      throw new DkCloudIncompleteReadError(detail, {
        reason: 'send_page_shape_mismatch',
        controlId: id,
        issue: result.issue,
        screen: 'SendData.aspx',
      });
    }
  }

  // Verify single-page state and editing prerequisites before reading so a GET-only precheck
  // never triggers paging postbacks or calls any cell setter / commit.
  const gridCheck = await pageEvaluate(
    popup,
    () => {
      const grid = window.$find?.('grdSendData');
      if (!grid) {
        return { ok: false as const, issue: 'missing_grid' as const };
      }
      const behaviors = grid.get_behaviors?.();
      const paging = behaviors?.get_paging?.();
      if (paging) {
        const pageCount = paging.get_pageCount();
        const pageIndex = paging.get_pageIndex();
        if (
          !Number.isInteger(pageCount) ||
          !Number.isInteger(pageIndex) ||
          pageCount < 1 ||
          pageIndex < 0 ||
          pageIndex >= pageCount
        ) {
          return { ok: false as const, issue: 'invalid_paging' as const };
        }
        if (pageCount !== 1 || pageIndex !== 0) {
          return { ok: false as const, issue: 'multi_page' as const, pageCount, pageIndex };
        }
      }
      const editingCore = behaviors?.get_editingCore?.();
      if (
        typeof editingCore !== 'object' ||
        editingCore === null ||
        typeof editingCore.commit !== 'function'
      ) {
        return { ok: false as const, issue: 'missing_editing_core' as const };
      }
      const rows = grid.get_rows();
      for (let i = 0; i < rows.get_length(); i++) {
        const sendCell = rows.get_row(i).get_cellByColumnKey?.('SendNow');
        if (
          typeof sendCell !== 'object' ||
          sendCell === null ||
          typeof (sendCell as { set_value?: unknown }).set_value !== 'function'
        ) {
          return { ok: false as const, issue: 'missing_send_now_setter' as const };
        }
      }
      return { ok: true as const };
    },
    budget,
  );
  if (!gridCheck.ok) {
    if (gridCheck.issue === 'invalid_paging') {
      throw new DkCloudIncompleteReadError(
        'SendData.aspx grid "grdSendData" reported invalid paging state.',
        { reason: 'invalid_paging_state', gridId: 'grdSendData', screen: 'SendData.aspx' },
      );
    }
    const detail =
      gridCheck.issue === 'missing_grid'
        ? 'Missing required grid "grdSendData" on SendData.aspx.'
        : gridCheck.issue === 'missing_editing_core'
          ? 'SendData.aspx grid "grdSendData" is missing EditingCore commit capability.'
          : gridCheck.issue === 'missing_send_now_setter'
            ? 'SendData.aspx grid "grdSendData" SendNow cell is missing set_value capability.'
            : `SendData.aspx grid "grdSendData" must have 1 page at index 0 (got pageCount=${gridCheck.pageCount}, pageIndex=${gridCheck.pageIndex}).`;
    throw new DkCloudIncompleteReadError(detail, {
      reason: 'send_page_shape_mismatch',
      issue: gridCheck.issue,
      gridId: 'grdSendData',
      screen: 'SendData.aspx',
    });
  }

  let rowIds: string[];
  if (sendGridRowKey.kind === 'column') {
    const rows = await readWebDataGrid(popup, 'grdSendData', {
      columns: [sendGridRowKey.name, 'SendNow'],
      allPages: false,
      timeoutMs,
      deadlineAt,
    });
    rowIds = rows.map((row) => {
      cellBoolean(row.SendNow, 'grdSendData', 'SendNow');
      return cellString(row[sendGridRowKey.name]);
    });
  } else {
    const rows = await readWebDataGrid(popup, 'grdSendData', {
      columns: ['SendNow'],
      includeDataKey: true,
      allPages: false,
      timeoutMs,
      deadlineAt,
    });
    rowIds = rows.map(({ cells, dataKey }) => {
      cellBoolean(cells.SendNow, 'grdSendData', 'SendNow');
      return readSingleDataKey(dataKey);
    });
  }
  for (const targetId of entrySystemIds) {
    const matchCount = rowIds.filter((id) => id === targetId).length;
    if (matchCount !== 1) {
      throw new DkCloudIncompleteReadError(
        matchCount === 0
          ? `SendData.aspx grid "grdSendData" has no row for entry system "${targetId}".`
          : `SendData.aspx grid "grdSendData" has ${matchCount} rows for entry system "${targetId}"; expected exactly 1.`,
        {
          reason: 'send_page_shape_mismatch',
          issue: matchCount === 0 ? 'missing_row' : 'duplicate_row',
          entrySystemId: targetId,
          matchCount,
          screen: 'SendData.aspx',
        },
      );
    }
  }
}

/**
 * Opens `SendData.aspx` read-only (GET only, no clicks, no ticks) and validates its shape
 * against the contract and target entry system before the first portal write.
 */
export async function precheckSendDataPage(
  session: DoorKingSession,
  entrySystemId: string,
  options?: { sendAll?: boolean; deadlineAt?: number },
): Promise<void> {
  const sendGridRowKey = assertSendGridContract(session.contract);
  assertWithinDeadline(options?.deadlineAt, 'precheckSendDataPage');
  const meta = await session.getSessionContext();
  const url = await session.buildPopupUrl('SendData.aspx', {
    sendall: options?.sendAll ? 'y' : 'n',
    tz: meta.timezone,
  });
  await withPopupPage(
    session.getContext(),
    url,
    '#grdSendData',
    async (popup, _remainingMs, popupDeadlineAt) => {
      await verifySendDataPageShape(
        popup,
        [entrySystemId],
        sendGridRowKey,
        popupDeadlineAt,
        session.timeoutMs,
      );
    },
    { deadlineAt: options?.deadlineAt, timeoutMs: session.timeoutMs },
  );
}

/**
 * Triggers "Send Data Now" (`sendall=n`) or "Send All Data / Set the Clock" (`sendall=y`)
 * on `SendData.aspx`.
 *
 * Reads the `grdSendData` row key from `session.contract`, verifies the Send page shape
 * (single-page grid, submit controls without `onclick`, editing prerequisites, and exact
 * target row), reads back all `SendNow` rows to confirm only the exact requested entry
 * system ID(s) are ticked, blanks `#lblMsg` and records pre-click `#hdnDataCommSessionID`
 * before clicking `#btnOK`, and requires new `#lblMsg` text or a new session ID.
 */
export async function sendData(
  session: DoorKingSession,
  entrySystemIds: string | string[],
  options: SendDataOptions &
    WriteDispatchOptions & {
      /** Runs after selection readback and before `#btnOK`, e.g. to snapshot SessionLog baseline. */
      beforeDispatch?: () => Promise<void>;
    } = {},
): Promise<SendDataResult> {
  const sendAll = Boolean(options.sendAll);
  const sendGridRowKey = assertSendGridContract(session.contract);
  assertSendSessionEventContract(session.contract, sendAll ? 'full' : 'delta');
  assertWithinDeadline(options.deadlineAt, 'sendData');
  const ids = Array.isArray(entrySystemIds) ? entrySystemIds.map(String) : [String(entrySystemIds)];
  if (ids.length === 0) {
    throw new DkCloudValidationError('sendData requires at least one entry system ID.');
  }
  const expectedIds = [...ids].sort();
  const meta = await session.getSessionContext();
  const url = await session.buildPopupUrl('SendData.aspx', {
    sendall: sendAll ? 'y' : 'n',
    tz: meta.timezone,
  });

  return withPopupPage(
    session.getContext(),
    url,
    '#grdSendData',
    async (popup, _remainingMs, popupDeadlineAt) => {
      await verifySendDataPageShape(popup, ids, sendGridRowKey, popupDeadlineAt, session.timeoutMs);
      const clearBtn = popup.locator('#btnClear');
      // Subsequent SendData actions each get min(now + session timeout, transmit trigger deadline).
      const clearClickBudget = {
        deadlineAt: options.deadlineAt,
        timeoutMs: session.timeoutMs,
        action: 'clearing SendData.aspx selection',
      };
      await waitForAsyncPostBack(popup, () => locatorClick(clearBtn, clearClickBudget), {
        timeoutMs: session.timeoutMs,
        deadlineAt: options.deadlineAt,
      });

      for (const id of ids) {
        await setGridCheckboxCell(popup, 'grdSendData', sendGridRowKey, id, 'SendNow', true, {
          commit: true,
          timeoutMs: session.timeoutMs,
          answerTimeoutMs: session.timeoutMs,
          deadlineAt: options.deadlineAt,
          answerDeadlineAt: options.settleDeadlineAt,
          signal: options.signal,
        });
      }

      await assertSendDataSelection(
        popup,
        sendGridRowKey,
        expectedIds,
        session.timeoutMs,
        options.deadlineAt,
      );

      if (options.beforeDispatch !== undefined) {
        if (options.signal?.aborted) {
          throw new DkCloudBusyError('Sidecar is shutting down.');
        }
        assertWithinDeadline(options.deadlineAt, 'sendData:beforeDispatch');
        // Second popup read runs immediately before #btnOK; re-check selection afterward in case it disturbed Send page state.
        await options.beforeDispatch();
        if (options.signal?.aborted) {
          throw new DkCloudBusyError('Sidecar is shutting down.');
        }
        assertWithinDeadline(options.deadlineAt, 'sendData:beforeDispatch');
        await assertSendDataSelection(
          popup,
          sendGridRowKey,
          expectedIds,
          session.timeoutMs,
          options.deadlineAt,
        );
      }

      // Blank #lblMsg so only new text produced by this click counts as a receipt.
      const preClickSessionId = await pageEvaluate(
        popup,
        () => {
          const msgEl = document.getElementById('lblMsg');
          if (msgEl !== null) {
            msgEl.textContent = '';
          }
          const idEl = document.getElementById('hdnDataCommSessionID') as HTMLInputElement | null;
          return idEl?.value.trim() ?? '';
        },
        {
          deadlineAt: options.deadlineAt,
          timeoutMs: session.timeoutMs,
          action: 'clearing SendData receipt before send',
        },
      );

      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnOK') },
        {
          action: 'clicking #btnOK on SendData.aspx',
          startTimeoutMs: session.timeoutMs,
          answerTimeoutMs: session.timeoutMs,
          answerDeadlineAt: options.settleDeadlineAt,
          deadlineAt: options.deadlineAt,
          signal: options.signal,
          onDispatch: options.onDispatch,
          allowRedirect: true,
          deferMessageCheck: true,
          finalCheck: {
            kind: 'sendSelection',
            gridId: 'grdSendData',
            key: sendGridRowKey,
            expectedIds,
          },
        },
      );

      // Post-dispatch receipt read uses its own budget capped by settleDeadlineAt and session timeout.
      const receipt = await pageEvaluate(
        popup,
        () => {
          const msgEl = document.getElementById('lblMsg');
          const idEl = document.getElementById('hdnDataCommSessionID') as HTMLInputElement | null;
          return {
            hasMessage: msgEl !== null,
            message: msgEl?.textContent?.trim() ?? '',
            hasSessionId: idEl !== null,
            sessionId: idEl?.value.trim() ?? '',
          };
        },
        {
          deadlineAt: options.settleDeadlineAt,
          timeoutMs: session.timeoutMs,
          action: 'reading SendData receipt',
          markOnPreExpiry: true,
        },
      );

      if (!receipt.hasMessage && !receipt.hasSessionId) {
        throw new DkCloudTransportError(
          'SendData.aspx response omitted both #lblMsg and #hdnDataCommSessionID.',
          { reason: 'missing_send_receipt' },
        );
      }

      // An unchanged #hdnDataCommSessionID is NOT treated as a receipt for this send.
      // This receipt only proves DoorKing accepted the send; it is never a SessionLog SessionID.
      const receiptId =
        receipt.hasSessionId && receipt.sessionId !== '' && receipt.sessionId !== preClickSessionId
          ? receipt.sessionId
          : '';

      if (receiptId === '' && receipt.message === '') {
        throw new DkCloudTransportError(
          'SendData.aspx produced neither a confirmation message nor a new receipt ID.',
          { reason: 'missing_send_receipt' },
        );
      }

      return {
        entrySystemIds: ids,
        sendAll,
        message: receipt.message,
        receiptId,
      };
    },
    { timeoutMs: session.timeoutMs, deadlineAt: options.deadlineAt },
  );
}

/** Triggers "Rcv Tran" (Receive Transactions Now) on `ReceiveTransactions.aspx`. */
export async function receiveTransactions(
  session: DoorKingSession,
  entrySystemIds: string | string[],
): Promise<ReceiveTransactionsResult> {
  const ids = Array.isArray(entrySystemIds) ? entrySystemIds.map(String) : [String(entrySystemIds)];
  const meta = await session.getSessionContext();
  const url = await session.buildPopupUrl('ReceiveTransactions.aspx', { tz: meta.timezone });

  return withPopupPage(
    session.getContext(),
    url,
    '#grdReceiveTransactions',
    async (popup, _remainingMs, popupDeadlineAt) => {
      const clearBtn = popup.locator('#btnClear');
      const clearCheckBudget = {
        deadlineAt: popupDeadlineAt,
        action: 'checking #btnClear on ReceiveTransactions.aspx',
      };
      if ((await locatorCount(clearBtn, clearCheckBudget)) === 0) {
        throw new DkCloudIncompleteReadError(
          'Missing required control "#btnClear" on ReceiveTransactions.aspx.',
          { missingIds: ['btnClear'], screen: 'ReceiveTransactions.aspx' },
        );
      }
      const clearClickBudget = {
        timeoutMs: session.timeoutMs,
        action: 'clearing ReceiveTransactions.aspx selection',
      };
      await waitForAsyncPostBack(popup, () => locatorClick(clearBtn, clearClickBudget), {
        timeoutMs: session.timeoutMs,
      });

      for (const id of ids) {
        await setGridCheckboxCell(
          popup,
          'grdReceiveTransactions',
          { kind: 'column', name: RECEIVE_SYSTEM_KEY_COLUMN },
          id,
          'ReceiveNow',
          true,
          {
            commit: true,
            timeoutMs: session.timeoutMs,
            answerTimeoutMs: session.timeoutMs,
          },
        );
      }

      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnOK') },
        {
          action: 'clicking #btnOK on ReceiveTransactions.aspx',
          startTimeoutMs: session.timeoutMs,
          answerTimeoutMs: session.timeoutMs,
          allowRedirect: true,
          deferMessageCheck: true,
          finalCheck: NO_FIELD_FINAL_CHECK,
        },
      );

      const { message } = await readControls(
        popup,
        { message: { id: 'lblMsg', kind: 'text' } },
        {
          screen: 'ReceiveTransactions.aspx',
          timeoutMs: session.timeoutMs,
          markOnPreExpiry: true,
        },
      );
      return { entrySystemIds: ids, message };
    },
    { timeoutMs: session.timeoutMs },
  );
}

type PollForIdleOptions = WaitForIdleOptions & {
  /** Known `SessionLog.aspx` `SessionID` (never the Send page receipt). */
  sessionLogId?: string;
  baselineSessionIds?: readonly string[];
  expectedSendEvent?: string;
  deadlineAt?: number;
  dispatchedAt?: number;
  onMatchedSessionId?: (sessionLogId: string) => void;
  onSessionLog?: (logText: string) => void;
  onSessionLogStatus?: TransmitExecutionOptions['onSessionLogStatus'];
};

async function pollForIdleLoop(
  session: DoorKingSession,
  entrySystemId: string,
  options: PollForIdleOptions,
  targetSessionLogId: string | undefined,
  baselineSet: ReadonlySet<string> | undefined,
  deadline: number,
  state: { pinnedSessionLogId: string | undefined },
): Promise<SessionLogEntry[]> {
  const pollIntervalMs = options.pollIntervalMs ?? 3000;
  let lastReportedLog: string | null = null;
  let lastLoggedStatus: SessionLogStatus | null = null;

  while (true) {
    if (options.signal?.aborted) {
      throw new DkCloudBusyError('Sidecar is shutting down.');
    }
    const remainingBeforePoll = deadline - Date.now();
    if (remainingBeforePoll <= 0) {
      throw new DkCloudTimeoutError(
        `Timed out waiting for entry system ${entrySystemId} to reach a terminal SessionLog state.`,
        {
          entrySystemId,
          deadlineAt: deadline,
          sessionLogMatched: state.pinnedSessionLogId !== undefined,
        },
      );
    }

    let entries: SessionLogEntry[];
    try {
      entries = await getSessionLog(session, entrySystemId, {
        allPages: true,
        timeoutMs: session.timeoutMs,
        deadlineAt: deadline,
      });
    } catch (err) {
      if (options.signal?.aborted) {
        throw new DkCloudBusyError('Sidecar is shutting down.');
      }
      const retryable =
        err instanceof DkCloudTimeoutError ||
        err instanceof DkCloudTransportError ||
        (err instanceof DkCloudIncompleteReadError && err.details?.reason === 'page_count_changed');
      if (!retryable) {
        throw err;
      }
      const remainingAfterError = deadline - Date.now();
      if (remainingAfterError <= 0) {
        throw new DkCloudTimeoutError(
          `Timed out waiting for entry system ${entrySystemId} to reach a terminal SessionLog state.`,
          {
            entrySystemId,
            deadlineAt: deadline,
            sessionLogMatched: state.pinnedSessionLogId !== undefined,
          },
          err,
        );
      }
      await sleepAbortable(Math.min(pollIntervalMs, remainingAfterError), options.signal);
      continue;
    }

    const matchingEntries =
      options.expectedSendEvent !== undefined
        ? entries.filter((entry) => entry.event === options.expectedSendEvent)
        : entries;

    const newIds = new Set<string>();
    if (targetSessionLogId === undefined && baselineSet !== undefined) {
      for (const entry of matchingEntries) {
        const sid = entry.session.trim();
        if (sid !== '' && !baselineSet.has(sid)) {
          newIds.add(sid);
        }
      }
    }

    if (state.pinnedSessionLogId === undefined) {
      if (newIds.size > 1) {
        throw new DkCloudTransportError(
          `Multiple new SessionLog session IDs appeared for entry system ${entrySystemId}; another transfer may have been sent at the same time.`,
          { entrySystemId, reason: 'ambiguous_session_log', sessionLogMatched: false },
        );
      }
      const [onlyNewId] = newIds;
      if (onlyNewId !== undefined) {
        state.pinnedSessionLogId = onlyNewId;
        options.onMatchedSessionId?.(onlyNewId);
      }
    } else if (targetSessionLogId === undefined && baselineSet !== undefined) {
      for (const sid of newIds) {
        if (sid !== state.pinnedSessionLogId) {
          throw new DkCloudTransportError(
            `Multiple new SessionLog session IDs appeared for entry system ${entrySystemId} ("${state.pinnedSessionLogId}" and "${sid}"); another transfer may have been sent at the same time.`,
            { entrySystemId, reason: 'ambiguous_session_log', sessionLogMatched: true },
          );
        }
      }
    }

    const targetRows =
      state.pinnedSessionLogId !== undefined
        ? matchingEntries.filter((entry) => entry.session.trim() === state.pinnedSessionLogId)
        : [];

    if (targetRows.length > 0) {
      const logText = boundSessionLogText(
        targetRows
          .map((row) => row.log)
          .filter((text) => text !== '')
          .join('\n'),
      );
      if (logText !== '' && logText !== lastReportedLog) {
        lastReportedLog = logText;
        options.onSessionLog?.(logText);
      }
      const states = targetRows.map((row) => classifySessionLogEntry(row));
      const aggregateStatus: SessionLogStatus = states.includes('running')
        ? 'running'
        : states.includes('failed')
          ? 'failed'
          : 'succeeded';
      if (
        options.dispatchedAt !== undefined &&
        state.pinnedSessionLogId !== undefined &&
        (lastLoggedStatus === null || aggregateStatus !== lastLoggedStatus)
      ) {
        const event = lastLoggedStatus === null ? 'appeared' : 'status_change';
        const elapsedS = ((Date.now() - options.dispatchedAt) / 1000).toFixed(1);
        lastLoggedStatus = aggregateStatus;
        options.onSessionLogStatus?.(event, {
          sessionLogId: state.pinnedSessionLogId,
          status: aggregateStatus,
          rows: targetRows.length,
          elapsedS,
        });
      }
      if (aggregateStatus !== 'running') {
        if (aggregateStatus === 'failed') {
          const failedRow = targetRows.find((_, i) => states[i] === 'failed') ?? targetRows[0];
          const lastLine = lastSessionLogLine(failedRow?.log ?? '', failedRow?.status ?? 'Failed');
          throw new DkCloudTransportError(
            `Entry system ${entrySystemId} transfer ended with a terminal failure: ${lastLine}`,
            {
              entrySystemId,
              reason: 'session_log_failed',
              sessionLogId: state.pinnedSessionLogId,
              sessionLogLastLine: lastLine,
              sessionLogMatched: true,
            },
          );
        }
        return entries;
      }
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new DkCloudTimeoutError(
        `Timed out waiting for entry system ${entrySystemId} to reach a terminal SessionLog state.`,
        {
          entrySystemId,
          deadlineAt: deadline,
          sessionLogMatched: state.pinnedSessionLogId !== undefined,
        },
      );
    }
    await sleepAbortable(Math.min(pollIntervalMs, remainingMs), options.signal);
  }
}

async function pollForIdle(
  session: DoorKingSession,
  entrySystemId: string,
  options: PollForIdleOptions,
): Promise<SessionLogEntry[]> {
  const deadline =
    options.deadlineAt !== undefined
      ? options.timeoutMs !== undefined
        ? Math.min(Date.now() + options.timeoutMs, options.deadlineAt)
        : options.deadlineAt
      : Date.now() + (options.timeoutMs ?? 120_000);

  const targetSessionLogId = options.sessionLogId?.trim() || undefined;
  const baselineSet =
    options.baselineSessionIds !== undefined
      ? new Set(options.baselineSessionIds.map((id) => id.trim()).filter((id) => id !== ''))
      : undefined;

  if (targetSessionLogId === undefined && baselineSet === undefined) {
    throw new DkCloudTransportError(
      `Cannot correlate SessionLog rows for entry system ${entrySystemId} without a SessionLog ID or baseline session IDs.`,
      { entrySystemId, reason: 'missing_session_correlation' },
    );
  }

  // Immutable once pinned to the single new SessionLog SessionID absent from baseline.
  const state: { pinnedSessionLogId: string | undefined } = {
    pinnedSessionLogId: targetSessionLogId,
  };
  try {
    return await pollForIdleLoop(
      session,
      entrySystemId,
      options,
      targetSessionLogId,
      baselineSet,
      deadline,
      state,
    );
  } catch (err) {
    throw withSessionLogMatched(err, state.pinnedSessionLogId !== undefined);
  }
}

/**
 * Polls `SessionLog.aspx` until the targeted transfer reaches a terminal state.
 *
 * Matches by `sessionLogId` (a known `SessionLog.aspx` `SessionID`, never the Send
 * page receipt), or by the single new `SessionID` absent from `baselineSessionIds`
 * (optionally filtered to `expectedSendEvent`). Once matched, pins that ID and reports
 * updates via `onMatchedSessionId` and `onSessionLog`. Throws immediately when neither
 * correlation input is supplied or when multiple new matching IDs appear. Retries
 * timeouts, transient transport/navigation errors, and `page_count_changed` until
 * `deadlineAt`, preserving `sessionLogMatched` on the final error.
 */
export async function waitForIdle(
  session: DoorKingSession,
  entrySystemId: string,
  options: WaitForIdleOptions & {
    sessionLogId?: string;
    baselineSessionIds?: readonly string[];
    expectedSendEvent?: string;
    deadlineAt?: number;
    onMatchedSessionId?: (sessionLogId: string) => void;
    onSessionLog?: (logText: string) => void;
  } = {},
): Promise<SessionLogEntry[]> {
  return pollForIdle(session, entrySystemId, options);
}

/**
 * Triggers a staged `'delta'` or `'full'` transfer for `entrySystemId`, reports
 * dispatch/receipt/log callbacks, and polls `SessionLog.aspx` until that session settles.
 */
export async function transmitAndSettle(
  session: DoorKingSession,
  entrySystemId: string,
  mode: 'delta' | 'full',
  options: TransmitExecutionOptions,
): Promise<void> {
  const expectedSendEvent = assertSendSessionEventContract(session.contract, mode);
  if (options.signal.aborted) {
    throw new DkCloudBusyError('Sidecar is shutting down.');
  }

  let baselineSessionIds: string[] = [];
  let dispatchedAt: number | undefined;
  const sendResult = await sendData(session, entrySystemId, {
    sendAll: mode === 'full',
    deadlineAt: options.deadlineAt,
    settleDeadlineAt: options.settleDeadlineAt,
    signal: options.signal,
    beforeDispatch: async () => {
      const baselineEntries = await getSessionLog(session, entrySystemId, {
        allPages: true,
        timeoutMs: session.timeoutMs,
        deadlineAt: options.deadlineAt,
      });
      baselineSessionIds = [
        ...new Set(baselineEntries.map((entry) => entry.session.trim()).filter((id) => id !== '')),
      ];
    },
    onDispatch: () => {
      dispatchedAt = Date.now();
      options.onDispatch();
    },
  });

  // The Send page receipt only proves acceptance; never compare it with SessionLog SessionID.
  options.onSendAccepted?.(sendResult.receiptId.trim());

  await pollForIdle(session, entrySystemId, {
    baselineSessionIds,
    expectedSendEvent,
    deadlineAt: options.settleDeadlineAt,
    dispatchedAt,
    signal: options.signal,
    onMatchedSessionId: options.onSessionId,
    onSessionLog: options.onSessionLog,
    onSessionLogStatus: options.onSessionLogStatus,
  });
}

/**
 * Verifies the authoritative gate binding and reads a full read-only `PortalProjection`
 * plus any active `ScheduledTransfers` send slots for the bound entry system.
 * When `onItemStart` is supplied, each grid/screen read requests its own deadline and
 * reports completion via `onItemComplete` so large gates can span multiple grant renewals.
 */
export async function readFullProjection(
  session: DoorKingSession,
  binding: GateBinding,
  options: {
    deadlineAt?: number;
    signal?: AbortSignal;
    onItemStart?: (itemName: string) => Promise<number> | number;
    onItemComplete?: (itemName: string, completed: number) => void;
  } = {},
): Promise<{
  projection: PortalProjection;
  activeSendSlots: string[];
  directoryIndex: ProjectionDirectoryIndex;
}> {
  let completed = 0;
  const readItem = async <T>(
    itemName: string,
    fn: (opts: { deadlineAt: number } | undefined) => Promise<T>,
  ): Promise<T> => {
    if (options.signal?.aborted) {
      throw new DkCloudBusyError('Projection read aborted.');
    }
    const itemDeadlineAt = options.onItemStart
      ? await options.onItemStart(itemName)
      : options.deadlineAt;
    assertWithinDeadline(itemDeadlineAt, `readFullProjection:${itemName}`);
    const result = await fn(
      itemDeadlineAt !== undefined ? { deadlineAt: itemDeadlineAt } : undefined,
    );
    completed += 1;
    options.onItemComplete?.(itemName, completed);
    return result;
  };

  const systems = await readItem('entrySystems', (opts) => getEntrySystems(session, opts));
  const entrySystem = verifyGateBinding(systems, binding, session.contract);
  const id = entrySystem.id;

  const residentGrid = await readItem('residents', (opts) =>
    getResidentsWithPages(session, id, opts),
  );
  const vendorGrid = await readItem('vendors', (opts) => getVendorsWithPages(session, id, opts));
  const residents = residentGrid.rows.map((entry) => entry.row);
  const vendors = vendorGrid.rows.map((entry) => entry.row);
  const stats = await readItem('statistics', (opts) => getStatistics(session, id, opts));
  const totalCards =
    residents.reduce((sum, r) => sum + r.cards.length, 0) +
    vendors.reduce((sum, v) => sum + v.cards.length, 0);
  if (
    residents.length !== stats.residents ||
    vendors.length !== stats.vendors ||
    totalCards !== stats.assignedDevices
  ) {
    throw new DkCloudIncompleteReadError(
      `Directory counts did not match EntrySystemStatistics (residents ${residents.length}/${stats.residents}, vendors ${vendors.length}/${stats.vendors}, devices ${totalCards}/${stats.assignedDevices}).`,
      {
        reason: 'statistics_count_mismatch',
        actualResidents: residents.length,
        expectedResidents: stats.residents,
        actualVendors: vendors.length,
        expectedVendors: stats.vendors,
        actualDevices: totalCards,
        expectedDevices: stats.assignedDevices,
      },
    );
  }
  const directoryIndex: ProjectionDirectoryIndex = {
    resident: buildLiveTabIndex(residentGrid),
    vendor: buildLiveTabIndex(vendorGrid),
  };
  const residentSettings = await readItem('residentSettings', (opts) =>
    getResidentSettings(session, id, opts),
  );
  const systemInfo = await readItem('systemInfo', (opts) => getSystemInfo(session, id, opts));
  const holdOpen = await readItem('holdOpen', (opts) => getHoldOpen(session, id, opts));

  const securityLevels: Record<string, SecurityLevelConfig> = {};
  const availableLevels = await readItem('securityLevelsList', (opts) =>
    getAvailableSecurityLevels(session, id, opts),
  );
  const levelKeys = availableLevels.flatMap((level) =>
    ([1, 2, 3, 4] as const).map((timeZone) => ({ level, timeZone })),
  );
  for (const { level, timeZone } of levelKeys) {
    const padded = String(level).padStart(2, '0');
    const cfg = await readItem(`securityLevel:${padded}:${timeZone}`, (opts) =>
      getSecurityLevel(session, id, padded, timeZone, opts),
    );
    securityLevels[`${padded}:${timeZone}`] = cfg;
  }

  const antiPassBack = await readItem('antiPassBack', (opts) => getAntiPassBack(session, id, opts));
  const scheduledTransfers = await readItem('scheduledTransfers', (opts) =>
    getScheduledTransfers(session, id, opts),
  );
  const relaysConfig = await readItem('relays', (opts) => getRelaysConfig(session, id, opts));
  const deviceAssociations = await readItem('deviceAssociations', (opts) =>
    getDeviceAssociations(session, id, opts),
  );
  const facilityCodes = await readItem('facilityCodes', (opts) =>
    getFacilityCodes(session, id, opts),
  );
  const holidays = await readItem('holidays', (opts) => getHolidaySchedule(session, id, opts));
  const systemMessage = await readItem('systemMessage', (opts) =>
    getSystemMessage(session, id, opts),
  );
  const relayElevator = await readItem('relayElevator', (opts) =>
    getRelayElevator(session, id, opts),
  );
  const elevatorReferences = await readItem('elevatorReferences', (opts) =>
    getElevatorReferences(session, id, opts),
  );

  const activeSendSlots = getActiveSendSlots(scheduledTransfers, id);
  return {
    projection: {
      residents,
      vendors,
      residentSettings,
      systemInfo,
      holdOpen,
      securityLevels,
      antiPassBack,
      relaysConfig,
      deviceAssociations,
      facilityCodes,
      holidays,
      systemMessage,
      relayElevator,
      elevatorReferences,
      fetchedAt: new Date().toISOString(),
    },
    activeSendSlots,
    directoryIndex,
  };
}

interface TrackedOwnerState {
  tab: DirectoryTab;
  directoryCode: string;
  fields: Record<string, unknown>;
  cards: PortalCard[];
}

function isDirectoryStep(step: CloudStep): boolean {
  return (
    step.kind === 'delete_resident' ||
    step.kind === 'delete_vendor' ||
    step.kind === 'add_resident' ||
    step.kind === 'add_vendor' ||
    step.kind === 'update_resident' ||
    step.kind === 'update_vendor' ||
    step.kind === 'delete_device' ||
    step.kind === 'add_device'
  );
}

function directoryStepTarget(step: CloudStep): { tab: DirectoryTab; code: string } | null {
  switch (step.kind) {
    case 'delete_resident':
    case 'update_resident':
      return { tab: 'resident', code: step.directoryCode };
    case 'delete_vendor':
    case 'update_vendor':
      return { tab: 'vendor', code: step.directoryCode };
    case 'add_resident':
      return { tab: 'resident', code: step.data.directoryCode ?? '' };
    case 'add_vendor':
      return { tab: 'vendor', code: step.data.directoryCode ?? '' };
    case 'delete_device':
    case 'add_device':
      return { tab: step.tab, code: step.directoryCode };
    case 'update_system_info':
    case 'update_relays':
    case 'update_hold_open':
    case 'update_security_level':
    case 'update_anti_pass_back':
    case 'update_facility_codes':
    case 'update_holidays':
    case 'update_system_message':
    case 'update_relay_elevator':
    case 'update_elevator_references':
      return null;
  }
}

/** Internal per-owner row metadata retained alongside a stored operation projection. */
export interface LiveOwnerEntry {
  id: string;
  directoryCode: string;
  pageIndex: number;
  rowIndex: number;
  fields: Record<string, unknown>;
  cardDevices: string[];
}

/** Normalized-code lookup index and page size captured from a single tab grid read. */
export interface LiveTabIndex {
  byCode: Map<string, LiveOwnerEntry[]>;
  pageSize: number;
}

/** Sidecar-internal directory index captured from the same read as a `PortalProjection`. */
export interface ProjectionDirectoryIndex {
  resident: LiveTabIndex;
  vendor: LiveTabIndex;
}

interface ExpectedGridOwner {
  tab: DirectoryTab;
  directoryCode: string;
  fields: Record<string, unknown>;
  cardDevices: string[];
}

function cloneLiveTabIndex(index: LiveTabIndex): LiveTabIndex {
  const byCode = new Map<string, LiveOwnerEntry[]>();
  for (const [normCode, list] of index.byCode) {
    byCode.set(
      normCode,
      list.map((entry) => ({
        ...entry,
        fields: { ...entry.fields },
        cardDevices: [...entry.cardDevices],
      })),
    );
  }
  return { byCode, pageSize: index.pageSize };
}

function expectedMapFromIndex(
  action: string,
  tab: DirectoryTab,
  index: LiveTabIndex,
): Map<string, ExpectedGridOwner> {
  const out = new Map<string, ExpectedGridOwner>();
  for (const [normCode, list] of index.byCode) {
    const first = list[0];
    if (normCode === '' || list.length !== 1 || first === undefined) {
      throwConflict(action, tab, ['directoryCode'], first?.directoryCode ?? normCode);
    }
    out.set(normCode, {
      tab,
      directoryCode: first.directoryCode,
      fields: { ...first.fields },
      cardDevices: [...first.cardDevices],
    });
  }
  return out;
}

function assertTabMatchesExpected(
  action: string,
  tab: DirectoryTab,
  actual: LiveTabIndex,
  expectedByCode: Map<string, ExpectedGridOwner>,
): void {
  for (const [normCode, list] of actual.byCode) {
    const live = list[0];
    if (normCode === '' || list.length !== 1 || live === undefined) {
      throwConflict(action, tab, ['directoryCode'], live?.directoryCode ?? normCode);
    }
    const expected = expectedByCode.get(normCode);
    if (expected === undefined) {
      throwConflict(action, tab, ['directoryCode'], live.directoryCode);
    }
    const diffFields = diffRecords(live.fields, expected.fields, {
      normalize: { elevatorRefno: trimScalar, directoryCode: normalizeCodeField },
    });
    const liveDevices = [...live.cardDevices].sort();
    const expDevices = [...expected.cardDevices].sort();
    if (canonicalJson(liveDevices) !== canonicalJson(expDevices)) {
      diffFields.push('cards');
    }
    if (diffFields.length > 0) {
      throwConflict(action, tab, diffFields, expected.directoryCode);
    }
  }
  for (const [normCode, expected] of expectedByCode) {
    if (!actual.byCode.has(normCode)) {
      throwConflict(action, tab, ['directoryCode'], expected.directoryCode);
    }
  }
}

/** Builds a normalized-code {@link LiveTabIndex} from a single `get*WithPages` grid read. */
export function buildLiveTabIndex<
  TRow extends { id: string; directoryCode: string; cards: PortalCard[] },
>(grid: DirectoryRowsWithPages<TRow>): LiveTabIndex {
  const byCode = new Map<string, LiveOwnerEntry[]>();
  for (const entry of grid.rows) {
    const normCode = normalizeDirectoryCodeKey(entry.row.directoryCode);
    const raw = entry.row as Record<string, unknown>;
    const fields: Record<string, unknown> = {};
    for (const key of Object.keys(raw)) {
      if (
        key !== 'id' &&
        key !== 'cards' &&
        key !== 'deviceType' &&
        key !== 'device' &&
        key !== 'multiDevice' &&
        key !== 'extraDevices'
      ) {
        fields[key] = raw[key];
      }
    }
    const item: LiveOwnerEntry = {
      id: entry.row.id,
      directoryCode: entry.row.directoryCode,
      pageIndex: entry.pageIndex,
      rowIndex: entry.rowIndex,
      fields,
      cardDevices: entry.row.cards.map((c) => c.device),
    };
    const list = byCode.get(normCode) ?? [];
    list.push(item);
    byCode.set(normCode, list);
  }
  return {
    byCode,
    pageSize: Math.max(1, grid.pageSize),
  };
}

function removeEntryFromTabIndex(
  index: LiveTabIndex,
  normCode: string,
  removed: LiveOwnerEntry,
): void {
  const hadLocation = removed.pageIndex >= 0 && removed.rowIndex >= 0;
  const removedGlobal = hadLocation ? removed.pageIndex * index.pageSize + removed.rowIndex : -1;
  index.byCode.delete(normCode);
  if (!hadLocation) {
    return;
  }
  for (const list of index.byCode.values()) {
    for (const item of list) {
      if (item.pageIndex < 0 || item.rowIndex < 0) {
        continue;
      }
      const itemGlobal = item.pageIndex * index.pageSize + item.rowIndex;
      if (itemGlobal > removedGlobal) {
        const shifted = itemGlobal - 1;
        item.pageIndex = Math.floor(shifted / index.pageSize);
        item.rowIndex = shifted % index.pageSize;
      }
    }
  }
}

function isReloadableIndexError(error: unknown): boolean {
  return (
    error instanceof DkCloudIncompleteReadError &&
    (error.details?.reason === 'missing_row_in_hint_window' ||
      error.details?.reason === 'page_count_changed')
  );
}

function diffInitialGridOwner(
  live: LiveOwnerEntry,
  expected: { fields: object; cards: PortalCard[] },
): string[] {
  const fields = diffRecords(live.fields, expected.fields, {
    normalize: { elevatorRefno: trimScalar, directoryCode: normalizeCodeField },
  });
  const liveDevices = [...live.cardDevices].sort();
  const expDevices = expected.cards.map((c) => c.device).sort();
  if (canonicalJson(liveDevices) !== canonicalJson(expDevices)) {
    fields.push('cards');
  }
  return fields;
}

function removeOneExpectedCard(cards: readonly PortalCard[], device: string): PortalCard[] {
  const idx = cards.findIndex((c) => c.device === device);
  if (idx < 0) {
    return [...cards];
  }
  return [...cards.slice(0, idx), ...cards.slice(idx + 1)];
}

function initialResidentFields(data: StagedResidentInput): Record<string, unknown> {
  return {
    name: data.name ?? '',
    hide: data.hide ?? false,
    areaCode: data.areaCode ?? '',
    phone: data.phone ?? '',
    directoryCode: data.directoryCode ?? '',
    entryCode: data.entryCode ?? '',
    securityLevel: data.securityLevel ?? '',
    floor: data.floor ?? '',
    elevatorRefno: data.elevatorRefno ?? '',
    notes: data.notes ?? '',
  };
}

function initialVendorFields(data: StagedVendorInput): Record<string, unknown> {
  return {
    name: data.name ?? '',
    directoryCode: data.directoryCode ?? '',
    entryCode: data.entryCode ?? '',
    securityLevel: data.securityLevel ?? '',
    floor: data.floor ?? '',
    elevatorRefno: data.elevatorRefno ?? '',
    notes: data.notes ?? '',
  };
}

function patchOwnerFields(target: Record<string, unknown>, patch: object): void {
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      target[key] = value;
    }
  }
}

/**
 * Executes an ordered `/apply` plan against DK Cloud.
 * Reads both directory tabs at most once at the start (when directory/device steps
 * or `owners` are present), checks every touched owner and required absence before
 * the first write, maintains an in-memory normalized-code index across confirmed steps,
 * and still verifies each step's loaded form and cards via `verifyBefore` right before saving.
 */
export async function executeApplyPlan(
  session: DoorKingSession,
  entrySystemId: string,
  owners: readonly PlannedOwnerBefore[],
  steps: readonly CloudStep[],
  options: ExecuteApplyPlanOptions,
): Promise<void> {
  const throwIfAborted = (): void => {
    if (options.signal?.aborted) {
      throw new DkCloudBusyError('Apply aborted.');
    }
  };

  // Validate send-mode and step-specific contract requirements before any portal read or write.
  if (options.transferMode !== undefined) {
    assertSendGridContract(session.contract);
    assertSendSessionEventContract(session.contract, options.transferMode);
  }
  const stepAnswerKey = (step: CloudStep): WriteAnswerKey => {
    switch (step.kind) {
      case 'add_resident':
      case 'update_resident':
        return 'residentSaved';
      case 'delete_resident':
        return 'residentDeleted';
      case 'add_vendor':
      case 'update_vendor':
        return 'vendorSaved';
      case 'delete_vendor':
        return 'vendorDeleted';
      case 'add_device':
        return step.tab === 'resident' ? 'residentDeviceSaved' : 'vendorDeviceSaved';
      case 'delete_device':
        return step.tab === 'resident' ? 'residentDeviceDeleted' : 'vendorDeviceDeleted';
      case 'update_system_info':
        return resolveSystemInfoAnswerKey(step.data);
      case 'update_relays':
        return 'relaysSaved';
      case 'update_hold_open':
        return 'holdOpenSaved';
      case 'update_security_level':
        return 'securityLevelSaved';
      case 'update_anti_pass_back':
        return 'antiPassBackSaved';
      case 'update_facility_codes':
        return 'facilityCodesSaved';
      case 'update_holidays':
        return 'holidayScheduleSaved';
      case 'update_system_message':
        return 'systemMessageSaved';
      case 'update_relay_elevator':
        return 'relayElevatorSaved';
      case 'update_elevator_references':
        return 'elevatorReferencesSaved';
    }
  };
  for (const step of steps) {
    assertSuccessMessageContract(session.contract, stepAnswerKey(step));
    if (step.kind === 'delete_resident') {
      assertDeleteConfirmContract(session.contract, 'resident');
    } else if (step.kind === 'delete_vendor') {
      assertDeleteConfirmContract(session.contract, 'vendor');
    } else if (step.kind === 'delete_device') {
      assertDeviceDeleteContract(session.contract, step.tab);
    } else if (step.kind === 'update_relays') {
      if (step.options?.tracker1Enabled !== undefined) {
        assertTrackerSwitchContract(session.contract, 'tracker1');
      }
      if (step.options?.tracker2Enabled !== undefined) {
        assertTrackerSwitchContract(session.contract, 'tracker2');
      }
    } else if (
      step.kind === 'update_holidays' &&
      step.config.holidaysForSecurityLevels !== step.expectedBefore.holidaysForSecurityLevels
    ) {
      assertHolidayToggleContract(session.contract);
      assertSuccessMessageContract(session.contract, 'holidayToggleSaved');
    }
    if (step.kind === 'update_security_level') {
      assertTimeSpan('securityLevel.endTime', step.config.beginTime, step.config.endTime);
    }
    if (step.kind === 'update_hold_open') {
      assertTimeSpan(`holdOpen.${step.slot.slot}.endTime`, step.slot.beginTime, step.slot.endTime);
    }
    if (
      step.kind === 'add_resident' ||
      step.kind === 'add_vendor' ||
      step.kind === 'update_resident' ||
      step.kind === 'update_vendor'
    ) {
      assertStagedFloor(step.data.floor);
    }
    if (
      (step.kind === 'update_resident' || step.kind === 'update_vendor') &&
      step.data.directoryCode !== undefined &&
      normalizeDirectoryCodeKey(step.data.directoryCode) !==
        normalizeDirectoryCodeKey(step.directoryCode)
    ) {
      throw new DkCloudValidationError(
        `Step ${step.stepId} (${step.kind}) cannot change directoryCode from "${step.directoryCode}" to "${step.data.directoryCode}".`,
        {
          stepId: step.stepId,
          directoryCode: step.directoryCode,
          requestedDirectoryCode: step.data.directoryCode,
        },
      );
    }
  }

  const hasDirectoryWork = owners.length > 0 || steps.some(isDirectoryStep);
  const liveByTab: Record<DirectoryTab, LiveTabIndex> = {
    resident: { byCode: new Map(), pageSize: 1 },
    vendor: { byCode: new Map(), pageSize: 1 },
  };
  const expectedByTab: Record<DirectoryTab, Map<string, ExpectedGridOwner>> = {
    resident: new Map(),
    vendor: new Map(),
  };
  // Track unproven verifyAfter:false writes separately from DOM staleness so a single tree
  // refresh cannot erase the proof obligation for the other directory tab.
  const unverifiedTabs = new Set<DirectoryTab>();
  const pendingStepsByTab: Record<DirectoryTab, CloudStep[]> = {
    resident: [],
    vendor: [],
  };
  const ownerState = new Map<string, TrackedOwnerState>();
  const lastAddIdxByTab: Partial<Record<DirectoryTab, number>> = {};
  const firstNewIdNeedByTab: Record<
    DirectoryTab,
    { idx: number; stepId: string; code: string } | null
  > = {
    resident: null,
    vendor: null,
  };

  const reloadTabIndex = async (tab: DirectoryTab, label: string): Promise<void> => {
    throwIfAborted();
    const reloadDeadlineAt = options.onGridReadStart
      ? await options.onGridReadStart(label)
      : options.deadlineAt;
    try {
      assertWithinDeadline(reloadDeadlineAt, `executeApplyPlan:${label}`);
      const refreshedGrid =
        tab === 'resident'
          ? await getResidentsWithPages(session, entrySystemId, { deadlineAt: reloadDeadlineAt })
          : await getVendorsWithPages(session, entrySystemId, { deadlineAt: reloadDeadlineAt });
      const refreshedIndex = buildLiveTabIndex(refreshedGrid);
      assertTabMatchesExpected(
        `executeApplyPlan:${label}`,
        tab,
        refreshedIndex,
        expectedByTab[tab],
      );
      liveByTab[tab] = refreshedIndex;
      unverifiedTabs.delete(tab);
      const pending = pendingStepsByTab[tab].splice(0);
      for (const pendingStep of pending) {
        options.onStepComplete?.(pendingStep, 'applied');
      }
    } finally {
      options.onGridReadComplete?.();
    }
  };

  if (options.transferMode !== undefined) {
    await precheckSendDataPage(session, entrySystemId, {
      sendAll: options.transferMode === 'full',
      deadlineAt: options.deadlineAt,
    });
  }

  if (hasDirectoryWork) {
    const precheckAction = 'executeApplyPlan:precheck';
    expectedByTab.resident = expectedMapFromIndex(
      precheckAction,
      'resident',
      options.expectedDirectory.resident,
    );
    expectedByTab.vendor = expectedMapFromIndex(
      precheckAction,
      'vendor',
      options.expectedDirectory.vendor,
    );

    // Read each directory tab as its own grid item with its own grant check and deadline.
    throwIfAborted();
    const resDeadlineAt = options.onGridReadStart
      ? await options.onGridReadStart('read_residents')
      : options.deadlineAt;
    let residentGrid: Awaited<ReturnType<typeof getResidentsWithPages>>;
    try {
      assertWithinDeadline(resDeadlineAt, 'executeApplyPlan:readResidents');
      residentGrid = await getResidentsWithPages(session, entrySystemId, {
        deadlineAt: resDeadlineAt,
      });
    } finally {
      options.onGridReadComplete?.();
    }
    throwIfAborted();
    const venDeadlineAt = options.onGridReadStart
      ? await options.onGridReadStart('read_vendors')
      : options.deadlineAt;
    let vendorGrid: Awaited<ReturnType<typeof getVendorsWithPages>>;
    try {
      assertWithinDeadline(venDeadlineAt, 'executeApplyPlan:readVendors');
      vendorGrid = await getVendorsWithPages(session, entrySystemId, {
        deadlineAt: venDeadlineAt,
      });
    } finally {
      options.onGridReadComplete?.();
    }
    liveByTab.resident = buildLiveTabIndex(residentGrid);
    liveByTab.vendor = buildLiveTabIndex(vendorGrid);

    assertTabMatchesExpected(
      precheckAction,
      'resident',
      liveByTab.resident,
      expectedByTab.resident,
    );
    assertTabMatchesExpected(precheckAction, 'vendor', liveByTab.vendor, expectedByTab.vendor);
    for (const entry of owners) {
      const normCode = normalizeDirectoryCodeKey(entry.directoryCode);
      if (normCode === '') {
        throwConflict(precheckAction, entry.tab, ['directoryCode'], '');
      }
      const key = `${entry.tab}:${normCode}`;
      if (ownerState.has(key)) {
        throwConflict(precheckAction, entry.tab, ['directoryCode'], entry.directoryCode);
      }
      const otherTab: DirectoryTab = entry.tab === 'resident' ? 'vendor' : 'resident';
      const tabMatches = liveByTab[entry.tab].byCode.get(normCode) ?? [];
      const otherMatches = liveByTab[otherTab].byCode.get(normCode) ?? [];
      if (tabMatches.length > 1 || otherMatches.length > 0) {
        throwConflict(precheckAction, entry.tab, ['directoryCode'], entry.directoryCode);
      }
      const liveEntry = tabMatches[0];
      if (liveEntry !== undefined) {
        const diffFields = diffInitialGridOwner(liveEntry, entry.before);
        if (diffFields.length > 0) {
          throwConflict(precheckAction, entry.tab, diffFields, entry.directoryCode);
        }
      }
      ownerState.set(key, {
        tab: entry.tab,
        directoryCode: entry.directoryCode,
        fields: structuredClone(entry.before.fields),
        cards: entry.before.cards.map((c) => ({ device: c.device, notes: c.notes })),
      });
    }

    const deletedBeforeAdd = new Set<string>();
    const addedByPlan = new Map<string, number>();
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (step === undefined) {
        continue;
      }
      const target = directoryStepTarget(step);
      if (target === null) {
        continue;
      }
      const normCode = normalizeDirectoryCodeKey(target.code);
      if (normCode === '') {
        throwConflict(
          `executeApplyPlan:${step.kind}:${step.stepId}`,
          target.tab,
          ['directoryCode'],
          '',
        );
      }
      const key = `${target.tab}:${normCode}`;
      const otherTab: DirectoryTab = target.tab === 'resident' ? 'vendor' : 'resident';
      const otherKey = `${otherTab}:${normCode}`;
      const liveMatches = liveByTab[target.tab].byCode.get(normCode) ?? [];
      if (liveMatches.length > 1) {
        throwConflict(
          `executeApplyPlan:${step.kind}:${step.stepId}`,
          target.tab,
          ['directoryCode'],
          target.code,
        );
      }

      if (step.kind === 'delete_resident' || step.kind === 'delete_vendor') {
        if (liveMatches.length === 1 && !ownerState.has(key) && !addedByPlan.has(key)) {
          throwConflict(
            `executeApplyPlan:${step.kind}:${step.stepId}`,
            target.tab,
            ['directoryCode'],
            target.code,
          );
        }
        const addIdx = addedByPlan.get(key);
        if (addIdx !== undefined) {
          firstNewIdNeedByTab[target.tab] ??= { idx: i, stepId: step.stepId, code: target.code };
          addedByPlan.delete(key);
        }
        deletedBeforeAdd.add(key);
      } else if (step.kind === 'add_resident' || step.kind === 'add_vendor') {
        if (liveMatches.length > 0 && !deletedBeforeAdd.has(key)) {
          throwConflict(
            `executeApplyPlan:${step.kind}:${step.stepId}`,
            target.tab,
            ['directoryCode'],
            target.code,
          );
        }
        const otherMatches = liveByTab[otherTab].byCode.get(normCode) ?? [];
        if (otherMatches.length > 0 && !deletedBeforeAdd.has(otherKey)) {
          throwConflict(
            `executeApplyPlan:${step.kind}:${step.stepId}`,
            target.tab,
            ['directoryCode'],
            target.code,
          );
        }
        addedByPlan.set(key, i);
        lastAddIdxByTab[target.tab] = i;
      } else if (
        step.kind === 'update_resident' ||
        step.kind === 'update_vendor' ||
        step.kind === 'add_device' ||
        step.kind === 'delete_device'
      ) {
        // Only delete_resident/delete_vendor may find nobody; delete_device requires its owner.
        const addIdx = addedByPlan.get(key);
        if (addIdx !== undefined) {
          firstNewIdNeedByTab[target.tab] ??= { idx: i, stepId: step.stepId, code: target.code };
        } else if (liveMatches.length !== 1 || !ownerState.has(key)) {
          throwConflict(
            `executeApplyPlan:${step.kind}:${step.stepId}`,
            target.tab,
            ['directoryCode'],
            target.code,
          );
        }
      }
    }
    for (const tab of ['resident', 'vendor'] as const) {
      const firstNeed = firstNewIdNeedByTab[tab];
      const lastAddIdx = lastAddIdxByTab[tab];
      if (firstNeed !== null && lastAddIdx !== undefined && firstNeed.idx < lastAddIdx) {
        throw new DkCloudOperationError(
          'VALIDATION_ERROR',
          `Step "${firstNeed.stepId}" needs newly added ${tab} "${firstNeed.code}" before the last ${tab} add in the plan.`,
          { tab, stepId: firstNeed.stepId, directoryCode: firstNeed.code },
        );
      }
    }
  }

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step === undefined) {
      continue;
    }
    throwIfAborted();
    const action = `executeApplyPlan:${step.kind}:${step.stepId}`;
    const answerReserveMs =
      options.stepTimeoutMs !== undefined
        ? Math.min(session.timeoutMs, Math.floor(options.stepTimeoutMs / 4))
        : undefined;
    const stepDeadlineAt = options.onStepStart
      ? await options.onStepStart(step)
      : options.deadlineAt;
    assertWithinDeadline(stepDeadlineAt, action);

    let dispatched = false;
    const dispatch: WriteDispatchOptions = {
      deadlineAt: stepDeadlineAt,
      answerReserveMs,
      signal: options.signal,
      onDispatch: () => {
        dispatched = true;
        options.onDispatch?.(step);
      },
    };

    /**
     * Runs a directory step using the hinted page window (`±1`) and rebuilds the tab
     * index via a separately budgeted grid read once if the row moved before dispatch.
     */
    const runWithIndexReload = async (
      tab: DirectoryTab,
      normCode: string,
      directoryCode: string,
      run: (entry: LiveOwnerEntry, stepDispatch: WriteDispatchOptions) => Promise<void>,
    ): Promise<void> => {
      const initialMatches = liveByTab[tab].byCode.get(normCode) ?? [];
      const currentEntry = initialMatches[0];
      if (initialMatches.length !== 1 || currentEntry === undefined || currentEntry.id === '') {
        throwConflict(action, tab, ['directoryCode'], directoryCode);
      }
      try {
        await run(currentEntry, dispatch);
      } catch (error) {
        if (dispatched || !isReloadableIndexError(error)) {
          throw error;
        }
        await reloadTabIndex(tab, `reload_${tab}`);
        const reloadedMatches = liveByTab[tab].byCode.get(normCode) ?? [];
        const retryEntry = reloadedMatches[0];
        if (reloadedMatches.length !== 1 || retryEntry === undefined || retryEntry.id === '') {
          throwConflict(action, tab, ['directoryCode'], directoryCode);
        }
        const retryDeadlineAt = options.onStepStart
          ? await options.onStepStart(step)
          : options.deadlineAt;
        assertWithinDeadline(retryDeadlineAt, action);
        const retryDispatch: WriteDispatchOptions = {
          ...dispatch,
          deadlineAt: retryDeadlineAt,
        };
        await run(retryEntry, retryDispatch);
      }
    };

    let status: 'applied' | 'skipped_idempotent' = 'applied';
    let verifiedByPostAddReload = false;

    switch (step.kind) {
      case 'delete_resident':
      case 'delete_vendor': {
        const tab: DirectoryTab = step.kind === 'delete_resident' ? 'resident' : 'vendor';
        const normCode = normalizeDirectoryCodeKey(step.directoryCode);
        const key = `${tab}:${normCode}`;
        const initialEntry = liveByTab[tab].byCode.get(normCode)?.[0] ?? null;
        if (initialEntry === null) {
          status = 'skipped_idempotent';
          break;
        }
        const expected = ownerState.get(key);
        if (expected === undefined) {
          throwConflict(action, tab, ['directoryCode'], step.directoryCode);
        }
        const deleteFn = tab === 'resident' ? deleteResident : deleteVendor;
        let deletedEntry = initialEntry;
        await runWithIndexReload(tab, normCode, step.directoryCode, async (entry, stepDispatch) => {
          deletedEntry = entry;
          await deleteFn(session, entrySystemId, entry.id, {
            ...stepDispatch,
            verifyAfter: false,
            hintPageIndex: entry.pageIndex >= 0 ? entry.pageIndex : undefined,
            hintOnly: entry.pageIndex >= 0,
            onRowPageResolved: (pageIndex) => {
              entry.pageIndex = pageIndex;
            },
            verifyBefore: (actual) => {
              const fields = diffDirectorySnapshot(actual, expected);
              if (fields.length > 0) {
                throwConflict(action, tab, fields, step.directoryCode);
              }
              assertCardNotesReadableForDelete(action, actual.devices, expected.cards);
            },
          });
        });
        removeEntryFromTabIndex(liveByTab[tab], normCode, deletedEntry);
        ownerState.delete(key);
        expectedByTab[tab].delete(normCode);
        break;
      }
      case 'add_resident':
      case 'add_vendor': {
        const tab: DirectoryTab = step.kind === 'add_resident' ? 'resident' : 'vendor';
        const otherTab: DirectoryTab = tab === 'resident' ? 'vendor' : 'resident';
        const code = step.data.directoryCode ?? '';
        const normCode = normalizeDirectoryCodeKey(code);
        const key = `${tab}:${normCode}`;
        if (
          (liveByTab[tab].byCode.get(normCode)?.length ?? 0) > 0 ||
          (liveByTab[otherTab].byCode.get(normCode)?.length ?? 0) > 0
        ) {
          throwConflict(action, tab, ['directoryCode'], code);
        }
        const addOptions = { ...dispatch, verifyAfter: false };
        if (step.kind === 'add_resident') {
          await addResident(session, entrySystemId, step.data, addOptions);
        } else {
          await addVendor(session, entrySystemId, step.data, addOptions);
        }
        const fields =
          step.kind === 'add_resident'
            ? initialResidentFields(step.data)
            : initialVendorFields(step.data);
        // Track presence immediately without searching after each add.
        liveByTab[tab].byCode.set(normCode, [
          {
            id: '',
            directoryCode: code,
            pageIndex: -1,
            rowIndex: -1,
            fields: structuredClone(fields),
            cardDevices: [],
          },
        ]);
        ownerState.set(key, {
          tab,
          directoryCode: code,
          fields,
          cards: [],
        });
        expectedByTab[tab].set(normCode, {
          tab,
          directoryCode: code,
          fields: structuredClone(fields),
          cardDevices: [],
        });
        // After the last add on this tab, reload once if later steps need new IDs;
        // reloadTabIndex validates the full tab against expectedByTab.
        if (lastAddIdxByTab[tab] === i && firstNewIdNeedByTab[tab] !== null) {
          await reloadTabIndex(tab, `reload_${tab}`);
          verifiedByPostAddReload = true;
        }
        break;
      }
      case 'update_resident':
      case 'update_vendor': {
        const tab: DirectoryTab = step.kind === 'update_resident' ? 'resident' : 'vendor';
        const normCode = normalizeDirectoryCodeKey(step.directoryCode);
        const key = `${tab}:${normCode}`;
        const expected = ownerState.get(key);
        if (expected === undefined) {
          throwConflict(action, tab, ['directoryCode'], step.directoryCode);
        }
        await runWithIndexReload(tab, normCode, step.directoryCode, async (entry, stepDispatch) => {
          const hintPageIndex = entry.pageIndex >= 0 ? entry.pageIndex : undefined;
          const hintOnly = entry.pageIndex >= 0;
          const onRowPageResolved = (pageIndex: number): void => {
            entry.pageIndex = pageIndex;
          };
          if (step.kind === 'update_resident') {
            await updateResident(session, entrySystemId, entry.id, step.data, {
              ...stepDispatch,
              verifyAfter: false,
              hintPageIndex,
              hintOnly,
              onRowPageResolved,
              verifyBefore: (actual) => {
                const fields = diffDirectorySnapshot(actual, expected);
                if (fields.length > 0) {
                  throwConflict(action, tab, fields, step.directoryCode);
                }
              },
            });
          } else {
            await updateVendor(session, entrySystemId, entry.id, step.data, {
              ...stepDispatch,
              verifyAfter: false,
              hintPageIndex,
              hintOnly,
              onRowPageResolved,
              verifyBefore: (actual) => {
                const fields = diffDirectorySnapshot(actual, expected);
                if (fields.length > 0) {
                  throwConflict(action, tab, fields, step.directoryCode);
                }
              },
            });
          }
        });
        patchOwnerFields(expected.fields, step.data);
        const expRow = expectedByTab[tab].get(normCode);
        if (expRow !== undefined) {
          patchOwnerFields(expRow.fields, step.data);
        }
        break;
      }
      case 'delete_device': {
        const normCode = normalizeDirectoryCodeKey(step.directoryCode);
        const key = `${step.tab}:${normCode}`;
        const expected = ownerState.get(key);
        if (expected === undefined) {
          throwConflict(action, step.tab, ['directoryCode'], step.directoryCode);
        }
        await runWithIndexReload(
          step.tab,
          normCode,
          step.directoryCode,
          async (entry, stepDispatch) => {
            const hintPageIndex = entry.pageIndex >= 0 ? entry.pageIndex : undefined;
            const hintOnly = entry.pageIndex >= 0;
            const onRowPageResolved = (pageIndex: number): void => {
              entry.pageIndex = pageIndex;
            };
            const snapshot = await getDirectoryDevicesSnapshot(
              session,
              step.tab,
              entrySystemId,
              entry.id,
              {
                deadlineAt: stepDispatch.deadlineAt,
                hintPageIndex,
                hintOnly,
                onRowPageResolved,
              },
            );
            const expectedCount = expected.cards.filter((c) => c.device === step.device).length;
            const actualCount = snapshot.devices.filter((d) => d.device === step.device).length;
            if (actualCount === 0 && expectedCount === 0) {
              assertOwnerDevicesMatch(
                action,
                step.tab,
                step.directoryCode,
                snapshot,
                expected.cards,
              );
              status = 'skipped_idempotent';
              return;
            }
            if (expectedCount > 0 && actualCount === expectedCount - 1) {
              // Card already gone counts as deleted only when all remaining state matches.
              const afterDeleteCards = removeOneExpectedCard(expected.cards, step.device);
              assertOwnerDevicesMatch(
                action,
                step.tab,
                step.directoryCode,
                snapshot,
                afterDeleteCards,
              );
              expected.cards = afterDeleteCards;
              const expRow = expectedByTab[step.tab].get(normCode);
              if (expRow !== undefined) {
                expRow.cardDevices = afterDeleteCards.map((c) => c.device);
              }
              status = 'skipped_idempotent';
              return;
            }
            await deleteDirectoryDevice(session, step.tab, entrySystemId, entry.id, step.device, {
              ...stepDispatch,
              hintPageIndex: entry.pageIndex >= 0 ? entry.pageIndex : undefined,
              hintOnly: entry.pageIndex >= 0,
              onRowPageResolved,
              verifyBefore: (actual) => {
                assertOwnerDevicesMatch(
                  action,
                  step.tab,
                  step.directoryCode,
                  actual,
                  expected.cards,
                );
                assertCardNotesReadableForDelete(
                  action,
                  actual.devices,
                  expected.cards,
                  step.device,
                );
              },
            });
            expected.cards = removeOneExpectedCard(expected.cards, step.device);
            const expRow = expectedByTab[step.tab].get(normCode);
            if (expRow !== undefined) {
              expRow.cardDevices = expected.cards.map((c) => c.device);
            }
          },
        );
        break;
      }
      case 'add_device': {
        const normCode = normalizeDirectoryCodeKey(step.directoryCode);
        const key = `${step.tab}:${normCode}`;
        const expected = ownerState.get(key);
        if (expected === undefined) {
          throwConflict(action, step.tab, ['directoryCode'], step.directoryCode);
        }
        await runWithIndexReload(
          step.tab,
          normCode,
          step.directoryCode,
          async (entry, stepDispatch) => {
            await addDirectoryDevice(session, step.tab, entrySystemId, entry.id, step.data, {
              ...stepDispatch,
              hintPageIndex: entry.pageIndex >= 0 ? entry.pageIndex : undefined,
              hintOnly: entry.pageIndex >= 0,
              onRowPageResolved: (pageIndex) => {
                entry.pageIndex = pageIndex;
              },
              verifyBefore: (actual) =>
                assertOwnerDevicesMatch(
                  action,
                  step.tab,
                  step.directoryCode,
                  actual,
                  expected.cards,
                ),
            });
          },
        );
        expected.cards.push({ device: step.data.device, notes: step.data.notes ?? '' });
        const expRow = expectedByTab[step.tab].get(normCode);
        if (expRow !== undefined) {
          expRow.cardDevices = expected.cards.map((c) => c.device);
        }
        break;
      }
      case 'update_system_info': {
        await updateSystemInfo(session, entrySystemId, step.data, {
          ...dispatch,
          verifyBefore: (actual) =>
            assertSettingMatches(
              action,
              diffRecords(actual, step.expectedBefore, {
                normalize: { relays: byNumericKey('relayIndex') },
              }),
            ),
        });
        break;
      }
      case 'update_relays': {
        await updateRelays(session, entrySystemId, step.relays, {
          ...step.options,
          ...dispatch,
          verifyBefore: (actual) =>
            assertSettingMatches(action, diffRelaysBefore(actual, step.expectedBefore)),
        });
        break;
      }
      case 'update_hold_open': {
        await updateHoldOpen(session, entrySystemId, [step.slot], {
          ...dispatch,
          verifyBefore: (actual) => {
            const actBySlot = new Map(actual.map((s) => [s.slot, s]));
            const expBySlot = new Map(step.expectedBefore.map((s) => [s.slot, s]));
            const fields: string[] = [];
            for (const slot of new Set([...actBySlot.keys(), ...expBySlot.keys()])) {
              const a = actBySlot.get(slot);
              const e = expBySlot.get(slot);
              if (a === undefined || e === undefined) {
                fields.push(`slot:${slot}`);
                continue;
              }
              const slotFields = [
                ...diffRecords(a, e, { omitKeys: ['relays'] }),
                ...diffRelayBoolMap(a.relays, e.relays, step.toggledTrackerRanges, 'relay'),
              ];
              if (slotFields.length > 0) {
                fields.push(`slot:${slot}`);
              }
            }
            assertSettingMatches(action, fields);
          },
        });
        break;
      }
      case 'update_security_level': {
        await updateSecurityLevel(session, entrySystemId, step.config, {
          ...dispatch,
          verifyBefore: (actual) =>
            assertSettingMatches(action, [
              ...diffRecords(actual, step.expectedBefore, {
                ignoreUndefinedExpected: ['timeZoneLabel', 'isHolidayMode'],
                omitKeys: ['relays'],
              }),
              ...diffRelayBoolMap(
                actual.relays,
                step.expectedBefore.relays,
                step.toggledTrackerRanges,
                'relay',
              ),
            ]),
        });
        break;
      }
      case 'update_anti_pass_back': {
        await updateAntiPassBack(session, entrySystemId, step.config, {
          ...dispatch,
          verifyBefore: (actual) =>
            assertSettingMatches(action, [
              ...diffRecords(actual, step.expectedBefore, { omitKeys: ['relaysIn', 'relaysOut'] }),
              ...diffRelayBoolMap(
                actual.relaysIn,
                step.expectedBefore.relaysIn,
                step.toggledTrackerRanges,
                'relaysIn',
              ),
              ...diffRelayBoolMap(
                actual.relaysOut,
                step.expectedBefore.relaysOut,
                step.toggledTrackerRanges,
                'relaysOut',
              ),
            ]),
        });
        break;
      }
      case 'update_facility_codes': {
        await updateFacilityCodes(session, entrySystemId, step.config, {
          ...dispatch,
          verifyBefore: (actual) =>
            assertSettingMatches(
              action,
              diffRecords(actual, step.expectedBefore, {
                normalize: { codes: byNumericKey('index') },
              }),
            ),
        });
        break;
      }
      case 'update_holidays': {
        await updateHolidaySchedule(session, entrySystemId, step.config, {
          ...dispatch,
          verifyBefore: (actual) =>
            assertSettingMatches(
              action,
              diffRecords(actual, step.expectedBefore, {
                normalize: { holidays: byNumericKey('seq') },
              }),
            ),
        });
        break;
      }
      case 'update_system_message': {
        await updateSystemMessage(session, entrySystemId, step.config, {
          ...dispatch,
          verifyBefore: (actual) =>
            assertSettingMatches(action, diffRecords(actual, step.expectedBefore)),
        });
        break;
      }
      case 'update_relay_elevator': {
        await updateRelayElevator(session, entrySystemId, step.config, {
          ...dispatch,
          verifyBefore: (actual) =>
            assertSettingMatches(
              action,
              diffRelayElevatorMatrix(
                actual.matrix,
                step.expectedBefore.matrix,
                step.toggledTrackerRanges,
              ),
            ),
        });
        break;
      }
      case 'update_elevator_references': {
        await updateElevatorReferences(session, entrySystemId, step.references, {
          ...dispatch,
          verifyBefore: (actual) =>
            assertSettingMatches(
              action,
              diffKeyedList(actual, step.expectedBefore, (r) => r.index, 'ref'),
            ),
        });
        break;
      }
    }

    if (
      status === 'applied' &&
      (step.kind === 'add_resident' ||
        step.kind === 'update_resident' ||
        step.kind === 'delete_resident' ||
        step.kind === 'add_vendor' ||
        step.kind === 'update_vendor' ||
        step.kind === 'delete_vendor')
    ) {
      const tab: DirectoryTab =
        step.kind === 'add_resident' ||
        step.kind === 'update_resident' ||
        step.kind === 'delete_resident'
          ? 'resident'
          : 'vendor';
      if (verifiedByPostAddReload) {
        // Post-add reload already verified this tab against expectedByTab.
        options.onStepComplete?.(step, 'applied');
      } else {
        pendingStepsByTab[tab].push(step);
        unverifiedTabs.add(tab);
      }
    } else {
      options.onStepComplete?.(step, status);
    }
  }

  for (const tab of ['resident', 'vendor'] as const) {
    if (unverifiedTabs.has(tab)) {
      await reloadTabIndex(tab, `reload_${tab}`);
    }
  }
}
