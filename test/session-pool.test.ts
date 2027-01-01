import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DkCloudAuthError,
  DkCloudBusyError,
  DkCloudSessionExpiredError,
  DkCloudTimeoutError,
} from '../src/sdk/errors.ts';
import type { DkCloudCredentials } from '../src/sdk/types.ts';
import {
  SessionPool,
  validateCloudBaseUrl,
  type ManagedSession,
  type PoolBrowser,
} from '../src/server/session-pool.ts';

interface FakeSession extends ManagedSession {
  id: string;
  username: string;
  ensureAuthCalls: number;
  logoutCalls: number;
  closeCalls: number;
  loggedOut: boolean;
  closed: boolean;
  failEnsureAuth?: () => Error;
  onEnsureAuth?: () => Promise<void>;
  onLogout?: () => Promise<void>;
  onClose?: () => Promise<void>;
}

interface FakeBrowserControl {
  browser: PoolBrowser<FakeSession>;
  disconnect: () => void;
  sessions: FakeSession[];
  loginCalls: number;
  activeLogins: number;
  maxConcurrentLogins: number;
  closed: boolean;
  onLogin?: (credentials: DkCloudCredentials, session: FakeSession) => Promise<void> | void;
  onClose?: () => Promise<void>;
}

function createFakeBrowser(
  idPrefix: string,
  onLogin?: (credentials: DkCloudCredentials, session: FakeSession) => Promise<void> | void,
): FakeBrowserControl {
  let connected = true;
  let disconnectListener: (() => void) | null = null;
  let seq = 0;
  const control: FakeBrowserControl = {
    sessions: [],
    loginCalls: 0,
    activeLogins: 0,
    maxConcurrentLogins: 0,
    closed: false,
    onLogin,
    disconnect() {
      connected = false;
      disconnectListener?.();
    },
    browser: {
      isConnected: () => connected,
      onDisconnected(listener) {
        disconnectListener = listener;
      },
      async close() {
        connected = false;
        control.closed = true;
        await control.onClose?.();
      },
      async login(credentials) {
        control.loginCalls += 1;
        control.activeLogins += 1;
        control.maxConcurrentLogins = Math.max(control.maxConcurrentLogins, control.activeLogins);
        seq += 1;
        const session: FakeSession = {
          id: `${idPrefix}-s${seq}`,
          username: credentials.username,
          ensureAuthCalls: 0,
          logoutCalls: 0,
          closeCalls: 0,
          loggedOut: false,
          closed: false,
          async ensureAuthenticated() {
            session.ensureAuthCalls += 1;
            await session.onEnsureAuth?.();
            const err = session.failEnsureAuth?.();
            if (err !== undefined) {
              throw err;
            }
          },
          async logout() {
            session.logoutCalls += 1;
            session.loggedOut = true;
            await session.onLogout?.();
          },
          async close() {
            session.closeCalls += 1;
            session.closed = true;
            await session.onClose?.();
          },
        };
        control.sessions.push(session);
        try {
          await control.onLogin?.(credentials, session);
          return session;
        } finally {
          control.activeLogins -= 1;
        }
      },
    },
  };
  return control;
}

describe('validateCloudBaseUrl', () => {
  it('allows default, https origins, and loopback http origins', () => {
    assert.equal(validateCloudBaseUrl(undefined), 'https://access.doorking.com');
    assert.equal(validateCloudBaseUrl('  '), 'https://access.doorking.com');
    assert.equal(validateCloudBaseUrl('https://portal.example/'), 'https://portal.example');
    assert.equal(validateCloudBaseUrl('http://127.0.0.1:8090'), 'http://127.0.0.1:8090');
    assert.equal(validateCloudBaseUrl('http://localhost:8090'), 'http://localhost:8090');
    assert.equal(validateCloudBaseUrl('http://[::1]:8090'), 'http://[::1]:8090');
  });

  it('rejects non-loopback http, non-http schemes, credentials, paths, queries, and fragments', () => {
    for (const bad of [
      'http://169.254.169.254',
      'http://example.com',
      'http://constructor:8090',
      'http://__proto__:8090',
      'file:///etc/passwd',
      'https://user:pass@portal.example',
      'https://portal.example/subpath',
      'https://portal.example?x=1',
      'https://portal.example#frag',
      'not-a-url',
    ]) {
      assert.throws(() => validateCloudBaseUrl(bad), `Expected rejection for ${bad}`);
    }
  });
});

describe('SessionPool', () => {
  it('serializes concurrent same-account calls in strict FIFO order and verifies warm sessions', async () => {
    const browserCtrl = createFakeBrowser('b1');
    const pool = new SessionPool<FakeSession>({
      launchBrowser: async () => browserCtrl.browser,
    });

    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const order: number[] = [];

    const p1 = pool.withSession({ username: '  Synth-User  ', password: 'pw1' }, async () => {
      order.push(1);
      firstStarted.resolve();
      await releaseFirst.promise;
    });
    await firstStarted.promise;

    const p2 = pool.withSession({ username: 'synth-user', password: 'pw1' }, async () => {
      order.push(2);
    });
    const p3 = pool.withSession({ username: 'SYNTH-USER', password: 'pw1' }, async () => {
      order.push(3);
    });

    await Promise.resolve();
    releaseFirst.resolve();
    await Promise.all([p1, p2, p3]);

    assert.deepEqual(order, [1, 2, 3]);
    assert.equal(browserCtrl.loginCalls, 1);
    assert.equal(browserCtrl.sessions[0]?.ensureAuthCalls, 2);
    await pool.shutdown();
  });

  it('evicts idle sessions after 10-minute TTL but never evicts leased sessions', async () => {
    let clock = 0;
    const browserCtrl = createFakeBrowser('b1');
    const pool = new SessionPool<FakeSession>({
      idleMs: 600_000,
      now: () => clock,
      launchBrowser: async () => browserCtrl.browser,
    });

    const idleCreds = { username: 'idle-user', password: 'pw' };
    const leasedCreds = { username: 'leased-user', password: 'pw' };

    await pool.withSession(idleCreds, async () => {});
    const lease = await pool.admit(leasedCreds);
    const leased = await lease.open();
    const idleSession = browserCtrl.sessions[0];
    assert.ok(idleSession !== undefined);

    clock = 600_001;
    await pool.withSession({ username: 'new-user', password: 'pw' }, async () => {});

    assert.equal(idleSession.loggedOut, true);
    assert.equal(idleSession.closed, true);
    assert.equal(leased.closed, false);
    assert.equal(leased.loggedOut, false);

    lease.release('reuse');
    await pool.shutdown();
  });

  it('enforces hard maxSessions: 1 across concurrent cold logins and counts reserved slots', async () => {
    const loginStarted = Promise.withResolvers<void>();
    const releaseLogin = Promise.withResolvers<void>();
    const browserCtrl = createFakeBrowser('b1', async (creds) => {
      if (creds.username === 'user-a') {
        loginStarted.resolve();
        await releaseLogin.promise;
      }
    });
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      acquireTimeoutMs: 40,
      launchBrowser: async () => browserCtrl.browser,
    });

    const leaseA = await pool.admit({ username: 'user-a', password: 'pw' });
    const pA = leaseA.open();
    await loginStarted.promise;

    const pB = pool.admit({ username: 'user-b', password: 'pw' });
    const pC = pool.admit({ username: 'user-c', password: 'pw' });

    assert.equal(pool.getStats().activeSessions, 1);
    assert.equal(browserCtrl.maxConcurrentLogins, 1);

    await assert.rejects(
      pB,
      (err: unknown) =>
        err instanceof DkCloudBusyError && err.statusCode === 503 && err.code === 'SIDECAR_BUSY',
    );
    await assert.rejects(
      pC,
      (err: unknown) =>
        err instanceof DkCloudBusyError && err.statusCode === 503 && err.code === 'SIDECAR_BUSY',
    );

    releaseLogin.resolve();
    await pA;
    assert.equal(browserCtrl.loginCalls, 1);
    assert.equal(browserCtrl.maxConcurrentLogins, 1);

    leaseA.release('reuse');
    await pool.shutdown();
  });

  it('splits admit from login and releases slot if admitted login fails', async () => {
    let failFirst = true;
    const browserCtrl = createFakeBrowser('b1', () => {
      if (failFirst) {
        failFirst = false;
        throw new DkCloudAuthError('Bad credentials.');
      }
    });
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      acquireTimeoutMs: 30,
      launchBrowser: async () => browserCtrl.browser,
    });

    const leaseA = await pool.admit({ username: 'user-a', password: 'pw' });
    assert.equal(browserCtrl.loginCalls, 0);
    assert.equal(pool.getStats().activeSessions, 1);

    await assert.rejects(
      () => pool.admit({ username: 'user-b', password: 'pw' }),
      (err: unknown) => err instanceof DkCloudBusyError && err.code === 'SIDECAR_BUSY',
    );

    await assert.rejects(() => leaseA.open(), DkCloudAuthError);
    assert.equal(pool.getStats().activeSessions, 0);
    assert.equal(leaseA.current(), null);

    // Calling release again after failed open is idempotent.
    leaseA.release('discard');
    assert.equal(pool.getStats().activeSessions, 0);

    const leaseB = await pool.admit({ username: 'user-b', password: 'pw' });
    const sessionB = await leaseB.open();
    assert.equal(sessionB.username, 'user-b');
    leaseB.release('reuse');
    await pool.shutdown();
  });

  it('release during login disposes the session and keeps maxSessions', async () => {
    const loginStarted = Promise.withResolvers<void>();
    const releaseLogin = Promise.withResolvers<void>();
    const browserCtrl = createFakeBrowser('b1', async (creds) => {
      if (creds.username === 'user-a') {
        loginStarted.resolve();
        await releaseLogin.promise;
      }
    });
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      acquireTimeoutMs: 40,
      launchBrowser: async () => browserCtrl.browser,
    });

    const leaseA = await pool.admit({ username: 'user-a', password: 'pw' });
    const openPromise = leaseA.open();
    await loginStarted.promise;

    // Release while login is still in flight; slot and account lock must remain held.
    leaseA.release('reuse');
    leaseA.release('reuse');
    assert.equal(pool.getStats().activeSessions, 1);

    await assert.rejects(
      () => pool.admit({ username: 'user-b', password: 'pw' }),
      (err: unknown) => err instanceof DkCloudBusyError && err.code === 'SIDECAR_BUSY',
    );

    releaseLogin.resolve();
    await assert.rejects(openPromise, DkCloudBusyError);

    const firstSession = browserCtrl.sessions[0];
    assert.ok(firstSession !== undefined);
    assert.equal(firstSession.loggedOut, true);
    assert.equal(firstSession.closed, true);
    assert.equal(pool.getStats().activeSessions, 0);
    assert.equal(browserCtrl.maxConcurrentLogins, 1);

    // Slot is now free for user-b.
    const leaseB = await pool.admit({ username: 'user-b', password: 'pw' });
    const sessionB = await leaseB.open();
    assert.equal(sessionB.id, 'b1-s2');
    leaseB.release('reuse');
    await pool.shutdown();
  });

  it('evicting waiter keeps its place in the queue', async () => {
    const browserCtrl = createFakeBrowser('b1');
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      acquireTimeoutMs: 1_000,
      launchBrowser: async () => browserCtrl.browser,
    });

    // Establish an active leased session for user-a.
    const leaseA = await pool.admit({ username: 'user-a', password: 'pw' });
    await leaseA.open();

    // Queue user-b (first waiter) then user-c (second waiter).
    const order: string[] = [];
    const pB = pool.admit({ username: 'user-b', password: 'pw' }).then((lease) => {
      order.push('user-b');
      return lease;
    });
    const pC = pool.admit({ username: 'user-c', password: 'pw' }).then((lease) => {
      order.push('user-c');
      return lease;
    });

    // Releasing user-a makes session-a idle, so user-b triggers its eviction while staying first.
    leaseA.release('reuse');

    const leaseB = await pB;
    assert.deepEqual(order, ['user-b']);
    assert.equal(browserCtrl.sessions[0]?.closed, true);

    const sessionB = await leaseB.open();
    assert.equal(sessionB.username, 'user-b');
    leaseB.release('reuse');

    const leaseC = await pC;
    assert.deepEqual(order, ['user-b', 'user-c']);
    leaseC.release('reuse');

    await pool.shutdown();
  });

  it('counts disposing sessions against maxSessions until disposal completes', async () => {
    const closeStarted = Promise.withResolvers<void>();
    const releaseClose = Promise.withResolvers<void>();
    const browserCtrl = createFakeBrowser('b1', (_creds, session) => {
      if (session.id === 'b1-s1') {
        session.onClose = async () => {
          closeStarted.resolve();
          await releaseClose.promise;
        };
      }
    });
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      acquireTimeoutMs: 40,
      launchBrowser: async () => browserCtrl.browser,
    });

    const lease1 = await pool.admit({ username: 'user-a', password: 'pw' });
    await lease1.open();
    lease1.release('discard');
    await closeStarted.promise;

    assert.equal(pool.getStats().activeSessions, 1);

    await assert.rejects(
      () => pool.admit({ username: 'user-b', password: 'pw' }),
      (err: unknown) => err instanceof DkCloudBusyError && err.code === 'SIDECAR_BUSY',
    );

    releaseClose.resolve();
    const lease3 = await pool.admit({ username: 'user-b', password: 'pw' });
    const sessionB = await lease3.open();
    assert.equal(sessionB.id, 'b1-s2');
    lease3.release('reuse');
    await pool.shutdown();
  });

  it('evicts LRU idle session when at maxSessions and throws 503 SIDECAR_BUSY when all are leased', async () => {
    let clock = 100;
    const browserCtrl = createFakeBrowser('b1');
    const pool = new SessionPool<FakeSession>({
      maxSessions: 2,
      acquireTimeoutMs: 50,
      now: () => clock,
      launchBrowser: async () => browserCtrl.browser,
    });

    const a = { username: 'user-a', password: 'pw' };
    const b = { username: 'user-b', password: 'pw' };
    const c = { username: 'user-c', password: 'pw' };

    await pool.withSession(a, async () => {});
    const sessionA = browserCtrl.sessions[0];
    assert.ok(sessionA !== undefined);
    clock = 200;
    await pool.withSession(b, async () => {});
    const sessionB = browserCtrl.sessions[1];
    assert.ok(sessionB !== undefined);

    const leaseA = await pool.admit(a);
    await leaseA.open();
    clock = 300;
    const leaseC = await pool.admit(c);
    await leaseC.open();

    assert.equal(sessionA.closed, false);
    assert.equal(sessionB.closed, true);

    await assert.rejects(
      () => pool.admit({ username: 'user-d', password: 'pw' }),
      (err: unknown) =>
        err instanceof DkCloudBusyError && err.statusCode === 503 && err.code === 'SIDECAR_BUSY',
    );

    leaseA.release('reuse');
    leaseC.release('reuse');
    await pool.shutdown();
  });

  it('re-authenticates expired warm sessions with one fresh login on both open and withSession', async () => {
    const browserCtrl = createFakeBrowser('b1');
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      launchBrowser: async () => browserCtrl.browser,
    });

    const creds = { username: 'warm-user', password: 'pw' };
    const lease1 = await pool.admit(creds);
    const first = await lease1.open();
    lease1.release('reuse');

    first.failEnsureAuth = () => new DkCloudSessionExpiredError('expired server-side');

    const lease2 = await pool.admit(creds);
    const second = await lease2.open();
    assert.equal(first.ensureAuthCalls, 1);
    assert.equal(first.closed, true);
    assert.equal(second.id, 'b1-s2');
    lease2.release('reuse');

    second.failEnsureAuth = () => new DkCloudSessionExpiredError('expired again');
    let fnCalls = 0;
    const thirdId = await pool.withSession(
      creds,
      async (session) => {
        fnCalls += 1;
        return session.id;
      },
      { allowRelogin: false },
    );
    assert.equal(second.ensureAuthCalls, 1);
    assert.equal(second.closed, true);
    assert.equal(thirdId, 'b1-s3');
    assert.equal(fnCalls, 1);

    await pool.shutdown();
  });

  it('pins warm entry during deferred ensureAuthenticated() so another account cannot LRU-evict it at maxSessions: 1', async () => {
    const authStarted = Promise.withResolvers<void>();
    const releaseAuth = Promise.withResolvers<void>();
    const browserCtrl = createFakeBrowser('b1');
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      acquireTimeoutMs: 40,
      launchBrowser: async () => browserCtrl.browser,
    });

    const credsA = { username: 'user-a', password: 'pw' };
    await pool.withSession(credsA, async () => {});
    const sessionA = browserCtrl.sessions[0];
    assert.ok(sessionA !== undefined);

    sessionA.onEnsureAuth = async () => {
      authStarted.resolve();
      await releaseAuth.promise;
    };

    const callA = pool.withSession(credsA, async (session) => ({
      id: session.id,
      closedDuringCallback: session.closed,
    }));
    await authStarted.promise;

    await assert.rejects(
      () => pool.admit({ username: 'user-b', password: 'pw' }),
      (err: unknown) => err instanceof DkCloudBusyError && err.code === 'SIDECAR_BUSY',
    );
    assert.equal(sessionA.closed, false);

    releaseAuth.resolve();
    const result = await callA;
    assert.deepEqual(result, { id: sessionA.id, closedDuringCallback: false });
    assert.equal(sessionA.closed, false);
    assert.equal(sessionA.ensureAuthCalls, 1);

    await pool.shutdown();
  });

  it('disposes context when release is called with discard', async () => {
    const browserCtrl = createFakeBrowser('b1');
    const pool = new SessionPool<FakeSession>({
      launchBrowser: async () => browserCtrl.browser,
    });

    const creds = { username: 'discard-user', password: 'pw' };
    const lease1 = await pool.admit(creds);
    const first = await lease1.open();
    lease1.release('discard');

    const lease2 = await pool.admit(creds);
    const second = await lease2.open();
    assert.equal(first.loggedOut, true);
    assert.equal(first.closed, true);
    assert.notEqual(first.id, second.id);

    lease2.release('reuse');
    await pool.shutdown();
  });

  it('retries safe reads once after session expiry and never replays when allowRelogin is false', async () => {
    const browserCtrl = createFakeBrowser('b1');
    const pool = new SessionPool<FakeSession>({
      launchBrowser: async () => browserCtrl.browser,
    });

    const creds = { username: 'reader', password: 'pw' };
    let safeAttempts = 0;
    const result = await pool.withSession(
      creds,
      async (session) => {
        safeAttempts += 1;
        if (safeAttempts === 1) {
          throw new DkCloudSessionExpiredError('expired');
        }
        return session.id;
      },
      { allowRelogin: true },
    );

    assert.equal(safeAttempts, 2);
    assert.equal(result, 'b1-s2');
    assert.equal(browserCtrl.sessions[0]?.closed, true);

    let unsafeAttempts = 0;
    await assert.rejects(
      () =>
        pool.withSession(creds, async () => {
          unsafeAttempts += 1;
          throw new DkCloudSessionExpiredError('expired again');
        }),
      DkCloudSessionExpiredError,
    );
    assert.equal(unsafeAttempts, 1);

    await pool.shutdown();
    assert.equal(browserCtrl.sessions[1]?.closed, true);
  });

  it('performs single-flight Chromium relaunch on unexpected disconnect', async () => {
    const browsers: FakeBrowserControl[] = [];
    const launchStarted = Promise.withResolvers<void>();
    const allowSecondLaunch = Promise.withResolvers<void>();

    const pool = new SessionPool<FakeSession>({
      launchBrowser: async () => {
        const ctrl = createFakeBrowser(`b${browsers.length + 1}`);
        browsers.push(ctrl);
        if (browsers.length === 2) {
          launchStarted.resolve();
          await allowSecondLaunch.promise;
        }
        return ctrl.browser;
      },
    });

    await pool.ensureBrowser();
    assert.equal(browsers.length, 1);

    browsers[0]?.disconnect();
    const callers = [
      pool.ensureBrowser(),
      pool.ensureBrowser(),
      pool.ensureBrowser(),
      pool.ensureBrowser(),
    ];

    await launchStarted.promise;
    allowSecondLaunch.resolve();
    const resolved = await Promise.all(callers);

    assert.equal(browsers.length, 2);
    for (const browser of resolved) {
      assert.equal(browser, browsers[1]?.browser);
    }

    browsers[0]?.disconnect();
    assert.equal(pool.getStats().browserConnected, true);

    await pool.shutdown();
    assert.equal(browsers[1]?.closed, true);
  });

  it('shuts down promptly with an idle lease, waits for active work, and awaits all disposals', async () => {
    const workStarted = Promise.withResolvers<void>();
    const releaseWork = Promise.withResolvers<void>();
    const disposalStarted = Promise.withResolvers<void>();
    const releaseDisposal = Promise.withResolvers<void>();
    const diagnostics: Array<[string, string]> = [];

    const browserCtrl = createFakeBrowser('b1', (_creds, session) => {
      if (session.id === 'b1-s1') {
        session.onLogout = async () => {
          throw new TypeError('secret-url-with-guid=12345');
        };
        session.onClose = async () => {
          disposalStarted.resolve();
          await releaseDisposal.promise;
        };
      }
    });
    const pool = new SessionPool<FakeSession>({
      launchBrowser: async () => browserCtrl.browser,
      onDiagnostic: (event, errorName) => {
        diagnostics.push([event, errorName]);
      },
    });

    const idleLease = await pool.admit({ username: 'idle', password: 'pw' });
    const idleLeased = await idleLease.open();
    const activeWork = pool.withSession({ username: 'busy', password: 'pw' }, async () => {
      workStarted.resolve();
      await releaseWork.promise;
    });
    await workStarted.promise;

    let shutdownDone = false;
    const shutdownPromise = pool.shutdown().then(() => {
      shutdownDone = true;
    });

    await Promise.resolve();
    assert.equal(shutdownDone, false);

    await assert.rejects(
      () => pool.withSession({ username: 'u2', password: 'pw' }, async () => {}),
      DkCloudBusyError,
    );

    releaseWork.resolve();
    await activeWork;
    await disposalStarted.promise;
    assert.equal(shutdownDone, false);

    releaseDisposal.resolve();
    await shutdownPromise;

    assert.equal(idleLeased.loggedOut, true);
    assert.equal(idleLeased.closed, true);
    assert.equal(browserCtrl.closed, true);
    assert.equal(pool.getStats().activeSessions, 0);
    assert.deepEqual(diagnostics, [['session_logout_failed', 'TypeError']]);
  });

  it('does not hang shutdown when an admitted or leased session has no active work', async () => {
    const browserCtrl = createFakeBrowser('b1');
    const pool = new SessionPool<FakeSession>({
      launchBrowser: async () => browserCtrl.browser,
    });

    const lease1 = await pool.admit({ username: 'u1', password: 'pw' });
    const leased = await lease1.open();
    await pool.admit({ username: 'u2', password: 'pw' });

    await pool.shutdown();

    assert.equal(leased.loggedOut, true);
    assert.equal(leased.closed, true);
    assert.equal(browserCtrl.closed, true);
    assert.equal(pool.getStats().activeSessions, 0);
  });

  it('Y-11: concurrent open() calls on one lease share a single login and keep maxSessions', async () => {
    const loginStarted = Promise.withResolvers<void>();
    const releaseLogin = Promise.withResolvers<void>();
    const browserCtrl = createFakeBrowser('b1', async () => {
      loginStarted.resolve();
      await releaseLogin.promise;
    });
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      launchBrowser: async () => browserCtrl.browser,
    });

    const lease = await pool.admit({ username: 'user-a', password: 'pw' });
    const p1 = lease.open();
    const p2 = lease.open();
    await loginStarted.promise;
    releaseLogin.resolve();

    const [s1, s2] = await Promise.all([p1, p2]);
    assert.equal(s1, s2);
    assert.equal(browserCtrl.loginCalls, 1);
    assert.equal(pool.getStats().activeSessions, 1);

    lease.release('reuse');
    await pool.shutdown();
    assert.ok(browserCtrl.sessions.every((session) => session.closed));
  });

  it('Y-11: abort or release while waiting for a slot after expiry wakes immediately and skips login', async () => {
    for (const mode of ['abort', 'release'] as const) {
      const closeStarted = Promise.withResolvers<void>();
      const releaseClose = Promise.withResolvers<void>();
      const browserCtrl = createFakeBrowser('b1');
      const pool = new SessionPool<FakeSession>({
        maxSessions: 1,
        acquireTimeoutMs: 5_000,
        launchBrowser: async () => browserCtrl.browser,
      });

      const creds = { username: 'warm-user', password: 'pw' };
      const lease1 = await pool.admit(creds);
      const first = await lease1.open();
      lease1.release('reuse');

      first.failEnsureAuth = () => new DkCloudSessionExpiredError('expired server-side');
      first.onClose = async () => {
        closeStarted.resolve();
        await releaseClose.promise;
      };

      const controller = new AbortController();
      const lease2 = await pool.admit(creds, { signal: controller.signal });
      const openPromise = lease2.open();
      await closeStarted.promise;

      const startMs = Date.now();
      if (mode === 'abort') {
        controller.abort();
      } else {
        lease2.release('reuse');
      }

      await assert.rejects(openPromise, DkCloudBusyError);
      const elapsedMs = Date.now() - startMs;
      assert.ok(elapsedMs < 500, `Expected prompt wakeup on ${mode}, took ${elapsedMs}ms`);

      releaseClose.resolve();
      await pool.shutdown();
      assert.equal(browserCtrl.loginCalls, 1, `Expected no login after ${mode}`);
    }
  });

  it('Y-11: release during ensureBrowser() does not start browser.login()', async () => {
    const launchStarted = Promise.withResolvers<void>();
    const releaseLaunch = Promise.withResolvers<void>();
    const browserCtrl = createFakeBrowser('b1');
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      launchBrowser: async () => {
        launchStarted.resolve();
        await releaseLaunch.promise;
        return browserCtrl.browser;
      },
    });

    const lease = await pool.admit({ username: 'user-a', password: 'pw' });
    const openPromise = lease.open();
    await launchStarted.promise;

    lease.release('reuse');
    releaseLaunch.resolve();

    await assert.rejects(openPromise, DkCloudBusyError);
    assert.equal(browserCtrl.loginCalls, 0);
    await pool.shutdown();
  });

  it('Y-13: reserveSlot does not evict a healthy idle session while a disposal is about to free a slot', async () => {
    const closeStarted = Promise.withResolvers<void>();
    const releaseClose = Promise.withResolvers<void>();
    const browserCtrl = createFakeBrowser('b1', (_creds, session) => {
      if (session.id === 'b1-s2') {
        session.onClose = async () => {
          closeStarted.resolve();
          await releaseClose.promise;
        };
      }
    });
    const pool = new SessionPool<FakeSession>({
      maxSessions: 2,
      acquireTimeoutMs: 1_000,
      launchBrowser: async () => browserCtrl.browser,
    });

    const leaseA = await pool.admit({ username: 'user-a', password: 'pw' });
    const sessionA = await leaseA.open();
    leaseA.release('reuse');

    const leaseB = await pool.admit({ username: 'user-b', password: 'pw' });
    await leaseB.open();
    leaseB.release('discard');
    await closeStarted.promise;

    assert.equal(pool.getStats().activeSessions, 2);

    const admitC = pool.admit({ username: 'user-c', password: 'pw' });
    await Promise.resolve();
    assert.equal(sessionA.closed, false);
    assert.equal(sessionA.loggedOut, false);

    releaseClose.resolve();
    const leaseC = await admitC;
    assert.equal(sessionA.closed, false);
    assert.equal(sessionA.loggedOut, false);

    leaseC.release('reuse');
    await pool.shutdown();
  });

  it('R8-3: stalled context close retires browser, lets other leased session finish, holds slot until kill exits, then admits on fresh browser', async () => {
    const killStarted = Promise.withResolvers<void>();
    const releaseKill = Promise.withResolvers<void>();
    let genCount = 0;
    const killedBrowsers: string[] = [];
    const browsers = new Map<string, FakeBrowserControl>();

    const pool = new SessionPool<FakeSession>({
      maxSessions: 2,
      acquireTimeoutMs: 2_000,
      disposalTimeoutMs: 120,
      browserCloseTimeoutMs: 80,
      launchBrowser: async () => {
        const id = `b${++genCount}`;
        const ctrl = createFakeBrowser(id, (creds, session) => {
          if (id === 'b1' && creds.username === 'user-a') {
            // Never resolves context close.
            session.onClose = () => new Promise<void>(() => {});
          }
        });
        const wrapped: PoolBrowser<FakeSession> = {
          ...ctrl.browser,
          close: () => (id === 'b1' ? new Promise<void>(() => {}) : ctrl.browser.close()),
          kill: async () => {
            killedBrowsers.push(id);
            killStarted.resolve();
            await releaseKill.promise;
            ctrl.disconnect();
          },
        };
        browsers.set(id, ctrl);
        return wrapped;
      },
    });

    const leaseA = await pool.admit({ username: 'user-a', password: 'pw' });
    await leaseA.open();
    const leaseB = await pool.admit({ username: 'user-b', password: 'pw' });
    const sessionB = await leaseB.open();

    // Trigger stalled close on A; B is still leased on b1 so b1 must NOT be killed yet.
    leaseA.release('discard');
    await new Promise((r) => setTimeout(r, 220));
    assert.deepEqual(killedBrowsers, []);
    assert.equal(pool.getStats().activeSessions, 2);

    // B finishes cleanly on b1 within its own deadline.
    assert.equal(sessionB.closed, false);
    leaseB.release('reuse');

    await killStarted.promise;
    assert.deepEqual(killedBrowsers, ['b1']);
    // Slot from A remains occupied until b1 process exit completes.
    assert.ok(pool.getStats().activeSessions >= 1);

    releaseKill.resolve();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(pool.getStats().activeSessions, 0);

    // A new account is admitted on a fresh browser b2.
    const leaseC = await pool.admit({ username: 'user-c', password: 'pw' });
    const sessionC = await leaseC.open();
    assert.ok(sessionC.id.startsWith('b2-'));
    leaseC.release('discard');
    await pool.shutdown();
  });

  it('R8-3: hung browser.close() during shutdown escalates to kill() and finishes', async () => {
    let killed = false;
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      acquireTimeoutMs: 1_000,
      disposalTimeoutMs: 150,
      browserCloseTimeoutMs: 100,
      shutdownTimeoutMs: 1_500,
      launchBrowser: async () => {
        const ctrl = createFakeBrowser('b1');
        return {
          ...ctrl.browser,
          close: () => new Promise<void>(() => {}),
          kill: async () => {
            killed = true;
            ctrl.disconnect();
          },
        };
      },
    });

    const lease = await pool.admit({ username: 'user-a', password: 'pw' });
    await lease.open();
    lease.release('reuse');

    await pool.shutdown();
    assert.equal(killed, true);
  });

  it('R8-3: shutdown outer deadline force-kills browsers and rejects with DkCloudTimeoutError', async () => {
    let killed = false;
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      acquireTimeoutMs: 1_000,
      disposalTimeoutMs: 100,
      browserCloseTimeoutMs: 100,
      shutdownTimeoutMs: 250,
      launchBrowser: async () => {
        const ctrl = createFakeBrowser('b1', (_creds, session) => {
          session.onClose = () => new Promise<void>(() => {});
        });
        return {
          ...ctrl.browser,
          close: () => new Promise<void>(() => {}),
          kill: async () => {
            killed = true;
            // Keep first kill hanging past shutdownTimeoutMs to test outer deadline.
            await new Promise<void>(() => {});
          },
        };
      },
    });

    const lease = await pool.admit({ username: 'user-a', password: 'pw' });
    await lease.open();
    lease.release('discard');

    await assert.rejects(() => pool.shutdown(), DkCloudTimeoutError);
    assert.equal(killed, true);
  });

  it('R8-3: failed browser.kill() retains slot and generation until process exit is confirmed', async () => {
    let closeCalledAfterExpiry = false;
    let killAttempts = 0;
    let ctrlRef: FakeBrowserControl | undefined;
    const firstKillFailed = Promise.withResolvers<void>();

    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      acquireTimeoutMs: 500,
      disposalTimeoutMs: 80,
      browserCloseTimeoutMs: 1_000,
      shutdownTimeoutMs: 1_500,
      onDiagnostic: (event) => {
        if (event === 'browser_kill_failed') {
          firstKillFailed.resolve();
        }
      },
      launchBrowser: async () => {
        const ctrl = createFakeBrowser('b1', (_creds, session) => {
          session.onClose = () => new Promise<void>(() => {});
        });
        ctrlRef = ctrl;
        return {
          ...ctrl.browser,
          close: () => {
            closeCalledAfterExpiry = true;
            return new Promise<void>(() => {});
          },
          kill: async () => {
            killAttempts += 1;
            if (killAttempts === 1) {
              throw new Error('EPERM simulating failed kill');
            }
            ctrl.disconnect();
          },
        };
      },
    });

    const lease = await pool.admit({ username: 'user-a', password: 'pw' });
    await lease.open();
    lease.release('discard');

    // Wait deterministically for the disposal timeout + failed kill attempt.
    await firstKillFailed.promise;
    // Shared disposal deadline had already elapsed, so close() was skipped in favor of kill().
    assert.equal(closeCalledAfterExpiry, false);
    assert.equal(killAttempts, 1);
    // Slot must remain occupied because kill() failed and exit was NOT confirmed.
    assert.equal(pool.getStats().activeSessions, 1);

    // Shutdown retries termination; second kill() confirms exit and frees the slot.
    await pool.shutdown();
    assert.equal(killAttempts, 2);
    assert.equal(pool.getStats().activeSessions, 0);
    assert.ok(ctrlRef !== undefined);
  });

  it('holds slot after crash disconnect until waitForExit resolves', async () => {
    const exitDeferred = Promise.withResolvers<void>();
    let ctrlRef: FakeBrowserControl | undefined;
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      acquireTimeoutMs: 500,
      disposalTimeoutMs: 100,
      browserCloseTimeoutMs: 1_000,
      shutdownTimeoutMs: 1_500,
      launchBrowser: async () => {
        const ctrl = createFakeBrowser('b1');
        ctrlRef = ctrl;
        return {
          ...ctrl.browser,
          kill: async () => {
            await exitDeferred.promise;
          },
          waitForExit: () => exitDeferred.promise,
        };
      },
    });

    const lease = await pool.admit({ username: 'user-a', password: 'pw' });
    await lease.open();
    assert.equal(pool.getStats().activeSessions, 1);

    try {
      // Simulate WebSocket disconnect while the Chromium process is still alive.
      ctrlRef?.disconnect();
      await new Promise((r) => setImmediate(r));
      // Even after session disposal completes, the slot stays held until waitForExit resolves.
      assert.equal(pool.getStats().activeSessions, 1);
    } finally {
      exitDeferred.resolve();
      await pool.shutdown();
    }
    assert.equal(pool.getStats().activeSessions, 0);
  });

  it('holds both slots for maxSessions: 2 after crash disconnect until waitForExit resolves', async () => {
    const exitDeferred = Promise.withResolvers<void>();
    let genCount = 0;
    let firstCtrl: FakeBrowserControl | undefined;
    const pool = new SessionPool<FakeSession>({
      maxSessions: 2,
      acquireTimeoutMs: 80,
      disposalTimeoutMs: 100,
      browserCloseTimeoutMs: 1_000,
      shutdownTimeoutMs: 1_500,
      launchBrowser: async () => {
        const id = `b${++genCount}`;
        const ctrl = createFakeBrowser(id);
        if (id === 'b1') {
          firstCtrl = ctrl;
          return {
            ...ctrl.browser,
            kill: async () => {
              await exitDeferred.promise;
            },
            waitForExit: () => exitDeferred.promise,
          };
        }
        return ctrl.browser;
      },
    });

    const leaseA = await pool.admit({ username: 'user-a', password: 'pw' });
    await leaseA.open();
    const leaseB = await pool.admit({ username: 'user-b', password: 'pw' });
    await leaseB.open();
    leaseA.release('reuse');
    leaseB.release('reuse');
    assert.equal(pool.getStats().activeSessions, 2);

    try {
      firstCtrl?.disconnect();
      await new Promise((r) => setImmediate(r));
      assert.equal(pool.getStats().activeSessions, 2);
      // A replacement caller must NOT be admitted before the crashed browser exits.
      await assert.rejects(
        () => pool.admit({ username: 'user-c', password: 'pw' }),
        DkCloudBusyError,
      );
    } finally {
      exitDeferred.resolve();
      await pool.shutdown();
    }
    assert.equal(pool.getStats().activeSessions, 0);
  });

  it('bounds hanging kill() by browserCloseTimeoutMs and fails shutdown when exit is unconfirmed', async () => {
    const killTimedOut = Promise.withResolvers<void>();
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      acquireTimeoutMs: 500,
      disposalTimeoutMs: 60,
      browserCloseTimeoutMs: 60,
      shutdownTimeoutMs: 1_000,
      onDiagnostic: (event, errorName) => {
        if (event === 'browser_kill_failed' && errorName === 'DkCloudTimeoutError') {
          killTimedOut.resolve();
        }
      },
      launchBrowser: async () => {
        const ctrl = createFakeBrowser('b1', (_creds, session) => {
          session.onClose = () => new Promise<void>(() => {});
        });
        return {
          ...ctrl.browser,
          close: () => new Promise<void>(() => {}),
          kill: () => new Promise<void>(() => {}),
        };
      },
    });

    const lease = await pool.admit({ username: 'user-a', password: 'pw' });
    await lease.open();
    lease.release('discard');

    await killTimedOut.promise;
    assert.equal(pool.getStats().activeSessions, 1);
    await assert.rejects(() => pool.shutdown(), DkCloudTimeoutError);
  });

  it('frees retired slot automatically on late process exit without calling shutdown', async () => {
    const exitDeferred = Promise.withResolvers<void>();
    const killTimedOut = Promise.withResolvers<void>();
    let ctrlRef: FakeBrowserControl | undefined;
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      acquireTimeoutMs: 500,
      disposalTimeoutMs: 50,
      browserCloseTimeoutMs: 50,
      shutdownTimeoutMs: 1_000,
      onDiagnostic: (event, errorName) => {
        if (event === 'browser_kill_failed' && errorName === 'DkCloudTimeoutError') {
          killTimedOut.resolve();
        }
      },
      launchBrowser: async () => {
        const ctrl = createFakeBrowser('b1');
        ctrlRef = ctrl;
        return {
          ...ctrl.browser,
          kill: () => new Promise<void>(() => {}),
          waitForExit: () => exitDeferred.promise,
        };
      },
    });

    const lease = await pool.admit({ username: 'user-a', password: 'pw' });
    await lease.open();
    lease.release('reuse');

    ctrlRef?.disconnect();
    await killTimedOut.promise;
    assert.equal(pool.getStats().activeSessions, 1);

    // Process exits after the bounded kill timed out; slot must release without shutdown().
    exitDeferred.resolve();
    await new Promise((r) => setImmediate(r));
    assert.equal(pool.getStats().activeSessions, 0);
    await pool.shutdown();
  });

  it('holds both reservations and never exceeds maxSessions when two simultaneous logins crash', async () => {
    const loginFailDeferred = Promise.withResolvers<void>();
    const exitDeferred = Promise.withResolvers<void>();
    const bothStarted = Promise.withResolvers<void>();
    let started = 0;
    let firstCtrl: FakeBrowserControl | undefined;
    let maxObserved = 0;
    const pool = new SessionPool<FakeSession>({
      maxSessions: 2,
      acquireTimeoutMs: 80,
      disposalTimeoutMs: 60,
      browserCloseTimeoutMs: 1_000,
      shutdownTimeoutMs: 1_500,
      launchBrowser: async () => {
        const ctrl = createFakeBrowser('b1', async () => {
          started += 1;
          if (started === 2) {
            bothStarted.resolve();
          }
          await loginFailDeferred.promise;
          throw new Error('browser crashed during login');
        });
        firstCtrl = ctrl;
        return {
          ...ctrl.browser,
          kill: async () => {
            await exitDeferred.promise;
          },
          waitForExit: () => exitDeferred.promise,
        };
      },
    });

    const leaseA = await pool.admit({ username: 'user-a', password: 'pw' });
    const leaseB = await pool.admit({ username: 'user-b', password: 'pw' });
    const openA = leaseA.open();
    const openB = leaseB.open();
    await bothStarted.promise;
    assert.equal(pool.getStats().activeSessions, 2);

    firstCtrl?.disconnect();
    // Fail and release both logins BEFORE process exit confirms.
    loginFailDeferred.resolve();
    await Promise.allSettled([openA, openB]);
    leaseA.release('discard');
    leaseB.release('discard');
    await new Promise((r) => setImmediate(r));
    maxObserved = Math.max(maxObserved, pool.getStats().activeSessions);
    assert.equal(maxObserved, 2);

    // Replacement must still be blocked until real exit even after both logins failed and released.
    await assert.rejects(
      () => pool.admit({ username: 'user-c', password: 'pw' }),
      DkCloudBusyError,
    );
    maxObserved = Math.max(maxObserved, pool.getStats().activeSessions);
    assert.equal(maxObserved, 2);

    exitDeferred.resolve();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(pool.getStats().activeSessions, 0);
    await pool.shutdown();
  });

  it('terminates retired generation when disconnect disposal finishes before warm auth rejects', async () => {
    const exitDeferred = Promise.withResolvers<void>();
    const authRejectDeferred = Promise.withResolvers<void>();
    let firstCtrl: FakeBrowserControl | undefined;
    let killCalls = 0;
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      acquireTimeoutMs: 200,
      disposalTimeoutMs: 60,
      browserCloseTimeoutMs: 200,
      shutdownTimeoutMs: 1_000,
      launchBrowser: async () => {
        const ctrl = createFakeBrowser('b1');
        firstCtrl = ctrl;
        return {
          ...ctrl.browser,
          login: async (creds, opts) => {
            const sess = await ctrl.browser.login(creds, opts);
            sess.ensureAuthenticated = async () => {
              await authRejectDeferred.promise;
              throw new DkCloudSessionExpiredError('warm auth failed after disconnect');
            };
            return sess;
          },
          kill: async () => {
            killCalls += 1;
            exitDeferred.resolve();
          },
          waitForExit: () => exitDeferred.promise,
        };
      },
    });

    const lease1 = await pool.admit({ username: 'warm-u', password: 'pw' });
    await lease1.open();
    lease1.release('reuse');

    const lease2 = await pool.admit({ username: 'warm-u', password: 'pw' });
    const reopen = lease2.open();
    await new Promise((r) => setImmediate(r));
    // Disconnect and let entry disposal finish BEFORE ensureAuthenticated rejects.
    firstCtrl?.disconnect();
    await new Promise((r) => setImmediate(r));
    authRejectDeferred.resolve();
    await Promise.allSettled([reopen]);
    lease2.release('discard');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.ok(killCalls >= 1, 'retired generation must be terminated after warm auth rejects');
    assert.equal(pool.getStats().activeSessions, 0);
    await pool.shutdown();
  });

  it('retires wedged browser on context creation timeout so next login launches a new browser', async () => {
    const exitDeferred = Promise.withResolvers<void>();
    let launchCount = 0;
    const pool = new SessionPool<FakeSession>({
      maxSessions: 1,
      acquireTimeoutMs: 500,
      disposalTimeoutMs: 50,
      browserCloseTimeoutMs: 60,
      shutdownTimeoutMs: 1_500,
      launchBrowser: async () => {
        const gen = ++launchCount;
        const ctrl = createFakeBrowser(`b${gen}`, async () => {
          if (gen === 1) {
            pool.retireBrowserHandle(wrapped);
            throw new DkCloudTimeoutError('Timed out during creating browser context.');
          }
        });
        const wrapped: PoolBrowser<FakeSession> = {
          ...ctrl.browser,
          close: () => (gen === 1 ? new Promise<void>(() => {}) : ctrl.browser.close()),
          kill: async () => {
            if (gen === 1) {
              exitDeferred.resolve();
            }
          },
          waitForExit: () => (gen === 1 ? exitDeferred.promise : Promise.resolve()),
        };
        return wrapped;
      },
    });

    const lease1 = await pool.admit({ username: 'user-a', password: 'pw' });
    await assert.rejects(() => lease1.open(), DkCloudTimeoutError);
    lease1.release('discard');

    const lease2 = await pool.admit({ username: 'user-b', password: 'pw' });
    const session2 = await lease2.open();
    assert.equal(launchCount, 2);
    assert.ok(session2.id.startsWith('b2-'));
    lease2.release('reuse');
    await pool.shutdown();
  });
});
