/**
 * @module sdk/transfer
 * Send Data, Receive Transactions, SessionLog idle polling, staged transmit
 * settlement, full portal projection reads, and ordered `CloudStep` execution.
 */

import { canonicalJson } from './canonical-json.ts';
import { locatorClick, locatorCount, pageEvaluate } from './page-io.ts';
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
  getSecurityLevel,
  getSystemInfo,
  getSystemMessage,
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
  getDirectoryDevices,
  getResidents,
  getResidentSettings,
  getVendors,
  updateResident,
  updateVendor,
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
import { getEntrySystems, verifyGateBinding } from './entry-systems.ts';
import {
  DkCloudBusyError,
  DkCloudConflictError,
  DkCloudIncompleteReadError,
  DkCloudOperationError,
  DkCloudSessionExpiredError,
  DkCloudTimeoutError,
  DkCloudTransportError,
} from './errors.ts';
import { assertPortalContractVerified } from './portal-contract.ts';
import type { DoorKingSession } from './session.ts';
import type {
  CloudStep,
  DirectoryDevice,
  DirectoryTab,
  GateBinding,
  PortalProjection,
  ReceiveTransactionsResult,
  RelaysExpectedBefore,
  RelaysPageConfig,
  SecurityLevelConfig,
  SendDataOptions,
  SendDataResult,
  SessionLogEntry,
  TransmitExecutionOptions,
  WaitForIdleOptions,
} from './types.ts';

/** Unified classification of a `SessionLog` entry (unknown words default to `'running'`). */
export type SessionLogStatus = 'running' | 'succeeded' | 'failed';

/** Options controlling {@link executeCloudStep}. */
export interface ExecuteCloudStepOptions extends WriteDispatchOptions {
  /** Absolute epoch-ms deadline; no portal write may start once reached. */
  deadlineAt?: number;
}

const TERMINAL_ERROR_PATTERN =
  /\b(fail|failed|failure|error|errors|abort|aborted|cancel|canceled|cancelled|timeout|timed out)\b/i;
const RECEIVE_SYSTEM_KEY_COLUMN = 'EntrySystemID';

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

/** Matches `/(?<![\d.])\d{1,2}(?:\.\d+)?%/` in linear time without triggering ReDoS lint. */
function hasIncompletePercent(log: string): boolean {
  for (let i = 0; i < log.length; i++) {
    const prev = log[i - 1];
    if (prev === '.' || isAsciiDigit(prev) || !isAsciiDigit(log[i])) {
      continue;
    }
    let j = i + 1;
    if (isAsciiDigit(log[j])) {
      j += 1;
    }
    if (log[j] === '.' && isAsciiDigit(log[j + 1])) {
      j += 2;
      while (isAsciiDigit(log[j])) {
        j += 1;
      }
    }
    if (log[j] === '%') {
      return true;
    }
  }
  return false;
}

/**
 * Classifies a `SessionLog` entry as `'running' | 'succeeded' | 'failed'`.
 * Evaluates failure wording in `status` first, then exact `'Succeeded'` with no
 * log percentage under 100; everything else stays `'running'`.
 */
export function classifySessionLogEntry(entry: SessionLogEntry): SessionLogStatus {
  const status = entry.status.trim();
  if (TERMINAL_ERROR_PATTERN.test(status)) {
    return 'failed';
  }
  if (status === 'Succeeded' && !hasIncompletePercent(entry.log)) {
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

function sameStringMultiset(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, idx) => value === sortedB[idx]);
}

function diffRecords<T extends object>(
  actual: T,
  expected: T,
  options: {
    ignoreUndefinedExpected?: readonly string[];
    normalize?: Record<string, FieldNormalizer>;
  } = {},
): string[] {
  const act = actual as Record<string, unknown>;
  const exp = expected as Record<string, unknown>;
  const optional = new Set(options.ignoreUndefinedExpected ?? []);
  const fields: string[] = [];
  for (const key of new Set([...Object.keys(act), ...Object.keys(exp)])) {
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
  const omitAvailability =
    expected.tracker1Available === undefined || expected.tracker2Available === undefined;
  const fields: string[] = [];
  if (
    expected.tracker1Available !== undefined &&
    actual.tracker1Available !== expected.tracker1Available
  ) {
    fields.push('tracker1Available');
  }
  if (actual.tracker1Enabled !== expected.tracker1Enabled) {
    fields.push('tracker1Enabled');
  }
  if (
    expected.tracker2Available !== undefined &&
    actual.tracker2Available !== expected.tracker2Available
  ) {
    fields.push('tracker2Available');
  }
  if (actual.tracker2Enabled !== expected.tracker2Enabled) {
    fields.push('tracker2Enabled');
  }
  if (omitAvailability) {
    const actByIndex = new Map(actual.relays.map((row) => [row.index, row]));
    for (const expRow of expected.relays) {
      if (canonicalJson(actByIndex.get(expRow.index)) !== canonicalJson(expRow)) {
        fields.push(`relay:${expRow.index}`);
      }
    }
  } else {
    fields.push(...diffKeyedList(actual.relays, expected.relays, (r) => r.index, 'relay'));
  }
  return fields;
}

function diffDirectorySnapshot(
  actual: { fields: object; devices: DirectoryDevice[] },
  expected: { fields: object; cards: string[] },
): string[] {
  const fields = diffRecords(actual.fields, expected.fields, {
    normalize: { elevatorRefno: trimScalar },
  });
  if (
    !sameStringMultiset(
      actual.devices.map((d) => d.device),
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

function assertOwnerDevicesMatch(
  action: string,
  tab: DirectoryTab,
  expectedDirectoryCode: string,
  actual: OwnerDevicesSnapshot,
  expectedCards: string[],
): void {
  const fields: string[] = [];
  if (actual.directoryCode !== expectedDirectoryCode) {
    fields.push('directoryCode');
  }
  if (
    !sameStringMultiset(
      actual.devices.map((d) => d.device),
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

function assertReceiptNotInBaseline(
  entrySystemId: string,
  sessionId: string,
  baselineSet: ReadonlySet<string> | undefined,
): void {
  if (baselineSet !== undefined && baselineSet.has(sessionId)) {
    throw new DkCloudTransportError(
      `SendData.aspx returned stale session ID "${sessionId}" that was already present in the SessionLog baseline.`,
      { entrySystemId, sessionId, reason: 'stale_session_id' },
    );
  }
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
      // shortcut: live grdSessionLog column keys await P-0 capture; keep positional fallback until captured.
      let rows: Record<string, unknown>[];
      try {
        rows = await readWebDataGrid(popup, 'grdSessionLog', {
          columns: [],
          allPages: options.allPages ?? false,
          timeoutMs,
          deadlineAt: popupDeadlineAt,
        });
      } catch (err) {
        if (!(err instanceof DkCloudTimeoutError) && !(err instanceof DkCloudSessionExpiredError)) {
          remainingMs();
        }
        throw err;
      }
      return rows.map((r) => {
        const vals = Object.values(r);
        return {
          date: cellString(r.Date ?? r.LogDate ?? r.SessionDate ?? vals[0]),
          time: cellString(r.Time ?? r.LogTime ?? r.SessionTime ?? vals[1]),
          session: cellString(r.Session ?? r.SessionID ?? vals[2]),
          event: cellString(r.Event ?? vals[3]),
          status: cellString(r.Status ?? vals[4]),
          log: cellString(r.Log ?? r.LogMessage ?? vals[5]),
        };
      });
    },
    { timeoutMs, deadlineAt: options.deadlineAt },
  );
}

/**
 * Triggers "Send Data Now" (`sendall=n`) or "Send All Data / Set the Clock" (`sendall=y`)
 * on `SendData.aspx`.
 *
 * Reads the `grdSendData` row key from `session.contract`, fails closed if `#btnClear`
 * is absent, reads back all `SendNow` rows to confirm only the exact requested entry
 * system ID(s) are ticked, blanks `#lblMsg` and records pre-click `#hdnDataCommSessionID`
 * before clicking `#btnOK`, and requires new `#lblMsg` text or a new session ID.
 */
export async function sendData(
  session: DoorKingSession,
  entrySystemIds: string | string[],
  options: SendDataOptions & WriteDispatchOptions = {},
): Promise<SendDataResult> {
  const { sendGridRowKey } = assertPortalContractVerified(session.contract);
  assertWithinDeadline(options.deadlineAt, 'sendData');
  const ids = Array.isArray(entrySystemIds) ? entrySystemIds.map(String) : [String(entrySystemIds)];
  const expectedIds = [...ids].sort();
  const sendAll = Boolean(options.sendAll);
  const meta = await session.getSessionContext();
  const url = await session.buildPopupUrl('SendData.aspx', {
    sendall: sendAll ? 'y' : 'n',
    tz: meta.timezone,
  });

  return withPopupPage(
    session.getContext(),
    url,
    '#grdSendData',
    async (popup, remainingMs, popupDeadlineAt) => {
      const clearBtn = popup.locator('#btnClear');
      const clearBudget = {
        deadlineAt: popupDeadlineAt,
        action: 'clearing SendData.aspx selection',
      };
      if ((await locatorCount(clearBtn, clearBudget)) === 0) {
        throw new DkCloudIncompleteReadError(
          'Missing required control "#btnClear" on SendData.aspx.',
          { missingIds: ['btnClear'], screen: 'SendData.aspx' },
        );
      }
      await waitForAsyncPostBack(popup, () => locatorClick(clearBtn, clearBudget), {
        timeoutMs: remainingMs(),
        deadlineAt: popupDeadlineAt,
      });

      for (const id of ids) {
        await setGridCheckboxCell(popup, 'grdSendData', sendGridRowKey, id, 'SendNow', true, {
          commit: true,
          timeoutMs: session.timeoutMs,
          answerTimeoutMs: session.timeoutMs,
          deadlineAt: popupDeadlineAt,
        });
      }

      // Read back the entire grid so retained selections for any other gate abort before #btnOK.
      let tickedIds: string[];
      if (sendGridRowKey.kind === 'column') {
        const rows = await readWebDataGrid(popup, 'grdSendData', {
          columns: [sendGridRowKey.name, 'SendNow'],
          allPages: true,
          timeoutMs: session.timeoutMs,
          deadlineAt: popupDeadlineAt,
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
          timeoutMs: session.timeoutMs,
          deadlineAt: popupDeadlineAt,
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

      // Blank #lblMsg so only new text produced by this click counts as a receipt (X-16).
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
        { deadlineAt: popupDeadlineAt, action: 'clearing SendData receipt before send' },
      );

      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnOK') },
        {
          action: 'clicking #btnOK on SendData.aspx',
          startTimeoutMs: remainingMs(),
          answerTimeoutMs: session.timeoutMs,
          answerDeadlineAt: options.settleDeadlineAt,
          deadlineAt: options.deadlineAt,
          onDispatch: options.onDispatch,
          allowRedirect: true,
          finalCheck: NO_FIELD_FINAL_CHECK,
        },
      );

      // Post-dispatch receipt read shares the answer deadline, capped by settleDeadlineAt (F-1).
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
      const dataCommSessionId =
        receipt.hasSessionId && receipt.sessionId !== '' && receipt.sessionId !== preClickSessionId
          ? receipt.sessionId
          : '';

      if (dataCommSessionId === '' && receipt.message === '') {
        throw new DkCloudTransportError(
          'SendData.aspx produced neither a confirmation message nor a new session ID.',
          { reason: 'missing_send_receipt' },
        );
      }

      return {
        entrySystemIds: ids,
        sendAll,
        message: receipt.message,
        dataCommSessionId,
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
    async (popup, remainingMs, popupDeadlineAt) => {
      const clearBtn = popup.locator('#btnClear');
      const clearBudget = {
        deadlineAt: popupDeadlineAt,
        action: 'clearing ReceiveTransactions.aspx selection',
      };
      if ((await locatorCount(clearBtn, clearBudget)) === 0) {
        throw new DkCloudIncompleteReadError(
          'Missing required control "#btnClear" on ReceiveTransactions.aspx.',
          { missingIds: ['btnClear'], screen: 'ReceiveTransactions.aspx' },
        );
      }
      await waitForAsyncPostBack(popup, () => locatorClick(clearBtn, clearBudget), {
        timeoutMs: remainingMs(),
        deadlineAt: popupDeadlineAt,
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
            deadlineAt: popupDeadlineAt,
          },
        );
      }

      await dispatchWrite(
        popup,
        { kind: 'click', locator: popup.locator('#btnOK') },
        {
          action: 'clicking #btnOK on ReceiveTransactions.aspx',
          startTimeoutMs: remainingMs(),
          answerTimeoutMs: session.timeoutMs,
          allowRedirect: true,
          finalCheck: NO_FIELD_FINAL_CHECK,
        },
      );

      const { message } = await readControls(
        popup,
        { message: { id: 'lblMsg', kind: 'text' } },
        {
          screen: 'ReceiveTransactions.aspx',
          timeoutMs: session.timeoutMs,
          deadlineAt: popupDeadlineAt,
          markOnPreExpiry: true,
        },
      );
      return { entrySystemIds: ids, message };
    },
    { timeoutMs: session.timeoutMs },
  );
}

async function pollForIdle(
  session: DoorKingSession,
  entrySystemId: string,
  options: WaitForIdleOptions & {
    dataCommSessionId?: string;
    baselineSessionIds?: readonly string[];
    deadlineAt?: number;
    onMatchedSessionId?: (sessionId: string) => void;
  },
): Promise<SessionLogEntry[]> {
  const pollIntervalMs = options.pollIntervalMs ?? 3000;
  const deadline =
    options.deadlineAt !== undefined
      ? options.timeoutMs !== undefined
        ? Math.min(Date.now() + options.timeoutMs, options.deadlineAt)
        : options.deadlineAt
      : Date.now() + (options.timeoutMs ?? 120_000);

  const targetSessionId = options.dataCommSessionId?.trim() || undefined;
  const baselineSet =
    options.baselineSessionIds !== undefined
      ? new Set(options.baselineSessionIds.map((id) => id.trim()).filter((id) => id !== ''))
      : undefined;

  if (targetSessionId === undefined && baselineSet === undefined) {
    throw new DkCloudTransportError(
      `Cannot correlate SessionLog rows for entry system ${entrySystemId} without a session ID or baseline session IDs.`,
      { entrySystemId, reason: 'missing_session_correlation' },
    );
  }
  if (targetSessionId !== undefined) {
    assertReceiptNotInBaseline(entrySystemId, targetSessionId, baselineSet);
  }

  // Immutable once chosen from the receipt or the first single new ID absent from baseline.
  let pinnedSessionId: string | undefined = targetSessionId;

  while (true) {
    if (options.signal?.aborted) {
      throw new DkCloudBusyError('Sidecar is shutting down.');
    }
    const remainingBeforePoll = deadline - Date.now();
    if (remainingBeforePoll <= 0) {
      throw new DkCloudTimeoutError(
        `Timed out waiting for entry system ${entrySystemId} to reach a terminal SessionLog state.`,
        { entrySystemId, deadlineAt: deadline },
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
        (err instanceof DkCloudIncompleteReadError && err.details?.reason === 'page_count_changed');
      if (!retryable) {
        throw err;
      }
      const remainingAfterError = deadline - Date.now();
      if (remainingAfterError <= 0) {
        throw new DkCloudTimeoutError(
          `Timed out waiting for entry system ${entrySystemId} to reach a terminal SessionLog state.`,
          { entrySystemId, deadlineAt: deadline },
          err,
        );
      }
      await sleepAbortable(Math.min(pollIntervalMs, remainingAfterError), options.signal);
      continue;
    }

    const newIds = new Set<string>();
    if (targetSessionId === undefined && baselineSet !== undefined) {
      for (const entry of entries) {
        const sid = entry.session.trim();
        if (sid !== '' && !baselineSet.has(sid)) {
          newIds.add(sid);
        }
      }
    }

    if (pinnedSessionId === undefined) {
      if (newIds.size > 1) {
        throw new DkCloudTransportError(
          `Multiple new SessionLog session IDs appeared for entry system ${entrySystemId} without a known session ID.`,
          { entrySystemId, reason: 'ambiguous_session_log' },
        );
      }
      const [onlyNewId] = newIds;
      if (onlyNewId !== undefined) {
        pinnedSessionId = onlyNewId;
        options.onMatchedSessionId?.(onlyNewId);
      }
    } else if (targetSessionId === undefined && baselineSet !== undefined) {
      for (const sid of newIds) {
        if (sid !== pinnedSessionId) {
          throw new DkCloudTransportError(
            `Multiple new SessionLog session IDs appeared for entry system ${entrySystemId} ("${pinnedSessionId}" and "${sid}").`,
            { entrySystemId, reason: 'ambiguous_session_log' },
          );
        }
      }
    }

    const targetRows =
      pinnedSessionId !== undefined
        ? entries.filter((entry) => entry.session.trim() === pinnedSessionId)
        : [];

    if (targetRows.length > 0) {
      const states = targetRows.map((row) => classifySessionLogEntry(row));
      if (!states.includes('running')) {
        if (states.includes('failed')) {
          throw new DkCloudTransportError(
            `Entry system ${entrySystemId} transfer ended with a terminal failure.`,
            { entrySystemId, reason: 'session_log_failed' },
          );
        }
        return entries;
      }
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new DkCloudTimeoutError(
        `Timed out waiting for entry system ${entrySystemId} to reach a terminal SessionLog state.`,
        { entrySystemId, deadlineAt: deadline },
      );
    }
    await sleepAbortable(Math.min(pollIntervalMs, remainingMs), options.signal);
  }
}

/**
 * Polls `SessionLog.aspx` until the targeted transfer reaches a terminal state.
 *
 * Matches strictly by `dataCommSessionId`, or by exactly one session ID absent from
 * `baselineSessionIds`. Throws immediately when neither is supplied or when multiple
 * new session IDs appear. Checks the deadline before each poll and caps each read at
 * the remaining time without discarding a truthful result from a poll started in time.
 */
export async function waitForIdle(
  session: DoorKingSession,
  entrySystemId: string,
  options: WaitForIdleOptions & {
    dataCommSessionId?: string;
    baselineSessionIds?: readonly string[];
    deadlineAt?: number;
  } = {},
): Promise<SessionLogEntry[]> {
  return pollForIdle(session, entrySystemId, options);
}

/**
 * Triggers a staged `'delta'` or `'full'` transfer for `entrySystemId`, reports
 * dispatch/receipt callbacks, and polls `SessionLog.aspx` until that session settles.
 */
export async function transmitAndSettle(
  session: DoorKingSession,
  entrySystemId: string,
  mode: 'delta' | 'full',
  options: TransmitExecutionOptions,
): Promise<void> {
  if (options.signal.aborted) {
    throw new DkCloudBusyError('Sidecar is shutting down.');
  }
  assertWithinDeadline(options.deadlineAt, 'transmitAndSettle:baseline');
  const baselineEntries = await getSessionLog(session, entrySystemId, {
    allPages: true,
    timeoutMs: session.timeoutMs,
    deadlineAt: options.deadlineAt,
  });
  const baselineSessionIds = [
    ...new Set(baselineEntries.map((entry) => entry.session.trim()).filter((id) => id !== '')),
  ];
  const baselineSet = new Set(baselineSessionIds);

  if (options.signal.aborted) {
    throw new DkCloudBusyError('Sidecar is shutting down.');
  }
  const sendResult = await sendData(session, entrySystemId, {
    sendAll: mode === 'full',
    deadlineAt: options.deadlineAt,
    settleDeadlineAt: options.settleDeadlineAt,
    onDispatch: options.onDispatch,
  });

  const receiptSessionId = sendResult.dataCommSessionId.trim();
  if (receiptSessionId !== '') {
    assertReceiptNotInBaseline(entrySystemId, receiptSessionId, baselineSet);
    options.onSessionId(receiptSessionId);
  }

  await pollForIdle(session, entrySystemId, {
    dataCommSessionId: receiptSessionId || undefined,
    baselineSessionIds,
    deadlineAt: options.settleDeadlineAt,
    signal: options.signal,
    onMatchedSessionId: receiptSessionId === '' ? options.onSessionId : undefined,
  });
}

/**
 * Verifies the authoritative gate binding and reads a full read-only `PortalProjection`
 * plus any active `ScheduledTransfers` send slots for the bound entry system.
 */
export async function readFullProjection(
  session: DoorKingSession,
  binding: GateBinding,
  options: { deadlineAt?: number } = {},
): Promise<{ projection: PortalProjection; activeSendSlots: string[] }> {
  const readOpts =
    options.deadlineAt !== undefined ? { deadlineAt: options.deadlineAt } : undefined;
  assertWithinDeadline(options.deadlineAt, 'readFullProjection:entrySystems');
  const systems = await getEntrySystems(session, readOpts);
  const entrySystem = verifyGateBinding(systems, binding, session.contract);
  const id = entrySystem.id;

  assertWithinDeadline(options.deadlineAt, 'readFullProjection:residents');
  const residents = await getResidents(session, id, readOpts);
  assertWithinDeadline(options.deadlineAt, 'readFullProjection:vendors');
  const vendors = await getVendors(session, id, readOpts);
  assertWithinDeadline(options.deadlineAt, 'readFullProjection:residentSettings');
  const residentSettings = await getResidentSettings(session, id, readOpts);
  assertWithinDeadline(options.deadlineAt, 'readFullProjection:systemInfo');
  const systemInfo = await getSystemInfo(session, id, readOpts);
  assertWithinDeadline(options.deadlineAt, 'readFullProjection:holdOpen');
  const holdOpen = await getHoldOpen(session, id, readOpts);

  const securityLevels: Record<string, SecurityLevelConfig> = {};
  const levelKeys = (await getAvailableSecurityLevels(session, id, readOpts)).flatMap((level) =>
    ([1, 2, 3, 4] as const).map((timeZone) => ({ level, timeZone })),
  );
  for (const { level, timeZone } of levelKeys) {
    assertWithinDeadline(
      options.deadlineAt,
      `readFullProjection:securityLevel:${level}:${timeZone}`,
    );
    const padded = String(level).padStart(2, '0');
    const cfg = await getSecurityLevel(session, id, padded, timeZone, readOpts);
    securityLevels[`${padded}:${timeZone}`] = cfg;
  }

  assertWithinDeadline(options.deadlineAt, 'readFullProjection:antiPassBack');
  const antiPassBack = await getAntiPassBack(session, id, readOpts);
  assertWithinDeadline(options.deadlineAt, 'readFullProjection:scheduledTransfers');
  const scheduledTransfers = await getScheduledTransfers(session, readOpts);
  assertWithinDeadline(options.deadlineAt, 'readFullProjection:relays');
  const relaysConfig = await getRelaysConfig(session, id, readOpts);
  assertWithinDeadline(options.deadlineAt, 'readFullProjection:deviceAssociations');
  const deviceAssociations = await getDeviceAssociations(session, id, readOpts);
  assertWithinDeadline(options.deadlineAt, 'readFullProjection:facilityCodes');
  const facilityCodes = await getFacilityCodes(session, id, readOpts);
  assertWithinDeadline(options.deadlineAt, 'readFullProjection:holidays');
  const holidays = await getHolidaySchedule(session, id, readOpts);
  assertWithinDeadline(options.deadlineAt, 'readFullProjection:systemMessage');
  const systemMessage = await getSystemMessage(session, id, readOpts);
  assertWithinDeadline(options.deadlineAt, 'readFullProjection:relayElevator');
  const relayElevator = await getRelayElevator(session, id, readOpts);
  assertWithinDeadline(options.deadlineAt, 'readFullProjection:elevatorReferences');
  const elevatorReferences = await getElevatorReferences(session, id, readOpts);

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
  };
}

async function resolveUniqueOwnerId(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  directoryCode: string,
  action: string,
  deadlineAt?: number,
): Promise<string | null> {
  if (directoryCode.trim() === '') {
    throwConflict(action, tab, ['directoryCode'], '');
  }
  const readOptions = { refresh: true, deadlineAt };
  const rows =
    tab === 'resident'
      ? await getResidents(session, entrySystemId, readOptions)
      : await getVendors(session, entrySystemId, readOptions);
  const matches = rows.filter((r) => r.directoryCode === directoryCode);
  if (matches.length > 1) {
    throwConflict(action, tab, ['directoryCode'], directoryCode);
  }
  return matches[0]?.id ?? null;
}

async function assertAbsentOnOtherTab(
  session: DoorKingSession,
  tab: DirectoryTab,
  entrySystemId: string,
  directoryCode: string,
  action: string,
  deadlineAt?: number,
): Promise<void> {
  if (directoryCode.trim() === '') {
    throwConflict(action, tab, ['directoryCode'], '');
  }
  const readOptions = { refresh: true, deadlineAt };
  const otherRows =
    tab === 'resident'
      ? await getVendors(session, entrySystemId, readOptions)
      : await getResidents(session, entrySystemId, readOptions);
  if (otherRows.some((r) => r.directoryCode === directoryCode)) {
    throwConflict(action, tab, ['directoryCode'], directoryCode);
  }
}

/**
 * Executes a single ordered {@link CloudStep} against DK Cloud, enforcing
 * `options.deadlineAt`, forcing a server refresh on each directory step's first read,
 * resolving owners strictly by unique `directoryCode`, raising `CLOUD_STATE_CONFLICT`
 * when an owner required by update/add_device is missing, verifying typed
 * `expectedBefore` state on the loaded form/popup via `verifyBefore`, and forwarding
 * `onDispatch`.
 */
export async function executeCloudStep(
  session: DoorKingSession,
  entrySystemId: string,
  step: CloudStep,
  options: ExecuteCloudStepOptions = {},
): Promise<'applied' | 'skipped_idempotent'> {
  const action = `executeCloudStep:${step.kind}:${step.stepId}`;
  assertWithinDeadline(options.deadlineAt, action);

  const dispatch: WriteDispatchOptions = {
    deadlineAt: options.deadlineAt,
    onDispatch: options.onDispatch,
  };

  switch (step.kind) {
    case 'delete_resident': {
      const ownerId = await resolveUniqueOwnerId(
        session,
        'resident',
        entrySystemId,
        step.directoryCode,
        action,
        options.deadlineAt,
      );
      if (ownerId === null) {
        return 'skipped_idempotent';
      }
      await deleteResident(session, entrySystemId, ownerId, {
        ...dispatch,
        verifyBefore: (actual) => {
          const fields = diffDirectorySnapshot(actual, step.expectedBefore);
          if (fields.length > 0) {
            throwConflict(action, 'resident', fields, step.directoryCode);
          }
        },
      });
      return 'applied';
    }
    case 'delete_vendor': {
      const ownerId = await resolveUniqueOwnerId(
        session,
        'vendor',
        entrySystemId,
        step.directoryCode,
        action,
        options.deadlineAt,
      );
      if (ownerId === null) {
        return 'skipped_idempotent';
      }
      await deleteVendor(session, entrySystemId, ownerId, {
        ...dispatch,
        verifyBefore: (actual) => {
          const fields = diffDirectorySnapshot(actual, step.expectedBefore);
          if (fields.length > 0) {
            throwConflict(action, 'vendor', fields, step.directoryCode);
          }
        },
      });
      return 'applied';
    }
    case 'add_resident': {
      const code = step.data.directoryCode ?? '';
      await assertAbsentOnOtherTab(
        session,
        'resident',
        entrySystemId,
        code,
        action,
        options.deadlineAt,
      );
      await addResident(session, entrySystemId, step.data, undefined, {
        ...dispatch,
        verifyBefore: (existing) => {
          if (existing.some((r) => r.directoryCode === code)) {
            throwConflict(action, 'resident', ['directoryCode'], code);
          }
        },
      });
      return 'applied';
    }
    case 'add_vendor': {
      const code = step.data.directoryCode ?? '';
      await assertAbsentOnOtherTab(
        session,
        'vendor',
        entrySystemId,
        code,
        action,
        options.deadlineAt,
      );
      await addVendor(session, entrySystemId, step.data, undefined, {
        ...dispatch,
        verifyBefore: (existing) => {
          if (existing.some((r) => r.directoryCode === code)) {
            throwConflict(action, 'vendor', ['directoryCode'], code);
          }
        },
      });
      return 'applied';
    }
    case 'update_resident': {
      const ownerId = await resolveUniqueOwnerId(
        session,
        'resident',
        entrySystemId,
        step.directoryCode,
        action,
        options.deadlineAt,
      );
      if (ownerId === null) {
        throwConflict(action, 'resident', ['directoryCode'], step.directoryCode);
      }
      await updateResident(session, entrySystemId, ownerId, step.data, {
        ...dispatch,
        verifyBefore: (actual) => {
          const fields = diffDirectorySnapshot(actual, step.expectedBefore);
          if (fields.length > 0) {
            throwConflict(action, 'resident', fields, step.directoryCode);
          }
        },
      });
      return 'applied';
    }
    case 'update_vendor': {
      const ownerId = await resolveUniqueOwnerId(
        session,
        'vendor',
        entrySystemId,
        step.directoryCode,
        action,
        options.deadlineAt,
      );
      if (ownerId === null) {
        throwConflict(action, 'vendor', ['directoryCode'], step.directoryCode);
      }
      await updateVendor(session, entrySystemId, ownerId, step.data, {
        ...dispatch,
        verifyBefore: (actual) => {
          const fields = diffDirectorySnapshot(actual, step.expectedBefore);
          if (fields.length > 0) {
            throwConflict(action, 'vendor', fields, step.directoryCode);
          }
        },
      });
      return 'applied';
    }
    case 'delete_device': {
      const ownerId = await resolveUniqueOwnerId(
        session,
        step.tab,
        entrySystemId,
        step.directoryCode,
        action,
        options.deadlineAt,
      );
      if (ownerId === null) {
        return 'skipped_idempotent';
      }
      const devices = await getDirectoryDevices(session, step.tab, entrySystemId, ownerId, {
        deadlineAt: options.deadlineAt,
      });
      if (!devices.some((d) => d.device === step.device)) {
        return 'skipped_idempotent';
      }
      await deleteDirectoryDevice(session, step.tab, entrySystemId, ownerId, step.device, {
        ...dispatch,
        verifyBefore: (actual) =>
          assertOwnerDevicesMatch(
            action,
            step.tab,
            step.directoryCode,
            actual,
            step.expectedBefore.cards,
          ),
      });
      return 'applied';
    }
    case 'add_device': {
      const ownerId = await resolveUniqueOwnerId(
        session,
        step.tab,
        entrySystemId,
        step.directoryCode,
        action,
        options.deadlineAt,
      );
      if (ownerId === null) {
        throwConflict(action, step.tab, ['directoryCode'], step.directoryCode);
      }
      await addDirectoryDevice(session, step.tab, entrySystemId, ownerId, step.data, {
        ...dispatch,
        verifyBefore: (actual) =>
          assertOwnerDevicesMatch(
            action,
            step.tab,
            step.directoryCode,
            actual,
            step.expectedBefore.cards,
          ),
      });
      return 'applied';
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
      return 'applied';
    }
    case 'update_relays': {
      await updateRelays(session, entrySystemId, step.relays, {
        ...step.options,
        ...dispatch,
        verifyBefore: (actual) =>
          assertSettingMatches(action, diffRelaysBefore(actual, step.expectedBefore)),
      });
      return 'applied';
    }
    case 'update_hold_open': {
      await updateHoldOpen(session, entrySystemId, [step.slot], {
        ...dispatch,
        verifyBefore: (actual) =>
          assertSettingMatches(
            action,
            diffKeyedList(actual, step.expectedBefore, (s) => s.slot, 'slot'),
          ),
      });
      return 'applied';
    }
    case 'update_security_level': {
      await updateSecurityLevel(session, entrySystemId, step.config, {
        ...dispatch,
        verifyBefore: (actual) =>
          assertSettingMatches(
            action,
            diffRecords(actual, step.expectedBefore, {
              ignoreUndefinedExpected: ['timeZoneLabel', 'isHolidayMode'],
            }),
          ),
      });
      return 'applied';
    }
    case 'update_anti_pass_back': {
      await updateAntiPassBack(session, entrySystemId, step.config, {
        ...dispatch,
        verifyBefore: (actual) =>
          assertSettingMatches(action, diffRecords(actual, step.expectedBefore)),
      });
      return 'applied';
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
      return 'applied';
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
      return 'applied';
    }
    case 'update_system_message': {
      await updateSystemMessage(session, entrySystemId, step.config, {
        ...dispatch,
        verifyBefore: (actual) =>
          assertSettingMatches(action, diffRecords(actual, step.expectedBefore)),
      });
      return 'applied';
    }
    case 'update_relay_elevator': {
      await updateRelayElevator(session, entrySystemId, step.config, {
        ...dispatch,
        verifyBefore: (actual) =>
          assertSettingMatches(action, diffRecords(actual, step.expectedBefore)),
      });
      return 'applied';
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
      return 'applied';
    }
  }
}
