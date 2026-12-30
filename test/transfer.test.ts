/**
 * @module test/transfer
 * Tests for classifySessionLogEntry, sendData, receiveTransactions, waitForIdle,
 * transmitAndSettle, readFullProjection, executeCloudStep, and Round 2 fixes
 * X-4, X-7, X-12, X-15, X-16, X-17 (plus D-01, D-02, D-09, W-2, W-5, W-8, W-9, W-14, W-15).
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { errors, type Browser, type Route } from 'playwright-core';
import { NO_FIELD_FINAL_CHECK, dispatchWrite } from '../src/sdk/dom-helpers.ts';
import {
  DkCloudConflictError,
  DkCloudIncompleteReadError,
  DkCloudOperationError,
  DkCloudTimeoutError,
  DkCloudTransportError,
} from '../src/sdk/errors.ts';
import type { DoorKingSession } from '../src/sdk/session.ts';
import { OperationManager } from '../src/sdk/operations.ts';
import {
  classifySessionLogEntry,
  executeCloudStep,
  getSessionLog,
  readFullProjection,
  receiveTransactions,
  sendData,
  transmitAndSettle,
  waitForIdle,
} from '../src/sdk/transfer.ts';
import { SessionPool } from '../src/server/session-pool.ts';
import {
  launchTestBrowser,
  openMockSession,
  startMockPortal,
  type MockPortalServer,
} from './fixtures/mock-portal.ts';
import { SYNTHETIC_PORTAL_CONTRACT } from './fixtures/portal-contract.ts';
import { makeProjection } from './fixtures/projection.ts';

function makeFakeSessionLogSession(
  rowsByPoll: Array<Array<Record<string, string>>>,
  hooks?: {
    onRead?: (pollIndex: number) => void;
    onGoto?: (options?: { timeout?: number }) => void | Promise<void>;
    onWaitForSelector?: (selector: string, options?: { timeout?: number }) => void | Promise<void>;
    onClose?: () => void | Promise<void>;
    timeoutMs?: number;
    seenTimeouts?: number[];
  },
): DoorKingSession {
  let pollIndex = 0;
  const popup = {
    setDefaultTimeout(ms: number) {
      hooks?.seenTimeouts?.push(ms);
    },
    async goto(_url: string, options?: { timeout?: number }) {
      await hooks?.onGoto?.(options);
    },
    url: () => 'https://access.doorking.com/SessionLog.aspx',
    async waitForSelector(selector: string, options?: { timeout?: number }) {
      await hooks?.onWaitForSelector?.(selector, options);
    },
    async evaluate(_fn: unknown, arg?: unknown) {
      if (typeof arg === 'object' && arg !== null && 'id' in arg && arg.id === 'grdSessionLog') {
        const idx = pollIndex;
        pollIndex += 1;
        hooks?.onRead?.(idx);
        const pageRows = rowsByPoll[Math.min(idx, rowsByPoll.length - 1)] ?? [];
        return {
          status: 'ok',
          rows: pageRows.map((cells) => ({ cells, dataKey: [] })),
          pageIndex: 0,
          pageCount: 1,
        };
      }
      return false;
    },
    isClosed: () => false,
    async close() {
      await hooks?.onClose?.();
    },
  };

  return {
    timeoutMs: hooks?.timeoutMs ?? 30_000,
    contract: SYNTHETIC_PORTAL_CONTRACT,
    async getSessionContext() {
      return {
        userId: 'u1',
        guid: 'g1',
        timezone: '0',
        timezoneId: '0',
        localUser: false,
      };
    },
    async buildPopupUrl() {
      return 'https://access.doorking.com/SessionLog.aspx';
    },
    getContext() {
      return {
        async newPage() {
          return { ...popup };
        },
      };
    },
  } as unknown as DoorKingSession;
}

describe('classifySessionLogEntry (X-12, W-9, D-02)', () => {
  const base = {
    date: '12/30/2026',
    time: '01:00:00',
    session: '12-30-001',
    event: 'Send Data',
  };

  test('failure wording never classifies as success', () => {
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'Completed with errors', log: '100% complete' }),
      'failed',
    );
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'Failed', log: '45% complete' }),
      'failed',
    );
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'Failed', log: 'No answer' }),
      'failed',
    );
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'Aborted', log: 'Cancelled by user' }),
      'failed',
    );
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'Timeout', log: 'Timed out' }),
      'failed',
    );
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'Not complete', log: '100% complete' }),
      'running',
    );
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'Complete', log: '100% complete' }),
      'running',
    );
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'succeeded', log: '100% complete' }),
      'running',
    );
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'Succeeded', log: '99.5% complete' }),
      'running',
    );
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'Succeeded', log: '0.5% sending' }),
      'running',
    );
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'Succeeded', log: '45% complete' }),
      'running',
    );
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'Dialing', log: 'Connecting' }),
      'running',
    );
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'MysteryStatus', log: 'Succeeded' }),
      'running',
    );
    assert.equal(classifySessionLogEntry({ ...base, status: '', log: '' }), 'running');
    assert.equal(classifySessionLogEntry({ ...base, status: '', log: '100% complete' }), 'running');
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'Succeeded', log: '100% complete' }),
      'succeeded',
    );
    assert.equal(
      classifySessionLogEntry({ ...base, status: 'Succeeded', log: '100.0% complete' }),
      'succeeded',
    );
    assert.equal(classifySessionLogEntry({ ...base, status: 'Succeeded', log: '' }), 'succeeded');
  });

  test('W-8: waitForIdle honors absolute deadlineAt beyond 120s when timeoutMs is omitted', async () => {
    const origNow = Date.now;
    const t0 = origNow();
    let fakeNow = t0;
    const seenPolls: number[] = [];
    Date.now = () => fakeNow;

    const fakeSession = makeFakeSessionLogSession(
      [
        [
          {
            Date: '12/30/2026',
            Time: '01:00:00',
            Session: '12-30-777',
            Event: 'Send Data',
            Status: 'Running',
            Log: '10% complete',
          },
        ],
        [
          {
            Date: '12/30/2026',
            Time: '01:02:30',
            Session: '12-30-777',
            Event: 'Send Data',
            Status: 'Running',
            Log: '60% complete',
          },
        ],
        [
          {
            Date: '12/30/2026',
            Time: '01:05:00',
            Session: '12-30-777',
            Event: 'Send Data',
            Status: 'Succeeded',
            Log: '100% complete',
          },
        ],
      ],
      {
        onRead() {
          seenPolls.push(fakeNow - t0);
        },
        onClose() {
          if (seenPolls.length === 1) {
            fakeNow = t0 + 150_000;
          } else if (seenPolls.length === 2) {
            fakeNow = t0 + 300_000;
          }
        },
      },
    );

    try {
      const entries = await waitForIdle(fakeSession, '10001', {
        dataCommSessionId: '12-30-777',
        pollIntervalMs: 1,
        deadlineAt: t0 + 900_000,
      });
      assert.deepEqual(seenPolls, [0, 150_000, 300_000]);
      assert.equal(entries[0]?.status, 'Succeeded');
    } finally {
      Date.now = origNow;
    }
  });

  test('X-17, Z-2: in-time grid read finishing past deadline still counts, while read failure past deadline reports TIMEOUT', async () => {
    const origNow = Date.now;
    const t0 = origNow();
    let fakeNow = t0;
    const seenTimeouts: number[] = [];
    Date.now = () => fakeNow;

    const succeededRow = {
      Date: '12/30/2026',
      Time: '01:00:00',
      Session: '12-30-778',
      Event: 'Send Data',
      Status: 'Succeeded',
      Log: '100% complete',
    };

    try {
      // Grid evaluation started in time and finished 3s past deadline -> truthful result still counts (X-17, Z-2).
      const lateSession = makeFakeSessionLogSession([[succeededRow]], {
        timeoutMs: 30_000,
        seenTimeouts,
        onRead() {
          fakeNow = t0 + 5_000;
        },
      });
      const lateEntries = await waitForIdle(lateSession, '10001', {
        dataCommSessionId: '12-30-778',
        pollIntervalMs: 1,
        deadlineAt: t0 + 2_000,
      });
      assert.equal(lateEntries[0]?.status, 'Succeeded');
      assert.equal(seenTimeouts[0], 2_000);

      // Non-timeout read failure occurring past deadline -> must report TIMEOUT.
      fakeNow = t0;
      const lateFailureSession = makeFakeSessionLogSession([[succeededRow]], {
        timeoutMs: 30_000,
        onRead() {
          fakeNow = t0 + 5_000;
          throw new DkCloudIncompleteReadError('Grid disappeared after deadline');
        },
      });
      await assert.rejects(
        () =>
          waitForIdle(lateFailureSession, '10001', {
            dataCommSessionId: '12-30-778',
            pollIntervalMs: 1,
            deadlineAt: t0 + 2_000,
          }),
        (err: unknown) => err instanceof DkCloudTimeoutError && err.code === 'TIMEOUT',
      );

      // Read finishes before deadline; clock crosses deadline only during popup.close() -> result still counts.
      fakeNow = t0;
      const onTimeSession = makeFakeSessionLogSession([[succeededRow]], {
        timeoutMs: 30_000,
        onClose() {
          fakeNow = t0 + 5_000;
        },
      });
      const entries = await waitForIdle(onTimeSession, '10001', {
        dataCommSessionId: '12-30-778',
        pollIntervalMs: 1,
        deadlineAt: t0 + 2_000,
      });
      assert.equal(entries[0]?.status, 'Succeeded');
    } finally {
      Date.now = origNow;
    }
  });

  test('Y-6: popup navigation and selector wait share absolute settle deadline and map timeouts to TIMEOUT', async () => {
    const origNow = Date.now;
    const t0 = origNow();
    let fakeNow = t0;
    const seenGotoTimeouts: Array<number | undefined> = [];
    const seenSelectorTimeouts: Array<number | undefined> = [];
    Date.now = () => fakeNow;

    try {
      // Navigation eats 800ms of 1000ms; waitForSelector must get 200ms (not 1000ms) and map TimeoutError -> DkCloudTimeoutError.
      const selectorTimeoutSession = makeFakeSessionLogSession([[]], {
        timeoutMs: 30_000,
        onGoto(options) {
          seenGotoTimeouts.push(options?.timeout);
          fakeNow = t0 + 800;
        },
        onWaitForSelector(_selector, options) {
          seenSelectorTimeouts.push(options?.timeout);
          throw new errors.TimeoutError('waitForSelector timed out');
        },
      });
      await assert.rejects(
        () =>
          getSessionLog(selectorTimeoutSession, '10001', {
            allPages: true,
            deadlineAt: t0 + 1_000,
          }),
        (err: unknown) => err instanceof DkCloudTimeoutError && err.code === 'TIMEOUT',
      );
      assert.deepEqual(seenGotoTimeouts, [1_000]);
      assert.deepEqual(seenSelectorTimeouts, [200]);

      // popup.goto throwing Playwright TimeoutError must map to DkCloudTimeoutError (never INTERNAL_ERROR).
      fakeNow = t0;
      const gotoTimeoutSession = makeFakeSessionLogSession([[]], {
        timeoutMs: 30_000,
        onGoto() {
          throw new errors.TimeoutError('goto timed out');
        },
      });
      await assert.rejects(
        () =>
          getSessionLog(gotoTimeoutSession, '10001', {
            allPages: true,
            deadlineAt: t0 + 1_000,
          }),
        (err: unknown) => err instanceof DkCloudTimeoutError && err.code === 'TIMEOUT',
      );
    } finally {
      Date.now = origNow;
    }
  });

  test('Y-2: pins first single new session ID across disappearing rows and rejects later replacement or receipt contradiction', async () => {
    const baseRow = {
      Date: '12/30/2026',
      Time: '01:00:00',
      Session: '12-30-001',
      Event: 'Send Data',
      Status: 'Succeeded',
      Log: '100% complete',
    };

    // Disappearing and reappearing row keeps the pinned session ID and succeeds.
    const reappearSession = makeFakeSessionLogSession([
      [baseRow, { ...baseRow, Session: '12-30-A', Status: 'Running', Log: '20% complete' }],
      [baseRow],
      [baseRow, { ...baseRow, Session: '12-30-A', Status: 'Succeeded', Log: '100% complete' }],
    ]);
    const settled = await waitForIdle(reappearSession, '10001', {
      baselineSessionIds: ['12-30-001'],
      pollIntervalMs: 1,
      timeoutMs: 5_000,
    });
    assert.equal(
      settled.some((e) => e.session === '12-30-A' && e.status === 'Succeeded'),
      true,
    );

    // First poll pins A; second poll drops A and shows B -> must reject instead of re-pinning B.
    const replacedSession = makeFakeSessionLogSession([
      [baseRow, { ...baseRow, Session: '12-30-A', Status: 'Running', Log: '20% complete' }],
      [baseRow, { ...baseRow, Session: '12-30-B', Status: 'Succeeded', Log: '100% complete' }],
    ]);
    await assert.rejects(
      () =>
        waitForIdle(replacedSession, '10001', {
          baselineSessionIds: ['12-30-001'],
          pollIntervalMs: 1,
          timeoutMs: 5_000,
        }),
      (err: unknown) =>
        err instanceof DkCloudTransportError && err.details?.reason === 'ambiguous_session_log',
    );

    // When receipt names our session, unrelated new sessions are ignored until settle deadline (Z-2).
    const unrelatedNewSession = makeFakeSessionLogSession([
      [baseRow, { ...baseRow, Session: '12-30-B', Status: 'Succeeded', Log: '100% complete' }],
    ]);
    await assert.rejects(
      () =>
        waitForIdle(unrelatedNewSession, '10001', {
          dataCommSessionId: '12-30-A',
          baselineSessionIds: ['12-30-001'],
          pollIntervalMs: 5,
          timeoutMs: 40,
        }),
      (err: unknown) => err instanceof DkCloudTimeoutError && err.code === 'TIMEOUT',
    );

    // Receipt naming a baseline session ID fails immediately with zero polls.
    let polled = false;
    const staleReceiptSession = makeFakeSessionLogSession([[baseRow]], {
      onRead() {
        polled = true;
      },
    });
    await assert.rejects(
      () =>
        waitForIdle(staleReceiptSession, '10001', {
          dataCommSessionId: '12-30-001',
          baselineSessionIds: ['12-30-001'],
          pollIntervalMs: 1,
          timeoutMs: 5_000,
        }),
      (err: unknown) =>
        err instanceof DkCloudTransportError && err.details?.reason === 'stale_session_id',
    );
    assert.equal(polled, false);
  });

  test('Z-2: ignores unrelated new session while ours runs, and retries page_count_changed and single-read timeout before deadline', async () => {
    const baseRow = {
      Date: '12/30/2026',
      Time: '01:00:00',
      Session: '12-30-001',
      Event: 'Send Data',
      Status: 'Succeeded',
      Log: '100% complete',
    };

    // Unrelated new session B finishes while receipt session A is still running -> keep polling until A succeeds.
    const concurrentSession = makeFakeSessionLogSession([
      [
        baseRow,
        { ...baseRow, Session: '12-30-A', Status: 'Running', Log: '30% complete' },
        { ...baseRow, Session: '12-30-B', Status: 'Succeeded', Log: '100% complete' },
      ],
      [
        baseRow,
        { ...baseRow, Session: '12-30-A', Status: 'Succeeded', Log: '100% complete' },
        { ...baseRow, Session: '12-30-B', Status: 'Succeeded', Log: '100% complete' },
      ],
    ]);
    const settled = await waitForIdle(concurrentSession, '10001', {
      dataCommSessionId: '12-30-A',
      baselineSessionIds: ['12-30-001'],
      pollIntervalMs: 1,
      timeoutMs: 5_000,
    });
    assert.equal(
      settled.some((e) => e.session === '12-30-A' && e.status === 'Succeeded'),
      true,
    );

    // Log grows mid-poll (page_count_changed) before settle deadline -> poll again and succeed.
    let growCalls = 0;
    const growingSession = makeFakeSessionLogSession(
      [[baseRow, { ...baseRow, Session: '12-30-C', Status: 'Succeeded', Log: '100% complete' }]],
      {
        onRead() {
          growCalls += 1;
          if (growCalls === 1) {
            throw new DkCloudIncompleteReadError('Page count changed mid-poll', {
              reason: 'page_count_changed',
            });
          }
        },
      },
    );
    const afterGrowth = await waitForIdle(growingSession, '10001', {
      dataCommSessionId: '12-30-C',
      baselineSessionIds: ['12-30-001'],
      pollIntervalMs: 1,
      timeoutMs: 5_000,
    });
    assert.equal(growCalls, 2);
    assert.equal(
      afterGrowth.some((e) => e.session === '12-30-C' && e.status === 'Succeeded'),
      true,
    );

    // Single-read TIMEOUT before settle deadline -> poll again and succeed.
    let timeoutCalls = 0;
    const flakyReadSession = makeFakeSessionLogSession(
      [[baseRow, { ...baseRow, Session: '12-30-D', Status: 'Succeeded', Log: '100% complete' }]],
      {
        onRead() {
          timeoutCalls += 1;
          if (timeoutCalls === 1) {
            throw new DkCloudTimeoutError('Single read timed out');
          }
        },
      },
    );
    const afterTimeout = await waitForIdle(flakyReadSession, '10001', {
      dataCommSessionId: '12-30-D',
      baselineSessionIds: ['12-30-001'],
      pollIntervalMs: 1,
      timeoutMs: 5_000,
    });
    assert.equal(timeoutCalls, 2);
    assert.equal(
      afterTimeout.some((e) => e.session === '12-30-D' && e.status === 'Succeeded'),
      true,
    );
  });

  test('R4-4: multi-page SessionLog read honors shorter popup cap instead of later settle deadline', async () => {
    const origNow = Date.now;
    const t0 = origNow();
    let fakeNow = t0;
    Date.now = () => fakeNow;

    const moveTimes: number[] = [];
    let currentPage = 0;
    const pageCount = 4;
    const popup = {
      setDefaultTimeout() {},
      on() {},
      off() {},
      async goto() {},
      url: () => 'https://access.doorking.com/SessionLog.aspx',
      async waitForSelector() {},
      isClosed: () => false,
      async close() {},
      async evaluate(fn: unknown, arg?: unknown) {
        const src = String(fn);
        if (src.includes('__dkPostBackQueue')) {
          if (src.includes('add_endRequest')) {
            return { ok: true, isLogin: false };
          }
          return { error: null };
        }
        if (src.includes('set_pageIndex')) {
          const elapsed = fakeNow - t0;
          moveTimes.push(elapsed);
          const remaining = 1_000 - elapsed;
          if (remaining < 700) {
            fakeNow += Math.max(0, remaining);
            throw new DkCloudTimeoutError('Page move timed out at popup cap');
          }
          fakeNow += 700;
          if (
            typeof arg === 'object' &&
            arg !== null &&
            'pageIdx' in arg &&
            typeof arg.pageIdx === 'number'
          ) {
            currentPage = arg.pageIdx;
          }
          return undefined;
        }
        if (typeof arg === 'object' && arg !== null && 'id' in arg && arg.id === 'grdSessionLog') {
          return {
            status: 'ok',
            rows: [
              {
                cells: {
                  Date: '12/30/2026',
                  Time: '01:00:00',
                  Session: '12-30-900',
                  Event: 'Send Data',
                  Status: 'Succeeded',
                  Log: '100% complete',
                },
                dataKey: [],
              },
            ],
            pageIndex: currentPage,
            pageCount,
          };
        }
        return false;
      },
    };
    const fakeSession = {
      timeoutMs: 1_000,
      contract: SYNTHETIC_PORTAL_CONTRACT,
      async getSessionContext() {
        return { userId: 'u1', guid: 'g1', timezone: '0', timezoneId: '0', localUser: false };
      },
      async buildPopupUrl() {
        return 'https://access.doorking.com/SessionLog.aspx';
      },
      getContext() {
        return {
          async newPage() {
            return popup;
          },
        };
      },
    } as unknown as DoorKingSession;

    try {
      await assert.rejects(
        () =>
          getSessionLog(fakeSession, '10001', {
            allPages: true,
            timeoutMs: 1_000,
            deadlineAt: t0 + 10_000,
          }),
        DkCloudTimeoutError,
      );
      // With popup cap = 1000ms and 700ms per move, second move at 700ms has only 300ms left and times out at 1000ms.
      assert.deepEqual(moveTimes, [0, 700]);
    } finally {
      Date.now = origNow;
    }
  });
});

describe('transfer (X-4, X-7, X-15, X-16, X-17, D-01, D-02, D-09, W-2, W-5, W-14, W-15)', () => {
  let portal: MockPortalServer;
  let browser: Browser;

  before(async () => {
    portal = await startMockPortal();
    browser = await launchTestBrowser();
  });

  after(async () => {
    await browser.close();
    await portal.close();
  });

  test('an older transfer finishing is not our success', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      portal.state.sessionLog = [
        {
          date: '12/30/2026',
          time: '01:00:00',
          session: '12-30-001',
          event: 'Send Data',
          status: 'Running',
          log: '45% complete',
        },
      ];
      portal.state.sessionLogHits = 0;
      portal.state.onSessionLogLoad = (hit, state) => {
        if (hit === 1) {
          // The baseline session transitions from Running to Succeeded; must NOT satisfy waitForIdle.
          state.sessionLog = [
            {
              date: '12/30/2026',
              time: '01:00:30',
              session: '12-30-001',
              event: 'Send Data',
              status: 'Succeeded',
              log: '100% complete',
            },
          ];
        } else if (hit === 2) {
          state.sessionLog = [
            {
              date: '12/30/2026',
              time: '01:00:30',
              session: '12-30-001',
              event: 'Send Data',
              status: 'Succeeded',
              log: '100% complete',
            },
            {
              date: '12/30/2026',
              time: '01:01:00',
              session: '12-30-002',
              event: 'Send Data',
              status: 'Running',
              log: '50% complete',
            },
          ];
        } else if (hit >= 3) {
          state.sessionLog = [
            {
              date: '12/30/2026',
              time: '01:00:30',
              session: '12-30-001',
              event: 'Send Data',
              status: 'Succeeded',
              log: '100% complete',
            },
            {
              date: '12/30/2026',
              time: '01:01:10',
              session: '12-30-002',
              event: 'Send Data',
              status: 'Succeeded',
              log: '100% complete',
            },
          ];
        }
      };

      const entries = await waitForIdle(session, '10001', {
        baselineSessionIds: ['12-30-001'],
        pollIntervalMs: 1,
        timeoutMs: 5000,
      });
      assert.equal(portal.state.sessionLogHits >= 3, true);
      assert.equal(
        entries.some((e) => e.session === '12-30-002'),
        true,
      );

      // Without dataCommSessionId or baselineSessionIds, waitForIdle fails immediately.
      portal.state.onSessionLogLoad = undefined;
      portal.state.sessionLogHits = 0;
      await assert.rejects(
        () => waitForIdle(session, '10001', { pollIntervalMs: 1, timeoutMs: 5000 }),
        (err: unknown) =>
          err instanceof DkCloudTransportError &&
          err.details?.reason === 'missing_session_correlation',
      );
      assert.equal(portal.state.sessionLogHits, 0);

      // Multiple distinct new session IDs fail closed as ambiguous.
      portal.state.sessionLog = [
        {
          date: '12/30/2026',
          time: '01:02:00',
          session: '12-30-A',
          event: 'Send Data',
          status: 'Succeeded',
          log: '100% complete',
        },
        {
          date: '12/30/2026',
          time: '01:02:01',
          session: '12-30-B',
          event: 'Send Data',
          status: 'Succeeded',
          log: '100% complete',
        },
      ];
      await assert.rejects(
        () =>
          waitForIdle(session, '10001', {
            baselineSessionIds: ['12-30-001'],
            pollIntervalMs: 1,
            timeoutMs: 5000,
          }),
        (err: unknown) =>
          err instanceof DkCloudTransportError && err.details?.reason === 'ambiguous_session_log',
      );

      // Terminal failure for the target session ID raises DkCloudTransportError.
      portal.state.sessionLog = [
        {
          date: '12/30/2026',
          time: '01:02:00',
          session: '12-30-003',
          event: 'Send Data',
          status: 'Failed',
          log: 'Busy signal',
        },
      ];
      await assert.rejects(
        () =>
          waitForIdle(session, '10001', {
            dataCommSessionId: '12-30-003',
            pollIntervalMs: 1,
            timeoutMs: 5000,
          }),
        (err: unknown) =>
          err instanceof DkCloudTransportError && err.details?.reason === 'session_log_failed',
      );
    } finally {
      portal.state.onSessionLogLoad = undefined;
      await session.close();
    }
  });

  test('expired settle deadline makes zero polls', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      portal.state.sessionLogHits = 0;
      await assert.rejects(
        () =>
          waitForIdle(session, '10001', {
            dataCommSessionId: '12-30-999',
            pollIntervalMs: 1,
            deadlineAt: Date.now() - 1,
          }),
        DkCloudTimeoutError,
      );
      assert.equal(portal.state.sessionLogHits, 0);
    } finally {
      await session.close();
    }
  });

  test('stale lblMsg is not a receipt', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    const context = session.getContext();
    try {
      await context.route('**/SendData.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text())
          .replace(
            '<span id="lblMsg"></span>',
            '<span id="lblMsg">Stale previous send queued</span>',
          )
          .replace("document.getElementById('lblMsg').textContent = 'Data send queued';", '');
        await route.fulfill({ response: res, body });
      });

      let dispatched = false;
      await assert.rejects(
        () =>
          sendData(session, '10001', {
            onDispatch: () => {
              dispatched = true;
            },
          }),
        (err: unknown) =>
          err instanceof DkCloudTransportError && err.details?.reason === 'missing_send_receipt',
      );
      assert.equal(dispatched, true);
    } finally {
      await context.unroute('**/SendData.aspx*');
      await session.close();
    }
  });

  test('Y-2: transmitAndSettle rejects a receipt naming a baseline session and reads all log pages', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    const context = session.getContext();
    const prevNextSessionId = portal.state.nextDataCommSessionId;
    try {
      portal.state.nextDataCommSessionId = '';
      portal.state.sessionLog = [
        {
          date: '12/30/2026',
          time: '01:00:00',
          session: '12-30-001',
          event: 'Send Data',
          status: 'Succeeded',
          log: '100% complete',
        },
      ];
      portal.state.sessionLogHits = 0;

      // Blank hidden field pre-click, receipt fills in baseline ID 12-30-001.
      await context.route('**/SendData.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          "document.getElementById('lblMsg').textContent = 'Data send queued';",
          "document.getElementById('hdnDataCommSessionID').value = '12-30-001'; document.getElementById('lblMsg').textContent = 'Data send queued';",
        );
        await route.fulfill({ response: res, body });
      });

      const seenIds: string[] = [];
      let dispatched = false;
      const now = Date.now();
      await assert.rejects(
        () =>
          transmitAndSettle(session, '10001', 'delta', {
            deadlineAt: now + 10_000,
            settleDeadlineAt: now + 20_000,
            signal: new AbortController().signal,
            onDispatch: () => {
              dispatched = true;
            },
            onSessionId: (id) => {
              seenIds.push(id);
            },
          }),
        (err: unknown) =>
          err instanceof DkCloudTransportError && err.details?.reason === 'stale_session_id',
      );
      assert.equal(dispatched, true);
      assert.deepEqual(seenIds, []);
      assert.equal(portal.state.sessionLogHits, 1);

      // Multi-page SessionLog: two new session IDs split across pages must fail closed.
      await context.unroute('**/SendData.aspx*');
      portal.state.onSessionLogLoad = undefined;
      await context.route('**/SessionLog.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          ');\n        </script>',
          ', { pageSize: 1 });\n        </script>',
        );
        await route.fulfill({ response: res, body });
      });
      portal.state.sessionLog = [
        {
          date: '12/30/2026',
          time: '01:00:00',
          session: '12-30-001',
          event: 'Send Data',
          status: 'Succeeded',
          log: '100% complete',
        },
        {
          date: '12/30/2026',
          time: '01:01:00',
          session: '12-30-NEW1',
          event: 'Send Data',
          status: 'Succeeded',
          log: '100% complete',
        },
        {
          date: '12/30/2026',
          time: '01:02:00',
          session: '12-30-NEW2',
          event: 'Send Data',
          status: 'Succeeded',
          log: '100% complete',
        },
      ];
      await assert.rejects(
        () =>
          waitForIdle(session, '10001', {
            baselineSessionIds: ['12-30-001'],
            pollIntervalMs: 1,
            timeoutMs: 5_000,
          }),
        (err: unknown) =>
          err instanceof DkCloudTransportError && err.details?.reason === 'ambiguous_session_log',
      );

      // Multi-page baseline: receipt matching a baseline ID that only lives on page 2 is rejected as stale.
      portal.state.sessionLog = [
        {
          date: '12/30/2026',
          time: '01:00:00',
          session: '12-30-001',
          event: 'Send Data',
          status: 'Succeeded',
          log: '100% complete',
        },
        {
          date: '12/30/2026',
          time: '01:00:30',
          session: '12-30-P2',
          event: 'Send Data',
          status: 'Succeeded',
          log: '100% complete',
        },
      ];
      await context.route('**/SendData.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          "document.getElementById('lblMsg').textContent = 'Data send queued';",
          "document.getElementById('hdnDataCommSessionID').value = '12-30-P2'; document.getElementById('lblMsg').textContent = 'Data send queued';",
        );
        await route.fulfill({ response: res, body });
      });
      await assert.rejects(
        () =>
          transmitAndSettle(session, '10001', 'delta', {
            deadlineAt: Date.now() + 10_000,
            settleDeadlineAt: Date.now() + 20_000,
            signal: new AbortController().signal,
            onDispatch: () => {},
            onSessionId: () => {
              assert.fail('onSessionId must not be called for a page-2 baseline session ID');
            },
          }),
        (err: unknown) =>
          err instanceof DkCloudTransportError && err.details?.reason === 'stale_session_id',
      );
    } finally {
      portal.state.nextDataCommSessionId = prevNextSessionId;
      await context.unroute('**/SessionLog.aspx*');
      await context.unroute('**/SendData.aspx*');
      await session.close();
    }
  });

  test('Y-7, Y-3: sendData supports single-component dataKey without ID column and aborts on stalled last page', async () => {
    const dataKeySession = await openMockSession(browser, portal.baseUrl, 5000, {
      ...SYNTHETIC_PORTAL_CONTRACT,
      sendGridRowKey: { kind: 'dataKey', name: 'EntrySystemID' },
    });
    try {
      portal.state.sendOkClicked = false;
      portal.state.sendGridColumns = ['EntrySystemName', 'SendNow'];
      portal.state.sendGridRows = [
        { __dataKey: ['10001'], EntrySystemName: 'Synthetic Gate', SendNow: false },
        { __dataKey: ['10002'], EntrySystemName: 'Other Gate', SendNow: false },
      ];
      const okRes = await sendData(dataKeySession, '10001');
      assert.deepEqual(okRes.entrySystemIds, ['10001']);
      assert.equal(portal.state.sendOkClicked, true);

      // Multi-component dataKey must fail closed before #btnOK.
      portal.state.sendOkClicked = false;
      portal.state.sendGridRows = [
        { __dataKey: ['10001', 'extra'], EntrySystemName: 'Synthetic Gate', SendNow: false },
      ];
      await assert.rejects(
        () => sendData(dataKeySession, '10001'),
        (err: unknown) =>
          err instanceof DkCloudIncompleteReadError && err.details?.reason === 'invalid_data_key',
      );
      assert.equal(portal.state.sendOkClicked, false);

      // Retained other gate ticked on a stalled last page must abort before #btnOK (Y-3).
      portal.state.sendOkClicked = false;
      portal.state.sendGridColumns = ['EntrySystemID', 'EntrySystemName', 'SendNow'];
      portal.state.sendGridRows = [
        { EntrySystemID: '10001', EntrySystemName: 'Gate 1', SendNow: false },
        { EntrySystemID: '10002', EntrySystemName: 'Gate 2', SendNow: false },
        { EntrySystemID: '10003', EntrySystemName: 'Gate 3', SendNow: true },
      ];
      portal.state.sendGridPageSize = 1;
      portal.state.sendGridStalledLastPage = true;
      const columnSession = await openMockSession(browser, portal.baseUrl);
      try {
        let dispatched = false;
        await assert.rejects(
          () =>
            sendData(columnSession, '10001', {
              onDispatch: () => {
                dispatched = true;
              },
            }),
          (err: unknown) =>
            err instanceof DkCloudIncompleteReadError &&
            err.details?.reason === 'page_index_mismatch',
        );
        assert.equal(dispatched, false);
        assert.equal(portal.state.sendOkClicked, false);
      } finally {
        await columnSession.close();
      }
    } finally {
      portal.state.sendGridColumns = undefined;
      portal.state.sendGridRows = undefined;
      portal.state.sendGridPageSize = undefined;
      portal.state.sendGridStalledLastPage = undefined;
      await dataKeySession.close();
    }
  });

  test('Z-1 & R4-3: sendData waits for #btnOK receipt arriving after click deadlineAt with exactly one click', async () => {
    const session = await openMockSession(browser, portal.baseUrl, 5_000);
    const context = session.getContext();
    try {
      portal.state.sendOkClicked = false;
      await context.route('**/SendData.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          /window\.__fireEndRequest\(null\);/g,
          'window.__fireEndRequest(null, 750);',
        );
        await route.fulfill({ response: res, body });
      });

      let dispatched = 0;
      const now = Date.now();
      // Click must start within 450ms, receipt arrives at ~750ms (well after click deadlineAt), settleDeadlineAt is 5s away.
      const res = await sendData(session, '10001', {
        deadlineAt: now + 450,
        settleDeadlineAt: now + 5_000,
        onDispatch: () => {
          dispatched += 1;
        },
      });
      assert.equal(dispatched, 1);
      assert.equal(portal.state.sendOkClicked, true);
      assert.ok(res.dataCommSessionId !== '' || res.message !== '');
    } finally {
      await session.close();
    }
  });

  test('R4-1: NaN page count on SendData grid with a second ticked gate refuses before #btnOK', async () => {
    portal.state.sendOkClicked = false;
    portal.state.sendGridColumns = ['EntrySystemID', 'EntrySystemName', 'SendNow'];
    portal.state.sendGridRows = [
      { EntrySystemID: '10001', EntrySystemName: 'Gate 1', SendNow: false },
      { EntrySystemID: '10002', EntrySystemName: 'Gate 2', SendNow: true },
    ];
    portal.state.sendGridPageSize = 1;
    const session = await openMockSession(browser, portal.baseUrl);
    const context = session.getContext();
    try {
      await context.route('**/SendData.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          'get_pageCount: () => pageCount,',
          'get_pageCount: () => Number.NaN,',
        );
        await route.fulfill({ response: res, body });
      });
      let dispatched = 0;
      await assert.rejects(
        () =>
          sendData(session, '10001', {
            onDispatch: () => {
              dispatched += 1;
            },
          }),
        (err: unknown) =>
          err instanceof DkCloudIncompleteReadError &&
          err.code === 'CLOUD_INCOMPLETE_READ' &&
          err.details?.reason === 'invalid_paging_state',
      );
      assert.equal(dispatched, 0);
      assert.equal(portal.state.sendOkClicked, false);
    } finally {
      portal.state.sendGridColumns = undefined;
      portal.state.sendGridRows = undefined;
      portal.state.sendGridPageSize = undefined;
      await session.close();
    }
  });

  test('item 1: OperationManager + transmitAndSettle keeps sendTriggered=true when foreign or null begin fires before Page_IsValid=false', async () => {
    const entrySystem = {
      id: '10001',
      entrySystemName: 'Synthetic Gate',
      contactName: '',
      contactPhone: '',
      systemPhone: '5550100',
      masterCode: '1234',
      permission: 'Full',
      status: 'Active',
      ownerName: '',
    };
    const binding = {
      entrySystemId: '10001',
      wirePhone: '5550100',
      masterCode: '1234',
    };
    const creds = { username: 'u1', password: 'p1' };

    for (const source of ['foreign', 'null'] as const) {
      portal.state.sendOkClicked = false;
      const portalSession = await openMockSession(browser, portal.baseUrl, 5_000);
      const context = portalSession.getContext();
      try {
        const beginExpr =
          source === 'foreign'
            ? "window.__fireBeginRequest(document.getElementById('btnClear'), { kind: 'foreign-send' });"
            : "window.__fireBeginRequest(null, { kind: 'null-send' });";
        await context.route('**/SendData.aspx*', async (route) => {
          const res = await route.fetch();
          const body = (await res.text()).replace(
            "fetch('/__action?name=sendOk').then(() => { document.getElementById('lblMsg').textContent = 'Data send queued'; window.__fireEndRequest(null); });",
            `fetch('/__action?name=sendOk'); ${beginExpr} window.Page_IsValid = false; window.Page_Validators = [{ isvalid: false, errormessage: 'Late validator' }];`,
          );
          await route.fulfill({ response: res, body });
        });

        const fakeBrowser = {
          isConnected: () => true,
          onDisconnected: () => {},
          close: async () => {},
          login: async () => portalSession,
        };
        const pool = new SessionPool({
          maxSessions: 1,
          launchBrowser: async () => fakeBrowser,
        });
        const manager = new OperationManager({
          leaseProvider: pool,
          backend: {
            readProjection: async () => ({
              projection: makeProjection(`item1-${source}`),
              activeSendSlots: [],
            }),
            verifyBinding: async () => entrySystem,
            checkActiveSendSlots: async () => [],
            runApplyStep: async () => 'applied',
            runTransmit: transmitAndSettle,
          },
        });
        const deadline = Date.now() + 10_000;
        const opId = `op-item1-${source}`;
        try {
          await manager.startPreflight(opId, creds, binding, deadline);
          await manager.waitForIdle();
          manager.startApply(opId, creds, binding, [], deadline);
          await manager.waitForIdle();
          manager.startTransmit(opId, creds, binding, 'delta', deadline, deadline + 10_000);
          await manager.waitForIdle();
          const op = manager.getOperation(opId);
          assert.equal(op.phase, 'failed', source);
          assert.equal(op.sendTriggered, true, source);
          assert.equal(portal.state.sendOkClicked, true, source);
        } finally {
          await manager.shutdown();
          await pool.shutdown();
        }
      } finally {
        await portalSession.close();
      }
    }
  });

  test('D-1 & R6-2: OperationManager + transmitAndSettle keeps sendTriggered=true on full-page submit refusal and releases lease near settleDeadlineAt during stalled nav', async () => {
    const entrySystem = {
      id: '10001',
      entrySystemName: 'Synthetic Gate',
      contactName: '',
      contactPhone: '',
      systemPhone: '5550100',
      masterCode: '1234',
      permission: 'Full',
      status: 'Active',
      ownerName: '',
    };
    const binding = {
      entrySystemId: '10001',
      wirePhone: '5550100',
      masterCode: '1234',
    };
    const creds = { username: 'u1', password: 'p1' };

    // D-1: Page_IsValid=false + full-page submit on SendData #btnOK -> portal receives Send, sendTriggered stays true.
    {
      portal.state.sendOkClicked = false;
      const portalSession = await openMockSession(browser, portal.baseUrl, 5_000);
      const context = portalSession.getContext();
      try {
        await context.route('**/SendData.aspx*', async (route) => {
          const res = await route.fetch();
          const body = (await res.text()).replace(
            "fetch('/__action?name=sendOk').then(() => { document.getElementById('lblMsg').textContent = 'Data send queued'; window.__fireEndRequest(null); });",
            "window.Page_IsValid = false; window.Page_Validators = [{ isvalid: false, errormessage: 'Late validator' }]; location.href = '/__action?name=sendOk';",
          );
          await route.fulfill({ response: res, body });
        });
        const pool = new SessionPool({
          maxSessions: 1,
          launchBrowser: async () => ({
            isConnected: () => true,
            onDisconnected: () => {},
            close: async () => {},
            login: async () => portalSession,
          }),
        });
        const manager = new OperationManager({
          leaseProvider: pool,
          backend: {
            readProjection: async () => ({
              projection: makeProjection('d1'),
              activeSendSlots: [],
            }),
            verifyBinding: async () => entrySystem,
            checkActiveSendSlots: async () => [],
            runApplyStep: async () => 'applied',
            runTransmit: transmitAndSettle,
          },
        });
        const deadline = Date.now() + 10_000;
        try {
          await manager.startPreflight('op-d1', creds, binding, deadline);
          await manager.waitForIdle();
          manager.startApply('op-d1', creds, binding, [], deadline);
          await manager.waitForIdle();
          manager.startTransmit('op-d1', creds, binding, 'delta', deadline, deadline + 10_000);
          await manager.waitForIdle();
          const op = manager.getOperation('op-d1');
          assert.equal(op.phase, 'failed');
          assert.equal(op.sendTriggered, true);
          assert.equal(portal.state.sendOkClicked, true);
          await pool.shutdown();
          assert.equal(pool.getStats().activeSessions, 0);
        } finally {
          await manager.shutdown();
          await pool.shutdown();
        }
      } finally {
        await portalSession.close();
      }
    }

    // R6-2: 1.5s settleDeadlineAt with an 8s stalled navigation must finish and release lease promptly.
    {
      const portalSession = await openMockSession(browser, portal.baseUrl, 5_000);
      const context = portalSession.getContext();
      try {
        await context.route('**/StalledSendNav.aspx', async (route) => {
          // Real 8s server delay proves bounded teardown does not wait for the stalled navigation.
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 8_000);
          });
          await route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: '<!DOCTYPE html><html><body>Late</body></html>',
          });
        });
        await context.route('**/SendData.aspx*', async (route) => {
          const res = await route.fetch();
          const body = (await res.text()).replace(
            "fetch('/__action?name=sendOk').then(() => { document.getElementById('lblMsg').textContent = 'Data send queued'; window.__fireEndRequest(null); });",
            "location.href = '/StalledSendNav.aspx';",
          );
          await route.fulfill({ response: res, body });
        });
        const pool = new SessionPool({
          maxSessions: 1,
          launchBrowser: async () => ({
            isConnected: () => true,
            onDisconnected: () => {},
            close: async () => {},
            login: async () => portalSession,
          }),
        });
        const manager = new OperationManager({
          leaseProvider: pool,
          backend: {
            readProjection: async () => ({
              projection: makeProjection('r62'),
              activeSendSlots: [],
            }),
            verifyBinding: async () => entrySystem,
            checkActiveSendSlots: async () => [],
            runApplyStep: async () => 'applied',
            runTransmit: transmitAndSettle,
          },
        });
        const now = Date.now();
        try {
          await manager.startPreflight('op-r62', creds, binding, now + 10_000);
          await manager.waitForIdle();
          manager.startApply('op-r62', creds, binding, [], now + 10_000);
          await manager.waitForIdle();
          const txStart = Date.now();
          manager.startTransmit(
            'op-r62',
            creds,
            binding,
            'delta',
            txStart + 1_500,
            txStart + 1_500,
          );
          await manager.waitForIdle();
          const elapsedMs = Date.now() - txStart;
          const op = manager.getOperation('op-r62');
          assert.equal(op.phase, 'failed');
          assert.equal(op.sendTriggered, true);
          assert.ok(elapsedMs < 5_000, `expected bounded teardown near 1500ms, got ${elapsedMs}ms`);
          await pool.shutdown();
          assert.equal(pool.getStats().activeSessions, 0);
        } finally {
          await manager.shutdown();
          await pool.shutdown();
        }
      } finally {
        await portalSession.close();
      }
    }
  });

  test('item 4: readFullProjection enforces phase deadlineAt across slow multi-page resident directory', async () => {
    const session = await openMockSession(browser, portal.baseUrl, 5_000);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const cols = [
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
        ];
        const rows = Array.from({ length: 10 }, (_, i) => ({
          ID: `r${i}`,
          Name: `Resident ${i}`,
          Hide: false,
          AreaCode: '555',
          Phone: '0100',
          DirectoryCode: String(100 + i),
          EntryCode: String(1000 + i),
          SecurityLevel: '02',
          DeviceType: 'C',
          Device: String(20000 + i),
          MultiDevice: '',
          Floor: '',
          ElevatorRefno: '',
          Notes: '',
          ExtraDevices: '',
        }));
        const resTable = document.getElementById('tc_tpResidents_grdResidents');
        let resPage = 0;
        const moves: number[] = [];
        const win = window as unknown as {
          __grids: Record<string, unknown>;
          __residentPageMoves?: number[];
          __fireEndRequest?: (err: string | null, delayMs: number, el: Element | null) => void;
        };
        win.__residentPageMoves = moves;
        win.__grids.tc_tpResidents_grdResidents = {
          get_columns: () => ({
            get_length: () => cols.length,
            get_column: (i: number) => ({
              get_key: () => cols[i],
              get_headerText: () => cols[i],
              get_hidden: () => false,
            }),
          }),
          get_rows: () => ({
            get_length: () => 1,
            get_row: () => {
              const row: Record<string, unknown> = rows[resPage] ?? {};
              return {
                get_dataKey: () => [row.ID],
                get_element: () => document.createElement('tr'),
                get_cellByColumnKey: (k: string) => ({
                  get_value: () => row[k] ?? null,
                  set_value: (v: unknown) => {
                    row[k] = v;
                  },
                }),
              };
            },
          }),
          get_behaviors: () => ({
            get_paging: () => ({
              get_pageIndex: () => resPage,
              get_pageCount: () => rows.length,
              get_pageSize: () => 1,
              set_pageIndex: (idx: number) => {
                moves.push(idx);
                resPage = idx;
                win.__fireEndRequest?.(null, 120, resTable);
              },
            }),
          }),
        };
      });

      await assert.rejects(
        () =>
          readFullProjection(
            session,
            {
              entrySystemId: '10001',
              wirePhone: '5550100',
              masterCode: '1234',
            },
            { deadlineAt: Date.now() + 700 },
          ),
        DkCloudTimeoutError,
      );

      const moves = await page.evaluate(() => {
        const win = window as unknown as { __residentPageMoves?: number[] };
        return win.__residentPageMoves ?? [];
      });
      assert.ok(moves.length >= 1, `expected pager to advance at least once, got ${moves.length}`);
      assert.ok(
        moves.length < 9,
        `expected pager to stop before page 9 due to deadlineAt, got moves=${JSON.stringify(moves)}`,
      );
    } finally {
      await session.close();
    }
  });

  test('D-09, W-5, W-14, W-15, X-7: sendData enforces contract key, #btnClear, ticked rows, onDispatch, and session ID receipt', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    const context = session.getContext();
    try {
      for (const flag of ['failSendClear', 'failSendCommit'] as const) {
        portal.state.failSendClear = false;
        portal.state.failSendCommit = false;
        portal.state.sendOkClicked = false;
        portal.state[flag] = true;
        let dispatched = false;

        await assert.rejects(
          () =>
            sendData(session, '10001', {
              onDispatch: () => {
                dispatched = true;
              },
            }),
          DkCloudTransportError,
        );
        assert.equal(portal.state.sendOkClicked, false, `${flag} must abort before #btnOK`);
        assert.equal(dispatched, false, `${flag} must not call onDispatch`);
      }

      portal.state.failSendClear = false;
      portal.state.failSendCommit = false;
      portal.state.sendOkClicked = false;

      // Missing #btnClear fails closed before #btnOK (W-5).
      await context.route('**/SendData.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(/<button id="btnClear"[^>]*>.*?<\/button>/, '');
        await route.fulfill({ response: res, body });
      });
      await assert.rejects(() => sendData(session, '10001'), DkCloudIncompleteReadError);
      assert.equal(portal.state.sendOkClicked, false);
      await context.unroute('**/SendData.aspx*');

      // Retained second SendNow row aborts before #btnOK (W-5).
      portal.state.sendGridRows = [
        { EntrySystemID: '10001', EntrySystemName: 'Synthetic Gate', SendNow: false },
        { EntrySystemID: '10002', EntrySystemName: 'Second Gate', SendNow: true },
      ];
      let extraRowDispatched = false;
      try {
        await assert.rejects(
          () =>
            sendData(session, '10001', {
              onDispatch: () => {
                extraRowDispatched = true;
              },
            }),
          (err: unknown) => err instanceof DkCloudOperationError && err.code === 'BINDING_MISMATCH',
        );
        assert.equal(extraRowDispatched, false);
        assert.equal(portal.state.sendOkClicked, false);
      } finally {
        portal.state.sendGridRows = undefined;
      }

      // Unchanged #hdnDataCommSessionID with #lblMsg returns empty dataCommSessionId (W-15).
      const unchangedRes = await sendData(session, '10001', { sendAll: true });
      assert.equal(unchangedRes.sendAll, true);
      assert.equal(unchangedRes.dataCommSessionId, '');
      assert.match(unchangedRes.message, /Data send queued/);
      assert.equal(portal.state.sendOkClicked, true);

      // Changed #hdnDataCommSessionID returns the new session ID (W-15).
      await context.route('**/SendData.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          "document.getElementById('lblMsg').textContent = 'Data send queued';",
          "document.getElementById('hdnDataCommSessionID').value = '12-30-900'; document.getElementById('lblMsg').textContent = 'Data send queued';",
        );
        await route.fulfill({ response: res, body });
      });
      const changedRes = await sendData(session, '10001', { sendAll: false });
      assert.equal(changedRes.dataCommSessionId, '12-30-900');
      await context.unroute('**/SendData.aspx*');

      // Missing receipt after click throws while keeping dispatched === true (W-14, W-15).
      await context.route('**/SendData.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          "document.getElementById('lblMsg').textContent = 'Data send queued';",
          "document.getElementById('lblMsg').remove(); document.getElementById('hdnDataCommSessionID').remove();",
        );
        await route.fulfill({ response: res, body });
      });
      let missingReceiptDispatched = false;
      await assert.rejects(
        () =>
          sendData(session, '10001', {
            onDispatch: () => {
              missingReceiptDispatched = true;
            },
          }),
        DkCloudTransportError,
      );
      assert.equal(missingReceiptDispatched, true);
      await context.unroute('**/SendData.aspx*');

      const rx = await receiveTransactions(session, '10001');
      assert.match(rx.message, /Receive queued/);
    } finally {
      portal.state.failSendClear = false;
      portal.state.failSendCommit = false;
      await session.close();
    }
  });

  test('transmitAndSettle reports session ID from SendData receipt and settles on Succeeded', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    const context = session.getContext();
    try {
      portal.state.sessionLog = [
        {
          date: '12/30/2026',
          time: '01:00:00',
          session: '12-30-001',
          event: 'Send Data',
          status: 'Succeeded',
          log: '100% complete',
        },
      ];
      portal.state.sessionLogHits = 0;
      portal.state.onSessionLogLoad = (hit, state) => {
        if (hit >= 2) {
          state.sessionLog = [
            ...state.sessionLog,
            {
              date: '12/30/2026',
              time: '01:01:00',
              session: '12-30-555',
              event: 'Send Data',
              status: 'Succeeded',
              log: '100% complete',
            },
          ];
        }
      };

      await context.route('**/SendData.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          "document.getElementById('lblMsg').textContent = 'Data send queued';",
          "document.getElementById('hdnDataCommSessionID').value = '12-30-555'; document.getElementById('lblMsg').textContent = 'Data send queued';",
        );
        await route.fulfill({ response: res, body });
      });

      const seenIds: string[] = [];
      let dispatched = false;
      const now = Date.now();
      await transmitAndSettle(session, '10001', 'delta', {
        deadlineAt: now + 10_000,
        settleDeadlineAt: now + 20_000,
        signal: new AbortController().signal,
        onDispatch: () => {
          dispatched = true;
        },
        onSessionId: (id) => {
          seenIds.push(id);
        },
      });
      assert.equal(dispatched, true);
      assert.deepEqual(seenIds, ['12-30-555']);
    } finally {
      portal.state.onSessionLogLoad = undefined;
      await context.unroute('**/SendData.aspx*');
      await session.close();
    }
  });

  test('readFullProjection verifies binding, collects activeSendSlots, and enforces deadline', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const { projection, activeSendSlots } = await readFullProjection(session, {
        entrySystemId: '10001',
        wirePhone: '5550100',
        masterCode: '1234',
      });
      assert.equal('entrySystem' in projection, false);
      assert.equal('scheduledTransfers' in projection, false);
      assert.equal(projection.residents.length, 2);
      assert.equal(projection.vendors.length, 1);
      assert.deepEqual(activeSendSlots, ['A']);
      assert.equal(Object.keys(projection.securityLevels).length, 4);

      await assert.rejects(
        () =>
          readFullProjection(
            session,
            { entrySystemId: '10001', wirePhone: '5550100', masterCode: '1234' },
            { deadlineAt: Date.now() - 1 },
          ),
        DkCloudTimeoutError,
      );
    } finally {
      await session.close();
    }
  });

  test('projection never contains a master code or another entry system', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    const context = session.getContext();
    const handler = async (route: Route): Promise<void> => {
      const response = await route.fetch();
      const contentType = response.headers()['content-type'] ?? '';
      if (!contentType.includes('text/html')) {
        await route.fulfill({ response });
        return;
      }
      const body = await response.text();
      if (!body.includes("MasterCode: '1234'")) {
        await route.fulfill({ response, body });
        return;
      }
      const patched = body
        .replace(
          "MasterCode: '1234', Permission: 'Full Access', Status: 'Active', OwnerName: 'Owner' }",
          "MasterCode: '9876', Permission: 'Full Access', Status: 'Active', OwnerName: 'Owner' },\n      { ID: '20002', EntrySystemName: 'Sibling Gate', ContactName: 'Other', ContactPhone: '5550200', SystemPhone: '555-0200', MasterCode: '8765', Permission: 'Full Access', Status: 'Active', OwnerName: 'Other Owner' }",
        )
        .replace(
          'LastReceived: null }',
          "LastReceived: null },\n      { EntrySystemID: '20002', Enabled: true, Name: 'Sibling Gate', Sched_A: false, Sched_B: true, Sched_C: false, Sched_D: false, LastActivity: null, ModifiedSince: '', LastReceived: null }",
        );
      await route.fulfill({ response, body: patched });
    };
    await context.route('**/*', handler);
    await session.getPage().reload();
    try {
      const { projection, activeSendSlots } = await readFullProjection(session, {
        entrySystemId: '10001',
        wirePhone: '5550100',
        masterCode: '9876',
      });
      assert.deepEqual(activeSendSlots, ['A']);
      assert.equal('entrySystem' in projection, false);
      assert.equal('scheduledTransfers' in projection, false);
      const serialized = JSON.stringify(projection);
      assert.equal(serialized.includes('9876'), false);
      assert.equal(serialized.includes('8765'), false);
      assert.equal(serialized.includes('20002'), false);
      assert.equal(serialized.includes('Sibling Gate'), false);
    } finally {
      await context.unroute('**/*', handler);
      await session.close();
    }
  });

  test('update_relays accepts rows revealed by Tracker but still rejects a changed listed row', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    const context = session.getContext();
    await context.route('**/Relays.aspx*', async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      const patched = body.replace(
        '<button id="btnSave"',
        `<input id="chkAddlRelaysTracker_1" type="checkbox" />
          <input id="chkAddlRelaysTracker_2" type="checkbox" checked />
          <input id="txtRelay_3_Hdr" value="3" />
          <input id="chkRelayHoldOpen_3" type="checkbox" />
          <input id="txtRelayDescription_3" value="Tracker 2 Relay" />
          <button id="btnSave"`,
      );
      await route.fulfill({ response, body: patched });
    });
    try {
      const outcome = await executeCloudStep(session, '10001', {
        stepId: 'relays-ok',
        kind: 'update_relays',
        relays: [{ index: 0, description: 'Main Gate', time: '05', holdOpen: false }],
        expectedBefore: {
          relays: [
            {
              index: 0,
              header: '0',
              holdOpen: false,
              description: 'Main Gate',
              time: '05',
            },
          ],
          tracker1Enabled: false,
          tracker2Enabled: true,
        },
      });
      assert.equal(outcome, 'applied');

      await assert.rejects(
        () =>
          executeCloudStep(session, '10001', {
            stepId: 'relays-changed-row',
            kind: 'update_relays',
            relays: [{ index: 0, description: 'Updated', time: '05', holdOpen: false }],
            expectedBefore: {
              relays: [
                {
                  index: 0,
                  header: '0',
                  holdOpen: false,
                  description: 'Old Gate',
                  time: '05',
                },
              ],
              tracker1Enabled: false,
              tracker2Enabled: true,
            },
          }),
        (err: unknown) =>
          err instanceof DkCloudConflictError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          JSON.stringify(err.details?.conflicts).includes('relay:0'),
      );

      await assert.rejects(
        () =>
          executeCloudStep(session, '10001', {
            stepId: 'relays-changed-enabled',
            kind: 'update_relays',
            relays: [{ index: 0, description: 'Main Gate', time: '05', holdOpen: false }],
            expectedBefore: {
              relays: [
                {
                  index: 0,
                  header: '0',
                  holdOpen: false,
                  description: 'Main Gate',
                  time: '05',
                },
              ],
              tracker1Enabled: false,
              tracker2Enabled: false,
            },
          }),
        (err: unknown) =>
          err instanceof DkCloudConflictError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          JSON.stringify(err.details?.conflicts).includes('tracker2Enabled'),
      );
    } finally {
      await context.unroute('**/Relays.aspx*');
      await session.close();
    }
  });

  test('missing owner on update or add_device is CLOUD_STATE_CONFLICT', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      await assert.rejects(
        () =>
          executeCloudStep(session, '10001', {
            stepId: 'miss-upd-res',
            kind: 'update_resident',
            directoryCode: '9999',
            data: { name: 'Missing' },
            expectedBefore: {
              fields: {
                name: 'Missing',
                hide: false,
                areaCode: '',
                phone: '',
                directoryCode: '9999',
                entryCode: '',
                securityLevel: '01',
                floor: '',
                elevatorRefno: '',
                notes: '',
              },
              cards: [],
            },
          }),
        (err: unknown) =>
          err instanceof DkCloudConflictError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          JSON.stringify(err.conflicts) ===
            JSON.stringify([
              { kind: 'resident', directoryCode: '9999', fields: ['directoryCode'] },
            ]),
      );

      await assert.rejects(
        () =>
          executeCloudStep(session, '10001', {
            stepId: 'miss-upd-ven',
            kind: 'update_vendor',
            directoryCode: '9998',
            data: { name: 'Missing Vendor' },
            expectedBefore: {
              fields: {
                name: 'Missing Vendor',
                directoryCode: '9998',
                entryCode: '',
                securityLevel: '01',
                floor: '',
                elevatorRefno: '',
                notes: '',
              },
              cards: [],
            },
          }),
        (err: unknown) =>
          err instanceof DkCloudConflictError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          JSON.stringify(err.conflicts) ===
            JSON.stringify([{ kind: 'vendor', directoryCode: '9998', fields: ['directoryCode'] }]),
      );

      await assert.rejects(
        () =>
          executeCloudStep(session, '10001', {
            stepId: 'miss-add-dev',
            kind: 'add_device',
            tab: 'resident',
            directoryCode: '9997',
            data: { device: '12345' },
            expectedBefore: { cards: [] },
          }),
        (err: unknown) =>
          err instanceof DkCloudConflictError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          JSON.stringify(err.conflicts) ===
            JSON.stringify([
              { kind: 'resident', directoryCode: '9997', fields: ['directoryCode'] },
            ]),
      );
    } finally {
      await session.close();
    }
  });

  test('executeCloudStep verifies expectedBefore, skips absent deletes, and checks cross-tab uniqueness (W-2)', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const { projection } = await readFullProjection(session, {
        entrySystemId: '10001',
        wirePhone: '5550100',
        masterCode: '1234',
      });
      const firstResident = projection.residents[0];
      assert.ok(firstResident !== undefined);

      await assert.rejects(
        () =>
          executeCloudStep(
            session,
            '10001',
            {
              stepId: 's1',
              kind: 'delete_resident',
              directoryCode: '9999',
              expectedBefore: {
                fields: {
                  name: 'Nobody',
                  hide: false,
                  areaCode: '',
                  phone: '',
                  directoryCode: '9999',
                  entryCode: '',
                  securityLevel: '01',
                  floor: '',
                  elevatorRefno: '',
                  notes: '',
                },
                cards: [],
              },
            },
            { deadlineAt: Date.now() - 1 },
          ),
        DkCloudTimeoutError,
      );

      const skippedRes = await executeCloudStep(session, '10001', {
        stepId: 's2',
        kind: 'delete_resident',
        directoryCode: '9999',
        expectedBefore: {
          fields: {
            name: 'Nobody',
            hide: false,
            areaCode: '',
            phone: '',
            directoryCode: '9999',
            entryCode: '',
            securityLevel: '01',
            floor: '',
            elevatorRefno: '',
            notes: '',
          },
          cards: [],
        },
      });
      assert.equal(skippedRes, 'skipped_idempotent');

      const skippedDev = await executeCloudStep(session, '10001', {
        stepId: 's3',
        kind: 'delete_device',
        tab: 'vendor',
        directoryCode: '900',
        device: '00000',
        expectedBefore: { cards: [] },
      });
      assert.equal(skippedDev, 'skipped_idempotent');

      // Drifted resident before-value throws DkCloudConflictError with field names only.
      await assert.rejects(
        () =>
          executeCloudStep(session, '10001', {
            stepId: 's-drift-res',
            kind: 'update_resident',
            directoryCode: firstResident.directoryCode,
            data: { name: 'Should Not Save' },
            expectedBefore: {
              fields: {
                name: 'STALE NAME',
                hide: firstResident.hide,
                areaCode: firstResident.areaCode,
                phone: firstResident.phone,
                directoryCode: firstResident.directoryCode,
                entryCode: firstResident.entryCode,
                securityLevel: firstResident.securityLevel,
                floor: firstResident.floor,
                elevatorRefno: firstResident.elevatorRefno,
                notes: firstResident.notes,
              },
              cards: firstResident.cards,
            },
          }),
        (err: unknown) => {
          if (!(err instanceof DkCloudConflictError)) {
            return false;
          }
          const conflict = err.conflicts?.[0];
          const fields = Array.isArray(conflict?.fields) ? conflict.fields : [];
          assert.equal(conflict?.kind, 'resident');
          assert.equal(conflict?.directoryCode, firstResident.directoryCode);
          assert.deepEqual(fields, ['name']);
          assert.equal(JSON.stringify(err.conflicts).includes('STALE NAME'), false);
          return true;
        },
      );

      // add_resident with a directoryCode present on the Vendors tab conflicts before writing.
      const firstVendor = projection.vendors[0];
      assert.ok(firstVendor !== undefined);
      await assert.rejects(
        () =>
          executeCloudStep(session, '10001', {
            stepId: 's-cross-tab',
            kind: 'add_resident',
            data: { name: 'Dup Code', directoryCode: firstVendor.directoryCode },
            expectedBefore: null,
          }),
        DkCloudConflictError,
      );

      // update_system_message rejects inactive-mode drift in expectedBefore before saving.
      portal.state.sysMsgSaveClicked = false;
      await assert.rejects(
        () =>
          executeCloudStep(session, '10001', {
            stepId: 's4-inactive-drift',
            kind: 'update_system_message',
            config: {
              mode: 'Single Line',
              singleLineMessage: 'NOPE',
              singleLineInstructions: '',
            },
            expectedBefore: {
              ...projection.systemMessage,
              eightLineMessages: ['DRIFTED', 'LINE 2', 'LINE 3', 'LINE 4'],
            },
          }),
        (err: unknown) => {
          if (!(err instanceof DkCloudConflictError)) {
            return false;
          }
          assert.deepEqual(err.conflicts, [
            {
              kind: 'setting',
              fields: ['eightLineMessages'],
            },
          ]);
          return true;
        },
      );
      assert.equal(portal.state.sysMsgSaveClicked, false);

      // update_system_message succeeds with matching expectedBefore and rejects drifted before-value.
      const applied = await executeCloudStep(session, '10001', {
        stepId: 's4',
        kind: 'update_system_message',
        config: {
          mode: 'Single Line',
          singleLineMessage: 'UPDATED MESSAGE',
          singleLineInstructions: 'PRESS CALL',
        },
        expectedBefore: projection.systemMessage,
      });
      assert.equal(applied, 'applied');

      await assert.rejects(
        () =>
          executeCloudStep(session, '10001', {
            stepId: 's4-drift',
            kind: 'update_system_message',
            config: {
              mode: 'Single Line',
              singleLineMessage: 'NOPE',
              singleLineInstructions: '',
            },
            expectedBefore: projection.systemMessage,
          }),
        (err: unknown) => {
          if (!(err instanceof DkCloudConflictError)) {
            return false;
          }
          assert.deepEqual(err.conflicts, [
            {
              kind: 'setting',
              fields: ['singleLineInstructions', 'singleLineMessage'],
            },
          ]);
          return true;
        },
      );
    } finally {
      await session.close();
    }
  });

  test('executeCloudStep aborts add_resident if deadline expires during modal setup', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    const page = session.getPage();
    portal.state.actions = [];
    const origNow = Date.now;
    let fakeNow = origNow();
    const deadlineAt = fakeNow + 1000;
    Date.now = () => fakeNow;

    await page.route('**/__action?name=openAddResident', async (route) => {
      fakeNow = deadlineAt + 1;
      await route.fulfill({ status: 200, contentType: 'text/plain', body: 'ok' });
    });

    try {
      await assert.rejects(
        () =>
          executeCloudStep(
            session,
            '10001',
            {
              stepId: 's5',
              kind: 'add_resident',
              data: { name: 'Late Entry', directoryCode: '888' },
              expectedBefore: null,
            },
            { deadlineAt },
          ),
        DkCloudTimeoutError,
      );
      assert.equal(portal.state.actions.includes('saveResident'), false);
    } finally {
      Date.now = origNow;
      await page.unroute('**/__action?name=openAddResident');
      await session.close();
    }
  });

  test('executeCloudStep enforces deadlineAt during slow multi-page owner lookup', async () => {
    const session = await openMockSession(browser, portal.baseUrl, 5_000);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const cols = [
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
        ];
        const rows = Array.from({ length: 10 }, (_, i) => ({
          ID: `r${i}`,
          Name: `Resident ${i}`,
          Hide: false,
          AreaCode: '555',
          Phone: '0100',
          DirectoryCode: String(100 + i),
          EntryCode: String(1000 + i),
          SecurityLevel: '02',
          DeviceType: 'C',
          Device: String(20000 + i),
          MultiDevice: '',
          Floor: '',
          ElevatorRefno: '',
          Notes: '',
          ExtraDevices: '',
        }));
        const resTable = document.getElementById('tc_tpResidents_grdResidents');
        let resPage = 0;
        const moves: number[] = [];
        const win = window as unknown as {
          __grids: Record<string, unknown>;
          __ownerLookupMoves?: number[];
          __fireEndRequest?: (err: string | null, delayMs: number, el: Element | null) => void;
        };
        win.__ownerLookupMoves = moves;
        win.__grids.tc_tpResidents_grdResidents = {
          get_columns: () => ({
            get_length: () => cols.length,
            get_column: (i: number) => ({
              get_key: () => cols[i],
              get_headerText: () => cols[i],
              get_hidden: () => false,
            }),
          }),
          get_rows: () => ({
            get_length: () => 1,
            get_row: () => {
              const row: Record<string, unknown> = rows[resPage] ?? {};
              return {
                get_dataKey: () => [row.ID],
                get_element: () => document.createElement('tr'),
                get_cellByColumnKey: (k: string) => ({
                  get_value: () => row[k] ?? null,
                  set_value: (v: unknown) => {
                    row[k] = v;
                  },
                }),
              };
            },
          }),
          get_behaviors: () => ({
            get_paging: () => ({
              get_pageIndex: () => resPage,
              get_pageCount: () => rows.length,
              get_pageSize: () => 1,
              set_pageIndex: (idx: number) => {
                moves.push(idx);
                resPage = idx;
                win.__fireEndRequest?.(null, 120, resTable);
              },
            }),
          }),
        };
      });

      let dispatched = 0;
      await assert.rejects(
        () =>
          executeCloudStep(
            session,
            '10001',
            {
              stepId: 's-slow-owner',
              kind: 'delete_resident',
              directoryCode: '199',
              expectedBefore: {
                fields: {
                  name: 'Missing',
                  hide: false,
                  areaCode: '',
                  phone: '',
                  directoryCode: '199',
                  entryCode: '',
                  securityLevel: '02',
                  floor: '',
                  elevatorRefno: '',
                  notes: '',
                },
                cards: [],
              },
            },
            {
              deadlineAt: Date.now() + 700,
              onDispatch: () => {
                dispatched += 1;
              },
            },
          ),
        DkCloudTimeoutError,
      );
      assert.equal(dispatched, 0);
      const moves = await page.evaluate(() => {
        const win = window as unknown as { __ownerLookupMoves?: number[] };
        return win.__ownerLookupMoves ?? [];
      });
      assert.ok(moves.length >= 1, `expected pager to advance at least once, got ${moves.length}`);
      assert.ok(
        moves.length < 9,
        `expected pager to stop before page 9 due to deadlineAt, got moves=${JSON.stringify(moves)}`,
      );
    } finally {
      await session.close();
    }
  });

  test('executeCloudStep leaves delete_device indeterminate when post-delete read-back times out', async () => {
    const session = await openMockSession(browser, portal.baseUrl, 5_000);
    try {
      const page = session.getPage();
      await page.evaluate(() => {
        const win = window as unknown as {
          __grids: Record<string, unknown>;
          __delDevice?: (tab: string) => void;
          __postDeleteMoves?: number[];
          __fireEndRequest?: (err: string | null, delayMs: number, el: Element | null) => void;
        };
        const origDelDevice = win.__delDevice;
        const moves: number[] = [];
        win.__postDeleteMoves = moves;
        win.__delDevice = (tab: string) => {
          origDelDevice?.(tab);
          if (tab !== 'resident') {
            return;
          }
          const cols = ['ResidentID', 'DeviceID', 'DeviceType', 'Device', 'Notes'];
          const rows = Array.from({ length: 10 }, (_, i) => ({
            ResidentID: 'r1',
            DeviceID: `rd-slow-${i}`,
            DeviceType: 'C',
            Device: String(30000 + i),
            Notes: '',
          }));
          const gridEl = document.getElementById('tc_tpResidents_grdResidentDeviceList');
          let devPage = 0;
          win.__grids.tc_tpResidents_grdResidentDeviceList = {
            get_columns: () => ({
              get_length: () => cols.length,
              get_column: (i: number) => ({
                get_key: () => cols[i],
                get_headerText: () => cols[i],
                get_hidden: () => false,
              }),
            }),
            get_rows: () => ({
              get_length: () => 1,
              get_row: () => {
                const row: Record<string, unknown> = rows[devPage] ?? {};
                return {
                  get_dataKey: () => [row.DeviceID],
                  get_element: () => document.createElement('tr'),
                  get_cellByColumnKey: (k: string) => ({
                    get_value: () => row[k] ?? null,
                    set_value: (v: unknown) => {
                      row[k] = v;
                    },
                  }),
                };
              },
            }),
            get_behaviors: () => ({
              get_paging: () => ({
                get_pageIndex: () => devPage,
                get_pageCount: () => rows.length,
                get_pageSize: () => 1,
                set_pageIndex: (idx: number) => {
                  moves.push(idx);
                  devPage = idx;
                  win.__fireEndRequest?.(null, 220, gridEl);
                },
              }),
            }),
          };
        };
      });

      let dispatched = 0;
      await assert.rejects(
        () =>
          executeCloudStep(
            session,
            '10001',
            {
              stepId: 's-del-slow-readback',
              kind: 'delete_device',
              tab: 'resident',
              directoryCode: '101',
              device: '12345',
              expectedBefore: { cards: ['12345', '23456', '34567'] },
            },
            {
              deadlineAt: Date.now() + 1_200,
              onDispatch: () => {
                dispatched += 1;
              },
            },
          ),
        DkCloudTimeoutError,
      );
      assert.equal(dispatched, 1);
      const moves = await page.evaluate(() => {
        const win = window as unknown as { __postDeleteMoves?: number[] };
        return win.__postDeleteMoves ?? [];
      });
      assert.ok(moves.length >= 1, `expected pager to advance at least once, got ${moves.length}`);
      assert.ok(
        moves.length < 9,
        `expected post-delete read-back to stop before page 9 due to deadlineAt, got moves=${JSON.stringify(moves)}`,
      );
    } finally {
      await session.close();
    }
  });

  test('R7-1: hidden-iframe submit followed by dismissed confirm keeps sendTriggered true', async () => {
    const entrySystem = {
      id: '10001',
      entrySystemName: 'Synthetic Gate',
      contactName: '',
      contactPhone: '',
      systemPhone: '5550100',
      masterCode: '1234',
      permission: 'Full',
      status: 'Active',
      ownerName: '',
    };
    const binding = { entrySystemId: '10001', wirePhone: '5550100', masterCode: '1234' };
    const creds = { username: 'u-r7', password: 'p1' };
    portal.state.sendOkClicked = false;
    const portalSession = await openMockSession(browser, portal.baseUrl, 5_000);
    const context = portalSession.getContext();
    try {
      await context.route('**/SendData.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          "fetch('/__action?name=sendOk').then(() => { document.getElementById('lblMsg').textContent = 'Data send queued'; window.__fireEndRequest(null); });",
          "const f = document.createElement('iframe'); f.name = 'hiddenSend'; f.style.display = 'none'; document.body.appendChild(f); f.onload = () => { confirm('Unexpected after iframe submit?'); }; const form = document.createElement('form'); form.method = 'POST'; form.action = '/__action?name=sendOk'; form.target = 'hiddenSend'; document.body.appendChild(form); form.submit();",
        );
        await route.fulfill({ response: res, body });
      });
      const pool = new SessionPool({
        maxSessions: 1,
        launchBrowser: async () => ({
          isConnected: () => true,
          onDisconnected: () => {},
          close: async () => {},
          login: async () => portalSession,
        }),
      });
      const manager = new OperationManager({
        leaseProvider: pool,
        backend: {
          readProjection: async () => ({
            projection: makeProjection('r7-1'),
            activeSendSlots: [],
          }),
          verifyBinding: async () => entrySystem,
          checkActiveSendSlots: async () => [],
          runApplyStep: async () => 'applied',
          runTransmit: transmitAndSettle,
        },
      });
      const deadline = Date.now() + 10_000;
      try {
        await manager.startPreflight('op-r7-1', creds, binding, deadline);
        await manager.waitForIdle();
        manager.startApply('op-r7-1', creds, binding, [], deadline);
        await manager.waitForIdle();
        manager.startTransmit('op-r7-1', creds, binding, 'delta', deadline, deadline + 10_000);
        await manager.waitForIdle();
        const op = manager.getOperation('op-r7-1');
        assert.equal(op.phase, 'failed');
        assert.equal(op.sendTriggered, true);
        assert.equal(portal.state.sendOkClicked, true);
      } finally {
        await manager.shutdown();
        await pool.shutdown();
      }
    } finally {
      await portalSession.close();
    }
  });

  test('E-1: stalled main-page write marks page unusable, skips logout, frees slot, and allows shutdown', async () => {
    const stalledSession = await openMockSession(browser, portal.baseUrl, 5_000);
    const secondSession = await openMockSession(browser, portal.baseUrl, 5_000);
    const context = stalledSession.getContext();
    try {
      let abortedRoute: (() => void) | undefined;
      await context.route('**/NeverAnswers.aspx', async (route) => {
        await new Promise<void>((resolve) => {
          abortedRoute = resolve;
        });
        await route.abort().catch(() => {});
      });
      const page = stalledSession.getPage();
      await page.evaluate(() => {
        const btn = document.createElement('button');
        btn.id = 'btnMainPageStall';
        btn.textContent = 'Stall';
        btn.onclick = () => {
          location.href = '/NeverAnswers.aspx';
        };
        document.body.appendChild(btn);
      });

      const pool = new SessionPool({
        maxSessions: 1,
        acquireTimeoutMs: 1_500,
        launchBrowser: async () => ({
          isConnected: () => true,
          onDisconnected: () => {},
          close: async () => {},
          login: async (c) => (c.username === 'u1' ? stalledSession : secondSession),
        }),
      });
      const started = Date.now();
      const lease1 = await pool.admit({ username: 'u1', password: 'p1' });
      const s1 = await lease1.open();
      await assert.rejects(
        () =>
          dispatchWrite(
            s1.getPage(),
            { kind: 'click', locator: s1.getPage().locator('#btnMainPageStall') },
            {
              action: 'stalled main-page write',
              startTimeoutMs: 5_000,
              answerTimeoutMs: 300,
              allowRedirect: true,
              finalCheck: NO_FIELD_FINAL_CHECK,
            },
          ),
        DkCloudTimeoutError,
      );
      lease1.release('discard');

      // Second account must be admitted promptly without waiting on stalled logout/evaluate.
      const lease2 = await pool.admit({ username: 'u2', password: 'p2' });
      assert.ok(
        Date.now() - started < 2_500,
        'slot was not freed promptly after stalled main page',
      );
      lease2.release('discard');
      await pool.shutdown();
      assert.equal(pool.getStats().activeSessions, 0);
      abortedRoute?.();
    } finally {
      await stalledSession.close().catch(() => {});
      await secondSession.close().catch(() => {});
    }
  });

  test('F-1: Send navigating to a stalled response immediately after answer settles by settleDeadlineAt with sendTriggered=true', async () => {
    const session = await openMockSession(browser, portal.baseUrl, 10_000);
    const secondSession = await openMockSession(browser, portal.baseUrl, 10_000);
    const abortedRoutes: Array<() => void> = [];
    try {
      const pool = new SessionPool<DoorKingSession>({
        maxSessions: 1,
        acquireTimeoutMs: 1_000,
        disposalTimeoutMs: 250,
        browserCloseTimeoutMs: 200,
        launchBrowser: async () => ({
          isConnected: () => true,
          onDisconnected: () => {},
          close: async () => {},
          login: async (c) => (c.username === 'u1' ? session : secondSession),
        }),
      });
      await session.getContext().route('**/__stall_after_send_answer__*', async (route) => {
        const gate = Promise.withResolvers<void>();
        abortedRoutes.push(gate.resolve);
        await gate.promise;
        await route.abort().catch(() => {});
      });
      await session.getContext().route('**/SendData.aspx*', async (route) => {
        const response = await route.fetch();
        const originalBody = await response.text();
        // Navigate to a hanging URL in endRequest immediately as #btnOK finishes answering.
        const patchedBody = originalBody.replace(
          '</body>',
          `<script>
            (function () {
              var prm = window.Sys && window.Sys.WebForms && window.Sys.WebForms.PageRequestManager.getInstance();
              if (prm) {
                prm.add_endRequest(function (_s, args) {
                  var resp = args && args.get_response && args.get_response();
                  var req = resp && resp.get_webRequest && resp.get_webRequest();
                  if (req && req._sourceId === 'btnOK') {
                    window.location.href = window.location.origin + '/__stall_after_send_answer__';
                  }
                });
              }
              var btn = document.getElementById('btnOK');
              if (btn) {
                var orig = btn.onclick;
                btn.onclick = function (e) {
                  window.location.href = window.location.origin + '/__stall_after_send_answer__';
                  return orig ? orig.call(this, e) : undefined;
                };
              }
            })();
          </script></body>`,
        );
        await route.fulfill({ response, body: patchedBody });
      });

      const settleDeadlineAt = Date.now() + 900;
      const entrySystem = {
        id: '10001',
        entrySystemName: 'Synthetic Gate',
        accountNumber: '10001',
        contactName: 'Test Contact',
        contactPhone: '5550100',
        systemPhone: '5550100',
        masterCode: '1234',
        model: '1835-90',
        memory: 'Standard',
        permission: 'Full',
        status: 'Active',
        ownerName: 'Synthetic Owner',
      };
      const manager = new OperationManager<DoorKingSession>({
        leaseProvider: pool,
        backend: {
          readProjection: async () => ({
            projection: makeProjection('f1-send'),
            activeSendSlots: [],
          }),
          verifyBinding: async () => entrySystem,
          checkActiveSendSlots: async () => [],
          runApplyStep: async () => 'applied',
          runTransmit: transmitAndSettle,
        },
      });
      const creds = { username: 'u1', password: 'p1' };
      const binding = {
        entrySystemId: '10001',
        wirePhone: '5550100',
        masterCode: '1234',
      };
      await manager.startPreflight('op-f1-send', creds, binding, Date.now() + 5_000);
      await manager.waitForIdle();
      manager.startApply('op-f1-send', creds, binding, [], Date.now() + 5_000);
      await manager.waitForIdle();
      const started = Date.now();
      manager.startTransmit(
        'op-f1-send',
        creds,
        binding,
        'full',
        Date.now() + 500,
        settleDeadlineAt,
      );
      await manager.waitForIdle();

      const op = manager.getOperation('op-f1-send');
      assert.equal(op.sendTriggered, true);
      assert.equal(op.phase, 'failed');
      assert.ok(Date.now() - started < 2_500, 'send did not settle near settleDeadlineAt');
      await manager.shutdown();
      await pool.shutdown();
      assert.equal(pool.getStats().activeSessions, 0);
    } finally {
      for (const resolve of abortedRoutes) {
        resolve();
      }
      await session.close().catch(() => {});
      await secondSession.close().catch(() => {});
    }
  });
});
