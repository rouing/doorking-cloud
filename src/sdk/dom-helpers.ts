/**
 * @module sdk/dom-helpers
 * Hardened Playwright DOM, ASP.NET AJAX UpdatePanel, and Infragistics WebDataGrid helpers.
 */

import crypto from 'node:crypto';
import {
  type BrowserContext,
  type Dialog,
  type ElementHandle,
  type Locator,
  type Page,
} from 'playwright-core';
import {
  DkCloudBusyError,
  DkCloudConflictError,
  DkCloudIncompleteReadError,
  DkCloudOperationError,
  DkCloudSessionExpiredError,
  DkCloudTimeoutError,
  DkCloudTransportError,
  DkCloudValidationError,
} from './errors.ts';
import {
  assertPageUsable,
  assertWithinDeadline,
  contextNewPage,
  dialogAccept,
  dialogDismiss,
  elementHandleDispose,
  isPageUnusable,
  locatorClick,
  locatorElementHandle,
  locatorGetAttribute,
  locatorScrollIntoViewIfNeeded,
  markPageUnusable,
  pageEvaluate,
  pageGoto,
  pageWaitForFunction,
  pageWaitForSelector,
  raceWithDeadline,
  remainingTimeoutMs,
  resolvePageDeadline,
  safeUrlPath,
  type PageBudget,
} from './page-io.ts';
import type { PostWriteMessageContract } from './portal-contract.ts';

export { assertWithinDeadline, isPageUnusable, raceWithDeadline, remainingTimeoutMs };

/** System-scoped navigation sections in the left `#tvw` TreeView (all require an `entrySystemId`). */
export type TreeSection =
  'Resident' | 'SysInfo' | 'HoldOpen' | 'Security' | 'AntiPass' | 'Transactions';

/** Result payload stored per correlation ID for an ASP.NET async postback. */
export interface DkPostBackResult {
  error: string | null;
  missingSlot?: boolean;
  noBegin?: boolean;
  uncorrelatedEnd?: boolean;
  abortedReason?: 'postback_aborted' | 'missing_aborted_state';
  validationErrors?: string[];
}

/** Settlement outcome returned by {@link waitForAsyncPostBack} and {@link dispatchWrite}. */
export type PostBackOutcome = 'postback' | 'navigated';

/** Options controlling {@link waitForAsyncPostBack}. */
export interface WaitForAsyncPostBackOptions {
  /** Timeout in milliseconds (default: `30000`). */
  timeoutMs?: number;
  /**
   * When `true`, allows a full same-origin non-login navigation during the postback
   * (returning `'navigated'`). Both missing-slot and destroyed-context paths behave identically.
   */
  allowRedirect?: boolean;
  /** Optional epoch-ms deadline checked after acquiring the FIFO queue lock and before trigger dispatch. */
  deadlineAt?: number;
  /** Optional abort signal used to cancel the postback wait immediately (e.g. dismissed dialog). */
  signal?: AbortSignal;
  /**
   * Optional shorter wait (ms) for `beginRequest` on read-only selection clicks.
   * When no `beginRequest` fires in time, cleans up without marking the page unusable.
   */
  noBeginTimeoutMs?: number;
}

/** Write-lifecycle callbacks notifying callers when a portal write crosses the dispatch boundary. */
export interface WriteDispatchOptions {
  /** Absolute epoch-ms deadline; no click or commit may start once reached. */
  deadlineAt?: number;
  /**
   * Minimum milliseconds that must remain before `answerDeadlineAt` to dispatch a click or commit.
   * When less time remains, the write fails with `TIMEOUT` before dispatch.
   */
  answerReserveMs?: number;
  /** Optional stop signal checked before dispatch admission; ignored once the write is admitted. */
  signal?: AbortSignal;
  /**
   * Called immediately before the irreversible click or commit fires (after pre-write checks).
   * Once called, dispatch evidence is permanent and never withdrawn.
   */
  onDispatch?: () => void;
}

/** Options accepted by directory and configuration mutators with an optional pre-write check. */
export interface MutatorOptions<TBefore> extends WriteDispatchOptions {
  /**
   * Called with the value read from the same loaded form immediately before the first mutation.
   * Throwing aborts the mutator with zero portal writes.
   */
  verifyBefore?: (current: TBefore) => void | Promise<void>;
}

/** Separate start and post-dispatch answer timeout budgets required by {@link dispatchWrite}. */
export interface WriteBudgets {
  /** Maximum time in milliseconds allowed for the click/commit to start (checked alongside `deadlineAt`). */
  startTimeoutMs: number;
  /** Maximum time in milliseconds to wait for the portal's postback/navigation answer after dispatch. */
  answerTimeoutMs: number;
  /**
   * Optional absolute epoch-ms ceiling for waiting on the portal's answer after dispatch
   * (e.g. `settleDeadlineAt` on Send). Never truncates the answer wait to the click `deadlineAt`.
   */
  answerDeadlineAt?: number;
}

/** One live DOM/grid precondition verified inside {@link dispatchWrite} immediately before trigger. */
export type FormFieldExpectation =
  | { kind: 'select'; id: string; label: string }
  | { kind: 'value'; id: string; value: string }
  | { kind: 'checked'; id: string; checked: boolean }
  | { kind: 'editingCore'; gridId: string };

/** Anchored live handler pattern for `#chkHolidaysForSecurityLevels` onclick attribute. */
export const HOLIDAY_TOGGLE_ONCLICK_PATTERN =
  /^([A-Za-z_$][A-Za-z0-9_$]*)\(this\);\s*setTimeout\('__doPostBack\(\\'chkHolidaysForSecurityLevels\\',\\'\\'\)',\s*\d+\)$/;

/** Optional new-owner guard re-checked atomically inside {@link dispatchWrite} before Save. */
export interface NewOwnerPreDispatchGuard {
  hiddenOwnerId: string;
  deleteBtnId: string;
}

/** Final read-only check executed inside {@link dispatchWrite} before `onDispatch` and re-checked atomically with trigger. */
export type PreDispatchCheck =
  | {
      kind: 'form';
      screen?: string;
      fields: readonly FormFieldExpectation[];
      newOwner?: NewOwnerPreDispatchGuard;
    }
  | {
      kind: 'gridCell';
      gridId: string;
      key: GridRowKey;
      rowKey: string;
      columnKey: string;
      doCommit: boolean;
    }
  | {
      kind: 'sendSelection';
      gridId: string;
      key: GridRowKey;
      expectedIds: readonly string[];
    }
  | {
      kind: 'holidayToggle';
      elementId: string;
      functionName: string;
      expectedPrompt: string;
    }
  | {
      kind: 'deviceDeletePanel';
      panelId: string;
      expectedText: string;
      confirmButtonId: string;
      confirmButtonLabel: string;
      cancelButtonId: string;
      cancelButtonLabel: string;
    }
  | { kind: 'none' };

/** Explicit marker passed as `finalCheck` for writes with no form or grid fields to verify. */
export const NO_FIELD_FINAL_CHECK: PreDispatchCheck = { kind: 'none' };

/** Options controlling {@link dispatchWrite}. */
export interface DispatchWriteOptions extends WriteDispatchOptions, WriteBudgets {
  /** Human-readable action name used in timeout error messages. */
  action: string;
  /** Allow a same-origin non-login full navigation after the trigger (e.g. `SendData.aspx` `#btnOK`). */
  allowRedirect?: boolean;
  /**
   * Exact text for a single expected `confirm` dialog. When set, accepts the first matching
   * `confirm` and dismisses everything else (failing if no matching confirm appears).
   * When omitted, every dialog is dismissed.
   */
  confirmText?: string;
  /**
   * Contracted portal message label and exact text expected after this write.
   * When `text !== ''`, `selector` is cleared right before click and must match `text` afterward.
   * When `text === ''`, nothing is cleared and any new text in any scanned label fails closed.
   */
  expectedSuccessMessage?: PostWriteMessageContract | null;
  /**
   * When `true`, `dispatchWrite` still validates `Page_IsValid` / `Page_Validators` but leaves
   * message-label inspection to the caller (for popups like `SendData.aspx` whose `#lblMsg` IS the receipt).
   */
  deferMessageCheck?: boolean;
  /**
   * Required read-only check executed inside the per-page FIFO queue after `trial: true`
   * actionability and immediately before `onDispatch()`, then re-verified synchronously in the
   * same JS turn as `el.click()` / `commit()`. Pass {@link NO_FIELD_FINAL_CHECK} explicitly
   * for writes with no form or grid fields to verify. Refusals before `onDispatch()` leave no evidence.
   */
  finalCheck: PreDispatchCheck;
}

/** Identifies a grid row by a named column value or by its single-component `get_dataKey()` value. */
export type GridRowKey = { kind: 'column'; name: string } | { kind: 'dataKey'; name: string };

/** Grid row paired with its raw Infragistics `get_dataKey()` array. */
export interface GridDataRow<T extends Record<string, unknown> = Record<string, unknown>> {
  cells: T;
  dataKey: unknown[];
}

/** Options controlling {@link readWebDataGrid}. */
export interface ReadWebDataGridOptions {
  /** Column keys that must exist on the grid; missing columns throw `CLOUD_INCOMPLETE_READ`. */
  columns: readonly string[];
  /**
   * Column keys whose cell objects and values must be non-null/non-undefined.
   * Defaults to `columns`.
   */
  nonNullColumns?: readonly string[];
  /** Return each row as `{ cells, dataKey }` including its `get_dataKey()` array. */
  includeDataKey?: boolean;
  /** Walk all pages when the grid uses paging (default: `true`). */
  allPages?: boolean;
  /** Optional 0-based page to jump to directly when `allPages` is `false`. */
  targetPageIndex?: number;
  /** Timeout in milliseconds for paging postbacks (default: `30000`). */
  timeoutMs?: number;
  /** Optional absolute epoch-ms deadline bounding grid traversal postbacks. */
  deadlineAt?: number;
  /**
   * Accept the exact live unbound-empty grid shape (`columns === 0`, `rows === -1`,
   * no `<th>`, no `<tbody><tr>`, no text) as `[]`. Anything in between is still refused.
   */
  allowUnboundEmpty?: boolean;
}

/** Options controlling {@link withPopupPage}. */
export interface WithPopupPageOptions {
  /** Per-popup fallback timeout in milliseconds when `deadlineAt` is absent (default: `30000`). */
  timeoutMs?: number;
  /** Absolute epoch-ms deadline shared by navigation, readiness wait, and callback work. */
  deadlineAt?: number;
}

/** Builds {@link DispatchWriteOptions} from mutator lifecycle options with explicit start/answer budgets and required `finalCheck`. */
export function toDispatchOptions(
  action: string,
  budgets: WriteBudgets,
  options: WriteDispatchOptions | undefined,
  extra: Pick<DispatchWriteOptions, 'finalCheck'> &
    Partial<
      Pick<
        DispatchWriteOptions,
        'allowRedirect' | 'confirmText' | 'expectedSuccessMessage' | 'deferMessageCheck'
      >
    >,
): DispatchWriteOptions {
  return {
    action,
    startTimeoutMs: budgets.startTimeoutMs,
    answerTimeoutMs: budgets.answerTimeoutMs,
    answerDeadlineAt: budgets.answerDeadlineAt ?? options?.deadlineAt,
    answerReserveMs: options?.answerReserveMs,
    signal: options?.signal,
    deadlineAt: options?.deadlineAt,
    onDispatch: options?.onDispatch,
    ...extra,
  };
}

/** Target of {@link dispatchWrite}: a clickable `Locator`, a grid EditingCore commit, or an atomic grid cell commit. */
export type WriteTarget =
  | { kind: 'click'; locator: Locator; expectedPostBackElementId?: string }
  | {
      kind: 'commit';
      gridId: string;
      expectedPostBackElementId?: string;
    }
  | {
      kind: 'gridCellCommit';
      gridId: string;
      key: GridRowKey;
      rowKey: string;
      columnKey: string;
      value: boolean;
      expectedPostBackElementId?: string;
    };

/** Options controlling {@link setGridCheckboxCell}. */
export interface SetGridCheckboxCellOptions extends WriteDispatchOptions {
  /** Commit the edit via Infragistics EditingCore (default: `true`). */
  commit?: boolean;
  /** Timeout in milliseconds for grid traversal and starting the commit (default: `30000`). */
  timeoutMs?: number;
  /** Timeout in milliseconds to wait for the commit postback answer (default: `timeoutMs`). */
  answerTimeoutMs?: number;
  /** Optional absolute epoch-ms ceiling for waiting on the commit postback answer. */
  answerDeadlineAt?: number;
  /** Action name used in deadline timeout errors. */
  action?: string;
}

/** Options controlling {@link navigateTree}. */
export interface NavigateTreeOptions {
  /** Timeout in milliseconds (default: `30000`). */
  timeoutMs?: number;
  /** When `true`, click the tree node even if the section marker is already loaded. */
  refresh?: boolean;
  /** Optional absolute epoch-ms deadline bounding tree navigation postbacks. */
  deadlineAt?: number;
}

/** Control value kind read by {@link readControls}. */
export type ControlReadKind = 'value' | 'checked' | 'text' | 'options';

/** Select option returned by {@link readControls} for `kind: 'options'`. */
export interface SelectOption {
  value: string;
  text: string;
}

/** Descriptor for one required DOM control in {@link readControls}. */
export interface ControlDescriptor<K extends ControlReadKind = ControlReadKind> {
  id: string;
  kind: K;
}

/** Value type produced by {@link readControls} for a given {@link ControlReadKind}. */
export interface ControlValueMap {
  value: string;
  checked: boolean;
  text: string;
  options: SelectOption[];
}

/** Mapped result type for {@link readControls}. */
export type ReadControlsResult<S extends Record<string, ControlDescriptor>> = {
  [P in keyof S]: ControlValueMap[S[P]['kind']];
};

interface PageRequestManagerBeginArgs {
  get_postBackElement?: () => Element | null | undefined;
  get_request?: () => unknown;
}

interface PageRequestManagerResponse {
  get_webRequest?: () => unknown;
  get_aborted?: () => boolean;
}

interface PageRequestManagerEndArgs {
  get_error(): Error | null;
  set_errorHandled(handled: boolean): void;
  get_response?: () => PageRequestManagerResponse | null | undefined;
}

interface PageRequestManagerInstance {
  add_beginRequest?: (fn: (sender: unknown, args: PageRequestManagerBeginArgs) => void) => void;
  remove_beginRequest?: (fn: unknown) => void;
  add_endRequest(fn: (sender: unknown, args: PageRequestManagerEndArgs) => void): void;
  remove_endRequest(fn: unknown): void;
  get_isInAsyncPostBack(): boolean;
}

interface AspNetValidator {
  isvalid?: boolean;
  errormessage?: string;
  textContent?: string | null;
}

interface InfragisticsColumn {
  get_key(): string;
  get_headerText(): string;
  get_hidden(): boolean;
}

interface InfragisticsCell {
  get_value(): unknown;
  set_value(value: unknown): void;
}

interface InfragisticsRow {
  get_dataKey(): unknown[];
  get_element(): HTMLElement;
  get_cellByColumnKey(key: string): InfragisticsCell | null;
}

interface InfragisticsPaging {
  get_pageIndex(): number;
  get_pageCount(): number;
  get_pageSize(): number;
  set_pageIndex(index: number): void;
}

interface InfragisticsEditingCore {
  commit(): void;
}

interface InfragisticsGrid {
  get_columns(): {
    get_length(): number;
    get_column(index: number): InfragisticsColumn;
  };
  get_rows(): {
    get_length(): number;
    get_row(index: number): InfragisticsRow;
  };
  get_behaviors(): {
    get_paging?: () => InfragisticsPaging | null;
    get_editingCore?: () => InfragisticsEditingCore | null;
  };
}

interface GridRowMatch {
  pageIndex: number;
  rowIndex: number;
  rowkeyAttr: string | null;
  tdIndex: number;
}

declare global {
  interface Window {
    __dkPostBackQueue?: Record<string, Promise<DkPostBackResult>>;
    __dkPostBackCancels?: Record<string, () => void>;
    __dkPostBackSettled?: Record<string, boolean>;
    __dkPostBackStartTimers?: Record<string, (deadlineAt?: number) => void>;
    Page_IsValid?: boolean;
    Page_Validators?: AspNetValidator[];
    processMonth?: (el: HTMLSelectElement) => void;
    setSecurityLevelHdr?: () => void;
    Sys?: {
      WebForms?: {
        PageRequestManager?: {
          getInstance(): PageRequestManagerInstance;
        };
      };
      Application?: {
        getComponents(): Array<{ get_id(): string }>;
      };
    };
    $find?: (id: string) => InfragisticsGrid | null;
    PageMethods?: {
      getServerMsgStatus(
        guid: string,
        userId: string,
        onSuccess: (res: string) => void,
        onFailed: (err: { get_message?: () => string }) => void,
      ): void;
    };
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;

const SINGLE_QUOTE_CONFIRM_PATTERN = /\bconfirm\(\s*'((?:\\'|[^'])*)'\s*\)/;
const DOUBLE_QUOTE_CONFIRM_PATTERN = /\bconfirm\(\s*"((?:\\"|[^"])*)"\s*\)/;

const TREE_SECTION_MARKERS: Record<TreeSection, string> = {
  Resident: '#tc_tpResidents_grdResidents',
  SysInfo: '#ddlSysInfoMemory',
  HoldOpen: '#txtHoldOpenBeginTime_1',
  Security: '#ddlSecurityLevel',
  AntiPass: '#ddlTrueAntiPassBack',
  Transactions: '#grdTransactions, #btn_Transactions_Regular',
};

const pagePostBackChains = new WeakMap<Page, Promise<void>>();

interface WriteCorrelation {
  expectedSourceEl: ElementHandle<Element> | null;
  expectedSourceId: string | null;
  answerDeadlineAt?: number;
  stopSignal?: AbortSignal;
  admitAndComputeAnswerDeadline: () => number;
  onAnswerDeadline?: (deadlineAt: number) => void;
  afterSettle?: (answerDeadline: number) => Promise<void>;
  beforeArm?: () => Promise<void>;
  preDispatchCheck?: () => Promise<void>;
  releaseSourceHandle?: (deadlineOverride?: number) => Promise<void>;
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/** Converts an unknown Infragistics grid cell value into a clean string without `[object Object]`. */
export function cellString(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return '';
}

/**
 * Reads a strictly boolean Infragistics grid cell value.
 * Throws {@link DkCloudIncompleteReadError} when `value` is not a real boolean.
 */
export function cellBoolean(value: unknown, gridId: string, column: string): boolean {
  if (typeof value !== 'boolean') {
    throw new DkCloudIncompleteReadError(
      `Grid "${gridId}" column "${column}" expected a boolean cell value.`,
      { gridId, column, actualType: value === null ? 'null' : typeof value },
    );
  }
  return value;
}

/** Escapes a string for safe interpolation inside a double-quoted CSS attribute selector. */
export function escapeCssAttrValue(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\0', '\\fffd ')
    .replaceAll('\n', '\\a ')
    .replaceAll('\r', '\\d ')
    .replaceAll('\f', '\\c ');
}

/** Returns `true` if `url` points to a DK Cloud login or root sign-in page. */
export function isLoginUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.toLowerCase();
    return (
      path === '/' || path === '' || path.endsWith('/login.aspx') || path.endsWith('/default.aspx')
    );
  } catch {
    return false;
  }
}

/**
 * Runs `action` and always awaits `cleanup`. When `action` throws, cleanup failures are
 * suppressed so the primary typed failure is preserved; otherwise cleanup failures propagate.
 */
export async function withCleanup<T>(
  action: () => Promise<T>,
  cleanup: () => Promise<void>,
): Promise<T> {
  let primaryFailed = false;
  try {
    return await action();
  } catch (err) {
    primaryFailed = true;
    throw err;
  } finally {
    if (primaryFailed) {
      try {
        await cleanup();
      } catch {
        // Preserve the primary failure while still attempting resource cleanup.
      }
    } else {
      await cleanup();
    }
  }
}

/**
 * Reads the literal prompt text from an inline `onclick` `confirm(...)` handler without clicking.
 * Returns `null` when the attribute is absent or contains no literal `confirm(...)` call.
 */
/** Extracts the first literal `confirm(...)` prompt text from a JS source snippet, or `null`. */
export function extractConfirmPrompt(source: string): string | null {
  const single = SINGLE_QUOTE_CONFIRM_PATTERN.exec(source);
  if (single?.[1] !== undefined) {
    return single[1].replace(/\\(['\\n])/g, (_m, ch: string) => (ch === 'n' ? '\n' : ch));
  }
  const dbl = DOUBLE_QUOTE_CONFIRM_PATTERN.exec(source);
  if (dbl?.[1] !== undefined) {
    return dbl[1].replace(/\\(["\\n])/g, (_m, ch: string) => (ch === 'n' ? '\n' : ch));
  }
  return null;
}

export async function readOnclickConfirmText(
  locator: Locator,
  budget: PageBudget = { timeoutMs: DEFAULT_TIMEOUT_MS, action: 'reading onclick confirm' },
): Promise<string | null> {
  const onclick = await locatorGetAttribute(locator, 'onclick', budget);
  return onclick === null ? null : extractConfirmPrompt(onclick);
}

function isContextDestroyedMessage(message: string): boolean {
  return (
    message.includes('Execution context was destroyed') ||
    message.includes('Cannot find context') ||
    message.includes('Frame was detached') ||
    message.includes('Target closed')
  );
}

function normalizePostBackOptions(
  timeoutOrOptions: number | WaitForAsyncPostBackOptions | undefined,
): {
  timeoutMs: number;
  allowRedirect: boolean;
  deadlineAt: number | undefined;
  signal: AbortSignal | undefined;
  noBeginTimeoutMs: number | undefined;
} {
  if (typeof timeoutOrOptions === 'number') {
    return {
      timeoutMs: timeoutOrOptions,
      allowRedirect: false,
      deadlineAt: undefined,
      signal: undefined,
      noBeginTimeoutMs: undefined,
    };
  }
  return {
    timeoutMs: timeoutOrOptions?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    allowRedirect: timeoutOrOptions?.allowRedirect ?? false,
    deadlineAt: timeoutOrOptions?.deadlineAt,
    signal: timeoutOrOptions?.signal,
    noBeginTimeoutMs: timeoutOrOptions?.noBeginTimeoutMs,
  };
}

/**
 * Resets DK Cloud's unsaved-changes flag so navigation does not trigger a blocking confirm dialog.
 */
export async function clearUpdateWarning(
  page: Page,
  budget: PageBudget = { timeoutMs: DEFAULT_TIMEOUT_MS, action: 'clearing update warning' },
): Promise<void> {
  await writeFormControl(page, { kind: 'clearUpdateWarning' }, budget);
}

async function detectLoginRedirect(page: Page, budget: PageBudget): Promise<boolean> {
  if (page.isClosed()) {
    return false;
  }
  if (isLoginUrl(page.url())) {
    return true;
  }
  return pageEvaluate(page, () => Boolean(document.getElementById('body_txtUserID')), budget);
}

async function handlePostBackNavigation(
  page: Page,
  originBefore: string,
  allowRedirect: boolean,
  answerDeadline: number,
  domLoadedPromise: Promise<void>,
  cause?: unknown,
): Promise<PostBackOutcome> {
  try {
    if (!page.isClosed()) {
      const timeoutMs = Math.max(1, answerDeadline - Date.now());
      await raceWithDeadline(
        domLoadedPromise,
        answerDeadline,
        `Timed out waiting for navigation after async postback (${timeoutMs}ms).`,
        { url: safeUrlPath(page.url()), timeoutMs },
      );
    }
    if (
      await detectLoginRedirect(page, {
        deadlineAt: answerDeadline,
        action: 'probing page after async postback navigation',
        markOnPreExpiry: true,
      })
    ) {
      throw new DkCloudSessionExpiredError(
        'DK Cloud redirected to login during async postback.',
        { url: page.isClosed() ? '' : safeUrlPath(page.url()) },
        cause,
      );
    }
  } catch (navErr) {
    if (navErr instanceof DkCloudTimeoutError) {
      markPageUnusable(page);
    }
    throw navErr;
  }
  const currentOrigin = page.isClosed() ? '' : safeOrigin(page.url());
  if (allowRedirect && originBefore !== '' && currentOrigin === originBefore) {
    return 'navigated';
  }
  throw new DkCloudTransportError(
    cause !== undefined
      ? 'JavaScript execution context was destroyed during ASP.NET async postback.'
      : 'Pending postback slot disappeared before settling.',
    { url: page.isClosed() ? '' : safeUrlPath(page.url()) },
    cause,
  );
}

/**
 * Executes an action that triggers an ASP.NET AJAX UpdatePanel async postback
 * and waits for `PageRequestManager`'s `endRequest` event using a per-call
 * correlation ID and per-page FIFO queue.
 *
 * Returns `'postback'` for an in-place async postback or `'navigated'` when
 * `allowRedirect: true` lands on a non-login same-origin page (treating
 * missing-slot and destroyed-context paths identically).
 *
 * Fails closed when `PageRequestManager` is missing, when client-side validation
 * blocks submission (`Page_IsValid === false` with no postback in flight), or when
 * the execution context is destroyed without an allowed same-origin redirect.
 */
export async function waitForAsyncPostBack(
  page: Page,
  trigger: () => Promise<void>,
  timeoutOrOptions?: number | WaitForAsyncPostBackOptions,
): Promise<PostBackOutcome> {
  const { outcome } = await runAsyncPostBack(page, () => trigger(), timeoutOrOptions);
  return outcome;
}

async function runAsyncPostBack(
  page: Page,
  trigger: (
    answerDeadline: number,
    expectedSourceEl: ElementHandle<Element> | null,
    correlationId: string,
  ) => Promise<void>,
  timeoutOrOptions?: number | WaitForAsyncPostBackOptions,
  correlation?: WriteCorrelation,
): Promise<{ outcome: PostBackOutcome; answerDeadline: number }> {
  assertPageUsable(page);
  const { timeoutMs, allowRedirect, deadlineAt, signal, noBeginTimeoutMs } =
    normalizePostBackOptions(timeoutOrOptions);
  const previous = pagePostBackChains.get(page) ?? Promise.resolve();
  const { promise: gate, resolve: releaseChain } = Promise.withResolvers<void>();
  pagePostBackChains.set(
    page,
    previous.then(() => gate),
  );

  await previous;
  // Release FIFO before arming anything if the page became unusable or the deadline expired while queued.
  try {
    assertPageUsable(page);
    assertWithinDeadline(deadlineAt, 'arming ASP.NET async postback');
    assertWithinDeadline(correlation?.answerDeadlineAt, 'arming ASP.NET async postback');
  } catch (err) {
    releaseChain();
    throw err;
  }
  if (correlation?.stopSignal?.aborted) {
    releaseChain();
    throw correlation.stopSignal.reason instanceof Error
      ? correlation.stopSignal.reason
      : new DkCloudBusyError('Operation aborted.');
  }
  if (signal?.aborted) {
    releaseChain();
    throw signal.reason instanceof Error
      ? signal.reason
      : new DkCloudTransportError('Postback wait aborted.');
  }

  // Non-write postbacks bound the answer from entry; writes start the answer clock at dispatch admission.
  const answerTimeoutMs = remainingTimeoutMs(
    correlation !== undefined ? correlation.answerDeadlineAt : deadlineAt,
    timeoutMs,
  );
  let answerDeadline = Date.now() + answerTimeoutMs;
  const correlationId = crypto.randomUUID();
  const originBefore = safeOrigin(page.url());
  let slotArmed = false;
  let slotCleared = false;
  let triggerStarted = false;
  let noBeginReturned = false;
  let answerTimedOut = false;
  const { promise: domLoadedPromise, resolve: resolveDomLoaded } = Promise.withResolvers<void>();
  const onDomLoaded = (): void => {
    resolveDomLoaded();
  };
  page.on('domcontentloaded', onDomLoaded);

  try {
    if (correlation?.beforeArm !== undefined) {
      await correlation.beforeArm();
      if (correlation.stopSignal?.aborted) {
        throw correlation.stopSignal.reason instanceof Error
          ? correlation.stopSignal.reason
          : new DkCloudBusyError('Operation aborted.');
      }
      assertWithinDeadline(deadlineAt, 'arming ASP.NET async postback');
      assertWithinDeadline(correlation.answerDeadlineAt, 'arming ASP.NET async postback');
    }

    const strictCorrelation = correlation !== undefined;
    const prepDeadlineAt =
      deadlineAt !== undefined && correlation?.answerDeadlineAt !== undefined
        ? Math.min(deadlineAt, correlation.answerDeadlineAt)
        : (deadlineAt ?? correlation?.answerDeadlineAt ?? Date.now() + timeoutMs);
    const armBudget: PageBudget = {
      deadlineAt: prepDeadlineAt,
      action: 'arming ASP.NET async postback',
    };
    const armed = await pageEvaluate(
      page,
      ({ id, ms, noBeginMs, strict, expectedSourceEl, expectedSourceId }) => {
        const prm = window.Sys?.WebForms?.PageRequestManager?.getInstance();
        if (!prm) {
          return {
            ok: false as const,
            isLogin: Boolean(document.getElementById('body_txtUserID')),
          };
        }
        if (prm.get_isInAsyncPostBack()) {
          return {
            ok: false as const,
            inProgress: true as const,
            isLogin: false,
          };
        }
        const prmInstance = prm;
        const canTrackBegin =
          typeof prmInstance.add_beginRequest === 'function' &&
          typeof prmInstance.remove_beginRequest === 'function';
        if (strict && !canTrackBegin) {
          return {
            ok: false as const,
            beginTrackingUnavailable: true as const,
            isLogin: false,
          };
        }
        const expectedEl = strict
          ? (expectedSourceEl ??
            (expectedSourceId !== null ? document.getElementById(expectedSourceId) : null))
          : null;
        if (strict && !expectedEl) {
          return {
            ok: false as const,
            missingExpectedSource: true as const,
            isLogin: false,
          };
        }

        const queue = (window.__dkPostBackQueue ??= {});
        const cancels = (window.__dkPostBackCancels ??= {});
        const settledMap = (window.__dkPostBackSettled ??= {});
        const startTimers = (window.__dkPostBackStartTimers ??= {});
        settledMap[id] = false;
        let sawBegin = false;
        let matchedRequest: unknown = null;
        const foreignRequests = new Set<unknown>();

        const promise = new Promise<DkPostBackResult>((resolve) => {
          const detachListeners = (): void => {
            prmInstance.remove_endRequest(onEnd);
            if (canTrackBegin) {
              prmInstance.remove_beginRequest?.(onBegin);
            }
          };
          const clearSlot = (): void => {
            delete queue[id];
            delete cancels[id];
            delete settledMap[id];
            delete startTimers[id];
          };

          let timer: ReturnType<typeof setTimeout> | undefined;
          let beginTimer: ReturnType<typeof setTimeout> | undefined;
          const settle = (result: DkPostBackResult, fromTimer = false): void => {
            if (settledMap[id]) {
              return;
            }
            settledMap[id] = true;
            clearTimeout(timer);
            clearTimeout(beginTimer);
            detachListeners();
            if (fromTimer) {
              clearSlot();
            }
            resolve(result);
          };

          // Non-write postbacks start a relative timer at arming; writes and no-begin checks start after dispatch.
          if (ms !== null) {
            timer = setTimeout(() => {
              settle({ error: `ASP.NET async postback timed out after ${ms}ms` }, true);
            }, ms);
            if (canTrackBegin && noBeginMs !== null) {
              startTimers[id] = (): void => {
                if (settledMap[id] || sawBegin || beginTimer !== undefined) {
                  return;
                }
                beginTimer = setTimeout(() => {
                  if (!sawBegin) {
                    settle(
                      {
                        error: 'Selection click did not trigger an ASP.NET async postback.',
                        noBegin: true,
                      },
                      true,
                    );
                  }
                }, noBeginMs);
              };
            }
          } else {
            startTimers[id] = (deadlineEpochMs?: number): void => {
              if (settledMap[id] || timer !== undefined || deadlineEpochMs === undefined) {
                return;
              }
              timer = setTimeout(
                () => {
                  settle(
                    { error: `ASP.NET async postback timed out (deadline ${deadlineEpochMs})` },
                    true,
                  );
                },
                Math.max(0, deadlineEpochMs - Date.now()),
              );
            };
          }

          function onBegin(_sender: unknown, args: PageRequestManagerBeginArgs): void {
            if (settledMap[id]) {
              return;
            }
            sawBegin = true;
            clearTimeout(beginTimer);
            if (!strict) {
              return;
            }
            if (
              typeof args?.get_postBackElement !== 'function' ||
              typeof args?.get_request !== 'function'
            ) {
              settle({
                error: 'ASP.NET beginRequest args omitted get_postBackElement() or get_request().',
                uncorrelatedEnd: true,
              });
              return;
            }
            const req: unknown = args.get_request();
            if (req === null || req === undefined) {
              settle({
                error: 'ASP.NET beginRequest returned no request object.',
                uncorrelatedEnd: true,
              });
              return;
            }
            if (expectedEl !== null && args.get_postBackElement() === expectedEl) {
              if (matchedRequest === null) {
                matchedRequest = req;
              } else if (matchedRequest !== req) {
                foreignRequests.add(req);
              }
              return;
            }
            foreignRequests.add(req);
          }

          function onEnd(_sender: unknown, args: PageRequestManagerEndArgs): void {
            if (settledMap[id]) {
              return;
            }
            if (strict) {
              const response =
                typeof args?.get_response === 'function' ? args.get_response() : undefined;
              const webRequest: unknown =
                response && typeof response.get_webRequest === 'function'
                  ? response.get_webRequest()
                  : undefined;
              if (
                webRequest !== null &&
                webRequest !== undefined &&
                foreignRequests.has(webRequest)
              ) {
                foreignRequests.delete(webRequest);
                return;
              }
              if (matchedRequest === null) {
                settle({
                  error:
                    'Observed ASP.NET endRequest without a matching beginRequest for this write.',
                  uncorrelatedEnd: true,
                });
                return;
              }
              if (webRequest === null || webRequest === undefined) {
                settle({
                  error:
                    'Observed ASP.NET endRequest without response.get_webRequest() to verify correlation.',
                  uncorrelatedEnd: true,
                });
                return;
              }
              if (webRequest !== matchedRequest) {
                return;
              }
              if (!response || typeof response.get_aborted !== 'function') {
                settle({
                  error:
                    'ASP.NET endRequest response omitted get_aborted(); cannot confirm completion.',
                  abortedReason: 'missing_aborted_state',
                });
                return;
              }
              if (response.get_aborted() !== false) {
                settle({
                  error: 'ASP.NET async postback was aborted before completing.',
                  abortedReason: 'postback_aborted',
                });
                return;
              }
            } else if (canTrackBegin && !sawBegin) {
              settle({
                error: 'Observed ASP.NET endRequest without a matching beginRequest after arming.',
                uncorrelatedEnd: true,
              });
              return;
            }

            const err = args.get_error();
            if (err) {
              args.set_errorHandled(true);
              settle({ error: err.message || String(err) });
              return;
            }
            settle({ error: null });
          }

          cancels[id] = () => {
            settle({ error: 'ASP.NET async postback cancelled' });
          };

          if (canTrackBegin) {
            prmInstance.add_beginRequest?.(onBegin);
          }
          prmInstance.add_endRequest(onEnd);
        });

        queue[id] = promise;
        return { ok: true as const, isLogin: false };
      },
      {
        id: correlationId,
        ms: strictCorrelation ? null : answerTimeoutMs,
        noBeginMs:
          !strictCorrelation && noBeginTimeoutMs !== undefined
            ? Math.max(1, noBeginTimeoutMs)
            : null,
        strict: strictCorrelation,
        expectedSourceEl: correlation?.expectedSourceEl ?? null,
        expectedSourceId: correlation?.expectedSourceId ?? null,
      },
      armBudget,
    );

    if (!armed.ok) {
      if (armed.isLogin || isLoginUrl(page.url())) {
        throw new DkCloudSessionExpiredError(
          'DK Cloud session expired before async postback (login page detected).',
        );
      }
      if ('inProgress' in armed && armed.inProgress) {
        throw new DkCloudTransportError(
          'Cannot arm ASP.NET async postback while another request is already in progress.',
          { url: safeUrlPath(page.url()), reason: 'postback_in_progress' },
        );
      }
      if ('beginTrackingUnavailable' in armed && armed.beginTrackingUnavailable) {
        throw new DkCloudTransportError(
          'ASP.NET PageRequestManager beginRequest tracking is unavailable; refusing to arm write.',
          { url: safeUrlPath(page.url()), reason: 'begin_tracking_unavailable' },
        );
      }
      if ('missingExpectedSource' in armed && armed.missingExpectedSource) {
        throw new DkCloudTransportError(
          'Expected ASP.NET postback source element was not found; refusing to arm write.',
          { url: safeUrlPath(page.url()), reason: 'expected_source_missing' },
        );
      }
      throw new DkCloudTransportError('ASP.NET PageRequestManager is absent on the current page.', {
        url: safeUrlPath(page.url()),
      });
    }
    slotArmed = true;

    if (correlation?.preDispatchCheck !== undefined) {
      await correlation.preDispatchCheck();
    }

    if (correlation !== undefined) {
      answerDeadline = correlation.admitAndComputeAnswerDeadline();
      correlation.onAnswerDeadline?.(answerDeadline);
    } else {
      assertWithinDeadline(deadlineAt, 'dispatching ASP.NET async postback');
    }

    let result: DkPostBackResult;
    try {
      triggerStarted = true;
      await trigger(answerDeadline, correlation?.expectedSourceEl ?? null, correlationId);

      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DkCloudTransportError('Postback wait aborted.');
      }

      result = await pageEvaluate(
        page,
        async ({
          id,
          startNoBegin,
        }: {
          id: string;
          startNoBegin: boolean;
        }): Promise<DkPostBackResult> => {
          const queue = window.__dkPostBackQueue;
          const cancels = window.__dkPostBackCancels;
          const settledMap = window.__dkPostBackSettled;
          const startTimers = window.__dkPostBackStartTimers;
          const clearMaps = (): void => {
            if (queue) {
              delete queue[id];
            }
            if (cancels) {
              delete cancels[id];
            }
            if (settledMap) {
              delete settledMap[id];
            }
            if (startTimers) {
              delete startTimers[id];
            }
          };
          const pending = queue?.[id];
          const alreadySettled = Boolean(settledMap?.[id]);
          if (!pending) {
            clearMaps();
            return {
              error: `Pending postback slot "${id}" disappeared before settling.`,
              missingSlot: true,
            };
          }
          if (startNoBegin && !alreadySettled) {
            startTimers?.[id]?.();
          }

          const prm = window.Sys?.WebForms?.PageRequestManager?.getInstance();
          const inAsync = Boolean(prm?.get_isInAsyncPostBack());
          if (!alreadySettled && window.Page_IsValid === false && prm && !inAsync) {
            cancels?.[id]?.();
            const validationErrors: string[] = [];
            for (const v of window.Page_Validators ?? []) {
              if (v.isvalid === false) {
                const text = (v.errormessage ?? v.textContent ?? '').trim();
                if (text !== '') {
                  validationErrors.push(text);
                }
              }
            }
            for (const node of Array.from(
              document.querySelectorAll<HTMLElement>('[id*="ValidationSummary"]'),
            )) {
              const style = window.getComputedStyle(node);
              if (style.display !== 'none' && style.visibility !== 'hidden') {
                const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
                if (text !== '') {
                  validationErrors.push(text);
                }
              }
            }
            if (validationErrors.length === 0) {
              validationErrors.push(
                'Client-side ASP.NET validation failed (Page_IsValid === false).',
              );
            }
            clearMaps();
            return { error: null, validationErrors };
          }

          const outcome = await pending;
          clearMaps();
          return outcome;
        },
        {
          id: correlationId,
          startNoBegin: !strictCorrelation && noBeginTimeoutMs !== undefined,
        },
        {
          deadlineAt: answerDeadline,
          action: 'ASP.NET async postback',
          markOnPreExpiry: true,
        },
        signal,
      );
      slotCleared = true;
    } catch (evalErr) {
      if (evalErr instanceof DkCloudTimeoutError) {
        answerTimedOut = true;
        markPageUnusable(page);
        throw evalErr;
      }
      const msg = evalErr instanceof Error ? evalErr.message : String(evalErr);
      if (isContextDestroyedMessage(msg)) {
        const outcome = await handlePostBackNavigation(
          page,
          originBefore,
          allowRedirect,
          answerDeadline,
          domLoadedPromise,
          evalErr,
        );
        await correlation?.afterSettle?.(answerDeadline);
        return { outcome, answerDeadline };
      }
      throw evalErr;
    }

    if (result.noBegin) {
      noBeginReturned = true;
      throw new DkCloudTransportError(
        result.error ?? 'Selection click did not trigger an ASP.NET async postback.',
        { url: safeUrlPath(page.url()), reason: 'selection_no_postback' },
      );
    }

    if (result.missingSlot) {
      const outcome = await handlePostBackNavigation(
        page,
        originBefore,
        allowRedirect,
        answerDeadline,
        domLoadedPromise,
      );
      await correlation?.afterSettle?.(answerDeadline);
      return { outcome, answerDeadline };
    }

    if (result.abortedReason !== undefined) {
      throw new DkCloudTransportError(
        result.error ?? 'ASP.NET async postback was aborted before completing.',
        { url: safeUrlPath(page.url()), reason: result.abortedReason },
      );
    }

    if (result.uncorrelatedEnd) {
      throw new DkCloudTransportError(
        result.error ?? 'Observed ASP.NET endRequest without a matching beginRequest after arming.',
        { url: safeUrlPath(page.url()), reason: 'uncorrelated_postback' },
      );
    }

    if (result.validationErrors && result.validationErrors.length > 0) {
      throw new DkCloudValidationError(result.validationErrors.join(' | '), {
        validationErrors: result.validationErrors,
      });
    }

    if (result.error !== null) {
      if (result.error.includes('timed out')) {
        if (triggerStarted) {
          markPageUnusable(page);
        }
        throw new DkCloudTimeoutError(result.error, { url: safeUrlPath(page.url()) });
      }
      throw new DkCloudTransportError(result.error, { url: safeUrlPath(page.url()) });
    }
    await correlation?.afterSettle?.(answerDeadline);
    return { outcome: 'postback', answerDeadline };
  } catch (err) {
    if (noBeginReturned) {
      if (triggerStarted) {
        markPageUnusable(page);
      }
      throw err;
    }
    if (
      answerTimedOut ||
      isPageUnusable(page) ||
      (triggerStarted && Date.now() >= answerDeadline)
    ) {
      markPageUnusable(page);
      throw err;
    }
    if (
      slotArmed &&
      !slotCleared &&
      !page.isClosed() &&
      !isContextDestroyedMessage(err instanceof Error ? err.message : '')
    ) {
      try {
        await pageEvaluate(
          page,
          (id: string): void => {
            window.__dkPostBackCancels?.[id]?.();
            if (window.__dkPostBackQueue) {
              delete window.__dkPostBackQueue[id];
            }
            if (window.__dkPostBackCancels) {
              delete window.__dkPostBackCancels[id];
            }
            if (window.__dkPostBackSettled) {
              delete window.__dkPostBackSettled[id];
            }
            if (window.__dkPostBackStartTimers) {
              delete window.__dkPostBackStartTimers[id];
            }
            const preClick = (
              window as unknown as {
                __dkPreClickMessages?: Record<string, Record<string, string>>;
              }
            ).__dkPreClickMessages;
            if (preClick) {
              delete preClick[id];
            }
          },
          correlationId,
          { deadlineAt: answerDeadline, action: 'cleaning up async postback slot' },
        );
      } catch (cleanupErr) {
        // Any failed slot cleanup leaves listeners/state unknown, so retire the page immediately.
        markPageUnusable(page);
        if (!(err instanceof Error)) {
          throw cleanupErr;
        }
      }
    }
    throw err;
  } finally {
    try {
      await correlation?.releaseSourceHandle?.(answerDeadline);
    } catch {
      // Preserve the primary outcome while releasing any element handle.
    } finally {
      page.off('domcontentloaded', onDomLoaded);
      releaseChain();
    }
  }
}

const DEFAULT_MESSAGE_SELECTORS = [
  '#lblMsg',
  '#body_lblMsg',
  '#tc_tpResidents_lblResidentsMsg',
  '#tc_tpVendors_lblVendorsMsg',
] as const;

interface MessagePreClickPlan {
  scanSelectors: string[];
  clearSelector: string | null;
}

function buildMessageSelectors(extraSelector?: string): string[] {
  const trimmed = extraSelector?.trim() ?? '';
  if (trimmed === '' || (DEFAULT_MESSAGE_SELECTORS as readonly string[]).includes(trimmed)) {
    return [...DEFAULT_MESSAGE_SELECTORS];
  }
  return [...DEFAULT_MESSAGE_SELECTORS, trimmed];
}

function buildMessagePreClickPlan(
  expectedSuccessMessage: PostWriteMessageContract | null | undefined,
  deferMessageCheck: boolean,
): MessagePreClickPlan {
  if (deferMessageCheck || !expectedSuccessMessage) {
    return { scanSelectors: [...DEFAULT_MESSAGE_SELECTORS], clearSelector: null };
  }
  const selector = expectedSuccessMessage.selector.trim();
  const text = expectedSuccessMessage.text.replace(/\s+/g, ' ').trim();
  return {
    scanSelectors: buildMessageSelectors(selector),
    clearSelector: selector !== '' && text !== '' ? selector : null,
  };
}

/**
 * Checks ASP.NET client validators, ValidationSummary elements, and server message labels
 * after a save/submit postback, failing fast with {@link DkCloudValidationError} on rejection.
 */
export async function assertPostBackAccepted(
  page: Page,
  budget: PageBudget = {
    timeoutMs: DEFAULT_TIMEOUT_MS,
    action: 'checking postback result',
    markOnPreExpiry: true,
  },
  expectedSuccessMessage?: PostWriteMessageContract | null,
  deferMessageCheck = false,
  preClickSlotId?: string,
): Promise<void> {
  const deadlineAt = resolvePageDeadline(budget);
  const checkBudget: PageBudget = {
    deadlineAt,
    action: budget.action ?? 'checking postback result',
    markOnPreExpiry: budget.markOnPreExpiry ?? true,
  };
  if (await detectLoginRedirect(page, checkBudget)) {
    throw new DkCloudSessionExpiredError(
      'DK Cloud session expired during save (login page detected).',
      { url: safeUrlPath(page.url()) },
    );
  }

  const targetSelector = expectedSuccessMessage?.selector.trim() ?? '';
  const targetText =
    expectedSuccessMessage !== undefined && expectedSuccessMessage !== null
      ? expectedSuccessMessage.text.replace(/\s+/g, ' ').trim()
      : '';
  const scanSelectors = buildMessageSelectors(deferMessageCheck ? undefined : targetSelector);

  const check = await pageEvaluate(
    page,
    ({ slotId, msgSelectors }: { slotId: string | null; msgSelectors: string[] }) => {
      const validationErrors: string[] = [];
      if (window.Page_IsValid === false) {
        for (const v of window.Page_Validators ?? []) {
          if (v.isvalid === false) {
            const text = (v.errormessage ?? v.textContent ?? '').trim();
            if (text !== '') {
              validationErrors.push(text);
            }
          }
        }
        if (validationErrors.length === 0) {
          validationErrors.push('Client-side ASP.NET validation failed (Page_IsValid === false).');
        }
      }

      const summaryNodes = Array.from(
        document.querySelectorAll<HTMLElement>('[id*="ValidationSummary"]'),
      );
      for (const node of summaryNodes) {
        const style = window.getComputedStyle(node);
        if (style.display !== 'none' && style.visibility !== 'hidden') {
          const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (text !== '') {
            validationErrors.push(text);
          }
        }
      }

      const messages: Array<{ selector: string; exists: boolean; text: string }> = [];
      for (const selector of msgSelectors) {
        const el = document.querySelector<HTMLElement>(selector);
        messages.push({
          selector,
          exists: el !== null,
          text: (el?.textContent ?? '').replace(/\s+/g, ' ').trim(),
        });
      }

      const win = window as unknown as {
        __dkPreClickMessages?: Record<string, Record<string, string>>;
      };
      const preClickMessages =
        slotId !== null && win.__dkPreClickMessages?.[slotId] !== undefined
          ? win.__dkPreClickMessages[slotId]
          : null;
      if (slotId !== null && win.__dkPreClickMessages !== undefined) {
        delete win.__dkPreClickMessages[slotId];
      }

      return { validationErrors, messages, preClickMessages };
    },
    { slotId: preClickSlotId ?? null, msgSelectors: scanSelectors },
    checkBudget,
  );

  if (check.validationErrors.length > 0) {
    throw new DkCloudValidationError(check.validationErrors.join(' | '), {
      validationErrors: check.validationErrors,
    });
  }

  if (deferMessageCheck) {
    return;
  }
  const hasRequiredTarget = targetSelector !== '' && targetText !== '';
  if (hasRequiredTarget) {
    const targetMsg = check.messages.find((msg) => msg.selector === targetSelector);
    if (!targetMsg || !targetMsg.exists || targetMsg.text === '') {
      throw new DkCloudTransportError(
        `Portal did not show the expected postback message "${targetText}" on ${targetSelector}.`,
        { selector: targetSelector, reason: 'missing_postback_message' },
      );
    }
    if (targetMsg.text !== targetText) {
      throw new DkCloudTransportError(
        `Portal returned an unexpected postback message after write on ${targetSelector}: "${targetMsg.text}".`,
        { selector: targetSelector, reason: 'unexpected_postback_message' },
      );
    }
  }
  for (const msg of check.messages) {
    if (hasRequiredTarget && msg.selector === targetSelector) {
      continue;
    }
    if (msg.text === '') {
      continue;
    }
    if (
      check.preClickMessages !== null &&
      check.preClickMessages !== undefined &&
      check.preClickMessages[msg.selector] === msg.text
    ) {
      continue;
    }
    throw new DkCloudTransportError(
      `Portal returned an unconfirmed postback message after write: "${msg.text}".`,
      { selector: msg.selector, reason: 'unexpected_postback_message' },
    );
  }
}

interface DialogState {
  acceptedCount: number;
}

async function runWithConfirmDialog<T>(
  page: Page,
  action: () => Promise<T>,
  confirmText: string | undefined,
  state: DialogState,
  getDialogBudget: () => PageBudget,
  onRejected: (err: Error) => void,
): Promise<T> {
  const dialogFailures: Error[] = [];
  const dialogPromises: Promise<void>[] = [];

  const onDialog = (dialog: Dialog): void => {
    const type = dialog.type();
    const msg = dialog.message();
    const isExactConfirm =
      type === 'confirm' &&
      confirmText !== undefined &&
      state.acceptedCount === 0 &&
      msg === confirmText;

    if (isExactConfirm) {
      state.acceptedCount += 1;
      const acceptBudget = getDialogBudget();
      // Attach rejection handler immediately so failures while click is pending never become unhandledRejection.
      dialogPromises.push(
        dialogAccept(page, dialog, {
          ...acceptBudget,
          action: 'accepting portal confirmation dialog',
        }).catch((err: unknown) => {
          const normalized =
            err instanceof Error ? err : new DkCloudTransportError('Failed to accept dialog.');
          dialogFailures.push(normalized);
          onRejected(normalized);
        }),
      );
      return;
    }

    const err = new DkCloudValidationError(`Unexpected portal dialog: ${msg}`, {
      dialogType: type,
    });
    dialogFailures.push(err);
    const dismissBudget = getDialogBudget();
    dialogPromises.push(
      dialogDismiss(page, dialog, {
        ...dismissBudget,
        action: 'dismissing unexpected portal dialog',
      }).catch((dismissErr: unknown) => {
        // Keep the unexpected-dialog validation error first while absorbing dismiss failures safely.
        dialogFailures.push(
          dismissErr instanceof Error
            ? dismissErr
            : new DkCloudTransportError('Failed to dismiss unexpected dialog.'),
        );
      }),
    );
    onRejected(err);
  };

  page.on('dialog', onDialog);
  try {
    const result = await action();
    if (dialogPromises.length > 0) {
      await Promise.all(dialogPromises);
    }
    const firstFailure = dialogFailures[0];
    if (firstFailure !== undefined) {
      throw firstFailure;
    }
    if (confirmText !== undefined && state.acceptedCount === 0) {
      throw new DkCloudTransportError('Expected portal confirmation dialog did not appear.');
    }
    return result;
  } catch (err) {
    if (dialogPromises.length > 0) {
      await Promise.all(dialogPromises);
    }
    const firstFailure = dialogFailures[0];
    if (firstFailure !== undefined) {
      throw firstFailure;
    }
    throw err;
  } finally {
    page.off('dialog', onDialog);
  }
}

function resolveEffectivePreDispatchCheck(
  target: WriteTarget,
  finalCheck: PreDispatchCheck,
): PreDispatchCheck | null {
  if (finalCheck.kind !== 'none') {
    return finalCheck;
  }
  if (target.kind === 'gridCellCommit') {
    return {
      kind: 'gridCell',
      gridId: target.gridId,
      key: target.key,
      rowKey: target.rowKey,
      columnKey: target.columnKey,
      doCommit: true,
    };
  }
  return null;
}

/**
 * Single write-dispatch boundary for all DK Cloud saves, dialog-confirmed deletes,
 * grid commits, and the final send trigger.
 *
 * Order (all strictly inside {@link runAsyncPostBack}'s per-page FIFO lock):
 * 1. Acquire the per-page FIFO lock and check page usability, `deadlineAt`, and `answerDeadlineAt`.
 * 2. For click targets, run `click({ trial: true })` and resolve the target `ElementHandle`.
 * 3. Arm `PageRequestManager` correlation listeners.
 * 4. Run the read-only `finalCheck` (refusals leave zero dispatch evidence).
 * 5. Recheck deadlines and fire `onDispatch()`.
 * 6. Repeat `finalCheck`, enforce `startDeadlineAt` immediately before mutation, and trigger
 *    (`el.click()`, `cell.set_value()` + `ec.commit()`, or `ec.commit()`) in one browser JS turn.
 * 7. Settle the postback (or allowed same-origin navigation) and run {@link assertPostBackAccepted}
 *    under the same `answerDeadline`.
 *
 * Dialog policy: accepts at most one `confirm` whose message exactly equals `options.confirmText`;
 * dismisses every other dialog (`alert`, extra/mismatched `confirm`, etc.).
 *
 * Dispatch evidence is never withdrawn: once `onDispatch()` fires immediately before the
 * click or commit, the step stays `indeterminate` on any failure (including dismissed
 * dialogs and `Page_IsValid === false`).
 */
export async function dispatchWrite(
  page: Page,
  target: WriteTarget,
  options: DispatchWriteOptions,
): Promise<PostBackOutcome> {
  if (
    options.deferMessageCheck !== true &&
    (options.expectedSuccessMessage === undefined ||
      options.expectedSuccessMessage === null ||
      options.expectedSuccessMessage.selector.trim() === '')
  ) {
    throw new DkCloudIncompleteReadError(
      'Portal contract is unverified (missing: acceptedSuccessMessages).',
      { reason: 'portal_contract_unverified', missing: ['acceptedSuccessMessages'] },
    );
  }
  const messagePreClickPlan = buildMessagePreClickPlan(
    options.expectedSuccessMessage,
    options.deferMessageCheck === true,
  );
  assertPageUsable(page);
  const effectiveAnswerDeadlineAt = options.answerDeadlineAt ?? options.deadlineAt;
  const clickDeadlineAt =
    options.answerReserveMs !== undefined &&
    options.answerReserveMs > 0 &&
    effectiveAnswerDeadlineAt !== undefined
      ? effectiveAnswerDeadlineAt - options.answerReserveMs
      : options.deadlineAt;
  const effectiveClickDeadlineAt =
    options.deadlineAt !== undefined && clickDeadlineAt !== undefined
      ? Math.min(options.deadlineAt, clickDeadlineAt)
      : (options.deadlineAt ?? clickDeadlineAt);

  const assertAnswerReserve = (): void => {
    if (
      options.answerReserveMs !== undefined &&
      options.answerReserveMs > 0 &&
      effectiveAnswerDeadlineAt !== undefined
    ) {
      const remainingForAnswer = effectiveAnswerDeadlineAt - Date.now();
      // Strict equality matches assertWithinDeadline(now >= deadlineAt) so admission and trigger never disagree.
      if (remainingForAnswer <= options.answerReserveMs) {
        throw new DkCloudTimeoutError(
          `Insufficient time (${Math.max(0, remainingForAnswer)}ms) left before deadline to wait for answer (reserve ${options.answerReserveMs}ms) during ${options.action}.`,
          { url: safeUrlPath(page.url()), reason: 'answer_reserve_exceeded' },
        );
      }
    }
  };

  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new DkCloudBusyError('Operation aborted.');
  }
  assertWithinDeadline(options.deadlineAt, options.action);
  assertWithinDeadline(effectiveAnswerDeadlineAt, options.action);
  assertAnswerReserve();

  const effectiveCheck = resolveEffectivePreDispatchCheck(target, options.finalCheck);
  const expectedSourceId =
    target.expectedPostBackElementId ?? (target.kind === 'click' ? null : target.gridId);
  const startBudget = (): PageBudget => ({
    deadlineAt: effectiveClickDeadlineAt,
    timeoutMs: options.startTimeoutMs,
    action: options.action,
  });

  // Only unexpected portal dialogs abort an already-admitted write wait; stopSignal stops only before dispatch.
  const dialogAbortController = new AbortController();
  const dialogState: DialogState = { acceptedCount: 0 };

  let admittedAnswerDeadline: number | undefined;
  let lastCorrelationId: string | undefined;
  let handleDisposed = false;
  const correlation: WriteCorrelation = {
    expectedSourceEl: null,
    expectedSourceId,
    answerDeadlineAt: effectiveAnswerDeadlineAt,
    stopSignal: options.signal,
    // Single admission point immediately before onDispatch() and click in the same JS turn.
    admitAndComputeAnswerDeadline: (): number => {
      if (dialogAbortController.signal.aborted) {
        throw dialogAbortController.signal.reason instanceof Error
          ? dialogAbortController.signal.reason
          : new DkCloudTransportError('Postback wait aborted.');
      }
      if (options.signal?.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new DkCloudBusyError('Operation aborted.');
      }
      assertWithinDeadline(options.deadlineAt, options.action);
      assertWithinDeadline(effectiveAnswerDeadlineAt, options.action);
      assertAnswerReserve();
      const now = Date.now();
      const admitted =
        effectiveAnswerDeadlineAt !== undefined
          ? Math.min(now + options.answerTimeoutMs, effectiveAnswerDeadlineAt)
          : now + options.answerTimeoutMs;
      options.onDispatch?.();
      return admitted;
    },
    onAnswerDeadline: (deadlineAt: number): void => {
      admittedAnswerDeadline = deadlineAt;
    },
    // Run acceptance check before best-effort source handle disposal while keeping one handle owner.
    afterSettle: async (answerDeadline: number): Promise<void> => {
      if (options.confirmText !== undefined && dialogState.acceptedCount === 0) {
        throw new DkCloudTransportError('Expected portal confirmation dialog did not appear.');
      }
      await assertPostBackAccepted(
        page,
        {
          deadlineAt: answerDeadline,
          action: `checking postback result after ${options.action}`,
          markOnPreExpiry: true,
        },
        options.expectedSuccessMessage,
        options.deferMessageCheck === true,
        lastCorrelationId,
      );
    },
    releaseSourceHandle: async (deadlineOverride?: number): Promise<void> => {
      const handle = correlation.expectedSourceEl;
      if (!handleDisposed && handle !== null) {
        handleDisposed = true;
        const disposeDeadlineAt = deadlineOverride ?? effectiveAnswerDeadlineAt;
        await elementHandleDispose(page, handle, {
          deadlineAt: disposeDeadlineAt,
          timeoutMs: remainingTimeoutMs(disposeDeadlineAt, DEFAULT_TIMEOUT_MS),
          action: `releasing target handle for ${options.action}`,
        });
      }
    },
  };

  // Steps 1-3 execute strictly inside runAsyncPostBack's FIFO lock:
  // acquire queue -> check deadline -> trial click + resolve elementHandle.
  correlation.beforeArm = async (): Promise<void> => {
    if (target.kind !== 'click') {
      return;
    }
    await locatorClick(target.locator, startBudget(), { trial: true });
    assertWithinDeadline(options.deadlineAt, options.action);
    assertWithinDeadline(options.answerDeadlineAt, options.action);
    const resolved = await locatorElementHandle(target.locator, startBudget());
    if (resolved === null) {
      throw new DkCloudTransportError(
        `Target element for ${options.action} could not be resolved before clicking.`,
        { url: safeUrlPath(page.url()), reason: 'expected_source_missing' },
      );
    }
    correlation.expectedSourceEl = resolved;
  };

  // Step 5: read-only final check inside FIFO lock immediately before onDispatch().
  // Any refusal here leaves zero dispatch evidence.
  if (effectiveCheck !== null) {
    correlation.preDispatchCheck = async (): Promise<void> => {
      await runPreDispatchCheck(page, effectiveCheck, startBudget());
    };
  }

  const runPostBack = () =>
    runAsyncPostBack(
      page,
      async (answerDeadline, sourceEl, correlationId) => {
        lastCorrelationId = correlationId;
        // Keep separate absolute cutoffs: browserStartDeadlineAt gates the mutation itself;
        // answerDeadline bounds the evaluate IPC, page-side waiter, answer, acceptance, and disposal.
        const browserStartDeadlineAt = effectiveClickDeadlineAt ?? answerDeadline;
        const answerBudget: PageBudget = {
          deadlineAt: answerDeadline,
          action: options.action,
        };
        if (target.kind === 'click') {
          await runPreDispatchAndTrigger(
            page,
            effectiveCheck,
            { kind: 'click', el: sourceEl, expectedId: target.expectedPostBackElementId ?? null },
            answerBudget,
            correlationId,
            browserStartDeadlineAt,
            messagePreClickPlan,
          );
          return;
        }
        if (target.kind === 'gridCellCommit') {
          await runPreDispatchAndTrigger(
            page,
            effectiveCheck,
            {
              kind: 'gridCellCommit',
              gridId: target.gridId,
              key: target.key,
              rowKey: target.rowKey,
              columnKey: target.columnKey,
              value: target.value,
            },
            answerBudget,
            correlationId,
            browserStartDeadlineAt,
            messagePreClickPlan,
          );
          return;
        }
        await runPreDispatchAndTrigger(
          page,
          effectiveCheck,
          { kind: 'editingCoreCommit', gridId: target.gridId },
          answerBudget,
          correlationId,
          browserStartDeadlineAt,
          messagePreClickPlan,
        );
      },
      {
        timeoutMs: options.answerTimeoutMs,
        allowRedirect: options.allowRedirect,
        deadlineAt: effectiveClickDeadlineAt,
        signal: dialogAbortController.signal,
      },
      correlation,
    );

  // Acceptance runs via correlation.afterSettle and source handle disposal runs in runAsyncPostBack's finally.
  const getDialogBudget = (): PageBudget => {
    if (admittedAnswerDeadline !== undefined) {
      return { deadlineAt: admittedAnswerDeadline, markOnPreExpiry: true };
    }
    return effectiveClickDeadlineAt !== undefined
      ? { deadlineAt: effectiveClickDeadlineAt, timeoutMs: options.startTimeoutMs }
      : { timeoutMs: options.startTimeoutMs };
  };
  const settled = await runWithConfirmDialog(
    page,
    runPostBack,
    options.confirmText,
    dialogState,
    getDialogBudget,
    (err) => {
      dialogAbortController.abort(err);
    },
  );
  return settled.outcome;
}

/**
 * Reads a required set of DOM controls in a single bounded `pageEvaluate`, throwing
 * {@link DkCloudIncompleteReadError} naming every missing or type-mismatched ID.
 */
export async function readControls<const S extends Record<string, ControlDescriptor>>(
  page: Page,
  spec: S,
  options: {
    screen?: string;
    timeoutMs?: number;
    deadlineAt?: number;
    markOnPreExpiry?: boolean;
  } = {},
): Promise<ReadControlsResult<S>> {
  const descriptors = Object.entries(spec).map(([key, desc]) => ({
    key,
    id: desc.id,
    kind: desc.kind,
  }));
  const budget: PageBudget = {
    deadlineAt: options.deadlineAt,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    action:
      options.screen !== undefined ? `reading controls on ${options.screen}` : 'reading controls',
    markOnPreExpiry: options.markOnPreExpiry,
  };

  const evalResult = await pageEvaluate(
    page,
    (items: Array<{ key: string; id: string; kind: ControlReadKind }>) => {
      const missingIds: string[] = [];
      const values: Record<string, string | boolean | Array<{ value: string; text: string }>> = {};

      for (const item of items) {
        const el = document.getElementById(item.id);
        if (!el) {
          missingIds.push(item.id);
          continue;
        }
        if (item.kind === 'value') {
          if (
            !(el instanceof HTMLInputElement) &&
            !(el instanceof HTMLSelectElement) &&
            !(el instanceof HTMLTextAreaElement)
          ) {
            missingIds.push(item.id);
            continue;
          }
          values[item.key] = el.value;
        } else if (item.kind === 'checked') {
          if (
            !(el instanceof HTMLInputElement) ||
            (el.type !== 'checkbox' && el.type !== 'radio')
          ) {
            missingIds.push(item.id);
            continue;
          }
          values[item.key] = el.checked;
        } else if (item.kind === 'options') {
          if (!(el instanceof HTMLSelectElement)) {
            missingIds.push(item.id);
            continue;
          }
          values[item.key] = Array.from(el.options).map((opt) => ({
            value: opt.value,
            text: opt.text.trim(),
          }));
        } else {
          values[item.key] = (el.textContent ?? '').trim();
        }
      }

      return { missingIds, values };
    },
    descriptors,
    budget,
  );

  if (evalResult.missingIds.length > 0) {
    const scope = options.screen !== undefined ? ` on ${options.screen}` : '';
    throw new DkCloudIncompleteReadError(
      `Missing required portal control(s)${scope}: ${evalResult.missingIds.join(', ')}.`,
      {
        missingIds: evalResult.missingIds,
        ...(options.screen !== undefined ? { screen: options.screen } : {}),
        url: safeUrlPath(page.url()),
      },
    );
  }

  return evalResult.values as ReadControlsResult<S>;
}

interface GridPageSnapshot<T> {
  pageIndex: number;
  pageCount: number;
  rowCount: number;
  value: T;
}

function validatePagingState(
  gridId: string,
  page: Page,
  pageIndex: unknown,
  pageCount: unknown,
  rowCount: number,
): { pageIndex: number; pageCount: number } {
  const validIndex = typeof pageIndex === 'number' && Number.isInteger(pageIndex) && pageIndex >= 0;
  const validCount = typeof pageCount === 'number' && Number.isInteger(pageCount) && pageCount >= 0;
  if (!validIndex || !validCount) {
    throw new DkCloudIncompleteReadError(
      `Grid "${gridId}" reported invalid paging state (page ${String(pageIndex)} of ${String(pageCount)}).`,
      {
        gridId,
        reason: 'invalid_paging_state',
        pageIndex,
        pageCount,
        url: safeUrlPath(page.url()),
      },
    );
  }
  if (pageCount === 0) {
    if (rowCount === 0 && pageIndex === 0) {
      return { pageIndex: 0, pageCount: 1 };
    }
    throw new DkCloudIncompleteReadError(
      `Grid "${gridId}" reported invalid paging state (page ${pageIndex} of 0 with ${rowCount} row(s)).`,
      {
        gridId,
        reason: 'invalid_paging_state',
        pageIndex,
        pageCount,
        rowCount,
        url: safeUrlPath(page.url()),
      },
    );
  }
  if (pageIndex >= pageCount) {
    throw new DkCloudIncompleteReadError(
      `Grid "${gridId}" reported invalid paging state (page ${pageIndex} of ${pageCount}).`,
      {
        gridId,
        reason: 'invalid_paging_state',
        pageIndex,
        pageCount,
        url: safeUrlPath(page.url()),
      },
    );
  }
  return { pageIndex, pageCount };
}

async function moveToVerifiedGridPage<T>(
  page: Page,
  gridId: string,
  targetPageIndex: number,
  expectedPageCount: number,
  timeoutMs: number,
  deadlineAt: number | undefined,
  readPage: () => Promise<GridPageSnapshot<T>>,
): Promise<GridPageSnapshot<T>> {
  await navigateGridPage(page, gridId, targetPageIndex, timeoutMs, deadlineAt);
  const snapshot = await readPage();
  const paging = validatePagingState(
    gridId,
    page,
    snapshot.pageIndex,
    snapshot.pageCount,
    snapshot.rowCount,
  );
  if (paging.pageCount !== expectedPageCount) {
    throw new DkCloudIncompleteReadError(
      `Grid "${gridId}" page count changed during traversal (expected ${expectedPageCount}, got ${snapshot.pageCount}).`,
      {
        gridId,
        reason: 'page_count_changed',
        expectedPageCount,
        actualPageCount: snapshot.pageCount,
        requestedPageIndex: targetPageIndex,
        actualPageIndex: snapshot.pageIndex,
        url: safeUrlPath(page.url()),
      },
    );
  }
  if (paging.pageIndex !== targetPageIndex) {
    throw new DkCloudIncompleteReadError(
      `Grid "${gridId}" did not move to requested page ${targetPageIndex} (got page ${snapshot.pageIndex}).`,
      {
        gridId,
        reason: 'page_index_mismatch',
        requestedPageIndex: targetPageIndex,
        actualPageIndex: snapshot.pageIndex,
        pageCount: snapshot.pageCount,
        url: safeUrlPath(page.url()),
      },
    );
  }
  return { ...snapshot, pageIndex: paging.pageIndex, pageCount: paging.pageCount };
}

async function traverseGridPages<T>(
  page: Page,
  gridId: string,
  options: {
    allPages: boolean;
    targetPageIndex?: number;
    timeoutMs: number;
    deadlineAt?: number;
    startAtPageZero?: boolean;
  },
  readPage: () => Promise<GridPageSnapshot<T>>,
  returnToPage?: (visited: GridPageSnapshot<T>[]) => number | undefined,
): Promise<{ visited: GridPageSnapshot<T>[]; finalPage: GridPageSnapshot<T> }> {
  let first = await readPage();
  const firstPaging = validatePagingState(
    gridId,
    page,
    first.pageIndex,
    first.pageCount,
    first.rowCount,
  );
  first = { ...first, pageIndex: firstPaging.pageIndex, pageCount: firstPaging.pageCount };
  if (!options.allPages) {
    if (
      options.targetPageIndex !== undefined &&
      options.targetPageIndex >= 0 &&
      options.targetPageIndex < first.pageCount &&
      options.targetPageIndex !== first.pageIndex
    ) {
      const target = await moveToVerifiedGridPage(
        page,
        gridId,
        options.targetPageIndex,
        first.pageCount,
        options.timeoutMs,
        options.deadlineAt,
        readPage,
      );
      return { visited: [target], finalPage: target };
    }
    return { visited: [first], finalPage: first };
  }

  const expectedPageCount = first.pageCount;
  if (options.startAtPageZero && expectedPageCount > 1 && first.pageIndex !== 0) {
    first = await moveToVerifiedGridPage(
      page,
      gridId,
      0,
      expectedPageCount,
      options.timeoutMs,
      options.deadlineAt,
      readPage,
    );
  }

  const visited: GridPageSnapshot<T>[] = [first];
  let finalPage = first;
  for (let p = 0; p < expectedPageCount; p++) {
    if (p === first.pageIndex) {
      continue;
    }
    const next = await moveToVerifiedGridPage(
      page,
      gridId,
      p,
      expectedPageCount,
      options.timeoutMs,
      options.deadlineAt,
      readPage,
    );
    finalPage = next;
    visited.push(next);
  }

  const targetPage = returnToPage?.(visited);
  if (targetPage !== undefined && targetPage !== finalPage.pageIndex) {
    finalPage = await moveToVerifiedGridPage(
      page,
      gridId,
      targetPage,
      expectedPageCount,
      options.timeoutMs,
      options.deadlineAt,
      readPage,
    );
  }

  return { visited, finalPage };
}

/** Result of {@link readWebDataGridWithPages} including each row's observed page and slot index. */
export interface GridRowsWithPages<T> {
  rows: Array<{ row: T; pageIndex: number; rowIndex: number }>;
  pageCount: number;
  pageSize: number;
}

/**
 * Reads all rows from an Infragistics WebDataGrid along with each row's 0-based `pageIndex`
 * and `rowIndex`, plus the grid's `pageCount` and observed `pageSize` (page 0 row count
 * for multi-page grids).
 */
export async function readWebDataGridWithPages<
  T extends Record<string, unknown> = Record<string, unknown>,
>(page: Page, gridId: string, options: ReadWebDataGridOptions): Promise<GridRowsWithPages<T>> {
  const visited = await readWebDataGridVisitedPages<T>(page, gridId, options);
  const pageCount = visited[0]?.pageCount ?? 1;
  const page0 = visited.find((entry) => entry.pageIndex === 0) ?? visited[0];
  const pageSize = Math.max(1, page0?.rowCount ?? 1);
  const rows: Array<{ row: T; pageIndex: number; rowIndex: number }> = [];
  for (const pageSnapshot of visited) {
    for (let r = 0; r < pageSnapshot.value.length; r++) {
      const item = pageSnapshot.value[r];
      if (item !== undefined) {
        rows.push({
          row: item.cells,
          pageIndex: pageSnapshot.pageIndex,
          rowIndex: r,
        });
      }
    }
  }
  return { rows, pageCount, pageSize };
}

/**
 * Reads all rows from an Infragistics WebDataGrid via `$find(gridId)`.
 * Fails closed with {@link DkCloudIncompleteReadError} when the grid is missing,
 * when any column in `options.columns` (or `options.nonNullColumns`) is absent,
 * when a cell in `options.nonNullColumns` (default: `options.columns`) is missing/`null`/`undefined`,
 * when `includeDataKey` is `true` and a row's `get_dataKey()` is not an array,
 * or when paging fails to land on the requested page index with a consistent page count.
 */
export async function readWebDataGrid<T extends Record<string, unknown> = Record<string, unknown>>(
  page: Page,
  gridId: string,
  options: ReadWebDataGridOptions & { includeDataKey: true },
): Promise<GridDataRow<T>[]>;
export async function readWebDataGrid<T extends Record<string, unknown> = Record<string, unknown>>(
  page: Page,
  gridId: string,
  options: ReadWebDataGridOptions & { includeDataKey?: false },
): Promise<T[]>;
export async function readWebDataGrid<T extends Record<string, unknown> = Record<string, unknown>>(
  page: Page,
  gridId: string,
  options: ReadWebDataGridOptions,
): Promise<T[] | GridDataRow<T>[]> {
  const visited = await readWebDataGridVisitedPages<T>(page, gridId, options);
  const allRows = visited.flatMap((entry) => entry.value);
  return options.includeDataKey ? allRows : allRows.map((entry) => entry.cells);
}

async function readWebDataGridVisitedPages<
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  page: Page,
  gridId: string,
  options: ReadWebDataGridOptions,
): Promise<GridPageSnapshot<GridDataRow<T>[]>[]> {
  const {
    columns,
    nonNullColumns = columns,
    includeDataKey = false,
    allPages = true,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    deadlineAt,
    allowUnboundEmpty = false,
  } = options;
  const requiredCols = Array.from(new Set([...columns, ...nonNullColumns]));
  const nonNullCols = [...nonNullColumns];

  const readCurrentPage = async (): Promise<GridPageSnapshot<GridDataRow<T>[]>> => {
    const snapshot = await pageEvaluate(
      page,
      ({
        id,
        reqCols,
        strictCols,
        withDataKey,
        canBeUnboundEmpty,
      }: {
        id: string;
        reqCols: string[];
        strictCols: string[];
        withDataKey: boolean;
        canBeUnboundEmpty: boolean;
      }) => {
        const grid = window.$find?.(id);
        if (!grid) {
          return { status: 'missing_grid' as const };
        }

        const colCollection = grid.get_columns();
        const rowCollection = grid.get_rows();
        const colLen = colCollection.get_length();
        const rowLen = rowCollection.get_length();
        if (canBeUnboundEmpty && colLen === 0 && rowLen === -1) {
          const gridEl = document.getElementById(id);
          const hasHeaders = (gridEl?.querySelectorAll('th').length ?? 0) > 0;
          const hasBodyRows =
            (gridEl?.querySelectorAll('tbody[data-ig*="mkr:rows"] > tr').length ?? 0) > 0;
          const hasText = (gridEl?.textContent ?? '').trim() !== '';
          if (gridEl !== null && !hasHeaders && !hasBodyRows && !hasText) {
            return {
              status: 'ok' as const,
              rows: [],
              pageIndex: 0,
              pageCount: 0,
            };
          }
        }

        const cols: string[] = [];
        for (let i = 0; i < colLen; i++) {
          cols.push(colCollection.get_column(i).get_key());
        }

        const colSet = new Set(cols);
        const missingColumns = reqCols.filter((col) => !colSet.has(col));
        if (missingColumns.length > 0) {
          return { status: 'missing_columns' as const, missingColumns };
        }

        const nonNullSet = new Set(strictCols);
        const rows: Array<{ cells: Record<string, unknown>; dataKey: unknown[] }> = [];
        for (let r = 0; r < rowLen; r++) {
          const row = rowCollection.get_row(r);
          let dataKey: unknown[] = [];
          if (withDataKey) {
            const rawKey: unknown = row.get_dataKey();
            if (!Array.isArray(rawKey)) {
              return { status: 'invalid_data_key' as const, rowIndex: r };
            }
            dataKey = Array.from(rawKey);
          }
          const cells: Record<string, unknown> = {};
          for (const key of cols) {
            const cell = row.get_cellByColumnKey(key);
            const value = cell ? cell.get_value() : null;
            if (
              nonNullSet.has(key) &&
              (cell === null || cell === undefined || value === null || value === undefined)
            ) {
              return { status: 'null_cell' as const, column: key, rowIndex: r };
            }
            cells[key] = value === undefined ? null : value;
          }
          rows.push({ cells, dataKey });
        }

        const paging = grid.get_behaviors().get_paging?.();
        const pageIndex = paging ? paging.get_pageIndex() : 0;
        const pageCount = paging ? paging.get_pageCount() : 1;

        return { status: 'ok' as const, rows, pageIndex, pageCount };
      },
      {
        id: gridId,
        reqCols: requiredCols,
        strictCols: nonNullCols,
        withDataKey: includeDataKey,
        canBeUnboundEmpty: allowUnboundEmpty,
      },
      { deadlineAt, timeoutMs, action: `reading grid "${gridId}"` },
    );

    if (snapshot.status === 'missing_grid') {
      throw new DkCloudIncompleteReadError(`Infragistics grid "${gridId}" was not found.`, {
        gridId,
        url: safeUrlPath(page.url()),
      });
    }
    if (snapshot.status === 'missing_columns') {
      throw new DkCloudIncompleteReadError(
        `Grid "${gridId}" is missing required column(s): ${snapshot.missingColumns.join(', ')}.`,
        { gridId, missingColumns: snapshot.missingColumns, url: safeUrlPath(page.url()) },
      );
    }
    if (snapshot.status === 'invalid_data_key') {
      throw new DkCloudIncompleteReadError(
        `Grid "${gridId}" row ${snapshot.rowIndex} returned a non-array dataKey.`,
        {
          gridId,
          reason: 'invalid_data_key',
          rowIndex: snapshot.rowIndex,
          url: safeUrlPath(page.url()),
        },
      );
    }
    if (snapshot.status === 'null_cell') {
      throw new DkCloudIncompleteReadError(
        `Grid "${gridId}" column "${snapshot.column}" returned a null or missing cell at row ${snapshot.rowIndex}.`,
        {
          gridId,
          column: snapshot.column,
          rowIndex: snapshot.rowIndex,
          url: safeUrlPath(page.url()),
        },
      );
    }
    return {
      pageIndex: snapshot.pageIndex,
      pageCount: snapshot.pageCount,
      rowCount: snapshot.rows.length,
      value: snapshot.rows as GridDataRow<T>[],
    };
  };

  const { visited } = await traverseGridPages(
    page,
    gridId,
    {
      allPages,
      targetPageIndex: options.targetPageIndex,
      timeoutMs,
      deadlineAt,
      startAtPageZero: true,
    },
    readCurrentPage,
  );
  return visited;
}

async function navigateGridPage(
  page: Page,
  gridId: string,
  pageIndex: number,
  timeoutMs: number,
  deadlineAt?: number,
): Promise<void> {
  assertWithinDeadline(deadlineAt, `paging grid "${gridId}" to page ${pageIndex}`);
  await waitForAsyncPostBack(
    page,
    async () => {
      await pageEvaluate(
        page,
        ({ id, pageIdx }: { id: string; pageIdx: number }) => {
          const paging = window.$find?.(id)?.get_behaviors().get_paging?.();
          if (!paging) {
            throw new Error(`Paging behavior not found on ${id}`);
          }
          paging.set_pageIndex(pageIdx);
        },
        { id: gridId, pageIdx: pageIndex },
        { deadlineAt, timeoutMs, action: `paging grid "${gridId}" to page ${pageIndex}` },
      );
    },
    { timeoutMs: remainingTimeoutMs(deadlineAt, timeoutMs), deadlineAt },
  );
}

async function findUniqueGridRow(
  page: Page,
  gridId: string,
  rowKeyDesc: GridRowKey,
  rowKey: string,
  timeoutMs: number,
  requirements?: {
    targetColumn?: string;
    requireEditingCore?: boolean;
    deadlineAt?: number;
    hintPageIndex?: number;
    hintOnly?: boolean;
  },
): Promise<GridRowMatch> {
  const keyLabel =
    rowKeyDesc.kind === 'column' ? `column "${rowKeyDesc.name}"` : `dataKey "${rowKeyDesc.name}"`;
  const inspectCurrentPage = async (): Promise<GridPageSnapshot<GridRowMatch[]>> => {
    const result = await pageEvaluate(
      page,
      ({
        id,
        keyDesc,
        targetVal,
        targetCol,
        needEditingCore,
      }: {
        id: string;
        keyDesc: GridRowKey;
        targetVal: string;
        targetCol?: string;
        needEditingCore: boolean;
      }) => {
        const grid = window.$find?.(id);
        if (!grid) {
          return { status: 'missing_grid' as const, matches: [], pageIndex: 0, pageCount: 1 };
        }
        const cols = grid.get_columns();
        let hasKeyCol = keyDesc.kind !== 'column';
        let hasTargetCol = targetCol === undefined;
        for (let c = 0; c < cols.get_length(); c++) {
          const colName = cols.get_column(c).get_key();
          if (keyDesc.kind === 'column' && colName === keyDesc.name) {
            hasKeyCol = true;
          }
          if (targetCol !== undefined && colName === targetCol) {
            hasTargetCol = true;
          }
        }
        if (!hasKeyCol) {
          return { status: 'missing_key_column' as const, matches: [], pageIndex: 0, pageCount: 1 };
        }
        if (!hasTargetCol) {
          return { status: 'missing_column' as const, matches: [], pageIndex: 0, pageCount: 1 };
        }
        if (needEditingCore && !grid.get_behaviors().get_editingCore?.()) {
          return {
            status: 'missing_editing_core' as const,
            matches: [],
            pageIndex: 0,
            pageCount: 1,
          };
        }

        const paging = grid.get_behaviors().get_paging?.();
        const pageIndex = paging ? paging.get_pageIndex() : 0;
        const pageCount = paging ? paging.get_pageCount() : 1;
        const rows = grid.get_rows();
        const matches: GridRowMatch[] = [];

        for (let i = 0; i < rows.get_length(); i++) {
          const row = rows.get_row(i);
          let rawVal: unknown;
          if (keyDesc.kind === 'dataKey') {
            const dk: unknown = row.get_dataKey();
            if (!Array.isArray(dk) || dk.length !== 1) {
              return {
                status: 'invalid_data_key' as const,
                matches: [],
                pageIndex,
                pageCount,
              };
            }
            rawVal = dk[0];
            if (
              typeof rawVal !== 'string' &&
              typeof rawVal !== 'number' &&
              typeof rawVal !== 'boolean' &&
              typeof rawVal !== 'bigint'
            ) {
              return {
                status: 'invalid_data_key' as const,
                matches: [],
                pageIndex,
                pageCount,
              };
            }
          } else {
            rawVal = row.get_cellByColumnKey(keyDesc.name)?.get_value();
            if (
              typeof rawVal !== 'string' &&
              typeof rawVal !== 'number' &&
              typeof rawVal !== 'boolean' &&
              typeof rawVal !== 'bigint'
            ) {
              continue;
            }
          }
          if (String(rawVal) !== targetVal) {
            continue;
          }
          const el = row.get_element();
          const tds = Array.from(el.querySelectorAll<HTMLElement>('td'));
          const visibleIdx = tds.findIndex(
            (td) => window.getComputedStyle(td).display !== 'none' && td.offsetWidth > 0,
          );
          matches.push({
            pageIndex,
            rowIndex: i,
            rowkeyAttr: el.getAttribute('data-rowkey'),
            tdIndex: visibleIdx >= 0 ? visibleIdx : 0,
          });
        }
        return {
          status: 'ok' as const,
          matches,
          pageIndex,
          pageCount,
          rowCount: rows.get_length(),
        };
      },
      {
        id: gridId,
        keyDesc: { kind: rowKeyDesc.kind, name: rowKeyDesc.name },
        targetVal: rowKey,
        targetCol: requirements?.targetColumn,
        needEditingCore: Boolean(requirements?.requireEditingCore),
      },
      {
        deadlineAt: requirements?.deadlineAt,
        timeoutMs,
        action: `locating row in grid "${gridId}"`,
      },
    );

    if (result.status !== 'ok') {
      throw new DkCloudIncompleteReadError(
        `Grid "${gridId}" failed key lookup on ${keyLabel} (${result.status}).`,
        {
          gridId,
          keyKind: rowKeyDesc.kind,
          keyName: rowKeyDesc.name,
          ...(requirements?.targetColumn !== undefined
            ? { columnKey: requirements.targetColumn }
            : {}),
          reason: result.status,
        },
      );
    }
    return {
      pageIndex: result.pageIndex,
      pageCount: result.pageCount,
      rowCount: result.rowCount,
      value: result.matches,
    };
  };

  if (requirements?.hintPageIndex !== undefined && requirements.hintPageIndex >= 0) {
    let current = await inspectCurrentPage();
    const paging = validatePagingState(
      gridId,
      page,
      current.pageIndex,
      current.pageCount,
      current.rowCount,
    );
    current = { ...current, pageIndex: paging.pageIndex, pageCount: paging.pageCount };
    const maxPage = Math.max(0, current.pageCount - 1);
    const center = Math.min(requirements.hintPageIndex, maxPage);
    const candidates = requirements.hintOnly
      ? [...new Set([center, center - 1, center + 1].filter((p) => p >= 0 && p <= maxPage))]
      : [center];
    // Visit current page first when it is already inside the candidate window to save a postback.
    if (candidates.includes(current.pageIndex)) {
      candidates.splice(candidates.indexOf(current.pageIndex), 1);
      candidates.unshift(current.pageIndex);
    }
    for (const targetPage of candidates) {
      const snap =
        current.pageIndex === targetPage
          ? current
          : await moveToVerifiedGridPage(
              page,
              gridId,
              targetPage,
              current.pageCount,
              timeoutMs,
              requirements.deadlineAt,
              inspectCurrentPage,
            );
      current = snap;
      if (snap.value.length === 1 && snap.value[0] !== undefined) {
        return snap.value[0];
      }
      if (snap.value.length > 1) {
        throw new DkCloudIncompleteReadError(
          `Row key "${rowKey}" matched ${snap.value.length} rows in grid "${gridId}" ${keyLabel}.`,
          {
            gridId,
            keyKind: rowKeyDesc.kind,
            keyName: rowKeyDesc.name,
            rowKey,
            reason: 'duplicate_row',
            matchCount: snap.value.length,
          },
        );
      }
    }
    if (requirements.hintOnly) {
      throw new DkCloudIncompleteReadError(
        `Row key "${rowKey}" not found near hinted page ${center} in grid "${gridId}" ${keyLabel}.`,
        {
          gridId,
          keyKind: rowKeyDesc.kind,
          keyName: rowKeyDesc.name,
          rowKey,
          reason: 'missing_row_in_hint_window',
        },
      );
    }
  }

  const { finalPage } = await traverseGridPages(
    page,
    gridId,
    { allPages: true, timeoutMs, deadlineAt: requirements?.deadlineAt },
    inspectCurrentPage,
    (pages) => {
      const allMatches = pages.flatMap((entry) => entry.value);
      if (allMatches.length === 0) {
        throw new DkCloudIncompleteReadError(
          `Row key "${rowKey}" not found in grid "${gridId}" ${keyLabel}.`,
          {
            gridId,
            keyKind: rowKeyDesc.kind,
            keyName: rowKeyDesc.name,
            rowKey,
            reason: 'missing_row',
          },
        );
      }
      const uniqueMatch = allMatches[0];
      if (allMatches.length > 1 || uniqueMatch === undefined) {
        throw new DkCloudIncompleteReadError(
          `Row key "${rowKey}" matched ${allMatches.length} rows in grid "${gridId}" ${keyLabel}.`,
          {
            gridId,
            keyKind: rowKeyDesc.kind,
            keyName: rowKeyDesc.name,
            rowKey,
            reason: 'duplicate_row',
            matchCount: allMatches.length,
          },
        );
      }
      return uniqueMatch.pageIndex;
    },
  );

  const finalMatch = finalPage.value[0];
  if (finalPage.value.length !== 1 || finalMatch === undefined) {
    throw new DkCloudIncompleteReadError(
      `Row key "${rowKey}" could not be re-located uniquely on page ${finalPage.pageIndex} of grid "${gridId}".`,
      {
        gridId,
        keyKind: rowKeyDesc.kind,
        keyName: rowKeyDesc.name,
        rowKey,
        reason: finalPage.value.length === 0 ? 'missing_row' : 'duplicate_row',
        matchCount: finalPage.value.length,
      },
    );
  }
  return finalMatch;
}

/**
 * Sets a boolean checkbox cell inside an Infragistics WebDataGrid matched by an explicit
 * {@link GridRowKey} (`column` or single-component `dataKey`), throwing on zero, multiple,
 * or invalid matches across all pages. When `commit` is `true` (default), commits via
 * {@link dispatchWrite}.
 */
export async function setGridCheckboxCell(
  page: Page,
  gridId: string,
  key: GridRowKey,
  rowKey: string,
  columnKey: string,
  value: boolean,
  options: SetGridCheckboxCellOptions = {},
): Promise<void> {
  const { commit = true, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  await findUniqueGridRow(page, gridId, key, rowKey, timeoutMs, {
    targetColumn: columnKey,
    requireEditingCore: commit,
    deadlineAt: options.deadlineAt,
  });

  if (commit) {
    await dispatchWrite(
      page,
      { kind: 'gridCellCommit', gridId, key, rowKey, columnKey, value },
      {
        action: options.action ?? `committing grid "${gridId}" column "${columnKey}"`,
        startTimeoutMs: timeoutMs,
        answerTimeoutMs: options.answerTimeoutMs ?? timeoutMs,
        answerDeadlineAt: options.answerDeadlineAt,
        answerReserveMs: options.answerReserveMs,
        signal: options.signal,
        deadlineAt: options.deadlineAt,
        onDispatch: options.onDispatch,
        deferMessageCheck: true,
        finalCheck: { kind: 'gridCell', gridId, key, rowKey, columnKey, doCommit: true },
      },
    );
    return;
  }
  await runPreDispatchAndTrigger(
    page,
    { kind: 'gridCell', gridId, key, rowKey, columnKey, doCommit: false },
    { kind: 'gridCellSet', gridId, key, rowKey, columnKey, value },
    {
      deadlineAt: options.deadlineAt,
      timeoutMs,
      action: options.action ?? `setting grid "${gridId}" column "${columnKey}"`,
    },
    undefined,
    options.deadlineAt,
  );
}

/** Hidden-input guard indicating a grid row is already selected on the page (no postback on re-click). */
export interface AlreadySelectedCheck {
  hiddenId: string;
  expectedValue: string;
  nonZeroHiddenId?: string;
  ownerHiddenId?: string;
  expectedOwnerValue?: string;
  allowedSecondaryValues?: readonly string[];
}

/**
 * Clicks the unique row in an Infragistics WebDataGrid matching {@link GridRowKey} (`column`
 * or single-component `dataKey`), checking all pages (throwing on zero, multiple, or invalid
 * matches) and safely escaping the selector. When `alreadySelected` matches the current hidden
 * selection input(s), returns without clicking so no hanging re-select postback is awaited.
 */
export async function selectGridRowByKey(
  page: Page,
  gridId: string,
  key: GridRowKey,
  rowKey: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  deadlineAt?: number,
  hintPageIndex?: number,
  hintOnly?: boolean,
  alreadySelected?: AlreadySelectedCheck,
): Promise<number> {
  const match = await findUniqueGridRow(page, gridId, key, rowKey, timeoutMs, {
    deadlineAt,
    hintPageIndex,
    hintOnly,
  });
  if (alreadySelected !== undefined) {
    const budget: PageBudget = {
      deadlineAt,
      timeoutMs,
      action: `checking selected state for grid "${gridId}" row "${rowKey}"`,
    };
    const isAlreadySelected = await pageEvaluate(
      page,
      (check: {
        hiddenId: string;
        expectedValue: string;
        nonZeroHiddenId: string | null;
        ownerHiddenId: string | null;
        expectedOwnerValue: string | null;
        allowedSecondaryValues: string[] | null;
      }) => {
        const primaryEl = document.getElementById(check.hiddenId) as HTMLInputElement | null;
        if (primaryEl === null || primaryEl.value.trim() !== check.expectedValue.trim()) {
          return false;
        }
        if (check.ownerHiddenId !== null && check.expectedOwnerValue !== null) {
          const ownerEl = document.getElementById(check.ownerHiddenId) as HTMLInputElement | null;
          if (ownerEl === null || ownerEl.value.trim() !== check.expectedOwnerValue.trim()) {
            return false;
          }
        }
        if (check.nonZeroHiddenId !== null) {
          const idEl = document.getElementById(check.nonZeroHiddenId) as HTMLInputElement | null;
          const idVal = idEl?.value.trim() ?? '';
          if (idVal === '' || idVal === '0') {
            return false;
          }
          if (
            check.allowedSecondaryValues !== null &&
            !check.allowedSecondaryValues.includes(idVal)
          ) {
            return false;
          }
        }
        return true;
      },
      {
        hiddenId: alreadySelected.hiddenId,
        expectedValue: alreadySelected.expectedValue,
        nonZeroHiddenId: alreadySelected.nonZeroHiddenId ?? null,
        ownerHiddenId: alreadySelected.ownerHiddenId ?? null,
        expectedOwnerValue: alreadySelected.expectedOwnerValue ?? null,
        allowedSecondaryValues:
          alreadySelected.allowedSecondaryValues !== undefined
            ? [...alreadySelected.allowedSecondaryValues]
            : null,
      },
      budget,
    );
    if (isAlreadySelected) {
      return match.pageIndex;
    }
  }
  const escapedGridSelector = `[id="${escapeCssAttrValue(gridId)}"]`;
  const rowLocator =
    match.rowkeyAttr !== null
      ? page.locator(
          `${escapedGridSelector} tr[data-rowkey="${escapeCssAttrValue(match.rowkeyAttr)}"]`,
        )
      : page.locator(`${escapedGridSelector} tbody[data-ig*="mkr:rows"] > tr`).nth(match.rowIndex);
  const cellLocator = rowLocator.locator('td').nth(match.tdIndex);

  const remainingMs = remainingTimeoutMs(deadlineAt, timeoutMs);
  await waitForAsyncPostBack(
    page,
    async () => {
      const budget: PageBudget = {
        deadlineAt,
        timeoutMs,
        action: `selecting grid "${gridId}" row "${rowKey}"`,
      };
      await locatorScrollIntoViewIfNeeded(cellLocator, budget);
      await locatorClick(cellLocator, budget);
    },
    {
      timeoutMs: remainingMs,
      noBeginTimeoutMs: Math.min(2_500, remainingMs),
      deadlineAt,
    },
  );
  return match.pageIndex;
}

/**
 * Reloads `/EntrySystemManager.aspx` via a fresh GET to fetch the entry system list and verify
 * the session server-side without clicking the top-level `sEntrySys` tree node (which returns
 * HTTP 500 when `hdnEntrySystemID` is empty). Accepts `beforeunload` prompts during the reload
 * so an unsaved-changes warning cannot block navigation.
 */
export async function reloadEntrySystemsPage(
  page: Page,
  baseUrl: string,
  options: { timeoutMs?: number; deadlineAt?: number } = {},
): Promise<void> {
  assertPageUsable(page);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadlineAt = resolvePageDeadline({
    timeoutMs,
    ...(options.deadlineAt !== undefined ? { deadlineAt: options.deadlineAt } : {}),
  });
  const budget: PageBudget = { deadlineAt, action: 'reloading EntrySystemManager.aspx' };
  const onBeforeUnload = (dialog: Dialog): void => {
    if (dialog.type() === 'beforeunload') {
      void dialogAccept(page, dialog, {
        deadlineAt,
        action: 'accepting beforeunload dialog',
      }).catch(() => undefined);
      return;
    }
    void dialogDismiss(page, dialog, { deadlineAt, action: 'dismissing unexpected dialog' }).catch(
      () => undefined,
    );
  };
  page.on('dialog', onBeforeUnload);
  try {
    const managerUrl = `${baseUrl.replace(/\/+$/, '')}/EntrySystemManager.aspx`;
    await pageGoto(page, managerUrl, { waitUntil: 'domcontentloaded' }, budget);
    if (await detectLoginRedirect(page, { deadlineAt, action: 'checking login redirect' })) {
      throw new DkCloudSessionExpiredError(
        'DK Cloud session expired when reloading entry systems.',
      );
    }
    await pageWaitForSelector(
      page,
      '#grdEntrySystemList',
      { state: 'attached' },
      { deadlineAt, action: 'waiting for #grdEntrySystemList' },
    );
    await pageWaitForFunction(
      page,
      () =>
        Boolean(window.Sys?.WebForms?.PageRequestManager && window.$find?.('grdEntrySystemList')),
      undefined,
      { deadlineAt, action: 'waiting for EntrySystemManager initialization' },
    );
    const hasSession = await pageEvaluate(
      page,
      () => {
        const userId =
          (document.getElementById('hdnUser_UserID') as HTMLInputElement | null)?.value ?? '';
        const guid =
          (document.getElementById('hdnUser_GUID') as HTMLInputElement | null)?.value ?? '';
        return userId !== '' && guid !== '';
      },
      { deadlineAt, action: 'checking session metadata after reload' },
    );
    if (!hasSession) {
      throw new DkCloudSessionExpiredError(
        'DK Cloud session metadata is missing after reloading EntrySystemManager.aspx.',
      );
    }
  } finally {
    page.off('dialog', onBeforeUnload);
  }
}

/**
 * Navigates to `ScheduledTransfers` for `entrySystemId`.
 * Ensures a system is selected (`hdnEntrySystemID === entrySystemId`) via `SysInfo` before
 * clicking the top-level `sSchedTrans` tree node, which returns HTTP 500 when no system is selected.
 */
export async function navigateScheduledTransfers(
  page: Page,
  entrySystemId: string,
  options: NavigateTreeOptions = {},
): Promise<void> {
  const targetSysId = entrySystemId.trim();
  if (targetSysId === '') {
    throw new DkCloudIncompleteReadError(
      'Cannot navigate to "ScheduledTransfers" without an entrySystemId.',
      { section: 'ScheduledTransfers' },
    );
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const refresh = options.refresh ?? false;
  const navBudget: PageBudget = {
    deadlineAt: options.deadlineAt,
    timeoutMs,
    action: 'navigating tree to "ScheduledTransfers"',
  };
  await clearUpdateWarning(page, navBudget);

  const currentSysId = await pageEvaluate(
    page,
    () => (document.getElementById('hdnEntrySystemID') as HTMLInputElement | null)?.value ?? '',
    navBudget,
  );
  if (currentSysId !== targetSysId) {
    await navigateTree(page, 'SysInfo', targetSysId, {
      timeoutMs,
      deadlineAt: options.deadlineAt,
    });
  }

  const check = await pageEvaluate(
    page,
    () => {
      const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('#tvw a[href]'));
      const target = links.find((a) => (a.getAttribute('href') ?? '').includes("'sSchedTrans'"));
      if (!target) {
        return { found: false, alreadyLoaded: false, targetId: '' };
      }
      const selectedNode =
        (document.getElementById('tvw_SelectedNode') as HTMLInputElement | null)?.value ?? '';
      const normalizedTargetId = target.id.replace(/i$/, '');
      const normalizedSelected = selectedNode.replace(/i$/, '');
      return {
        found: true,
        alreadyLoaded: Boolean(
          document.querySelector('#grdDataTransferSched') &&
          normalizedSelected !== '' &&
          normalizedSelected === normalizedTargetId,
        ),
        targetId: target.id,
      };
    },
    navBudget,
  );
  if (!check.found) {
    throw new DkCloudIncompleteReadError('Tree node "ScheduledTransfers" not found.', {
      section: 'ScheduledTransfers',
      entrySystemId,
    });
  }
  if (!refresh && check.alreadyLoaded) {
    return;
  }

  await waitForAsyncPostBack(
    page,
    async () => {
      await pageEvaluate(
        page,
        (arg: { id: string; expectedSysId: string }) => {
          const activeSysId =
            (document.getElementById('hdnEntrySystemID') as HTMLInputElement | null)?.value ?? '';
          if (activeSysId !== arg.expectedSysId) {
            throw new Error(
              `hdnEntrySystemID changed before clicking sSchedTrans (expected "${arg.expectedSysId}", got "${activeSysId}")`,
            );
          }
          const el = document.getElementById(arg.id);
          if (!el) {
            throw new Error(`Tree link "#${arg.id}" disappeared`);
          }
          el.click();
        },
        { id: check.targetId, expectedSysId: targetSysId },
        navBudget,
      );
    },
    {
      timeoutMs: remainingTimeoutMs(options.deadlineAt, timeoutMs),
      deadlineAt: options.deadlineAt,
    },
  );

  const verified = await pageEvaluate(
    page,
    (targetId: string) => {
      const selectedNode =
        (document.getElementById('tvw_SelectedNode') as HTMLInputElement | null)?.value ?? '';
      const normalizedTargetId = targetId.replace(/i$/, '');
      const normalizedSelected = selectedNode.replace(/i$/, '');
      return {
        hasMarker: Boolean(document.querySelector('#grdDataTransferSched')),
        selectedMatches: normalizedSelected !== '' && normalizedSelected === normalizedTargetId,
      };
    },
    check.targetId,
    navBudget,
  );
  if (!verified.hasMarker || !verified.selectedMatches) {
    const reason = !verified.hasMarker ? 'missing_section_marker' : 'selected_node_mismatch';
    throw new DkCloudIncompleteReadError(
      `Tree navigation to "ScheduledTransfers" did not land on the expected view (${reason}).`,
      { section: 'ScheduledTransfers', entrySystemId, reason },
    );
  }
}

/**
 * Navigates the left `#tvw` TreeView to a system-scoped section for `entrySystemId`.
 * Pass `{ refresh: true }` to force a server postback even when the section marker is loaded.
 * Asserts the section marker, `hdnEntrySystemID`, and selected node after navigating.
 */
export async function navigateTree(
  page: Page,
  section: TreeSection,
  entrySystemId: string,
  options: NavigateTreeOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const refresh = options.refresh ?? false;
  const markerSelector = TREE_SECTION_MARKERS[section];

  const navBudget: PageBudget = {
    deadlineAt: options.deadlineAt,
    timeoutMs,
    action: `navigating tree to "${section}"`,
  };
  await clearUpdateWarning(page, navBudget);

  const check = await pageEvaluate(
    page,
    ({ sec, sysId, marker }: { sec: TreeSection; sysId: string; marker: string }) => {
      const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('#tvw a[href]'));
      const prefixMap: Record<TreeSection, string> = {
        Resident: 'Resident_',
        SysInfo: 'SysInfo_',
        HoldOpen: 'HoldOpen_',
        Security: 'Security_',
        AntiPass: 'AntiPass_',
        Transactions: 'Transactions_',
      };
      const prefix = prefixMap[sec];
      const target = links.find((a) => {
        const h = a.getAttribute('href') ?? '';
        if (!h.includes(prefix) || !h.includes(`${prefix}${sysId}_`)) {
          return false;
        }
        if (sec === 'SysInfo') {
          return !h.includes('HoldOpen_') && !h.includes('Security_') && !h.includes('AntiPass_');
        }
        return true;
      });

      if (!target) {
        return { found: false, alreadyLoaded: false, targetId: '' };
      }
      const selectedNode =
        (document.getElementById('tvw_SelectedNode') as HTMLInputElement | null)?.value ?? '';
      const currentSysId =
        (document.getElementById('hdnEntrySystemID') as HTMLInputElement | null)?.value ?? '';
      const normalizedTargetId = target.id.replace(/i$/, '');
      const normalizedSelected = selectedNode.replace(/i$/, '');
      const hasMarker = Boolean(document.querySelector(marker));
      const systemMatches = currentSysId === String(sysId);
      return {
        found: true,
        alreadyLoaded: Boolean(
          hasMarker &&
          systemMatches &&
          normalizedSelected !== '' &&
          normalizedSelected === normalizedTargetId,
        ),
        targetId: target.id,
      };
    },
    { sec: section, sysId: entrySystemId, marker: markerSelector },
    navBudget,
  );

  if (!check.found) {
    throw new DkCloudIncompleteReadError(
      `Tree node "${section}" for entry system ${entrySystemId} not found.`,
      { section, entrySystemId },
    );
  }
  if (!refresh && check.alreadyLoaded) {
    return;
  }

  await waitForAsyncPostBack(
    page,
    async () => {
      await pageEvaluate(
        page,
        (id: string) => {
          const el = document.getElementById(id);
          if (!el) {
            throw new Error(`Tree link "#${id}" disappeared`);
          }
          el.click();
        },
        check.targetId,
        navBudget,
      );
    },
    {
      timeoutMs: remainingTimeoutMs(options.deadlineAt, timeoutMs),
      deadlineAt: options.deadlineAt,
    },
  );

  const verified = await pageEvaluate(
    page,
    ({ marker, targetId, sysId }: { marker: string; targetId: string; sysId: string }) => {
      const selectedNode =
        (document.getElementById('tvw_SelectedNode') as HTMLInputElement | null)?.value ?? '';
      const currentSysId =
        (document.getElementById('hdnEntrySystemID') as HTMLInputElement | null)?.value ?? '';
      const normalizedTargetId = targetId.replace(/i$/, '');
      const normalizedSelected = selectedNode.replace(/i$/, '');
      return {
        hasMarker: Boolean(document.querySelector(marker)),
        systemMatches: currentSysId === String(sysId),
        selectedMatches: normalizedSelected !== '' && normalizedSelected === normalizedTargetId,
      };
    },
    {
      marker: markerSelector,
      targetId: check.targetId,
      sysId: entrySystemId,
    },
    navBudget,
  );

  if (!verified.hasMarker || !verified.systemMatches || !verified.selectedMatches) {
    const reason = !verified.hasMarker
      ? 'missing_section_marker'
      : !verified.systemMatches
        ? 'entry_system_mismatch'
        : 'selected_node_mismatch';
    throw new DkCloudIncompleteReadError(
      `Tree navigation to "${section}" for entry system ${entrySystemId} did not land on the expected view (${reason}).`,
      { section, entrySystemId, reason },
    );
  }
}

/**
 * Opens a standalone DK Cloud popup `.aspx` page in a new Page on the same BrowserContext
 * under one shared absolute deadline covering navigation, `readySelector` wait, and the
 * initial read. Passes `remainingMs` and `popupDeadlineAt` to `fn`; mutators should bound
 * subsequent edits, reads, and clicks with `min(now + sessionTimeoutMs, stepDeadlineAt)`.
 * Does NOT blindly auto-accept dialogs.
 *
 * Throws {@link DkCloudTimeoutError} when the shared deadline is exhausted or Playwright times out,
 * {@link DkCloudSessionExpiredError} on login redirects, and {@link DkCloudIncompleteReadError}
 * when `readySelector` fails for a non-timeout reason.
 */
export async function withPopupPage<T>(
  context: BrowserContext,
  url: string,
  readySelector: string,
  fn: (popup: Page, remainingMs: () => number, deadlineAt: number) => Promise<T>,
  options: WithPopupPageOptions = {},
): Promise<T> {
  const fallbackMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadlineAt =
    options.deadlineAt !== undefined
      ? options.timeoutMs !== undefined
        ? Math.min(options.deadlineAt, Date.now() + options.timeoutMs)
        : options.deadlineAt
      : Date.now() + fallbackMs;
  const remaining = (action: string): number => {
    assertWithinDeadline(deadlineAt, action);
    return Math.max(1, deadlineAt - Date.now());
  };

  assertWithinDeadline(deadlineAt, 'opening popup page');
  const popup = await contextNewPage(context, { deadlineAt, action: 'opening popup page' });
  return withCleanup(
    async () => {
      popup.setDefaultTimeout(remaining('opening popup page'));
      await pageGoto(
        popup,
        url,
        { waitUntil: 'domcontentloaded' },
        { deadlineAt, action: `loading popup page "${safeUrlPath(url)}"` },
      );
      if (
        await detectLoginRedirect(popup, {
          deadlineAt,
          action: 'checking login redirect on popup page',
        })
      ) {
        throw new DkCloudSessionExpiredError('DK Cloud session expired when opening popup page.', {
          url: safeUrlPath(popup.url()),
        });
      }
      try {
        await pageWaitForSelector(
          popup,
          readySelector,
          { state: 'attached' },
          { deadlineAt, action: `waiting for popup selector "${readySelector}"` },
        );
      } catch (err) {
        if (err instanceof DkCloudTimeoutError) {
          throw err;
        }
        if (
          !isPageUnusable(popup) &&
          (await detectLoginRedirect(popup, {
            deadlineAt,
            action: 'checking login redirect on popup page',
          }))
        ) {
          throw new DkCloudSessionExpiredError(
            'DK Cloud session expired when opening popup page.',
            {
              url: safeUrlPath(popup.url()),
            },
          );
        }
        throw new DkCloudIncompleteReadError(
          `Popup page did not render required selector "${readySelector}".`,
          { readySelector, url: safeUrlPath(popup.url()) },
          err,
        );
      }
      const callbackRemaining = (): number => remaining('running popup action');
      popup.setDefaultTimeout(callbackRemaining());
      return fn(popup, callbackRemaining, deadlineAt);
    },
    async () => {
      if (!popup.isClosed()) {
        await raceWithDeadline(popup.close(), Date.now() + 5_000, 'Timed out closing popup page.', {
          url: safeUrlPath(popup.url()),
        });
      }
    },
  );
}

/**
 * Reads a `<select>` control's trimmed visible `label` (falling back to `text` when absent).
 * When `strictList` is `true` (default), enforces no blank or duplicate labels across all
 * options and returns the full list. When `false`, requires only one selected option with
 * a non-blank label.
 */
export async function readSelectLabels(
  page: Page,
  id: string,
  screen?: string,
  strictList = true,
  budget: PageBudget = { timeoutMs: DEFAULT_TIMEOUT_MS, action: `reading select "#${id}"` },
): Promise<{ selected: string; options: string[] }> {
  const result = await pageEvaluate(
    page,
    ({ elId, checkAll }: { elId: string; checkAll: boolean }) => {
      const optionLabel = (opt: HTMLOptionElement | undefined): string => {
        if (!opt) {
          return '';
        }
        const raw = typeof opt.label === 'string' && opt.label !== '' ? opt.label : opt.text;
        return (raw ?? '').trim();
      };
      const el = document.getElementById(elId);
      if (!(el instanceof HTMLSelectElement)) {
        return { status: 'missing' as const };
      }
      if (checkAll) {
        const labels: string[] = [];
        const seen = new Set<string>();
        for (let i = 0; i < el.options.length; i++) {
          const text = optionLabel(el.options[i]);
          if (text === '') {
            return { status: 'blank_label' as const, index: i };
          }
          if (seen.has(text)) {
            return { status: 'duplicate_label' as const, label: text };
          }
          seen.add(text);
          labels.push(text);
        }
        if (el.selectedIndex < 0 || el.selectedIndex >= labels.length) {
          return { status: 'no_selection' as const };
        }
        const selected = labels[el.selectedIndex];
        if (selected === undefined || selected === '') {
          return { status: 'no_selection' as const };
        }
        return { status: 'ok' as const, selected, options: labels };
      }
      if (el.selectedIndex < 0 || el.selectedIndex >= el.options.length) {
        return { status: 'no_selection' as const };
      }
      const selected = optionLabel(el.options[el.selectedIndex]);
      if (selected === '') {
        return { status: 'no_selection' as const };
      }
      return { status: 'ok' as const, selected, options: [] as string[] };
    },
    { elId: id, checkAll: strictList },
    budget,
  );

  if (result.status === 'ok') {
    return { selected: result.selected, options: result.options };
  }
  const scope = screen !== undefined ? ` on ${screen}` : '';
  if (result.status === 'missing') {
    throw new DkCloudIncompleteReadError(`Missing required <select> control "#${id}"${scope}.`, {
      id,
      reason: 'missing_select',
      ...(screen !== undefined ? { screen } : {}),
    });
  }
  if (result.status === 'blank_label') {
    throw new DkCloudIncompleteReadError(
      `Select "#${id}"${scope} contains a blank option label at index ${result.index}.`,
      { id, reason: 'blank_option_label', ...(screen !== undefined ? { screen } : {}) },
    );
  }
  if (result.status === 'duplicate_label') {
    throw new DkCloudIncompleteReadError(
      `Select "#${id}"${scope} contains duplicate option label "${result.label}".`,
      { id, reason: 'duplicate_option_label', ...(screen !== undefined ? { screen } : {}) },
    );
  }
  throw new DkCloudIncompleteReadError(`Select "#${id}"${scope} has no selected option.`, {
    id,
    reason: 'no_selected_option',
    ...(screen !== undefined ? { screen } : {}),
  });
}

type SelectCheckResult =
  | { status: 'ok' }
  | {
      status:
        | 'missing'
        | 'disabled_control'
        | 'missing_label'
        | 'disabled_option'
        | 'selection_failed'
        | 'control_replaced'
        | 'disabled_after_change'
        | 'selection_changed';
    }
  | { status: 'duplicate_label' | 'duplicate_value'; count: number };

type PreDispatchFailure =
  | {
      kind: 'select';
      id: string;
      label: string;
      result: Exclude<SelectCheckResult, { status: 'ok' }>;
    }
  | {
      kind: 'value';
      id: string;
      reason: 'missing' | 'disabled_control' | 'value_changed';
    }
  | {
      kind: 'checked';
      id: string;
      reason: 'missing' | 'disabled_control' | 'checked_changed';
    }
  | {
      kind: 'editingCore';
      gridId: string;
      reason: 'missing_grid' | 'missing_editing_core';
    }
  | {
      kind: 'gridCell';
      gridId: string;
      key: GridRowKey;
      rowKey: string;
      columnKey: string;
      reason:
        | 'missing_grid'
        | 'invalid_data_key'
        | 'missing_row'
        | 'duplicate_row'
        | 'missing_column'
        | 'missing_editing_core';
    }
  | {
      kind: 'sendSelection';
      gridId: string;
      reason:
        | 'missing_grid'
        | 'multi_page'
        | 'invalid_data_key'
        | 'missing_column'
        | 'invalid_cell_value'
        | 'selection_mismatch';
    }
  | {
      kind: 'holidayToggle';
      elementId: string;
      reason: 'unexpected_confirm_text';
    }
  | {
      kind: 'deviceDeletePanel';
      panelId: string;
      reason: 'unexpected_device_delete_panel';
    }
  | {
      kind: 'newOwner';
      elementId: string;
      reason: 'owner_selected';
    }
  | {
      kind: 'target';
      reason: 'missing_target' | 'disabled_target' | 'target_mismatch';
    }
  | {
      kind: 'deadline_exceeded';
      deadlineAt: number;
    };

type PreDispatchTrigger =
  | { kind: 'none' }
  | { kind: 'click'; el: ElementHandle<Element> | null; expectedId: string | null }
  | {
      kind: 'gridCellCommit';
      gridId: string;
      key: GridRowKey;
      rowKey: string;
      columnKey: string;
      value: boolean;
    }
  | {
      kind: 'gridCellSet';
      gridId: string;
      key: GridRowKey;
      rowKey: string;
      columnKey: string;
      value: boolean;
    }
  | { kind: 'editingCoreCommit'; gridId: string };

function throwSelectCheckError(
  result: Exclude<SelectCheckResult, { status: 'ok' }>,
  id: string,
  label: string,
  screen?: string,
): never {
  const scope = screen !== undefined ? ` on ${screen}` : '';
  const extra = screen !== undefined ? { screen } : {};
  if (result.status === 'missing') {
    throw new DkCloudIncompleteReadError(`Missing required <select> control "#${id}"${scope}.`, {
      id,
      reason: 'missing_select',
      ...extra,
    });
  }
  if (result.status === 'duplicate_label') {
    throw new DkCloudValidationError(
      `Select "#${id}"${scope} has ${result.count} options matching label "${label}".`,
      { id, label, reason: 'duplicate_option_label', ...extra },
    );
  }
  if (result.status === 'duplicate_value') {
    throw new DkCloudValidationError(
      `Option label "${label}" in select "#${id}"${scope} shares its submitted value with ${result.count - 1} other option(s).`,
      { id, label, reason: 'duplicate_option_value', ...extra },
    );
  }
  if (result.status === 'disabled_control' || result.status === 'disabled_after_change') {
    throw new DkCloudValidationError(`Select "#${id}"${scope} is disabled.`, {
      id,
      label,
      reason: result.status,
      ...extra,
    });
  }
  if (result.status === 'disabled_option') {
    throw new DkCloudValidationError(
      `Option label "${label}" in select "#${id}"${scope} is disabled.`,
      { id, label, reason: 'disabled_option', ...extra },
    );
  }
  if (result.status === 'control_replaced') {
    throw new DkCloudValidationError(
      `Select "#${id}"${scope} was removed or replaced before save.`,
      { id, label, reason: 'control_replaced', ...extra },
    );
  }
  if (result.status === 'selection_changed') {
    throw new DkCloudValidationError(
      `Select "#${id}"${scope} no longer shows expected label "${label}".`,
      { id, label, reason: 'selection_changed', ...extra },
    );
  }
  if (result.status === 'selection_failed') {
    throw new DkCloudValidationError(
      `Failed to select option label "${label}" in select "#${id}"${scope}.`,
      { id, label, reason: 'selection_failed', ...extra },
    );
  }
  throw new DkCloudValidationError(
    `Option label "${label}" not found in select "#${id}"${scope}.`,
    { id, label, reason: 'unknown_option_label', ...extra },
  );
}

function throwPreDispatchFailure(failure: PreDispatchFailure, screen?: string): never {
  const scope = screen !== undefined ? ` on ${screen}` : '';
  const extra = screen !== undefined ? { screen } : {};
  if (failure.kind === 'select') {
    throwSelectCheckError(failure.result, failure.id, failure.label, screen);
  }
  if (failure.kind === 'value') {
    if (failure.reason === 'missing') {
      throw new DkCloudIncompleteReadError(`Missing required input "#${failure.id}"${scope}.`, {
        id: failure.id,
        reason: 'missing_input',
        ...extra,
      });
    }
    throw new DkCloudValidationError(
      failure.reason === 'disabled_control'
        ? `Input "#${failure.id}"${scope} is disabled.`
        : `Input "#${failure.id}"${scope} no longer holds the intended value.`,
      { id: failure.id, reason: failure.reason, ...extra },
    );
  }
  if (failure.kind === 'checked') {
    if (failure.reason === 'missing') {
      throw new DkCloudIncompleteReadError(`Missing required checkbox "#${failure.id}"${scope}.`, {
        id: failure.id,
        reason: 'missing_checkbox',
        ...extra,
      });
    }
    throw new DkCloudValidationError(
      failure.reason === 'disabled_control'
        ? `Checkbox "#${failure.id}"${scope} is disabled.`
        : `Checkbox "#${failure.id}"${scope} no longer holds the intended checked state.`,
      { id: failure.id, reason: failure.reason, ...extra },
    );
  }
  if (failure.kind === 'editingCore') {
    throw new DkCloudIncompleteReadError(
      `EditingCore not available on grid "${failure.gridId}"${scope}.`,
      { gridId: failure.gridId, reason: failure.reason, ...extra },
    );
  }
  if (failure.kind === 'gridCell') {
    throw new DkCloudIncompleteReadError(
      `Failed to update grid "${failure.gridId}" ${failure.key.kind} "${failure.key.name}"="${failure.rowKey}" field "${failure.columnKey}" (${failure.reason}).`,
      {
        gridId: failure.gridId,
        keyKind: failure.key.kind,
        keyName: failure.key.name,
        rowKey: failure.rowKey,
        columnKey: failure.columnKey,
        reason: failure.reason,
      },
    );
  }
  if (failure.kind === 'sendSelection') {
    if (failure.reason === 'selection_mismatch') {
      throw new DkCloudOperationError(
        'BINDING_MISMATCH',
        'SendData.aspx selected gates do not match the requested target exactly.',
        { reason: 'selection_mismatch', gridId: failure.gridId },
      );
    }
    throw new DkCloudIncompleteReadError(
      `Unable to atomically verify "${failure.gridId}" selection before send (${failure.reason}).`,
      { gridId: failure.gridId, reason: failure.reason },
    );
  }
  if (failure.kind === 'holidayToggle') {
    throw new DkCloudIncompleteReadError(
      'Holiday toggle handler or confirmation wording does not match the portal contract.',
      { reason: failure.reason, selector: `#${failure.elementId}` },
    );
  }
  if (failure.kind === 'deviceDeletePanel') {
    throw new DkCloudIncompleteReadError(
      `Card delete confirmation panel "#${failure.panelId}" no longer matches the portal contract before clicking confirm.`,
      { reason: failure.reason, selector: `#${failure.panelId}` },
    );
  }
  if (failure.kind === 'newOwner') {
    throw new DkCloudConflictError(
      'Add form no longer indicates a new unselected record before Save.',
      { details: { reason: failure.reason } },
    );
  }
  if (failure.kind === 'deadline_exceeded') {
    throw new DkCloudTimeoutError(
      'Deadline exceeded immediately before write mutation in browser.',
      { deadlineAt: failure.deadlineAt, ...extra },
    );
  }
  throw new DkCloudValidationError(
    `Write target element failed final pre-dispatch check (${failure.reason}).`,
    { reason: failure.reason, ...extra },
  );
}

/**
 * Runs a pre-dispatch check (and optional atomic trigger in the exact same browser JS turn)
 * through the bounded {@link pageEvaluate} boundary, enforcing `startDeadlineAt` in the browser
 * immediately before every mutating call.
 */
async function executePreDispatchInPage(
  page: Page,
  check: PreDispatchCheck | null,
  trigger: PreDispatchTrigger,
  budget: PageBudget,
  timerSlotId?: string,
  startDeadlineAtOverride?: number,
  messagePreClickPlan?: MessagePreClickPlan,
): Promise<void> {
  const answerDeadlineAt = resolvePageDeadline(budget);
  const startDeadlineAt = startDeadlineAtOverride ?? answerDeadlineAt;
  const failure = await pageEvaluate<
    PreDispatchFailure | null,
    {
      spec: PreDispatchCheck | null;
      action: PreDispatchTrigger;
      startDeadlineAt: number;
      answerDeadlineAt: number;
      holidayPattern: RegExp;
      timerSlotId?: string;
      messagePlan?: MessagePreClickPlan;
    },
    {
      spec: PreDispatchCheck | null;
      action:
        | { kind: 'none' }
        | { kind: 'click'; el: Element | null; expectedId: string | null }
        | {
            kind: 'gridCellCommit' | 'gridCellSet';
            gridId: string;
            key: GridRowKey;
            rowKey: string;
            columnKey: string;
            value: boolean;
          }
        | { kind: 'editingCoreCommit'; gridId: string };
      startDeadlineAt: number;
      answerDeadlineAt: number;
      holidayPattern: RegExp;
      timerSlotId?: string;
      messagePlan?: MessagePreClickPlan;
    }
  >(
    page,
    ({
      spec,
      action,
      startDeadlineAt: deadline,
      answerDeadlineAt: answerDeadline,
      holidayPattern,
      timerSlotId: slotId,
      messagePlan,
    }): PreDispatchFailure | null => {
      const optionLabel = (opt: HTMLOptionElement | undefined): string => {
        if (!opt) {
          return '';
        }
        const raw = typeof opt.label === 'string' && opt.label !== '' ? opt.label : opt.text;
        return (raw ?? '').trim();
      };
      const isOptionDisabled = (opt: HTMLOptionElement): boolean => {
        if (opt.disabled) {
          return true;
        }
        const parent = opt.parentElement;
        return (
          typeof HTMLOptGroupElement === 'function' &&
          parent instanceof HTMLOptGroupElement &&
          parent.disabled
        );
      };
      const isElementDisabled = (el: Element): boolean => {
        if ('disabled' in el && Boolean((el as HTMLInputElement).disabled)) {
          return true;
        }
        if (typeof el.matches === 'function') {
          try {
            return el.matches(':disabled');
          } catch {
            // Fall through to ancestor fieldset walk for minimal DOM doubles.
          }
        }
        let parent = el.parentElement;
        while (parent) {
          if (parent.tagName === 'FIELDSET' && (parent as HTMLFieldSetElement).disabled) {
            return true;
          }
          parent = parent.parentElement;
        }
        return false;
      };
      const findGridCell = (
        gridId: string,
        keyDesc: GridRowKey,
        targetKey: string,
        colKey: string,
        needEditingCore: boolean,
      ):
        | { ok: true; cell: InfragisticsCell; ec: InfragisticsEditingCore | null }
        | { ok: false; failure: PreDispatchFailure } => {
        const grid = window.$find?.(gridId);
        if (!grid) {
          return {
            ok: false,
            failure: {
              kind: 'gridCell',
              gridId,
              key: keyDesc,
              rowKey: targetKey,
              columnKey: colKey,
              reason: 'missing_grid',
            },
          };
        }
        const rows = grid.get_rows();
        const matches: InfragisticsRow[] = [];
        for (let i = 0; i < rows.get_length(); i++) {
          const row = rows.get_row(i);
          let rawVal: unknown;
          if (keyDesc.kind === 'dataKey') {
            const dk: unknown = row.get_dataKey();
            if (!Array.isArray(dk) || dk.length !== 1) {
              return {
                ok: false,
                failure: {
                  kind: 'gridCell',
                  gridId,
                  key: keyDesc,
                  rowKey: targetKey,
                  columnKey: colKey,
                  reason: 'invalid_data_key',
                },
              };
            }
            rawVal = dk[0];
            if (
              typeof rawVal !== 'string' &&
              typeof rawVal !== 'number' &&
              typeof rawVal !== 'boolean' &&
              typeof rawVal !== 'bigint'
            ) {
              return {
                ok: false,
                failure: {
                  kind: 'gridCell',
                  gridId,
                  key: keyDesc,
                  rowKey: targetKey,
                  columnKey: colKey,
                  reason: 'invalid_data_key',
                },
              };
            }
          } else {
            rawVal = row.get_cellByColumnKey(keyDesc.name)?.get_value();
            if (
              typeof rawVal !== 'string' &&
              typeof rawVal !== 'number' &&
              typeof rawVal !== 'boolean' &&
              typeof rawVal !== 'bigint'
            ) {
              continue;
            }
          }
          if (String(rawVal) === targetKey) {
            matches.push(row);
          }
        }
        if (matches.length !== 1) {
          return {
            ok: false,
            failure: {
              kind: 'gridCell',
              gridId,
              key: keyDesc,
              rowKey: targetKey,
              columnKey: colKey,
              reason: matches.length === 0 ? 'missing_row' : 'duplicate_row',
            },
          };
        }
        const row = matches[0];
        if (!row) {
          return {
            ok: false,
            failure: {
              kind: 'gridCell',
              gridId,
              key: keyDesc,
              rowKey: targetKey,
              columnKey: colKey,
              reason: 'missing_row',
            },
          };
        }
        const cell = row.get_cellByColumnKey(colKey);
        if (!cell) {
          return {
            ok: false,
            failure: {
              kind: 'gridCell',
              gridId,
              key: keyDesc,
              rowKey: targetKey,
              columnKey: colKey,
              reason: 'missing_column',
            },
          };
        }
        const ec = needEditingCore ? (grid.get_behaviors().get_editingCore?.() ?? null) : null;
        if (needEditingCore && !ec) {
          return {
            ok: false,
            failure: {
              kind: 'gridCell',
              gridId,
              key: keyDesc,
              rowKey: targetKey,
              columnKey: colKey,
              reason: 'missing_editing_core',
            },
          };
        }
        return { ok: true, cell, ec };
      };

      const checkSelectField = (id: string, label: string): PreDispatchFailure | null => {
        const el = document.getElementById(id);
        if (!(el instanceof HTMLSelectElement)) {
          return { kind: 'select', id, label, result: { status: 'missing' } };
        }
        if (isElementDisabled(el)) {
          return { kind: 'select', id, label, result: { status: 'disabled_control' } };
        }
        const selected = el.options[el.selectedIndex];
        if (!selected || optionLabel(selected) !== label) {
          return { kind: 'select', id, label, result: { status: 'selection_changed' } };
        }
        if (isOptionDisabled(selected)) {
          return { kind: 'select', id, label, result: { status: 'disabled_option' } };
        }
        const matches: number[] = [];
        for (let i = 0; i < el.options.length; i++) {
          if (optionLabel(el.options[i]) === label) {
            matches.push(i);
          }
        }
        if (matches.length === 0) {
          return { kind: 'select', id, label, result: { status: 'missing_label' } };
        }
        if (matches.length > 1) {
          return {
            kind: 'select',
            id,
            label,
            result: { status: 'duplicate_label', count: matches.length },
          };
        }
        const matchIndex = matches[0];
        const matchedOpt = matchIndex !== undefined ? el.options[matchIndex] : undefined;
        if (!matchedOpt) {
          return { kind: 'select', id, label, result: { status: 'missing_label' } };
        }
        if (isOptionDisabled(matchedOpt)) {
          return { kind: 'select', id, label, result: { status: 'disabled_option' } };
        }
        let valueCount = 0;
        for (let i = 0; i < el.options.length; i++) {
          if (el.options[i]?.value === matchedOpt.value) {
            valueCount += 1;
          }
        }
        if (valueCount > 1) {
          return {
            kind: 'select',
            id,
            label,
            result: { status: 'duplicate_value', count: valueCount },
          };
        }
        return null;
      };

      const checkFormField = (field: FormFieldExpectation): PreDispatchFailure | null => {
        if (field.kind === 'select') {
          return checkSelectField(field.id, field.label);
        }
        if (field.kind === 'value') {
          const el = document.getElementById(field.id);
          if (
            !(el instanceof HTMLInputElement) &&
            !(el instanceof HTMLSelectElement) &&
            !(el instanceof HTMLTextAreaElement)
          ) {
            return { kind: 'value', id: field.id, reason: 'missing' };
          }
          if (isElementDisabled(el)) {
            return { kind: 'value', id: field.id, reason: 'disabled_control' };
          }
          return el.value === field.value
            ? null
            : { kind: 'value', id: field.id, reason: 'value_changed' };
        }
        if (field.kind === 'checked') {
          const el = document.getElementById(field.id);
          if (
            !(el instanceof HTMLInputElement) ||
            (el.type !== 'checkbox' && el.type !== 'radio')
          ) {
            return { kind: 'checked', id: field.id, reason: 'missing' };
          }
          if (isElementDisabled(el)) {
            return { kind: 'checked', id: field.id, reason: 'disabled_control' };
          }
          return el.checked === field.checked
            ? null
            : { kind: 'checked', id: field.id, reason: 'checked_changed' };
        }
        const grid = window.$find?.(field.gridId);
        if (!grid) {
          return { kind: 'editingCore', gridId: field.gridId, reason: 'missing_grid' };
        }
        return grid.get_behaviors().get_editingCore?.()
          ? null
          : { kind: 'editingCore', gridId: field.gridId, reason: 'missing_editing_core' };
      };

      if (spec !== null && spec.kind === 'gridCell') {
        const checkCell = findGridCell(
          spec.gridId,
          spec.key,
          spec.rowKey,
          spec.columnKey,
          spec.doCommit,
        );
        if (!checkCell.ok) {
          return checkCell.failure;
        }
      } else if (spec !== null && spec.kind === 'sendSelection') {
        const grid = window.$find?.(spec.gridId);
        if (!grid) {
          return { kind: 'sendSelection', gridId: spec.gridId, reason: 'missing_grid' };
        }
        const paging = grid.get_behaviors?.().get_paging?.();
        if (paging) {
          const pageCount = paging.get_pageCount();
          const pageIndex = paging.get_pageIndex();
          if (!Number.isInteger(pageCount) || pageCount !== 1 || pageIndex !== 0) {
            return { kind: 'sendSelection', gridId: spec.gridId, reason: 'multi_page' };
          }
        }
        const rows = grid.get_rows();
        const tickedIds: string[] = [];
        for (let i = 0; i < rows.get_length(); i++) {
          const row = rows.get_row(i);
          const sendCell = row.get_cellByColumnKey('SendNow');
          if (!sendCell) {
            return { kind: 'sendSelection', gridId: spec.gridId, reason: 'missing_column' };
          }
          const sendVal: unknown = sendCell.get_value();
          if (typeof sendVal !== 'boolean') {
            return { kind: 'sendSelection', gridId: spec.gridId, reason: 'invalid_cell_value' };
          }
          if (!sendVal) {
            continue;
          }
          let rawKey: unknown;
          if (spec.key.kind === 'dataKey') {
            const dk: unknown = row.get_dataKey();
            if (!Array.isArray(dk) || dk.length !== 1) {
              return { kind: 'sendSelection', gridId: spec.gridId, reason: 'invalid_data_key' };
            }
            rawKey = dk[0];
            if (
              typeof rawKey !== 'string' &&
              typeof rawKey !== 'number' &&
              typeof rawKey !== 'boolean' &&
              typeof rawKey !== 'bigint'
            ) {
              return { kind: 'sendSelection', gridId: spec.gridId, reason: 'invalid_data_key' };
            }
          } else {
            const keyCell = row.get_cellByColumnKey(spec.key.name);
            if (!keyCell) {
              return { kind: 'sendSelection', gridId: spec.gridId, reason: 'missing_column' };
            }
            rawKey = keyCell.get_value();
            if (
              typeof rawKey !== 'string' &&
              typeof rawKey !== 'number' &&
              typeof rawKey !== 'boolean' &&
              typeof rawKey !== 'bigint'
            ) {
              return { kind: 'sendSelection', gridId: spec.gridId, reason: 'invalid_cell_value' };
            }
          }
          tickedIds.push(String(rawKey));
        }
        tickedIds.sort();
        const expected = [...spec.expectedIds].sort();
        if (
          tickedIds.length !== expected.length ||
          tickedIds.some((id, idx) => id !== expected[idx])
        ) {
          return { kind: 'sendSelection', gridId: spec.gridId, reason: 'selection_mismatch' };
        }
      } else if (spec !== null && spec.kind === 'holidayToggle') {
        const el = document.getElementById(spec.elementId);
        const onclick = el?.getAttribute('onclick') ?? null;
        const match = onclick !== null ? holidayPattern.exec(onclick.trim()) : null;
        const fn = (window as unknown as Record<string, unknown>)[spec.functionName];
        const fnSource = typeof fn === 'function' ? Function.prototype.toString.call(fn) : null;
        let prompt: string | null = null;
        if (fnSource !== null) {
          const single = /\bconfirm\(\s*'((?:\\'|[^'])*)'\s*\)/.exec(fnSource);
          const dbl = /\bconfirm\(\s*"((?:\\"|[^"])*)"\s*\)/.exec(fnSource);
          if (single?.[1] !== undefined) {
            prompt = single[1].replace(/\\(['\\n])/g, (_m, ch: string) => (ch === 'n' ? '\n' : ch));
          } else if (dbl?.[1] !== undefined) {
            prompt = dbl[1].replace(/\\(["\\n])/g, (_m, ch: string) => (ch === 'n' ? '\n' : ch));
          }
        }
        if (
          match === null ||
          match[1] !== spec.functionName ||
          prompt === null ||
          prompt !== spec.expectedPrompt
        ) {
          return {
            kind: 'holidayToggle',
            elementId: spec.elementId,
            reason: 'unexpected_confirm_text',
          };
        }
      } else if (spec !== null && spec.kind === 'deviceDeletePanel') {
        const isShown = (el: Element | null): boolean => {
          if (!el || !(el instanceof HTMLElement)) {
            return false;
          }
          if (typeof el.checkVisibility === 'function') {
            return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
          }
          let cur: HTMLElement | null = el;
          while (cur !== null) {
            const st =
              typeof window.getComputedStyle === 'function'
                ? window.getComputedStyle(cur)
                : cur.style;
            if (st.display === 'none' || st.visibility === 'hidden') {
              return false;
            }
            cur = cur.parentElement;
          }
          return true;
        };
        const panelEl = document.getElementById(spec.panelId);
        const confirmEl = document.getElementById(spec.confirmButtonId);
        const cancelEl = document.getElementById(spec.cancelButtonId);
        const isSubmitWithLabel = (el: Element | null, expectedLabel: string): boolean =>
          el instanceof HTMLInputElement &&
          el.type === 'submit' &&
          el.value.trim().toLowerCase() === expectedLabel.trim().toLowerCase();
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
        const text = normalizePanelText(panelEl);
        if (
          !isShown(panelEl) ||
          text !== spec.expectedText ||
          !panelEl ||
          !confirmEl ||
          !cancelEl ||
          !panelEl.contains(confirmEl) ||
          !panelEl.contains(cancelEl) ||
          !isShown(confirmEl) ||
          !isShown(cancelEl) ||
          !isSubmitWithLabel(confirmEl, spec.confirmButtonLabel) ||
          !isSubmitWithLabel(cancelEl, spec.cancelButtonLabel)
        ) {
          return {
            kind: 'deviceDeletePanel',
            panelId: spec.panelId,
            reason: 'unexpected_device_delete_panel',
          };
        }
      } else if (spec !== null && spec.kind === 'form') {
        if (spec.newOwner !== undefined) {
          const ownerHidden = document.getElementById(
            spec.newOwner.hiddenOwnerId,
          ) as HTMLInputElement | null;
          if (ownerHidden === null || ownerHidden.value !== '0') {
            return {
              kind: 'newOwner',
              elementId: spec.newOwner.hiddenOwnerId,
              reason: 'owner_selected',
            };
          }
          const delBtn = document.getElementById(spec.newOwner.deleteBtnId);
          if (delBtn !== null) {
            const style = window.getComputedStyle(delBtn);
            const hiddenByStyle =
              style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0';
            const rect = delBtn.getBoundingClientRect();
            const isVisible = !hiddenByStyle && rect.width > 0 && rect.height > 0;
            if (isVisible) {
              return {
                kind: 'newOwner',
                elementId: spec.newOwner.deleteBtnId,
                reason: 'owner_selected',
              };
            }
          }
        }
        // Blur any still-focused form control before reading back so pending edits/handlers commit prior to Save.
        if (action.kind === 'none') {
          const active = document.activeElement;
          if (
            (active instanceof HTMLTextAreaElement ||
              active instanceof HTMLSelectElement ||
              (active instanceof HTMLInputElement &&
                active.type !== 'button' &&
                active.type !== 'submit' &&
                active.type !== 'image' &&
                active.type !== 'reset')) &&
            typeof active.blur === 'function'
          ) {
            active.blur();
          }
        }
        for (const field of spec.fields) {
          const fieldFailure = checkFormField(field);
          if (fieldFailure !== null) {
            return fieldFailure;
          }
        }
      }

      if (action.kind === 'none') {
        return null;
      }
      if (Date.now() >= deadline) {
        return { kind: 'deadline_exceeded', deadlineAt: deadline };
      }
      const clearStatusMessages = (): void => {
        if (slotId === undefined || messagePlan === undefined) {
          return;
        }
        const snap: Record<string, string> = {};
        for (const msgSel of messagePlan.scanSelectors) {
          const msgEl = document.querySelector<HTMLElement>(msgSel);
          snap[msgSel] = (msgEl?.textContent ?? '').replace(/\s+/g, ' ').trim();
        }
        const win = window as unknown as {
          __dkPreClickMessages?: Record<string, Record<string, string>>;
        };
        win.__dkPreClickMessages = win.__dkPreClickMessages ?? {};
        win.__dkPreClickMessages[slotId] = snap;
        // Clear only the contracted target label after snapshotting every label, so text left in the page never
        // excuses it. The vendor tab can re-render its old text; directory writes are also proven by a fresh read.
        if (messagePlan.clearSelector !== null) {
          const targetMsgEl = document.querySelector<HTMLElement>(messagePlan.clearSelector);
          if (targetMsgEl) {
            targetMsgEl.textContent = '';
          }
        }
      };
      if (action.kind === 'click') {
        const targetEl =
          action.el ??
          (action.expectedId !== null ? document.getElementById(action.expectedId) : null);
        if (!(targetEl instanceof HTMLElement) || !targetEl.isConnected) {
          return { kind: 'target', reason: 'missing_target' };
        }
        if (action.expectedId !== null && targetEl.id !== action.expectedId) {
          return { kind: 'target', reason: 'target_mismatch' };
        }
        if (isElementDisabled(targetEl)) {
          return { kind: 'target', reason: 'disabled_target' };
        }
        if (Date.now() >= deadline) {
          return { kind: 'deadline_exceeded', deadlineAt: deadline };
        }
        clearStatusMessages();
        if (slotId !== undefined) {
          window.__dkPostBackStartTimers?.[slotId]?.(answerDeadline);
        }
        targetEl.click();
        return null;
      }
      if (action.kind === 'editingCoreCommit') {
        const grid = window.$find?.(action.gridId);
        if (!grid) {
          return { kind: 'editingCore', gridId: action.gridId, reason: 'missing_grid' };
        }
        const ec = grid.get_behaviors().get_editingCore?.();
        if (!ec) {
          return {
            kind: 'editingCore',
            gridId: action.gridId,
            reason: 'missing_editing_core',
          };
        }
        if (Date.now() >= deadline) {
          return { kind: 'deadline_exceeded', deadlineAt: deadline };
        }
        clearStatusMessages();
        if (slotId !== undefined) {
          window.__dkPostBackStartTimers?.[slotId]?.(answerDeadline);
        }
        ec.commit();
        return null;
      }
      const doCommit = action.kind === 'gridCellCommit';
      const targetCell = findGridCell(
        action.gridId,
        action.key,
        action.rowKey,
        action.columnKey,
        doCommit,
      );
      if (!targetCell.ok) {
        return targetCell.failure;
      }
      if (Date.now() >= deadline) {
        return { kind: 'deadline_exceeded', deadlineAt: deadline };
      }
      if (doCommit) {
        clearStatusMessages();
      }
      if (slotId !== undefined) {
        window.__dkPostBackStartTimers?.[slotId]?.(answerDeadline);
      }
      targetCell.cell.set_value(action.value);
      if (targetCell.ec) {
        targetCell.ec.commit();
      }
      return null;
    },
    {
      spec: check,
      action: trigger,
      startDeadlineAt,
      answerDeadlineAt,
      holidayPattern: HOLIDAY_TOGGLE_ONCLICK_PATTERN,
      timerSlotId,
      messagePlan: messagePreClickPlan,
    },
    budget,
  );
  if (failure !== null) {
    throwPreDispatchFailure(failure, check?.kind === 'form' ? check.screen : undefined);
  }
}

async function runPreDispatchCheck(
  page: Page,
  check: PreDispatchCheck,
  budget: PageBudget,
): Promise<void> {
  await executePreDispatchInPage(page, check, { kind: 'none' }, budget);
}

async function runPreDispatchAndTrigger(
  page: Page,
  check: PreDispatchCheck | null,
  trigger: Exclude<PreDispatchTrigger, { kind: 'none' }>,
  budget: PageBudget,
  timerSlotId?: string,
  startDeadlineAt?: number,
  messagePreClickPlan?: MessagePreClickPlan,
): Promise<void> {
  await executePreDispatchInPage(
    page,
    check,
    trigger,
    budget,
    timerSlotId,
    startDeadlineAt,
    messagePreClickPlan,
  );
}

/** Discriminated operation passed to {@link writeFormControl}. */
export type FormControlWrite =
  | { kind: 'input'; id: string; value: string; unlockReadOnly?: boolean }
  | { kind: 'checkbox'; id: string; checked: boolean }
  | { kind: 'select'; id: string; label: string }
  | { kind: 'relayPair'; relayCode: string; active: boolean }
  | { kind: 'holidayDate'; seq: number; month: string; day: string }
  | { kind: 'clearInputs'; ids: readonly string[] }
  | { kind: 'clearUpdateWarning' };

/** Resolved identifiers returned by {@link writeFormControl} for `relayPair` mutations. */
export type FormControlWriteResult = {
  kind: 'relayPair';
  activeId: string;
  inactiveId: string;
} | null;

type FormControlWriteOutcome =
  | { ok: true; value: FormControlWriteResult }
  | { ok: false; kind: 'deadline_exceeded'; deadlineAt: number }
  | { ok: false; kind: 'missing'; id: string }
  | { ok: false; kind: 'missing_ids'; ids: string[] }
  | { ok: false; kind: 'missing_relay'; relayCode: string }
  | {
      ok: false;
      kind: 'select';
      id: string;
      label: string;
      result: Exclude<SelectCheckResult, { status: 'ok' }>;
    };

/**
 * Shared browser-side form-control mutator that enforces `startDeadlineAt` in the same
 * JS turn immediately before changing every DOM control or dispatching `input`/`change`.
 */
export async function writeFormControl(
  page: Page,
  write: FormControlWrite,
  budget: PageBudget,
  screen?: string,
): Promise<FormControlWriteResult> {
  const startDeadlineAt = resolvePageDeadline(budget);
  const outcome = await pageEvaluate(
    page,
    ({ op, deadline }: { op: FormControlWrite; deadline: number }): FormControlWriteOutcome => {
      if (Date.now() >= deadline) {
        return { ok: false, kind: 'deadline_exceeded', deadlineAt: deadline };
      }
      if (op.kind === 'clearUpdateWarning') {
        const el = document.getElementById('hdnUpdateWarning') as HTMLInputElement | null;
        if (el) {
          if (Date.now() >= deadline) {
            return { ok: false, kind: 'deadline_exceeded', deadlineAt: deadline };
          }
          el.value = 'n';
        }
        return { ok: true, value: null };
      }
      if (op.kind === 'clearInputs') {
        for (const id of op.ids) {
          const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
          if (!el) {
            continue;
          }
          if (Date.now() >= deadline) {
            return { ok: false, kind: 'deadline_exceeded', deadlineAt: deadline };
          }
          el.value = '';
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return { ok: true, value: null };
      }
      if (op.kind === 'relayPair') {
        const activeEl = document.querySelector<HTMLInputElement>(
          `input[id^="chkActive_${op.relayCode}_"]`,
        );
        const inactiveEl = document.querySelector<HTMLInputElement>(
          `input[id^="chkInactive_${op.relayCode}_"]`,
        );
        if (!activeEl || !inactiveEl) {
          return { ok: false, kind: 'missing_relay', relayCode: op.relayCode };
        }
        if (Date.now() >= deadline) {
          return { ok: false, kind: 'deadline_exceeded', deadlineAt: deadline };
        }
        activeEl.checked = op.active;
        activeEl.dispatchEvent(new Event('input', { bubbles: true }));
        activeEl.dispatchEvent(new Event('change', { bubbles: true }));
        if (Date.now() >= deadline) {
          return { ok: false, kind: 'deadline_exceeded', deadlineAt: deadline };
        }
        inactiveEl.checked = !op.active;
        inactiveEl.dispatchEvent(new Event('input', { bubbles: true }));
        inactiveEl.dispatchEvent(new Event('change', { bubbles: true }));
        return {
          ok: true,
          value: { kind: 'relayPair', activeId: activeEl.id, inactiveId: inactiveEl.id },
        };
      }
      if (op.kind === 'holidayDate') {
        const monthId = `ddlMonth_${op.seq}`;
        const dayId = `ddlDay_${op.seq}`;
        const monthEl = document.getElementById(monthId) as HTMLSelectElement | null;
        const dayEl = document.getElementById(dayId) as HTMLSelectElement | null;
        const missing: string[] = [];
        if (!monthEl) {
          missing.push(monthId);
        }
        if (!dayEl) {
          missing.push(dayId);
        }
        if (!monthEl || !dayEl) {
          return { ok: false, kind: 'missing_ids', ids: missing };
        }
        if (Date.now() >= deadline) {
          return { ok: false, kind: 'deadline_exceeded', deadlineAt: deadline };
        }
        monthEl.value = op.month;
        window.processMonth?.(monthEl);
        monthEl.dispatchEvent(new Event('change', { bubbles: true }));
        if (op.month !== '' && op.day !== '') {
          if (Date.now() >= deadline) {
            return { ok: false, kind: 'deadline_exceeded', deadlineAt: deadline };
          }
          dayEl.value = op.day;
          dayEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return { ok: true, value: null };
      }
      if (op.kind === 'input') {
        const el = document.getElementById(op.id) as HTMLInputElement | HTMLSelectElement | null;
        if (!el) {
          return { ok: false, kind: 'missing', id: op.id };
        }
        if (Date.now() >= deadline) {
          return { ok: false, kind: 'deadline_exceeded', deadlineAt: deadline };
        }
        if (op.unlockReadOnly && el instanceof HTMLInputElement) {
          el.readOnly = false;
        }
        el.value = op.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        // Masked inputs (e.g. MaskedEditBehavior) show placeholder '_' after change and clear only on blur (verified 2027-01-01).
        if (el.value !== op.value) {
          el.dispatchEvent(new Event('blur', { bubbles: false }));
        }
        return { ok: true, value: null };
      }
      if (op.kind === 'checkbox') {
        const el = document.getElementById(op.id) as HTMLInputElement | null;
        if (!el) {
          return { ok: false, kind: 'missing', id: op.id };
        }
        if (el.checked !== op.checked) {
          if (Date.now() >= deadline) {
            return { ok: false, kind: 'deadline_exceeded', deadlineAt: deadline };
          }
          el.checked = op.checked;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return { ok: true, value: null };
      }
      const optionLabel = (opt: HTMLOptionElement | undefined): string => {
        if (!opt) {
          return '';
        }
        const raw = typeof opt.label === 'string' && opt.label !== '' ? opt.label : opt.text;
        return (raw ?? '').trim();
      };
      const isOptionDisabled = (opt: HTMLOptionElement): boolean => {
        if (opt.disabled) {
          return true;
        }
        const parent = opt.parentElement;
        return (
          typeof HTMLOptGroupElement === 'function' &&
          parent instanceof HTMLOptGroupElement &&
          parent.disabled
        );
      };
      const isControlDisabled = (el: HTMLSelectElement): boolean => {
        if (el.disabled) {
          return true;
        }
        if (typeof el.matches === 'function') {
          try {
            return el.matches(':disabled');
          } catch {
            // Fall through to ancestor fieldset walk for minimal DOM doubles.
          }
        }
        let parent = el.parentElement;
        while (parent) {
          if (parent.tagName === 'FIELDSET' && (parent as HTMLFieldSetElement).disabled) {
            return true;
          }
          parent = parent.parentElement;
        }
        return false;
      };
      const el = document.getElementById(op.id);
      if (!(el instanceof HTMLSelectElement)) {
        return {
          ok: false,
          kind: 'select',
          id: op.id,
          label: op.label,
          result: { status: 'missing' },
        };
      }
      if (isControlDisabled(el)) {
        return {
          ok: false,
          kind: 'select',
          id: op.id,
          label: op.label,
          result: { status: 'disabled_control' },
        };
      }
      const matches: number[] = [];
      for (let i = 0; i < el.options.length; i++) {
        if (optionLabel(el.options[i]) === op.label) {
          matches.push(i);
        }
      }
      if (matches.length === 0) {
        return {
          ok: false,
          kind: 'select',
          id: op.id,
          label: op.label,
          result: { status: 'missing_label' },
        };
      }
      if (matches.length > 1) {
        return {
          ok: false,
          kind: 'select',
          id: op.id,
          label: op.label,
          result: { status: 'duplicate_label', count: matches.length },
        };
      }
      const matchIndex = matches[0];
      const matchedOpt = matchIndex !== undefined ? el.options[matchIndex] : undefined;
      if (matchIndex === undefined || !matchedOpt) {
        return {
          ok: false,
          kind: 'select',
          id: op.id,
          label: op.label,
          result: { status: 'missing_label' },
        };
      }
      if (isOptionDisabled(matchedOpt)) {
        return {
          ok: false,
          kind: 'select',
          id: op.id,
          label: op.label,
          result: { status: 'disabled_option' },
        };
      }
      let valueCount = 0;
      for (let i = 0; i < el.options.length; i++) {
        if (el.options[i]?.value === matchedOpt.value) {
          valueCount += 1;
        }
      }
      if (valueCount > 1) {
        return {
          ok: false,
          kind: 'select',
          id: op.id,
          label: op.label,
          result: { status: 'duplicate_value', count: valueCount },
        };
      }
      if (Date.now() >= deadline) {
        return { ok: false, kind: 'deadline_exceeded', deadlineAt: deadline };
      }
      el.selectedIndex = matchIndex;
      if (
        el.selectedIndex !== matchIndex ||
        optionLabel(el.options[el.selectedIndex]) !== op.label
      ) {
        return {
          ok: false,
          kind: 'select',
          id: op.id,
          label: op.label,
          result: { status: 'selection_failed' },
        };
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      const live = document.getElementById(op.id);
      if (!(live instanceof HTMLSelectElement) || live !== el) {
        return {
          ok: false,
          kind: 'select',
          id: op.id,
          label: op.label,
          result: { status: 'control_replaced' },
        };
      }
      if (isControlDisabled(live)) {
        return {
          ok: false,
          kind: 'select',
          id: op.id,
          label: op.label,
          result: { status: 'disabled_after_change' },
        };
      }
      const after = live.options[live.selectedIndex];
      if (!after || optionLabel(after) !== op.label || isOptionDisabled(after)) {
        return {
          ok: false,
          kind: 'select',
          id: op.id,
          label: op.label,
          result: { status: 'selection_changed' },
        };
      }
      return { ok: true, value: null };
    },
    { op: write, deadline: startDeadlineAt },
    budget,
  );
  if (outcome.ok) {
    return outcome.value;
  }
  if (outcome.kind === 'deadline_exceeded') {
    throw new DkCloudTimeoutError(
      'Deadline exceeded immediately before form field change in browser.',
      { deadlineAt: outcome.deadlineAt, action: budget.action },
    );
  }
  if (outcome.kind === 'missing') {
    throw new DkCloudIncompleteReadError(
      `${write.kind === 'checkbox' ? 'Checkbox' : 'Input'} "#${outcome.id}" not found.`,
      { id: outcome.id },
    );
  }
  if (outcome.kind === 'missing_ids') {
    throw new DkCloudIncompleteReadError(
      `Missing required holiday selector(s) on ${screen ?? 'page'}: ${outcome.ids.join(', ')}.`,
      { missingIds: outcome.ids, screen },
    );
  }
  if (outcome.kind === 'missing_relay') {
    throw new DkCloudIncompleteReadError(
      `Relay code "${outcome.relayCode}" not found on ${screen ?? 'RelayControl.aspx'}.`,
      { relayCode: outcome.relayCode },
    );
  }
  throwSelectCheckError(outcome.result, outcome.id, outcome.label, screen);
}

/**
 * Selects an `<option>` by exact trimmed visible `label` (index only, without reassigning `.value`),
 * refuses effectively disabled controls/options/fieldsets and duplicate labels or values,
 * dispatches `input` and `change`, then re-verifies the live control is still present, enabled,
 * and showing the intended label.
 */
export async function setSelectByLabel(
  page: Page,
  id: string,
  label: string,
  screen?: string,
  budget: PageBudget = {
    timeoutMs: DEFAULT_TIMEOUT_MS,
    action: `selecting "${label}" in "#${id}"`,
  },
): Promise<void> {
  await writeFormControl(page, { kind: 'select', id, label }, budget, screen);
}

/**
 * Sets an HTML input/select value and fires `input` and `change` events.
 * Throws {@link DkCloudIncompleteReadError} if the target element does not exist.
 */
export async function setInputValue(
  page: Page,
  id: string,
  value: string,
  budget: PageBudget = { timeoutMs: DEFAULT_TIMEOUT_MS, action: `setting input "#${id}"` },
): Promise<void> {
  await writeFormControl(page, { kind: 'input', id, value }, budget);
}

/**
 * Sets a checkbox's `checked` state and dispatches `input` and `change` events when changed.
 * Throws {@link DkCloudIncompleteReadError} if the target element does not exist.
 */
export async function setCheckboxValue(
  page: Page,
  id: string,
  checked: boolean,
  budget: PageBudget = { timeoutMs: DEFAULT_TIMEOUT_MS, action: `setting checkbox "#${id}"` },
): Promise<void> {
  await writeFormControl(page, { kind: 'checkbox', id, checked }, budget);
}

/**
 * Validates that a direct download/export HTTP response stayed on the expected origin,
 * did not redirect to a login page, and returned one of the allowed content types.
 */
export function assertSafeExportResponse(
  response: {
    ok(): boolean;
    status(): number;
    url(): string;
    headers(): Record<string, string>;
  },
  baseUrl: string,
  allowedContentTypes: string[],
): void {
  const status = response.status();
  if (status >= 300 && status < 400) {
    throw new DkCloudSessionExpiredError(
      `Export request unexpectedly redirected (HTTP ${status}).`,
      { status },
    );
  }
  if (!response.ok()) {
    throw new DkCloudTransportError(`Export request returned HTTP ${status}.`, { status });
  }
  const expectedOrigin = new URL(baseUrl).origin;
  const responseOrigin = new URL(response.url()).origin;
  if (responseOrigin !== expectedOrigin) {
    throw new DkCloudTransportError(
      `Export response origin mismatch (expected ${expectedOrigin}, got ${responseOrigin}).`,
    );
  }
  if (isLoginUrl(response.url())) {
    throw new DkCloudSessionExpiredError('Export request returned the login page.');
  }
  const headers = response.headers();
  const contentType = (headers['content-type'] ?? headers['Content-Type'] ?? '').toLowerCase();
  if (!allowedContentTypes.some((allowed) => contentType.includes(allowed.toLowerCase()))) {
    throw new DkCloudTransportError(
      `Export request returned unexpected Content-Type: "${contentType || 'missing'}".`,
      { contentType },
    );
  }
}
