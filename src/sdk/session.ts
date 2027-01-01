/**
 * @module sdk/session
 * Playwright browser launch, isolated context routing, authentication, and cached session state.
 */

import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  chromium,
  errors,
  type Browser,
  type BrowserContext,
  type BrowserServer,
  type Page,
} from 'playwright-core';
import {
  clearUpdateWarning,
  isLoginUrl,
  isPageUnusable,
  raceWithDeadline,
  reloadEntrySystemsPage,
  waitForAsyncPostBack,
} from './dom-helpers.ts';
import {
  DkCloudAuthError,
  DkCloudBusyError,
  DkCloudError,
  DkCloudSessionExpiredError,
  DkCloudTimeoutError,
  DkCloudTransportError,
  DkCloudValidationError,
} from './errors.ts';
import {
  browserNewContext,
  contextNewPage,
  contextRoute,
  locatorCount,
  locatorTextContent,
  markPageUnusable,
  pageClick,
  pageEvaluate,
  pageFill,
  pageGoto,
  pageWaitForFunction,
  pageWaitForSelector,
  type PageBudget,
} from './page-io.ts';
import { PRODUCTION_PORTAL_CONTRACT, type PortalContract } from './portal-contract.ts';
import type { DirectoryTab, DoorKingLoginOptions, SessionContext } from './types.ts';

/** Browser handle paired with its Playwright {@link BrowserServer} for bounded termination. */
export interface ManagedBrowser {
  browser: Browser;
  process(): ChildProcess;
  close(): Promise<void>;
  kill(): Promise<void>;
  /** Resolves only once the underlying Chromium process has exited. */
  waitForExit(): Promise<void>;
}

const DEFAULT_DISPOSAL_TIMEOUT_MS = 10_000;

function hasProcessExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

async function waitForProcessExit(proc: ChildProcess, deadlineAt: number): Promise<void> {
  if (hasProcessExited(proc)) {
    return;
  }
  await raceWithDeadline(
    once(proc, 'exit'),
    deadlineAt,
    'Timed out waiting for Chromium process to exit.',
    { pid: proc.pid ?? null },
  );
}

/** Force-terminates a Playwright {@link BrowserServer} process and resolves only once it has exited. */
export async function killBrowserServer(server: BrowserServer): Promise<void> {
  const proc = server.process();
  if (hasProcessExited(proc)) {
    return;
  }
  try {
    await raceWithDeadline(
      server.kill(),
      Date.now() + 5_000,
      'BrowserServer.kill() did not complete within 5000ms.',
      { pid: proc.pid ?? null },
    );
  } catch {
    if (!hasProcessExited(proc)) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Process may have exited between check and signal.
      }
    }
  }
  if (!hasProcessExited(proc)) {
    await waitForProcessExit(proc, Date.now() + 5_000);
  }
}

function buildChromiumLaunchOptions(
  options?: LaunchBrowserOptions,
): Parameters<typeof chromium.launchServer>[0] {
  const extraArgs = options?.launchArgs ?? [];
  if (extraArgs.some((arg) => arg.startsWith('--host-resolver-rules'))) {
    throw new DkCloudValidationError(
      'Custom --host-resolver-rules flags are not allowed; configure baseUrl instead.',
    );
  }
  const resolverArg = buildHostResolverRulesArg(normalizeBaseUrl(options?.baseUrl));
  const launchOptions: NonNullable<Parameters<typeof chromium.launchServer>[0]> = {
    headless: options?.headless ?? true,
    chromiumSandbox: options?.sandbox ?? true,
    ignoreDefaultArgs: ['--disable-dev-shm-usage'],
    // The process owner settles in-flight writes and logs out before closing the browser.
    // Playwright's defaults would kill Chromium as soon as the signal arrives.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    args: [resolverArg, ...extraArgs],
  };
  if (options?.executablePath !== undefined) {
    launchOptions.executablePath = options.executablePath;
  } else if (options?.channel !== undefined) {
    launchOptions.channel = options.channel;
  }
  return launchOptions;
}

/** Options accepted by {@link DoorKingSession.login}. */
export interface SessionLoginOptions extends DoorKingLoginOptions {
  /** Portal contract override (defaults to {@link PRODUCTION_PORTAL_CONTRACT}). */
  contract?: PortalContract;
}

/** Default DoorKing DK Cloud portal origin. */
export const DEFAULT_BASE_URL = 'https://access.doorking.com';

const DEFAULT_TIMEOUT_MS = 30_000;

const JQUERY_CDN_HOST = 'ajax.googleapis.com';
const JQUERY_CDN_ORIGIN = `https://${JQUERY_CDN_HOST}`;
const JQUERY_CDN_PATH_PREFIX = '/ajax/libs/jquery';

/** Options accepted by {@link DoorKingSession.launchBrowser}. */
export interface LaunchBrowserOptions {
  /** Configured portal base URL used to derive `--host-resolver-rules` (default: {@link DEFAULT_BASE_URL}). */
  baseUrl?: string;
  headless?: boolean;
  channel?: string;
  executablePath?: string;
  launchArgs?: string[];
  /** Enable Chromium OS sandbox (default: `true`; never adds `--no-sandbox`). */
  sandbox?: boolean;
}

/** Options accepted by {@link DoorKingSession.createContext}. */
export interface CreateContextOptions {
  baseUrl?: string;
  timeoutMs?: number;
  deadlineAt?: number;
  signal?: AbortSignal;
  /** Called if `newContext()` times out or closing the context after a failed `route()` times out. */
  onBrowserWedged?: () => void;
}

/** Options accepted by {@link DoorKingSession.loginOnContext}. */
export interface LoginOnContextOptions {
  username: string;
  password: string;
  baseUrl?: string;
  timeoutMs?: number;
  ownsBrowser?: boolean;
  browser: Browser;
  /** Portal contract override (defaults to {@link PRODUCTION_PORTAL_CONTRACT}). */
  contract?: PortalContract;
  /** Optional abort signal cancelling login and closing the context immediately. */
  signal?: AbortSignal;
}

function normalizeBaseUrl(raw?: string): string {
  return (raw ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
}

/**
 * Builds Chromium's `--host-resolver-rules` flag so only the configured portal
 * host and `ajax.googleapis.com` can resolve, including across HTTP redirects
 * and IP-literal targets.
 */
export function buildHostResolverRulesArg(baseUrl: string): string {
  const host = new URL(normalizeBaseUrl(baseUrl)).hostname.replace(/^\[|\]$/g, '');
  const excludes = [`EXCLUDE ${host}`];
  if (host.toLowerCase() !== JQUERY_CDN_HOST) {
    excludes.push(`EXCLUDE ${JQUERY_CDN_HOST}`);
  }
  return `--host-resolver-rules=MAP * ~NOTFOUND, ${excludes.join(', ')}`;
}

function assertPageOrigin(url: string, expectedOrigin: string, phase: string): void {
  let actualOrigin: string;
  try {
    actualOrigin = new URL(url).origin;
  } catch {
    throw new DkCloudTransportError(`Invalid page URL while ${phase}.`);
  }
  if (actualOrigin !== expectedOrigin) {
    throw new DkCloudTransportError(
      `Portal origin mismatch while ${phase} (expected ${expectedOrigin}, got ${actualOrigin}).`,
    );
  }
}

function classifyLoginError(err: unknown, timeoutMs: number): DkCloudError {
  if (
    err instanceof DkCloudAuthError ||
    err instanceof DkCloudBusyError ||
    err instanceof DkCloudTimeoutError ||
    err instanceof DkCloudTransportError
  ) {
    return err;
  }
  if (err instanceof errors.TimeoutError) {
    return new DkCloudTimeoutError(`DoorKing login timed out after ${timeoutMs}ms.`, {}, err);
  }
  return new DkCloudTransportError('DoorKing login failed due to a transport error.', {}, err);
}

/**
 * Authenticated DoorKing DK Cloud browser session with cached metadata,
 * strict origin route fencing, and clean resource teardown.
 */
export class DoorKingSession {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly contract: PortalContract;
  private readonly browser: Browser;
  private readonly managedBrowser: ManagedBrowser | null;
  private readonly context: BrowserContext;
  private readonly page: Page;
  private readonly ownsBrowser: boolean;
  private cachedSessionContext: SessionContext | null = null;
  private readonly staleDirectoryTabs = new Set<DirectoryTab>();
  private closed = false;

  private constructor(params: {
    browser: Browser;
    managedBrowser?: ManagedBrowser | null;
    context: BrowserContext;
    page: Page;
    baseUrl: string;
    timeoutMs: number;
    contract: PortalContract;
    ownsBrowser: boolean;
  }) {
    this.browser = params.browser;
    this.managedBrowser = params.managedBrowser ?? null;
    this.context = params.context;
    this.page = params.page;
    this.baseUrl = params.baseUrl;
    this.timeoutMs = params.timeoutMs;
    this.contract = params.contract;
    this.ownsBrowser = params.ownsBrowser;
  }

  /**
   * Launches headless Chromium with `chromiumSandbox: true` by default,
   * `ignoreDefaultArgs: ['--disable-dev-shm-usage']` (no `--no-sandbox`), and
   * `--host-resolver-rules` derived from `options.baseUrl` (default: {@link DEFAULT_BASE_URL}).
   * Rejects caller-supplied `--host-resolver-rules` overrides in `launchArgs`.
   */
  static async launchBrowser(options?: LaunchBrowserOptions): Promise<Browser> {
    return chromium.launch(buildChromiumLaunchOptions(options));
  }

  /**
   * Launches headless Chromium via `chromium.launchServer` so the owner retains the
   * underlying `ChildProcess` handle and can force-kill a wedged browser via `kill()`.
   */
  static async launchManagedBrowser(options?: LaunchBrowserOptions): Promise<ManagedBrowser> {
    const server = await chromium.launchServer(buildChromiumLaunchOptions(options));
    let browser: Browser;
    try {
      browser = await chromium.connect(server.wsEndpoint());
    } catch (err) {
      await killBrowserServer(server);
      throw err;
    }
    return {
      browser,
      process: () => server.process(),
      close: async () => {
        try {
          await browser.close();
        } finally {
          await server.close();
        }
      },
      kill: () => killBrowserServer(server),
      waitForExit: async () => {
        const proc = server.process();
        if (hasProcessExited(proc)) {
          return;
        }
        await once(proc, 'exit');
      },
    };
  }

  /**
   * Creates an isolated `BrowserContext` with service workers blocked and a strict
   * route fence allowing only `baseUrl` and `ajax.googleapis.com/ajax/libs/jquery*`.
   */
  static async createContext(
    browser: Browser,
    options?: CreateContextOptions,
  ): Promise<BrowserContext> {
    const signal = options?.signal;
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DkCloudBusyError('Context creation aborted.');
    }
    const baseOrigin = new URL(normalizeBaseUrl(options?.baseUrl)).origin;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadlineAt =
      options?.deadlineAt !== undefined
        ? Math.min(options.deadlineAt, Date.now() + timeoutMs)
        : Date.now() + timeoutMs;

    let context: BrowserContext;
    try {
      context = await browserNewContext(
        browser,
        {
          acceptDownloads: true,
          viewport: { width: 1440, height: 900 },
          serviceWorkers: 'block',
        },
        { deadlineAt, action: 'creating browser context' },
        signal,
        () => {
          options?.onBrowserWedged?.();
        },
      );
    } catch (err) {
      if (err instanceof DkCloudTimeoutError) {
        options?.onBrowserWedged?.();
      }
      throw err;
    }

    try {
      await contextRoute(
        context,
        '**/*',
        async (route) => {
          const requestUrl = route.request().url();
          let parsed: URL;
          try {
            parsed = new URL(requestUrl);
          } catch {
            await route.abort('blockedbyclient');
            return;
          }
          if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
            await route.continue();
            return;
          }
          if (parsed.origin === baseOrigin) {
            await route.continue();
            return;
          }
          if (
            parsed.origin === JQUERY_CDN_ORIGIN &&
            parsed.pathname.startsWith(JQUERY_CDN_PATH_PREFIX)
          ) {
            await route.continue();
            return;
          }
          await route.abort('blockedbyclient');
        },
        { deadlineAt, action: 'installing context route fence' },
        signal,
      );
    } catch (err) {
      try {
        await raceWithDeadline(
          context.close(),
          Date.now() + DEFAULT_DISPOSAL_TIMEOUT_MS,
          'Timed out closing context after route installation failed.',
          {},
        );
      } catch (closeErr) {
        if (closeErr instanceof DkCloudTimeoutError) {
          options?.onBrowserWedged?.();
        }
        // Preserve original route error.
      }
      throw err;
    }

    return context;
  }

  /**
   * Logs into DK Cloud on an existing `BrowserContext` and returns a ready session.
   */
  static async loginOnContext(
    context: BrowserContext,
    options: LoginOnContextOptions,
  ): Promise<DoorKingSession> {
    const signal = options.signal;
    const throwIfAborted = (): void => {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DkCloudBusyError('Login aborted.');
      }
    };
    throwIfAborted();

    const baseUrl = normalizeBaseUrl(options.baseUrl);
    const expectedOrigin = new URL(baseUrl).origin;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const onAbort = (): void => {
      void context.close().catch(() => {
        // Best-effort close on abort; caller owns disposal tracking.
      });
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let page: Page | null = null;
    try {
      const loginDeadlineAt = Date.now() + timeoutMs;
      const loginBudget = (action: string): PageBudget => ({ deadlineAt: loginDeadlineAt, action });

      page = await contextNewPage(context, loginBudget('opening login page'));
      throwIfAborted();
      page.setDefaultTimeout(timeoutMs);

      await pageGoto(
        page,
        `${baseUrl}/`,
        { waitUntil: 'domcontentloaded' },
        loginBudget('loading the DK Cloud login page'),
      );
      throwIfAborted();
      assertPageOrigin(page.url(), expectedOrigin, 'loading the DK Cloud login page');
      await pageFill(page, '#body_txtUserID', options.username, loginBudget('filling username'));
      throwIfAborted();
      await pageFill(page, '#body_txtPassword', options.password, loginBudget('filling password'));
      throwIfAborted();

      await Promise.all([
        pageWaitForFunction(
          page,
          () => {
            if (location.pathname.toLowerCase().includes('entrysystemmanager.aspx')) {
              return true;
            }
            const err = document.getElementById('body_lblMsg')?.textContent?.trim() ?? '';
            return err.length > 0;
          },
          undefined,
          loginBudget('waiting for login response'),
        ),
        pageClick(page, '#body_btnLogin', loginBudget('clicking login button')),
      ]);
      throwIfAborted();

      assertPageOrigin(page.url(), expectedOrigin, 'completing DK Cloud login');
      if (!page.url().toLowerCase().includes('entrysystemmanager.aspx')) {
        const msgEl = page.locator('#body_lblMsg');
        const msg =
          (await locatorCount(msgEl, loginBudget('checking login message'))) > 0
            ? ((await locatorTextContent(msgEl, loginBudget('reading login message')))?.trim() ??
              '')
            : '';
        if (msg.length > 0) {
          throw new DkCloudAuthError(msg);
        }
        throw new DkCloudTransportError('Login did not reach EntrySystemManager.aspx.');
      }

      await pageWaitForSelector(
        page,
        '#hdnUser_GUID',
        { state: 'attached' },
        loginBudget('waiting for #hdnUser_GUID'),
      );
      await pageWaitForFunction(
        page,
        () =>
          Boolean(window.Sys?.WebForms?.PageRequestManager && window.$find?.('grdEntrySystemList')),
        undefined,
        loginBudget('waiting for EntrySystemManager initialization'),
      );
      throwIfAborted();

      const session = new DoorKingSession({
        browser: options.browser,
        context,
        page,
        baseUrl,
        timeoutMs,
        contract: options.contract ?? PRODUCTION_PORTAL_CONTRACT,
        ownsBrowser: options.ownsBrowser ?? false,
      });
      await session.getSessionContext(true);
      throwIfAborted();
      return session;
    } catch (err) {
      if (signal?.aborted) {
        if (page !== null) {
          markPageUnusable(page);
        }
        throw signal.reason instanceof Error
          ? signal.reason
          : new DkCloudBusyError('Login aborted.');
      }
      if (page !== null && !page.isClosed()) {
        try {
          await raceWithDeadline(
            page.close(),
            Date.now() + 5_000,
            'Timed out closing failed login page.',
            {},
          );
        } catch {
          markPageUnusable(page);
          // Preserve login error while avoiding leaked pages on the context.
        }
      }
      throw classifyLoginError(err, timeoutMs);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Launches a managed headless Chromium browser, creates an isolated context,
   * and logs into DK Cloud.
   */
  static async login(options: SessionLoginOptions): Promise<DoorKingSession> {
    const managed = await DoorKingSession.launchManagedBrowser({
      baseUrl: options.baseUrl,
      headless: options.headless,
      channel: options.channel,
      executablePath: options.executablePath,
      launchArgs: options.launchArgs,
    });
    let context: BrowserContext | undefined;
    try {
      context = await DoorKingSession.createContext(managed.browser, {
        baseUrl: options.baseUrl,
        timeoutMs: options.timeoutMs,
      });
      const session = await DoorKingSession.loginOnContext(context, {
        username: options.username,
        password: options.password,
        baseUrl: options.baseUrl,
        timeoutMs: options.timeoutMs,
        contract: options.contract,
        ownsBrowser: true,
        browser: managed.browser,
      });
      return new DoorKingSession({
        browser: managed.browser,
        managedBrowser: managed,
        context,
        page: session.page,
        baseUrl: session.baseUrl,
        timeoutMs: session.timeoutMs,
        contract: session.contract,
        ownsBrowser: true,
      });
    } catch (err) {
      const deadlineAt = Date.now() + DEFAULT_DISPOSAL_TIMEOUT_MS;
      if (context !== undefined) {
        try {
          await raceWithDeadline(context.close(), deadlineAt, 'Timed out closing context.', {});
        } catch {
          // Preserve original failure during teardown.
        }
      }
      try {
        await raceWithDeadline(managed.close(), deadlineAt, 'Timed out closing browser.', {});
      } catch {
        await managed.kill();
      }
      throw err;
    }
  }

  /** Returns the primary Playwright `Page` for this session. */
  getPage(): Page {
    return this.page;
  }

  /** Returns the underlying Playwright `BrowserContext` for this session. */
  getContext(): BrowserContext {
    return this.context;
  }

  /**
   * Returns authenticated session metadata cached per session to eliminate duplicate IPC calls.
   * Pass `forceRefresh = true` to re-read hidden inputs from the DOM.
   */
  async getSessionContext(forceRefresh = false): Promise<SessionContext> {
    if (!forceRefresh && this.cachedSessionContext !== null) {
      return this.cachedSessionContext;
    }
    const ctx = await pageEvaluate(
      this.page,
      () => {
        const val = (id: string): string =>
          (document.getElementById(id) as HTMLInputElement | null)?.value ?? '';
        return {
          userId: val('hdnUser_UserID'),
          guid: val('hdnUser_GUID'),
          timezone: val('hdnTimezone'),
          timezoneId: val('hdnTimezoneID'),
          localUser: val('hdnLocalUser').toLowerCase() === 'true',
        };
      },
      { timeoutMs: this.timeoutMs, action: 'reading session metadata' },
    );
    if (ctx.guid === '' || ctx.userId === '') {
      throw new DkCloudSessionExpiredError(
        'DK Cloud session metadata is missing (session expired or logged out).',
      );
    }
    this.cachedSessionContext = ctx;
    return ctx;
  }

  /**
   * Verifies that the portal session is still authenticated server-side by issuing a fresh
   * GET of `/EntrySystemManager.aspx`. Called only on lease acquisition/re-auth (never between
   * operation steps, because a GET clears the selected system and unsaved form fields).
   * Throws {@link DkCloudSessionExpiredError} when expired.
   */
  async ensureAuthenticated(options?: { signal?: AbortSignal }): Promise<void> {
    const signal = options?.signal;
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DkCloudBusyError('Session authentication check aborted.');
    }
    if (this.closed || this.page.isClosed()) {
      throw new DkCloudSessionExpiredError('DK Cloud session is closed.');
    }
    if (isLoginUrl(this.page.url())) {
      throw new DkCloudSessionExpiredError('DK Cloud redirected back to the login page.');
    }
    const nav = reloadEntrySystemsPage(this.page, this.baseUrl, {
      timeoutMs: this.timeoutMs,
    });
    if (signal === undefined) {
      await nav;
      this.clearDirectoryStale();
      return;
    }
    const aborted = Promise.withResolvers<never>();
    const onAbort = (): void => {
      markPageUnusable(this.page);
      void this.context.close().catch(() => {
        // Best-effort close on abort; pool disposal tracks completion.
      });
      aborted.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DkCloudBusyError('Session authentication check aborted.'),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([nav, aborted.promise]);
      this.clearDirectoryStale();
    } finally {
      signal.removeEventListener('abort', onAbort);
      nav.catch(() => {
        // Suppress late rejection after abort won the race.
      });
    }
  }

  /** Marks a directory tab (or both tabs when omitted) stale after a portal write. */
  markDirectoryStale(tab?: DirectoryTab): void {
    if (tab === undefined) {
      this.staleDirectoryTabs.add('resident');
      this.staleDirectoryTabs.add('vendor');
      return;
    }
    this.staleDirectoryTabs.add(tab);
  }

  /** Clears the stale marker for a directory tab (or both tabs after a fresh tree load). */
  clearDirectoryStale(tab?: DirectoryTab): void {
    if (tab === undefined) {
      this.staleDirectoryTabs.clear();
      return;
    }
    this.staleDirectoryTabs.delete(tab);
  }

  /** Returns `true` when the given tab (or either tab when omitted) was written since the last fresh load. */
  isDirectoryStale(tab?: DirectoryTab): boolean {
    if (tab === undefined) {
      return this.staleDirectoryTabs.size > 0;
    }
    return this.staleDirectoryTabs.has(tab);
  }

  /** Builds a query-authenticated URL for a standalone DK Cloud popup `.aspx` page. */
  async buildPopupUrl(path: string, extraParams: Record<string, string> = {}): Promise<string> {
    const session = await this.getSessionContext();
    const params = new URLSearchParams({
      user: session.userId,
      guid: session.guid,
      ...extraParams,
    });
    return `${this.baseUrl}/${path.replace(/^\/+/, '')}?${params.toString()}`;
  }

  /**
   * Logs out of DK Cloud by clicking `#imgBtnLogout` and waiting for navigation off
   * `EntrySystemManager.aspx`.
   */
  async logout(deadlineAt?: number): Promise<void> {
    if (this.closed || this.page.isClosed() || isPageUnusable(this.page)) {
      return;
    }
    this.cachedSessionContext = null;
    const effectiveDeadline =
      deadlineAt !== undefined
        ? Math.min(deadlineAt, Date.now() + Math.min(this.timeoutMs, 10_000))
        : Date.now() + Math.min(this.timeoutMs, 10_000);
    const budget: PageBudget = { deadlineAt: effectiveDeadline, action: 'logging out' };
    await clearUpdateWarning(this.page, budget);
    await waitForAsyncPostBack(this.page, () => pageClick(this.page, '#imgBtnLogout', budget), {
      timeoutMs: Math.min(this.timeoutMs, 10_000),
      deadlineAt: effectiveDeadline,
    }).catch((err: unknown) => {
      if (err instanceof DkCloudSessionExpiredError) {
        return;
      }
      throw err;
    });
    await pageWaitForFunction(
      this.page,
      () => !location.pathname.toLowerCase().includes('entrysystemmanager.aspx'),
      undefined,
      { deadlineAt: effectiveDeadline, action: 'waiting for logout navigation' },
    );
  }

  /**
   * Closes the owned page, `BrowserContext`, and (when `ownsBrowser === true`) `Browser`
   * under one shared disposal deadline.
   */
  async close(deadlineAt?: number): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.cachedSessionContext = null;
    const effectiveDeadline = deadlineAt ?? Date.now() + DEFAULT_DISPOSAL_TIMEOUT_MS;
    if (!this.page.isClosed()) {
      try {
        await raceWithDeadline(
          this.page.close(),
          effectiveDeadline,
          'Timed out closing session page.',
          { deadlineAt: effectiveDeadline },
        );
      } catch (err) {
        markPageUnusable(this.page);
        if (err instanceof DkCloudTimeoutError) {
          throw err;
        }
      }
    }
    try {
      await raceWithDeadline(
        this.context.close(),
        effectiveDeadline,
        'Timed out closing session context.',
        { deadlineAt: effectiveDeadline },
      );
    } catch (err) {
      markPageUnusable(this.page);
      if (this.ownsBrowser) {
        await this.closeOwnedBrowser(effectiveDeadline);
      }
      throw err;
    }
    if (this.ownsBrowser) {
      await this.closeOwnedBrowser(effectiveDeadline);
    }
  }

  private async closeOwnedBrowser(deadlineAt: number): Promise<void> {
    try {
      await raceWithDeadline(
        this.managedBrowser !== null ? this.managedBrowser.close() : this.browser.close(),
        deadlineAt,
        'Timed out closing owned browser.',
        { deadlineAt },
      );
    } catch (err) {
      if (this.managedBrowser !== null) {
        await this.managedBrowser.kill();
        return;
      }
      throw err;
    }
  }
}
