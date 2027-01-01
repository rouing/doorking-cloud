/**
 * @module server/session-pool
 * Shared-browser Chromium pool with single-flight crash recovery, per-account
 * FIFO serialization, single-owner leases, hard slot cap backed by a lease set,
 * FIFO eviction handoff, idle TTL/LRU eviction, warm-session authentication
 * checks, and tracked disposal.
 */

import { createHash } from 'node:crypto';
import type { BrowserContext } from 'playwright-core';
import { raceWithDeadline } from '../sdk/dom-helpers.ts';
import {
  DkCloudBusyError,
  DkCloudSessionExpiredError,
  DkCloudTimeoutError,
} from '../sdk/errors.ts';
import type { AdmitLeaseOptions, LeaseDisposition, SessionLease } from '../sdk/operations.ts';
import { DEFAULT_BASE_URL, DoorKingSession, type ManagedBrowser } from '../sdk/session.ts';
import type { DkCloudCredentials } from '../sdk/types.ts';

/** Default maximum number of concurrent pooled portal sessions. */
export const DEFAULT_MAX_SESSIONS = 8;

/** Default idle timeout before an unleased pooled session is closed (10 minutes). */
export const DEFAULT_SESSION_IDLE_MS = 600_000;

/** Shared disposal deadline covering logout, page close, and context close. */
export const DEFAULT_DISPOSAL_TIMEOUT_MS = 10_000;

/** Outer graceful shutdown deadline, kept below the 330 s container stop grace. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 300_000;

/** Default wait budget for acquiring a pool slot or per-account lock. */
const DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000;

/** Cap for portal logout inside the shared disposal deadline so healthy contexts still close cleanly. */
const DEFAULT_LOGOUT_TIMEOUT_MS = 5_000;

/** Minimal session contract required by {@link SessionPool}. */
export interface ManagedSession {
  ensureAuthenticated(options?: { signal?: AbortSignal }): Promise<void>;
  logout(deadlineAt?: number): Promise<void>;
  close(deadlineAt?: number): Promise<void>;
}

/** Minimal browser handle contract allowing deterministic unit testing. */
export interface PoolBrowser<TSession extends ManagedSession> {
  isConnected(): boolean;
  onDisconnected(listener: () => void): void;
  close(): Promise<void>;
  /** Force-terminates the underlying browser process and resolves only once it has exited. */
  kill?(): Promise<void>;
  /** Resolves only once the underlying browser process has exited. */
  waitForExit?(): Promise<void>;
  login(credentials: DkCloudCredentials, options?: { signal?: AbortSignal }): Promise<TSession>;
}

/** Diagnostic callback receiving only static event labels and error class names. */
export type SessionPoolDiagnosticFn = (event: string, errorName: string) => void;

/** Configuration accepted by {@link SessionPool}. */
export interface SessionPoolOptions<TSession extends ManagedSession = DoorKingSession> {
  /** Configured portal origin (validated as `https:` or loopback `http:`). */
  baseUrl?: string;
  maxSessions?: number;
  idleMs?: number;
  acquireTimeoutMs?: number;
  disposalTimeoutMs?: number;
  browserCloseTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  launchBrowser: () => Promise<PoolBrowser<TSession>>;
  now?: () => number;
  onDiagnostic?: SessionPoolDiagnosticFn;
}

/** Live pool metrics surfaced on `GET /health`. */
export interface SessionPoolStats {
  activeSessions: number;
  maxSessions: number;
  browserConnected: boolean;
}

type LeaseState = 'slot' | 'session' | 'released';

interface PoolEntry<TSession extends ManagedSession> {
  sessionKey: string;
  session: TSession;
  browserGeneration: number;
  lastUsedAt: number;
  leasedBy: LeaseRecord<TSession> | null;
  dead: boolean;
  disposed: boolean;
}

interface LeaseRecord<TSession extends ManagedSession> {
  credentials: DkCloudCredentials;
  sessionKey: string;
  deadlineAt: number | undefined;
  abortController: AbortController;
  detachSignal: () => void;
  state: LeaseState;
  entry: PoolEntry<TSession> | null;
  authenticated: boolean;
  openPromise: Promise<TSession> | null;
  releaseRequested: boolean;
  releaseDisposition: LeaseDisposition;
  finalized: boolean;
  releaseAccountLock: () => void;
}

interface QueueWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  settled: boolean;
}

interface CapacityWaiter<TSession extends ManagedSession> extends QueueWaiter {
  lease: LeaseRecord<TSession>;
}

interface AccountLock {
  held: boolean;
  queue: QueueWaiter[];
}

function getErrorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * Validates `CLOUD_BASE_URL` at startup.
 * Permits only bare `https:` origins or loopback `http:` origins without credentials, path, query, or fragment.
 */
export function validateCloudBaseUrl(raw: string | undefined): string {
  const trimmed = raw?.trim();
  const candidate = trimmed === undefined || trimmed === '' ? DEFAULT_BASE_URL : trimmed;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('CLOUD_BASE_URL must be a valid URL.');
  }
  const isLoopback =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '[::1]' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(parsed.hostname);
  const allowedScheme = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopback);
  if (!allowedScheme) {
    throw new Error('CLOUD_BASE_URL must use https: or a loopback http: origin.');
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.pathname !== '/'
  ) {
    throw new Error(
      'CLOUD_BASE_URL must be a bare origin without credentials, path, query, or fragment.',
    );
  }
  return parsed.origin;
}

function computeSessionKey(normalizedUser: string, password: string, baseUrl: string): string {
  return createHash('sha256')
    .update(`${normalizedUser}\0${password}\0${baseUrl}`, 'utf8')
    .digest('hex');
}

function wrapPlaywrightBrowser(
  managed: ManagedBrowser,
  baseUrl: string,
  disposalTimeoutMs: number,
  onContextCloseTimeout?: (browserHandle: PoolBrowser<DoorKingSession>) => void,
  onDiagnostic?: SessionPoolDiagnosticFn,
): PoolBrowser<DoorKingSession> {
  const browser = managed.browser;
  const poolBrowser: PoolBrowser<DoorKingSession> = {
    isConnected: () => browser.isConnected(),
    onDisconnected: (listener) => {
      browser.on('disconnected', listener);
    },
    close: () => managed.close(),
    kill: () => managed.kill(),
    waitForExit: () => managed.waitForExit(),
    async login(
      credentials: DkCloudCredentials,
      options?: { signal?: AbortSignal },
    ): Promise<DoorKingSession> {
      const signal = options?.signal;
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DkCloudBusyError('Login aborted.');
      }
      let context: BrowserContext | null = null;
      const onAbort = (): void => {
        if (context !== null) {
          void context.close().catch(() => {
            // Best-effort close on abort; catch block below enforces bounded teardown.
          });
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        if (signal?.aborted) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new DkCloudBusyError('Login aborted.');
        }
        context = await DoorKingSession.createContext(browser, {
          baseUrl,
          signal,
          onBrowserWedged: () => {
            onContextCloseTimeout?.(poolBrowser);
          },
        });
        if (signal?.aborted) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new DkCloudBusyError('Login aborted.');
        }
        return await DoorKingSession.loginOnContext(context, {
          username: credentials.username,
          password: credentials.password,
          baseUrl,
          browser,
          ownsBrowser: false,
          signal,
        });
      } catch (error) {
        if (context !== null) {
          const deadlineAt = Date.now() + disposalTimeoutMs;
          try {
            await raceWithDeadline(
              context.close(),
              deadlineAt,
              `Context close timed out after ${disposalTimeoutMs}ms.`,
              { timeoutMs: disposalTimeoutMs },
            );
          } catch (closeError) {
            onDiagnostic?.('context_close_failed', getErrorName(closeError));
            if (closeError instanceof DkCloudTimeoutError) {
              onContextCloseTimeout?.(poolBrowser);
            }
          }
        }
        throw error;
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    },
  };
  return poolBrowser;
}

async function launchPlaywrightPoolBrowser(
  baseUrl: string,
  disposalTimeoutMs: number,
  onContextCloseTimeout?: (browserHandle: PoolBrowser<DoorKingSession>) => void,
  onDiagnostic?: SessionPoolDiagnosticFn,
): Promise<PoolBrowser<DoorKingSession>> {
  const resolvedBaseUrl = validateCloudBaseUrl(baseUrl);
  const managed = await DoorKingSession.launchManagedBrowser({
    baseUrl: resolvedBaseUrl,
    sandbox: true,
  });
  return wrapPlaywrightBrowser(
    managed,
    resolvedBaseUrl,
    disposalTimeoutMs,
    onContextCloseTimeout,
    onDiagnostic,
  );
}

/** Creates a {@link SessionPool} backed by the shared sandboxed Playwright Chromium process. */
export function createDefaultSessionPool(
  options: Omit<SessionPoolOptions<DoorKingSession>, 'launchBrowser'> = {},
): SessionPool<DoorKingSession> {
  const baseUrl = validateCloudBaseUrl(options.baseUrl);
  const disposalTimeoutMs = options.disposalTimeoutMs ?? DEFAULT_DISPOSAL_TIMEOUT_MS;
  const poolRef: { current?: SessionPool<DoorKingSession> } = {};
  const pool = new SessionPool<DoorKingSession>({
    ...options,
    baseUrl,
    disposalTimeoutMs,
    launchBrowser: () =>
      launchPlaywrightPoolBrowser(
        baseUrl,
        disposalTimeoutMs,
        (browserHandle) => {
          poolRef.current?.retireBrowserHandle(browserHandle);
        },
        options.onDiagnostic,
      ),
  });
  poolRef.current = pool;
  return pool;
}

async function disposeSession(
  session: ManagedSession,
  skipLogout: boolean,
  disposalDeadlineAt: number,
  logoutCapMs: number,
  onDiagnostic?: SessionPoolDiagnosticFn,
): Promise<{ timedOut: boolean }> {
  if (!skipLogout) {
    const logoutDeadlineAt = Math.min(disposalDeadlineAt, Date.now() + logoutCapMs);
    try {
      await raceWithDeadline(
        session.logout(logoutDeadlineAt),
        logoutDeadlineAt,
        `Session logout timed out after ${logoutCapMs}ms.`,
        { timeoutMs: logoutCapMs },
      );
    } catch (error) {
      onDiagnostic?.('session_logout_failed', getErrorName(error));
    }
  }
  try {
    await raceWithDeadline(
      session.close(disposalDeadlineAt),
      disposalDeadlineAt,
      'Session close exceeded shared disposal deadline.',
      { deadlineAt: disposalDeadlineAt },
    );
    return { timedOut: false };
  } catch (error) {
    onDiagnostic?.('session_close_failed', getErrorName(error));
    return { timedOut: error instanceof DkCloudTimeoutError };
  }
}

async function waitForBrowserExitBounded<TSession extends ManagedSession>(
  browser: PoolBrowser<TSession>,
  deadlineAt: number,
  timeoutMs: number,
): Promise<void> {
  if (browser.waitForExit === undefined) {
    return;
  }
  await raceWithDeadline(
    browser.waitForExit(),
    deadlineAt,
    `Timed out waiting for browser process exit after ${timeoutMs}ms.`,
    { timeoutMs, deadlineAt },
  );
}

async function terminateBrowserBounded<TSession extends ManagedSession>(
  browser: PoolBrowser<TSession>,
  closeDeadlineAt: number,
  killTimeoutMs: number,
  now: () => number,
  onDiagnostic?: SessionPoolDiagnosticFn,
  skipGracefulClose = false,
): Promise<boolean> {
  if (skipGracefulClose || now() >= closeDeadlineAt) {
    // Shared disposal deadline already expired; skip graceful close wait and escalate directly to kill.
    onDiagnostic?.('browser_close_failed', 'DkCloudTimeoutError');
  } else {
    try {
      await raceWithDeadline(
        browser.close(),
        closeDeadlineAt,
        'Browser close exceeded shared disposal deadline.',
        { deadlineAt: closeDeadlineAt },
      );
      await waitForBrowserExitBounded(browser, closeDeadlineAt, killTimeoutMs);
      return true;
    } catch (error) {
      onDiagnostic?.('browser_close_failed', getErrorName(error));
    }
  }
  if (browser.kill === undefined) {
    onDiagnostic?.('browser_kill_unavailable', 'NoKillHandle');
    return false;
  }
  const killDeadlineAt = now() + killTimeoutMs;
  try {
    await raceWithDeadline(
      browser.kill(),
      killDeadlineAt,
      `Browser kill timed out after ${killTimeoutMs}ms.`,
      { timeoutMs: killTimeoutMs },
    );
    await waitForBrowserExitBounded(browser, killDeadlineAt, killTimeoutMs);
    onDiagnostic?.('browser_killed', 'ProcessKilled');
    return true;
  } catch (killError) {
    onDiagnostic?.('browser_kill_failed', getErrorName(killError));
    return false;
  }
}

interface RetiredBrowserRecord<TSession extends ManagedSession> {
  browser: PoolBrowser<TSession>;
  heldSlots: Set<symbol>;
  closeDeadlineAt: number;
  skipGracefulClose: boolean;
  terminatePromise: Promise<boolean> | null;
}

/**
 * Manages warm DK Cloud `BrowserContext` sessions inside a single shared Chromium process.
 *
 * Guarantees:
 * - Hard `maxSessions` cap derived from live entries, slot-holding leases, and in-flight disposals.
 * - Single-flight Chromium relaunch on unexpected disconnect.
 * - Per-account FIFO mutex keyed by normalized username.
 * - Single-owner {@link SessionLease} handles; the pool never tracks operation IDs.
 * - FIFO slot handoff: evicting an idle session leaves the waiting caller at the front of the queue.
 * - Server-side `ensureAuthenticated()` check before reusing any warm session, with one fresh login on expiry.
 * - Tracked disposals awaited on shutdown; shutdown never hangs on idle leases.
 */
export class SessionPool<TSession extends ManagedSession = DoorKingSession> {
  private readonly baseUrl: string;
  private readonly maxSessions: number;
  private readonly idleMs: number;
  private readonly acquireTimeoutMs: number;
  private readonly disposalTimeoutMs: number;
  private readonly browserCloseTimeoutMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly launchBrowserFn: () => Promise<PoolBrowser<TSession>>;
  private readonly now: () => number;
  private readonly onDiagnostic: SessionPoolDiagnosticFn | undefined;

  private readonly entries = new Map<string, PoolEntry<TSession>>();
  private readonly accountLocks = new Map<string, AccountLock>();
  private readonly leases = new Set<LeaseRecord<TSession>>();
  private readonly slotLeases = new Set<LeaseRecord<TSession>>();
  private readonly capacityWaiters: Array<CapacityWaiter<TSession>> = [];
  private readonly drainWaiters: Array<() => void> = [];
  private readonly sessionDisposals = new Set<Promise<void>>();
  private readonly heldRetiredSlots = new Set<symbol>();
  private readonly browserDisposals = new Set<Promise<boolean>>();
  private readonly activeBrowsers = new Map<number, PoolBrowser<TSession>>();
  private readonly retiredBrowsers = new Map<number, RetiredBrowserRecord<TSession>>();
  private readonly exitedGenerations = new Set<number>();
  private readonly inFlightLoginsByGen = new Map<number, Set<LeaseRecord<TSession>>>();

  private browser: PoolBrowser<TSession> | null = null;
  private browserGeneration = 0;
  private browserLaunchPromise: Promise<PoolBrowser<TSession>> | null = null;
  private activeWorkCount = 0;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(options: SessionPoolOptions<TSession>) {
    this.baseUrl = validateCloudBaseUrl(options.baseUrl);
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.idleMs = options.idleMs ?? DEFAULT_SESSION_IDLE_MS;
    this.acquireTimeoutMs = options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
    this.disposalTimeoutMs = options.disposalTimeoutMs ?? DEFAULT_DISPOSAL_TIMEOUT_MS;
    this.browserCloseTimeoutMs = options.browserCloseTimeoutMs ?? this.disposalTimeoutMs;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.launchBrowserFn = options.launchBrowser;
    this.now = options.now ?? (() => Date.now());
    this.onDiagnostic = options.onDiagnostic;

    const intervalMs = Math.max(100, Math.min(this.idleMs, 60_000));
    this.sweepTimer = setInterval(() => {
      this.evictIdleEntries();
    }, intervalMs);
    this.sweepTimer.unref();
  }

  /** Returns live slot occupancy (live + slot-holding + disposing) and browser connectivity for `/health`. */
  getStats(): SessionPoolStats {
    return {
      activeSessions: this.occupiedSlots(),
      maxSessions: this.maxSessions,
      browserConnected: this.browser !== null && this.browser.isConnected(),
    };
  }

  /** Eagerly launches the shared Chromium process (single-flight). */
  async ensureBrowser(): Promise<PoolBrowser<TSession>> {
    this.assertNotShuttingDown();
    if (this.browser !== null && this.browser.isConnected()) {
      return this.browser;
    }
    if (this.browserLaunchPromise !== null) {
      return this.browserLaunchPromise;
    }

    const launchPromise = this.launchBrowserFn().then(
      (launched) => {
        if (this.shuttingDown) {
          this.browserLaunchPromise = null;
          void this.trackBrowserClose(launched);
          throw new DkCloudBusyError('Sidecar is shutting down.');
        }
        const generation = ++this.browserGeneration;
        this.browser = launched;
        this.activeBrowsers.set(generation, launched);
        this.browserLaunchPromise = null;
        launched.onDisconnected(() => {
          this.handleBrowserDisconnected(generation);
        });
        // Single exit observer attached once at launch releases retired slots even if a bounded kill timed out earlier.
        if (launched.waitForExit !== undefined) {
          void launched.waitForExit().then(
            () => {
              this.handleBrowserExited(generation);
            },
            () => undefined,
          );
        }
        return launched;
      },
      (error: unknown) => {
        this.browserLaunchPromise = null;
        throw error;
      },
    );

    this.browserLaunchPromise = launchPromise;
    return launchPromise;
  }

  /**
   * Acquires the per-account FIFO lock and either pins a warm session or reserves a slot,
   * returning a single-owner {@link SessionLease} without logging in.
   */
  async admit(
    credentials: DkCloudCredentials,
    options: AdmitLeaseOptions = {},
  ): Promise<SessionLease<TSession>> {
    const record = await this.admitRecord(credentials, options);
    return {
      open: (signal?: AbortSignal) => this.openLease(record, signal),
      current: () =>
        record.state === 'session' &&
        record.entry !== null &&
        !record.entry.dead &&
        record.authenticated
          ? record.entry.session
          : null,
      release: (disposition) => {
        this.releaseLeaseRecord(record, disposition);
      },
    };
  }

  /**
   * Runs `fn` with a leased pooled session under the per-account FIFO mutex.
   * When `options.allowRelogin` is `true` (safe reads only), a `DkCloudSessionExpiredError`
   * thrown by `fn` disposes the stale session, logs in once, and retries `fn` once.
   */
  async withSession<T>(
    credentials: DkCloudCredentials,
    fn: (session: TSession) => Promise<T>,
    options: { allowRelogin?: boolean } = {},
  ): Promise<T> {
    const record = await this.admitRecord(credentials, {});
    let disposition: LeaseDisposition = 'reuse';
    try {
      const session = await this.openLease(record);
      this.activeWorkCount += 1;
      try {
        return await fn(session);
      } catch (error) {
        if (!(error instanceof DkCloudSessionExpiredError) || options.allowRelogin !== true) {
          disposition = 'discard';
          throw error;
        }
        const freshSession = await this.reopenEntryAfterExpiry(record);
        return await fn(freshSession);
      } finally {
        this.activeWorkCount -= 1;
        this.maybeResolveDrainWaiters();
      }
    } catch (error) {
      disposition = 'discard';
      throw error;
    } finally {
      this.releaseLeaseRecord(record, disposition);
    }
  }

  /** Force-kills the active browser and every retiring browser process. */
  async forceKillBrowsers(): Promise<void> {
    const targets = new Set<PoolBrowser<TSession>>();
    if (this.browser !== null) {
      targets.add(this.browser);
    }
    for (const browser of this.activeBrowsers.values()) {
      targets.add(browser);
    }
    for (const retired of this.retiredBrowsers.values()) {
      targets.add(retired.browser);
    }
    this.browser = null;
    await Promise.allSettled(
      [...targets].map(async (target) => {
        if (target.kill !== undefined) {
          try {
            await raceWithDeadline(
              target.kill(),
              Date.now() + this.browserCloseTimeoutMs,
              `Browser kill timed out after ${this.browserCloseTimeoutMs}ms.`,
              { timeoutMs: this.browserCloseTimeoutMs },
            );
          } catch (error) {
            this.onDiagnostic?.('browser_kill_failed', getErrorName(error));
          }
        }
      }),
    );
  }

  /** Stops accepting new admissions to `browserHandle` and retires it once its active leases finish. */
  retireBrowserHandle(browserHandle: PoolBrowser<TSession>): void {
    for (const [generation, candidate] of this.activeBrowsers.entries()) {
      if (candidate === browserHandle) {
        this.retireBrowser(generation, candidate);
        return;
      }
    }
  }

  /**
   * Stops accepting new admits, waits only for active work (not idle leases),
   * releases remaining leases, tracks and awaits all session and browser disposals,
   * closes the shared Chromium browser, and force-kills processes on outer timeout.
   */
  async shutdown(): Promise<void> {
    if (this.shutdownPromise !== null) {
      return this.shutdownPromise;
    }
    this.shuttingDown = true;
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }

    const shutdownError = new DkCloudBusyError('Sidecar is shutting down.');
    this.rejectWaiters(this.capacityWaiters, shutdownError);
    for (const lock of this.accountLocks.values()) {
      this.rejectWaiters(lock.queue, shutdownError);
    }

    const shutdownDeadlineAt = this.now() + this.shutdownTimeoutMs;
    const graceful = (async () => {
      if (this.activeWorkCount > 0) {
        const { promise, resolve } = Promise.withResolvers<void>();
        this.drainWaiters.push(resolve);
        await promise;
      }

      for (const lease of [...this.leases]) {
        this.finalizeLeaseRelease(lease);
      }

      for (const entry of [...this.entries.values()]) {
        void this.detachAndDisposeEntry(entry);
      }
      while (this.sessionDisposals.size > 0) {
        await Promise.allSettled([...this.sessionDisposals]);
      }

      if (this.browserLaunchPromise !== null) {
        await this.browserLaunchPromise.catch((error: unknown) => {
          if (!(error instanceof DkCloudBusyError)) {
            this.onDiagnostic?.('browser_launch_failed', getErrorName(error));
          }
        });
      }
      const activeBrowser = this.browser;
      const activeGen = this.browserGeneration;
      this.browser = null;
      if (activeBrowser !== null) {
        void this.trackBrowserClose(activeBrowser, activeGen);
      }
      const attemptedOnShutdown = new Set<number>();
      for (;;) {
        for (const generation of [...this.retiredBrowsers.keys()]) {
          const retired = this.retiredBrowsers.get(generation);
          if (
            retired !== undefined &&
            retired.terminatePromise === null &&
            !attemptedOnShutdown.has(generation)
          ) {
            attemptedOnShutdown.add(generation);
            this.maybeTerminateRetiredBrowser(generation);
          }
        }
        if (this.browserDisposals.size === 0) {
          break;
        }
        await Promise.allSettled([...this.browserDisposals]);
      }
      if (this.retiredBrowsers.size > 0) {
        throw new DkCloudTimeoutError(
          'Shutdown ended before all retired browser processes confirmed exit.',
          { retiredCount: this.retiredBrowsers.size },
        );
      }
    })();

    this.shutdownPromise = raceWithDeadline(
      graceful,
      shutdownDeadlineAt,
      `SessionPool shutdown exceeded ${this.shutdownTimeoutMs}ms outer deadline.`,
      { timeoutMs: this.shutdownTimeoutMs },
    ).catch(async (error: unknown) => {
      this.onDiagnostic?.('shutdown_timeout', getErrorName(error));
      await this.forceKillBrowsers();
      throw error;
    });

    return this.shutdownPromise;
  }

  private async admitRecord(
    credentials: DkCloudCredentials,
    options: AdmitLeaseOptions,
  ): Promise<LeaseRecord<TSession>> {
    this.assertNotShuttingDown();
    const abortController = new AbortController();
    const onExternalAbort = (): void => {
      abortController.abort(options.signal?.reason);
    };
    const detachSignal = (): void => {
      options.signal?.removeEventListener('abort', onExternalAbort);
    };
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        throw new DkCloudBusyError('Lease admission aborted.');
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const accountKey = credentials.username.trim().toLowerCase();
    const sessionKey = computeSessionKey(accountKey, credentials.password, this.baseUrl);
    let releaseAccountLock: () => void;
    try {
      releaseAccountLock = await this.acquireAccountLock(
        accountKey,
        options.deadlineAt,
        abortController.signal,
      );
    } catch (error) {
      detachSignal();
      throw error;
    }

    const record: LeaseRecord<TSession> = {
      credentials,
      sessionKey,
      deadlineAt: options.deadlineAt,
      abortController,
      detachSignal,
      state: 'released',
      entry: null,
      authenticated: false,
      openPromise: null,
      releaseRequested: false,
      releaseDisposition: 'reuse',
      finalized: false,
      releaseAccountLock,
    };

    try {
      this.assertNotShuttingDown();
      if (abortController.signal.aborted) {
        throw new DkCloudBusyError('Lease admission aborted.');
      }
      this.evictIdleEntries();
      const existing = this.entries.get(sessionKey);
      if (
        existing !== undefined &&
        !existing.dead &&
        existing.browserGeneration === this.browserGeneration &&
        !this.retiredBrowsers.has(existing.browserGeneration) &&
        this.browser?.isConnected()
      ) {
        existing.leasedBy = record;
        existing.lastUsedAt = this.now();
        record.state = 'session';
        record.entry = existing;
      } else {
        if (existing !== undefined) {
          void this.detachAndDisposeEntry(existing);
        }
        await this.reserveSlot(record);
        this.assertNotShuttingDown();
        if (abortController.signal.aborted) {
          throw new DkCloudBusyError('Lease admission aborted.');
        }
      }
      this.leases.add(record);
      return record;
    } catch (error) {
      this.finalizeLeaseRelease(record);
      throw error;
    }
  }

  private occupiedSlots(): number {
    return (
      this.entries.size +
      this.slotLeases.size +
      this.sessionDisposals.size +
      this.heldRetiredSlots.size
    );
  }

  private openLease(record: LeaseRecord<TSession>, signal?: AbortSignal): Promise<TSession> {
    const onOpenAbort = (): void => {
      record.abortController.abort(signal?.reason);
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        record.abortController.abort(signal.reason);
      } else {
        signal.addEventListener('abort', onOpenAbort, { once: true });
      }
    }
    if (record.openPromise !== null) {
      if (signal !== undefined) {
        void record.openPromise.finally(() => {
          signal.removeEventListener('abort', onOpenAbort);
        });
      }
      return record.openPromise;
    }
    if (record.releaseRequested || record.state === 'released') {
      signal?.removeEventListener('abort', onOpenAbort);
      return Promise.reject(new DkCloudBusyError('Lease was already released.'));
    }
    if (record.abortController.signal.aborted) {
      signal?.removeEventListener('abort', onOpenAbort);
      return Promise.reject(
        record.abortController.signal.reason instanceof Error
          ? record.abortController.signal.reason
          : new DkCloudBusyError('Lease open aborted.'),
      );
    }
    if (record.state === 'session' && record.entry !== null && record.authenticated) {
      signal?.removeEventListener('abort', onOpenAbort);
      if (record.entry.dead) {
        return Promise.reject(
          new DkCloudSessionExpiredError(
            'Browser disconnected while operation held a session lease.',
          ),
        );
      }
      return Promise.resolve(record.entry.session);
    }

    const promise = this.runOpenLease(record).finally(() => {
      signal?.removeEventListener('abort', onOpenAbort);
      record.openPromise = null;
      this.activeWorkCount -= 1;
      if (record.releaseRequested) {
        this.finalizeLeaseRelease(record);
      }
      this.maybeResolveDrainWaiters();
    });
    this.activeWorkCount += 1;
    record.openPromise = promise;
    return promise;
  }

  private async runOpenLease(record: LeaseRecord<TSession>): Promise<TSession> {
    try {
      if (record.state === 'session' && record.entry !== null) {
        if (record.entry.dead) {
          throw new DkCloudSessionExpiredError(
            'Browser disconnected while operation held a session lease.',
          );
        }
        try {
          await record.entry.session.ensureAuthenticated({
            signal: record.abortController.signal,
          });
          if (
            record.releaseRequested ||
            record.abortController.signal.aborted ||
            this.shuttingDown
          ) {
            throw new DkCloudBusyError('Lease was released during session check.');
          }
          record.entry.lastUsedAt = this.now();
          record.authenticated = true;
          return record.entry.session;
        } catch (error) {
          const expiredEntry = record.entry;
          if (record.releaseRequested) {
            await this.detachLeaseEntry(record, expiredEntry, {
              dispose: true,
              awaitDisposal: true,
            });
            throw error;
          }
          void this.detachLeaseEntry(record, expiredEntry, { dispose: true });
          if (!(error instanceof DkCloudSessionExpiredError)) {
            throw error;
          }
          this.assertNotShuttingDown();
        }
      }

      if (record.releaseRequested || record.abortController.signal.aborted) {
        throw new DkCloudBusyError('Lease was released before login.');
      }
      if (record.state !== 'slot') {
        await this.reserveSlot(record);
      }

      const freshEntry = await this.loginIntoReservedSlot(record);
      record.entry = freshEntry;
      record.state = 'session';
      record.authenticated = true;
      return freshEntry.session;
    } catch (error) {
      record.releaseDisposition = 'discard';
      record.releaseRequested = true;
      throw error;
    }
  }

  private detachLeaseEntry(
    record: LeaseRecord<TSession>,
    entry: PoolEntry<TSession>,
    options: { dispose: boolean; awaitDisposal?: boolean },
  ): Promise<void> | void {
    record.entry = null;
    record.authenticated = false;
    record.state = 'released';
    if (entry.leasedBy === record) {
      entry.leasedBy = null;
      entry.lastUsedAt = this.now();
    }
    const generationRetired = this.retiredBrowsers.has(entry.browserGeneration);
    const disposal =
      options.dispose || generationRetired ? this.detachAndDisposeEntry(entry) : null;
    if (generationRetired) {
      this.maybeTerminateRetiredBrowser(entry.browserGeneration);
    }
    if (options.awaitDisposal && disposal !== null) {
      return disposal;
    }
    return undefined;
  }

  private async reopenEntryAfterExpiry(record: LeaseRecord<TSession>): Promise<TSession> {
    if (record.entry !== null) {
      await this.detachLeaseEntry(record, record.entry, { dispose: true, awaitDisposal: true });
    }
    this.assertNotShuttingDown();
    await this.reserveSlot(record);
    const freshEntry = await this.loginIntoReservedSlot(record);
    record.entry = freshEntry;
    record.state = 'session';
    record.authenticated = true;
    return freshEntry.session;
  }

  private releaseLeaseRecord(record: LeaseRecord<TSession>, disposition: LeaseDisposition): void {
    if (disposition === 'discard') {
      record.releaseDisposition = 'discard';
    }
    record.releaseRequested = true;
    record.abortController.abort('released');
    if (record.openPromise !== null) {
      return;
    }
    this.finalizeLeaseRelease(record);
  }

  private finalizeLeaseRelease(record: LeaseRecord<TSession>): void {
    if (record.finalized) {
      return;
    }
    record.finalized = true;
    record.releaseRequested = true;
    record.detachSignal();
    this.leases.delete(record);
    this.slotLeases.delete(record);
    if (record.entry !== null) {
      void this.detachLeaseEntry(record, record.entry, {
        dispose: record.releaseDisposition === 'discard',
      });
    } else {
      record.authenticated = false;
      record.state = 'released';
    }

    record.releaseAccountLock();
    this.wakeCapacityWaiters();
    this.maybeResolveDrainWaiters();
  }

  private hasActiveLeasesOnGeneration(generation: number): boolean {
    if ((this.inFlightLoginsByGen.get(generation)?.size ?? 0) > 0) {
      return true;
    }
    for (const entry of this.entries.values()) {
      if (entry.browserGeneration === generation && entry.leasedBy !== null) {
        return true;
      }
    }
    for (const lease of this.leases) {
      if (lease.entry?.browserGeneration === generation) {
        return true;
      }
    }
    return false;
  }

  private handleBrowserExited(generation: number): void {
    if (this.exitedGenerations.has(generation)) {
      return;
    }
    this.exitedGenerations.add(generation);
    if (this.retiredBrowsers.has(generation)) {
      this.releaseRetiredGeneration(generation);
    }
  }

  private releaseRetiredGeneration(generation: number): void {
    const retired = this.retiredBrowsers.get(generation);
    if (retired !== undefined) {
      for (const slot of retired.heldSlots) {
        this.heldRetiredSlots.delete(slot);
      }
      retired.heldSlots.clear();
      this.retiredBrowsers.delete(generation);
    }
    this.activeBrowsers.delete(generation);
    this.exitedGenerations.delete(generation);
    this.wakeCapacityWaiters();
  }

  private retireBrowser(
    generation: number,
    browser: PoolBrowser<TSession>,
    heldSlot?: symbol,
    closeDeadlineAt?: number,
    skipGracefulClose = false,
  ): void {
    if (this.browserGeneration === generation && this.browser === browser) {
      this.browser = null;
    }
    let retired = this.retiredBrowsers.get(generation);
    const effectiveCloseDeadline = closeDeadlineAt ?? this.now() + this.browserCloseTimeoutMs;
    if (retired === undefined) {
      retired = {
        browser,
        heldSlots: new Set(),
        closeDeadlineAt: effectiveCloseDeadline,
        skipGracefulClose,
        terminatePromise: null,
      };
      this.retiredBrowsers.set(generation, retired);
      this.onDiagnostic?.('browser_retired', 'ContextCloseTimeout');
    } else {
      if (closeDeadlineAt !== undefined) {
        retired.closeDeadlineAt = Math.min(retired.closeDeadlineAt, closeDeadlineAt);
      }
      if (skipGracefulClose) {
        retired.skipGracefulClose = true;
      }
    }
    if (heldSlot !== undefined) {
      this.heldRetiredSlots.add(heldSlot);
      retired.heldSlots.add(heldSlot);
    }
    for (const entry of [...this.entries.values()]) {
      if (entry.browserGeneration === generation && entry.leasedBy === null) {
        entry.dead = true;
        void this.detachAndDisposeEntry(entry);
      }
    }
    this.maybeTerminateRetiredBrowser(generation);
  }

  private maybeTerminateRetiredBrowser(generation: number): void {
    const retired = this.retiredBrowsers.get(generation);
    if (retired === undefined || retired.terminatePromise !== null) {
      return;
    }
    if (this.exitedGenerations.has(generation)) {
      this.releaseRetiredGeneration(generation);
      return;
    }
    if (this.hasActiveLeasesOnGeneration(generation)) {
      return;
    }
    // Set before trackBrowserClose so synchronous disconnect events inside kill() cannot re-enter.
    const { promise: guard, resolve: resolveGuard } = Promise.withResolvers<boolean>();
    retired.terminatePromise = guard;
    void this.trackBrowserClose(
      retired.browser,
      generation,
      retired.closeDeadlineAt,
      retired.skipGracefulClose,
    ).then((confirmedExited) => {
      if (confirmedExited || this.exitedGenerations.has(generation)) {
        this.releaseRetiredGeneration(generation);
        resolveGuard(true);
        return;
      }
      // Keep slots occupied and generation tracked until exit is actually confirmed by the launch observer or retry.
      retired.terminatePromise = null;
      resolveGuard(false);
    });
  }

  private trackDisposal(
    session: ManagedSession,
    skipLogout: boolean,
    generation?: number,
  ): Promise<void> {
    const disposalDeadlineAt = this.now() + this.disposalTimeoutMs;
    const logoutCapMs = Math.min(DEFAULT_LOGOUT_TIMEOUT_MS, this.disposalTimeoutMs);
    const browser = generation !== undefined ? this.activeBrowsers.get(generation) : undefined;
    const promise = disposeSession(
      session,
      skipLogout,
      disposalDeadlineAt,
      logoutCapMs,
      this.onDiagnostic,
    )
      .then(({ timedOut }) => {
        if (
          generation !== undefined &&
          browser !== undefined &&
          (timedOut || this.retiredBrowsers.has(generation))
        ) {
          // Transfer this entry's slot from sessionDisposals to heldRetiredSlots until process exit.
          this.retireBrowser(
            generation,
            browser,
            Symbol('retired-slot'),
            timedOut ? disposalDeadlineAt : undefined,
            true,
          );
        }
      })
      .finally(() => {
        this.sessionDisposals.delete(promise);
        this.wakeCapacityWaiters();
      });
    this.sessionDisposals.add(promise);
    return promise;
  }

  private trackBrowserClose(
    browser: PoolBrowser<TSession>,
    generation?: number,
    closeDeadlineAt?: number,
    skipGracefulClose = false,
  ): Promise<boolean> {
    const effectiveDeadline = closeDeadlineAt ?? this.now() + this.browserCloseTimeoutMs;
    const promise = terminateBrowserBounded(
      browser,
      effectiveDeadline,
      this.browserCloseTimeoutMs,
      this.now,
      this.onDiagnostic,
      skipGracefulClose,
    ).finally(() => {
      this.browserDisposals.delete(promise);
    });
    void promise.then((confirmedExited) => {
      if (confirmedExited && generation !== undefined && !this.retiredBrowsers.has(generation)) {
        this.activeBrowsers.delete(generation);
      }
    });
    this.browserDisposals.add(promise);
    return promise;
  }

  private detachAndDisposeEntry(entry: PoolEntry<TSession>): Promise<void> {
    if (this.entries.get(entry.sessionKey) === entry) {
      this.entries.delete(entry.sessionKey);
    }
    if (entry.disposed) {
      return Promise.resolve();
    }
    entry.disposed = true;
    return this.trackDisposal(
      entry.session,
      entry.dead || this.retiredBrowsers.has(entry.browserGeneration),
      entry.browserGeneration,
    );
  }

  private assertNotShuttingDown(): void {
    if (this.shuttingDown) {
      throw new DkCloudBusyError('Sidecar is shutting down.');
    }
  }

  private handleBrowserDisconnected(generation: number): void {
    const crashedBrowser = this.activeBrowsers.get(generation);
    if (generation === this.browserGeneration) {
      this.browser = null;
    }
    const crashedEntries = [...this.entries.values()].filter(
      (entry) => entry.browserGeneration === generation,
    );
    const inFlightLogins = this.inFlightLoginsByGen.get(generation)?.size ?? 0;
    if (
      crashedBrowser?.waitForExit !== undefined &&
      !this.retiredBrowsers.has(generation) &&
      !this.exitedGenerations.has(generation)
    ) {
      // Retire before detaching so each entry or in-flight login transfers its own slot; hold 1 only if idle/empty.
      this.retireBrowser(
        generation,
        crashedBrowser,
        crashedEntries.length === 0 && inFlightLogins === 0 ? Symbol('crashed-slot') : undefined,
        undefined,
        true,
      );
    }
    for (const entry of crashedEntries) {
      entry.dead = true;
      void this.detachAndDisposeEntry(entry);
    }
    if (this.retiredBrowsers.has(generation)) {
      // Wait for explicit exit confirmation before freeing retired slots.
      this.maybeTerminateRetiredBrowser(generation);
      return;
    }
    this.wakeCapacityWaiters();
  }

  private computeWaitTimeoutMs(deadlineAt?: number): number {
    if (deadlineAt === undefined) {
      return this.acquireTimeoutMs;
    }
    return Math.min(this.acquireTimeoutMs, deadlineAt - this.now());
  }

  private enqueueWaiter<TWaiter extends QueueWaiter>(
    queue: TWaiter[],
    waiterBase: Omit<TWaiter, keyof QueueWaiter>,
    timeoutMs: number,
    message: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new DkCloudBusyError('Lease admission aborted.'));
    }
    if (timeoutMs <= 0) {
      return Promise.reject(new DkCloudBusyError(message));
    }

    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const cleanup = (): void => {
      clearTimeout(timer);
      if (signal !== undefined) {
        signal.removeEventListener('abort', onAbort);
      }
    };
    const removeFromQueue = (): void => {
      const idx = queue.indexOf(waiter);
      if (idx !== -1) {
        queue.splice(idx, 1);
      }
    };
    const onAbort = (): void => {
      if (waiter.settled) {
        return;
      }
      waiter.settled = true;
      cleanup();
      removeFromQueue();
      reject(new DkCloudBusyError('Lease admission aborted.'));
    };
    const timer = setTimeout(() => {
      if (waiter.settled) {
        return;
      }
      waiter.settled = true;
      cleanup();
      removeFromQueue();
      reject(new DkCloudBusyError(message));
    }, timeoutMs);
    timer.unref();

    const waiter = {
      ...waiterBase,
      settled: false,
      resolve: () => {
        waiter.settled = true;
        cleanup();
        resolve();
      },
      reject: (error: Error) => {
        waiter.settled = true;
        cleanup();
        reject(error);
      },
    } as TWaiter;

    if (signal !== undefined) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    queue.push(waiter);
    return promise;
  }

  private async acquireAccountLock(
    accountKey: string,
    deadlineAt?: number,
    signal?: AbortSignal,
  ): Promise<() => void> {
    let lock = this.accountLocks.get(accountKey);
    if (lock === undefined) {
      lock = { held: false, queue: [] };
      this.accountLocks.set(accountKey, lock);
    }

    let released = false;
    const release = (): void => {
      if (released) {
        return;
      }
      released = true;
      this.releaseAccountLock(accountKey);
    };

    if (!lock.held) {
      lock.held = true;
      return release;
    }

    await this.enqueueWaiter(
      lock.queue,
      {},
      this.computeWaitTimeoutMs(deadlineAt),
      'Timed out waiting for per-account lock.',
      signal,
    );

    return release;
  }

  private releaseAccountLock(accountKey: string): void {
    const lock = this.accountLocks.get(accountKey);
    if (lock === undefined) {
      return;
    }
    while (lock.queue.length > 0) {
      const next = lock.queue.shift();
      if (next !== undefined && !next.settled) {
        next.resolve();
        return;
      }
    }
    lock.held = false;
    this.accountLocks.delete(accountKey);
  }

  private isIdle(entry: PoolEntry<TSession>): boolean {
    return !entry.dead && entry.leasedBy === null;
  }

  private evictIdleEntries(): void {
    const currentTime = this.now();
    const expired: PoolEntry<TSession>[] = [];
    for (const entry of this.entries.values()) {
      if (this.isIdle(entry) && currentTime - entry.lastUsedAt >= this.idleMs) {
        expired.push(entry);
      }
    }
    for (const entry of expired) {
      void this.detachAndDisposeEntry(entry);
    }
  }

  private evictLruIdleEntry(): PoolEntry<TSession> | null {
    let victim: PoolEntry<TSession> | null = null;
    for (const entry of this.entries.values()) {
      if (!this.isIdle(entry)) {
        continue;
      }
      if (victim === null || entry.lastUsedAt < victim.lastUsedAt) {
        victim = entry;
      }
    }
    if (victim === null) {
      return null;
    }
    this.entries.delete(victim.sessionKey);
    return victim;
  }

  private maybeEvictIdleForCapacity(): void {
    // Only evict if live entries + slot-holding leases already fill maxSessions;
    // otherwise an in-flight disposal will free the slot for the front waiter.
    if (this.entries.size + this.slotLeases.size >= this.maxSessions) {
      const victim = this.evictLruIdleEntry();
      if (victim !== null) {
        void this.detachAndDisposeEntry(victim);
      }
    }
  }

  private async reserveSlot(record: LeaseRecord<TSession>): Promise<void> {
    this.assertNotShuttingDown();
    if (record.releaseRequested || record.abortController.signal.aborted) {
      throw new DkCloudBusyError('Lease admission aborted.');
    }
    this.evictIdleEntries();

    if (this.capacityWaiters.length === 0 && this.occupiedSlots() < this.maxSessions) {
      record.state = 'slot';
      this.slotLeases.add(record);
      return;
    }

    if (this.capacityWaiters.length === 0) {
      this.maybeEvictIdleForCapacity();
    }

    await this.enqueueWaiter(
      this.capacityWaiters,
      { lease: record },
      this.computeWaitTimeoutMs(record.deadlineAt),
      'Session pool is saturated.',
      record.abortController.signal,
    );
  }

  private async loginIntoReservedSlot(record: LeaseRecord<TSession>): Promise<PoolEntry<TSession>> {
    this.assertNotShuttingDown();
    if (record.releaseRequested || record.abortController.signal.aborted) {
      throw new DkCloudBusyError('Lease was released before login.');
    }
    const browser = await this.ensureBrowser();
    const generation = this.browserGeneration;
    this.assertNotShuttingDown();
    if (record.releaseRequested || record.abortController.signal.aborted) {
      throw new DkCloudBusyError('Lease was released before login.');
    }
    let loginSet = this.inFlightLoginsByGen.get(generation);
    if (loginSet === undefined) {
      loginSet = new Set();
      this.inFlightLoginsByGen.set(generation, loginSet);
    }
    loginSet.add(record);
    let session: TSession;
    let loginSucceeded = false;
    try {
      session = await browser.login(record.credentials, { signal: record.abortController.signal });
      loginSucceeded = true;
    } finally {
      const set = this.inFlightLoginsByGen.get(generation);
      set?.delete(record);
      if (set !== undefined && set.size === 0) {
        this.inFlightLoginsByGen.delete(generation);
      }
      if (
        !loginSucceeded &&
        this.retiredBrowsers.has(generation) &&
        !this.exitedGenerations.has(generation)
      ) {
        const retired = this.retiredBrowsers.get(generation);
        if (retired !== undefined && this.slotLeases.has(record)) {
          // Transfer this failed login's reservation directly to the retired generation until process exit.
          const slot = Symbol('login-retired-slot');
          this.heldRetiredSlots.add(slot);
          retired.heldSlots.add(slot);
          this.slotLeases.delete(record);
        }
      }
      if (this.retiredBrowsers.has(generation)) {
        this.maybeTerminateRetiredBrowser(generation);
      }
    }

    if (
      record.releaseRequested ||
      this.shuttingDown ||
      generation !== this.browserGeneration ||
      this.retiredBrowsers.has(generation) ||
      !browser.isConnected()
    ) {
      const disposal = this.trackDisposal(
        session,
        generation !== this.browserGeneration || this.retiredBrowsers.has(generation),
        generation,
      );
      this.slotLeases.delete(record);
      await disposal;
      throw new DkCloudBusyError(
        'Lease was released, browser restarted, or sidecar is shutting down during login.',
      );
    }

    const entry: PoolEntry<TSession> = {
      sessionKey: record.sessionKey,
      session,
      browserGeneration: generation,
      lastUsedAt: this.now(),
      leasedBy: record,
      dead: false,
      disposed: false,
    };
    this.entries.set(record.sessionKey, entry);
    this.slotLeases.delete(record);
    return entry;
  }

  private wakeCapacityWaiters(): void {
    while (this.capacityWaiters.length > 0) {
      const head = this.capacityWaiters[0];
      if (head === undefined || head.settled) {
        this.capacityWaiters.shift();
        continue;
      }
      if (this.occupiedSlots() < this.maxSessions) {
        this.capacityWaiters.shift();
        head.lease.state = 'slot';
        this.slotLeases.add(head.lease);
        head.resolve();
        continue;
      }
      this.maybeEvictIdleForCapacity();
      // Leave the head waiter at the front of the queue until disposal completes.
      return;
    }
  }

  private rejectWaiters(waiters: QueueWaiter[], error: Error): void {
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      if (waiter !== undefined && !waiter.settled) {
        waiter.reject(error);
      }
    }
  }

  private maybeResolveDrainWaiters(): void {
    if (this.activeWorkCount > 0) {
      return;
    }
    while (this.drainWaiters.length > 0) {
      const resolve = this.drainWaiters.shift();
      resolve?.();
    }
  }
}
