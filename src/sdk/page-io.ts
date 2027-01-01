/**
 * @module sdk/page-io
 * Bounded Playwright Page, Frame, Locator, and ElementHandle access boundary.
 *
 * Every Playwright IPC call in `src/**` must flow through this module (enforced by ESLint).
 * Each call requires an explicit deadline or timeout budget, races it, and marks the page
 * unusable on timeout so a stalled page is never accessed again.
 */

import {
  errors,
  type Browser,
  type BrowserContext,
  type Dialog,
  type Download,
  type ElementHandle,
  type Locator,
  type Page,
  type Response,
} from 'playwright-core';
import { DkCloudError, DkCloudTimeoutError, DkCloudTransportError } from './errors.ts';

/** Explicit deadline or per-call timeout budget required by every bounded page operation. */
export type PageBudget =
  | {
      deadlineAt: number;
      timeoutMs?: number;
      action?: string;
      /** Mark the page unusable even if `deadlineAt` elapsed before starting (post-dispatch reads). */
      markOnPreExpiry?: boolean;
    }
  | {
      deadlineAt?: undefined;
      timeoutMs: number;
      action?: string;
      markOnPreExpiry?: boolean;
    };

// Pages whose navigation, evaluation, or teardown timed out; no further IPC calls may run on them.
const unusablePages = new WeakSet<Page>();

/** Returns `true` after a page times out or stalls during teardown and must not be accessed again. */
export function isPageUnusable(page: Page): boolean {
  return unusablePages.has(page);
}

/** Marks `page` permanently unusable so no further Playwright calls run against it. */
export function markPageUnusable(page: Page): void {
  unusablePages.add(page);
}

/** Formats a URL down to `origin + pathname`, hiding query parameters and credentials. */
export function safeUrlPath(url: string): string {
  if (url === '') {
    return '';
  }
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '';
  }
}

/** Throws {@link DkCloudTransportError} when `page` has already been marked unusable. */
export function assertPageUsable(page: Page): void {
  if (unusablePages.has(page)) {
    throw new DkCloudTransportError(
      'Page is unusable after a previous timeout or stalled teardown; discard this session.',
      { url: page.isClosed() ? '' : safeUrlPath(page.url()), reason: 'page_unusable' },
    );
  }
}

/** Throws {@link DkCloudTimeoutError} when `deadlineAt` has already elapsed. */
export function assertWithinDeadline(deadlineAt: number | undefined, action: string): void {
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    throw new DkCloudTimeoutError(`Deadline exceeded before ${action}.`, {
      action,
      deadlineAt,
    });
  }
}

/** Returns remaining milliseconds before `deadlineAt`, clamped to `[1, fallbackMs]`. */
export function remainingTimeoutMs(deadlineAt: number | undefined, fallbackMs: number): number {
  if (deadlineAt === undefined) {
    return fallbackMs;
  }
  return Math.max(1, Math.min(fallbackMs, deadlineAt - Date.now()));
}

/** Races `promise` against `deadlineAt`, rejecting with {@link DkCloudTimeoutError} on expiry. */
export async function raceWithDeadline<T>(
  promise: Promise<T>,
  deadlineAt: number,
  message: string,
  details: Record<string, unknown>,
): Promise<T> {
  const remaining = Math.max(1, deadlineAt - Date.now());
  const { promise: timeoutPromise, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    void promise.then(
      () => undefined,
      () => undefined,
    );
    reject(new DkCloudTimeoutError(message, details));
  }, remaining);
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Races `promise` against an optional `AbortSignal`, swallowing late rejections if aborted. */
export async function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    void promise.then(
      () => undefined,
      () => undefined,
    );
    throw signal.reason instanceof Error
      ? signal.reason
      : new DkCloudTransportError('Page operation aborted.');
  }
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = (): void => {
    void promise.then(
      () => undefined,
      () => undefined,
    );
    reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DkCloudTransportError('Page operation aborted.'),
    );
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Computes the effective epoch-ms deadline from a {@link PageBudget}. */
export function resolvePageDeadline(budget: PageBudget): number {
  if (budget.deadlineAt !== undefined && budget.timeoutMs !== undefined) {
    return Math.min(budget.deadlineAt, Date.now() + budget.timeoutMs);
  }
  if (budget.deadlineAt !== undefined) {
    return budget.deadlineAt;
  }
  return Date.now() + budget.timeoutMs;
}

/**
 * Runs a Playwright IPC operation against `page` under a strict deadline.
 * Rejects immediately if `page` is already unusable, checks deadline expiry before invoking `fn`
 * (without poisoning a healthy page unless `markOnPreExpiry` is set), races `fn` against the
 * deadline (and optional `signal`), and marks `page` unusable on timeout.
 */
export async function runBoundedPageOp<T>(
  page: Page,
  budget: PageBudget,
  fn: (timeoutMs: number, deadlineAt: number) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  assertPageUsable(page);
  const action = budget.action ?? 'page operation';
  const deadlineAt = resolvePageDeadline(budget);
  if (Date.now() >= deadlineAt) {
    if (budget.markOnPreExpiry) {
      unusablePages.add(page);
    }
    throw new DkCloudTimeoutError(`Deadline exceeded before ${action}.`, {
      action,
      deadlineAt,
      url: page.isClosed() ? '' : safeUrlPath(page.url()),
    });
  }
  const timeoutMs = Math.max(1, deadlineAt - Date.now());
  try {
    const work = fn(timeoutMs, deadlineAt);
    const raced = raceWithDeadline(
      work,
      deadlineAt,
      `Timed out during ${action} (${timeoutMs}ms).`,
      {
        action,
        deadlineAt,
        timeoutMs,
        url: page.isClosed() ? '' : safeUrlPath(page.url()),
      },
    );
    return await raceWithSignal(raced, signal);
  } catch (err) {
    if (err instanceof DkCloudTimeoutError) {
      unusablePages.add(page);
      throw err;
    }
    if (err instanceof errors.TimeoutError) {
      unusablePages.add(page);
      throw new DkCloudTimeoutError(
        `Timed out during ${action} (${timeoutMs}ms).`,
        {
          action,
          deadlineAt,
          timeoutMs,
          url: page.isClosed() ? '' : safeUrlPath(page.url()),
        },
        err,
      );
    }
    throw err;
  }
}

/** Evaluates a browser function on `page` under a required {@link PageBudget}. */
export async function pageEvaluate<R>(
  page: Page,
  pageFunction: () => R | Promise<R>,
  budget: PageBudget,
  signal?: AbortSignal,
): Promise<R>;
export async function pageEvaluate<R, Arg, FnArg = Arg>(
  page: Page,
  pageFunction: (arg: FnArg) => R | Promise<R>,
  arg: Arg,
  budget: PageBudget,
  signal?: AbortSignal,
): Promise<R>;
export async function pageEvaluate<R, Arg, FnArg = Arg>(
  page: Page,
  pageFunction: ((arg: FnArg) => R | Promise<R>) | (() => R | Promise<R>),
  argOrBudget: Arg | PageBudget,
  maybeBudget?: PageBudget | AbortSignal,
  maybeSignal?: AbortSignal,
): Promise<R> {
  if (maybeBudget !== undefined && !(maybeBudget instanceof AbortSignal)) {
    const arg = argOrBudget as Arg;
    return runBoundedPageOp(
      page,
      maybeBudget,
      () => page.evaluate(pageFunction as (a: unknown) => R | Promise<R>, arg),
      maybeSignal,
    );
  }
  const budget = argOrBudget as PageBudget;
  const signal = maybeBudget instanceof AbortSignal ? maybeBudget : undefined;
  return runBoundedPageOp(
    page,
    budget,
    () => page.evaluate<R>(pageFunction as () => R | Promise<R>),
    signal,
  );
}

/** Navigates `page` to `url` under a required {@link PageBudget}. */
export async function pageGoto(
  page: Page,
  url: string,
  options: Omit<NonNullable<Parameters<Page['goto']>[1]>, 'timeout'> | undefined,
  budget: PageBudget,
): Promise<Response | null> {
  try {
    return await runBoundedPageOp(page, budget, (timeoutMs) =>
      page.goto(url, { ...options, timeout: timeoutMs }),
    );
  } catch (err) {
    if (err instanceof DkCloudError) {
      throw err;
    }
    throw new DkCloudTransportError(
      `Navigation failed during ${budget.action}.`,
      { action: budget.action, url: safeUrlPath(url) },
      err,
    );
  }
}

/** Waits for `selector` on `page` under a required {@link PageBudget}. */
export function pageWaitForSelector(
  page: Page,
  selector: string,
  options: Omit<NonNullable<Parameters<Page['waitForSelector']>[1]>, 'timeout'> | undefined,
  budget: PageBudget,
): Promise<ElementHandle<SVGElement | HTMLElement> | null> {
  return runBoundedPageOp(page, budget, (timeoutMs) =>
    page.waitForSelector(selector, { ...options, timeout: timeoutMs }),
  );
}

/** Waits for `pageFunction` to return a truthy value under a required {@link PageBudget}. */
export function pageWaitForFunction<Arg = undefined>(
  page: Page,
  pageFunction: Parameters<Page['waitForFunction']>[0],
  arg: Arg,
  budget: PageBudget,
): Promise<void> {
  return runBoundedPageOp(page, budget, async (timeoutMs) => {
    await page.waitForFunction(pageFunction, arg, { timeout: timeoutMs });
  });
}

/** Waits for a `download` event on `page` under a required {@link PageBudget}. */
export function pageWaitForDownload(page: Page, budget: PageBudget): Promise<Download> {
  return runBoundedPageOp(page, budget, (timeoutMs) =>
    page.waitForEvent('download', { timeout: timeoutMs }),
  );
}

/** Waits for a matching HTTP response on `page` under a required {@link PageBudget}. */
export function pageWaitForResponse(
  page: Page,
  predicate: (response: Response) => boolean | Promise<boolean>,
  budget: PageBudget,
): Promise<Response> {
  return runBoundedPageOp(page, budget, (timeoutMs) =>
    page.waitForResponse(predicate, { timeout: timeoutMs }),
  );
}

/** Fills an input matched by `selector` on `page` under a required {@link PageBudget}. */
export function pageFill(
  page: Page,
  selector: string,
  value: string,
  budget: PageBudget,
): Promise<void> {
  return runBoundedPageOp(page, budget, (timeoutMs) =>
    page.fill(selector, value, { timeout: timeoutMs }),
  );
}

/** Selects option(s) on a `<select>` matched by `selector` under a required {@link PageBudget}. */
export function pageSelectOption(
  page: Page,
  selector: string,
  values: Parameters<Page['selectOption']>[1],
  budget: PageBudget,
): Promise<string[]> {
  return runBoundedPageOp(page, budget, (timeoutMs) =>
    page.selectOption(selector, values, { timeout: timeoutMs }),
  );
}

/** Clicks `selector` on `page` under a required {@link PageBudget}. */
export function pageClick(
  page: Page,
  selector: string,
  budget: PageBudget,
  options?: Omit<NonNullable<Parameters<Page['click']>[1]>, 'timeout'>,
): Promise<void> {
  return runBoundedPageOp(page, budget, (timeoutMs) =>
    page.click(selector, { ...options, timeout: timeoutMs }),
  );
}

/** Clicks `locator` under a required {@link PageBudget}. */
export function locatorClick(
  locator: Locator,
  budget: PageBudget,
  options?: Omit<NonNullable<Parameters<Locator['click']>[0]>, 'timeout'>,
): Promise<void> {
  const page = locator.page();
  return runBoundedPageOp(page, budget, (timeoutMs) =>
    locator.click({ ...options, timeout: timeoutMs }),
  );
}

/** Counts elements matching `locator` under a required {@link PageBudget}. */
export function locatorCount(locator: Locator, budget: PageBudget): Promise<number> {
  const page = locator.page();
  return runBoundedPageOp(page, budget, () => locator.count());
}

/** Checks whether `locator` is visible under a required {@link PageBudget}. */
export function locatorIsVisible(locator: Locator, budget: PageBudget): Promise<boolean> {
  const page = locator.page();
  return runBoundedPageOp(page, budget, () => locator.isVisible());
}

/** Checks whether `locator` is disabled under a required {@link PageBudget}. */
export function locatorIsDisabled(locator: Locator, budget: PageBudget): Promise<boolean> {
  const page = locator.page();
  return runBoundedPageOp(page, budget, (timeoutMs) => locator.isDisabled({ timeout: timeoutMs }));
}

/** Checks whether `locator` is checked under a required {@link PageBudget}. */
export function locatorIsChecked(locator: Locator, budget: PageBudget): Promise<boolean> {
  const page = locator.page();
  return runBoundedPageOp(page, budget, (timeoutMs) => locator.isChecked({ timeout: timeoutMs }));
}

/** Reads an attribute from `locator` under a required {@link PageBudget}. */
export function locatorGetAttribute(
  locator: Locator,
  name: string,
  budget: PageBudget,
): Promise<string | null> {
  const page = locator.page();
  return runBoundedPageOp(page, budget, (timeoutMs) =>
    locator.getAttribute(name, { timeout: timeoutMs }),
  );
}

/** Reads `textContent` from `locator` under a required {@link PageBudget}. */
export function locatorTextContent(locator: Locator, budget: PageBudget): Promise<string | null> {
  const page = locator.page();
  return runBoundedPageOp(page, budget, (timeoutMs) => locator.textContent({ timeout: timeoutMs }));
}

/** Scrolls `locator` into view under a required {@link PageBudget}. */
export function locatorScrollIntoViewIfNeeded(locator: Locator, budget: PageBudget): Promise<void> {
  const page = locator.page();
  return runBoundedPageOp(page, budget, (timeoutMs) =>
    locator.scrollIntoViewIfNeeded({ timeout: timeoutMs }),
  );
}

/** Resolves an `ElementHandle` from `locator` under a required {@link PageBudget}. */
export function locatorElementHandle(
  locator: Locator,
  budget: PageBudget,
): Promise<ElementHandle<SVGElement | HTMLElement> | null> {
  const page = locator.page();
  return runBoundedPageOp(page, budget, (timeoutMs) =>
    locator.elementHandle({ timeout: timeoutMs }),
  );
}

/** Disposes an `ElementHandle` under a bounded timeout without poisoning the page on close. */
export async function elementHandleDispose(
  page: Page,
  handle: ElementHandle<Element>,
  budget: PageBudget,
): Promise<void> {
  const action = budget.action ?? 'disposing element handle';
  const deadlineAt = resolvePageDeadline(budget);
  if (Date.now() >= deadlineAt) {
    throw new DkCloudTimeoutError(`Deadline exceeded before ${action}.`, {
      action,
      deadlineAt,
      url: page.isClosed() ? '' : safeUrlPath(page.url()),
    });
  }
  await raceWithDeadline(handle.dispose(), deadlineAt, `Timed out during ${action}.`, {
    action,
    deadlineAt,
    url: page.isClosed() ? '' : safeUrlPath(page.url()),
  });
}

/** Accepts a portal dialog under a required {@link PageBudget}, retiring the page on timeout. */
export function dialogAccept(page: Page, dialog: Dialog, budget: PageBudget): Promise<void> {
  return runBoundedPageOp(page, budget, () => dialog.accept());
}

/** Dismisses a portal dialog under a required {@link PageBudget}, retiring the page on timeout. */
export function dialogDismiss(page: Page, dialog: Dialog, budget: PageBudget): Promise<void> {
  return runBoundedPageOp(page, budget, () => dialog.dismiss());
}

/**
 * Calls `browser.newContext()` under a required {@link PageBudget}.
 * If the call resolves after timeout expiry, closes the orphaned context best-effort.
 */
export async function browserNewContext(
  browser: Browser,
  options: Parameters<Browser['newContext']>[0],
  budget: PageBudget,
  signal?: AbortSignal,
  onPendingAbort?: () => void,
): Promise<BrowserContext> {
  const action = budget.action ?? 'creating browser context';
  const deadlineAt = resolvePageDeadline(budget);
  assertWithinDeadline(deadlineAt, action);
  const timeoutMs = Math.max(1, deadlineAt - Date.now());
  let settled = false;
  const work = browser.newContext(options);
  work.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  try {
    return await raceWithSignal(
      raceWithDeadline(work, deadlineAt, `Timed out during ${action} (${timeoutMs}ms).`, {
        action,
        deadlineAt,
        timeoutMs,
      }),
      signal,
    );
  } catch (err) {
    if (!settled) {
      onPendingAbort?.();
    }
    void work.then(
      (lateContext) => lateContext.close().catch(() => undefined),
      () => undefined,
    );
    throw err;
  }
}

/** Installs a Playwright route handler on `context` under a required {@link PageBudget}. */
export async function contextRoute(
  context: BrowserContext,
  url: Parameters<BrowserContext['route']>[0],
  handler: Parameters<BrowserContext['route']>[1],
  budget: PageBudget,
  signal?: AbortSignal,
): Promise<void> {
  const action = budget.action ?? 'installing context route';
  const deadlineAt = resolvePageDeadline(budget);
  assertWithinDeadline(deadlineAt, action);
  const timeoutMs = Math.max(1, deadlineAt - Date.now());
  await raceWithSignal(
    raceWithDeadline(
      context.route(url, handler),
      deadlineAt,
      `Timed out during ${action} (${timeoutMs}ms).`,
      { action, deadlineAt, timeoutMs },
    ),
    signal,
  );
}

/**
 * Calls `context.newPage()` under a required {@link PageBudget}.
 * If the call resolves after timeout expiry, marks the orphaned page unusable and closes it.
 */
export async function contextNewPage(context: BrowserContext, budget: PageBudget): Promise<Page> {
  const action = budget.action ?? 'opening page';
  const deadlineAt = resolvePageDeadline(budget);
  assertWithinDeadline(deadlineAt, action);
  const timeoutMs = Math.max(1, deadlineAt - Date.now());
  const work = context.newPage();
  try {
    return await raceWithDeadline(
      work,
      deadlineAt,
      `Timed out during ${action} (${timeoutMs}ms).`,
      { action, deadlineAt, timeoutMs },
    );
  } catch (err) {
    if (err instanceof DkCloudTimeoutError) {
      void work.then(
        (latePage) => {
          markPageUnusable(latePage);
          return latePage.close().catch(() => undefined);
        },
        () => undefined,
      );
    }
    throw err;
  }
}
