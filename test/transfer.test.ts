/**
 * @module test/transfer
 * Tests for classifySessionLogEntry, sendData, receiveTransactions, waitForIdle,
 * transmitAndSettle, readFullProjection, executeCloudStep, and Round 2 fixes
 * X-4, X-7, X-12, X-15, X-16, X-17 (plus D-01, D-02, D-09, W-2, W-5, W-8, W-9, W-14, W-15).
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { errors, type Browser, type Route } from 'playwright-core';
import { getRelaysConfig } from '../src/sdk/configuration.ts';
import {
  getDirectoryDevices,
  getResidentsWithPages,
  getVendorsWithPages,
} from '../src/sdk/directory.ts';
import { NO_FIELD_FINAL_CHECK, dispatchWrite } from '../src/sdk/dom-helpers.ts';
import {
  DkCloudConflictError,
  DkCloudIncompleteReadError,
  DkCloudOperationError,
  DkCloudTimeoutError,
  DkCloudTransportError,
  DkCloudValidationError,
} from '../src/sdk/errors.ts';
import type { DoorKingSession } from '../src/sdk/session.ts';
import { OperationManager } from '../src/sdk/operations.ts';
import {
  buildLiveTabIndex,
  classifySessionLogEntry,
  executeApplyPlan,
  getSessionLog,
  readCardNotes,
  readFullProjection,
  receiveTransactions,
  sendData,
  transmitAndSettle,
  waitForIdle,
  type ProjectionDirectoryIndex,
} from '../src/sdk/transfer.ts';

import type { CloudStep, PlannedOwnerBefore } from '../src/sdk/types.ts';
import { SessionPool } from '../src/server/session-pool.ts';
import {
  launchTestBrowser,
  openMockSession,
  startMockPortal,
  type MockPortalServer,
} from './fixtures/mock-portal.ts';
import { SYNTHETIC_PORTAL_CONTRACT } from './fixtures/portal-contract.ts';

import { makeProjection } from './fixtures/projection.ts';

const EMPTY_DIRECTORY_INDEX: ProjectionDirectoryIndex = {
  resident: { byCode: new Map(), pageSize: 1 },
  vendor: { byCode: new Map(), pageSize: 1 },
};

async function readDirectoryIndex(
  session: DoorKingSession,
  entrySystemId = '10001',
): Promise<ProjectionDirectoryIndex> {
  return {
    resident: buildLiveTabIndex(await getResidentsWithPages(session, entrySystemId)),
    vendor: buildLiveTabIndex(await getVendorsWithPages(session, entrySystemId)),
  };
}

function hasConflict(
  err: unknown,
  expected: { kind?: string; directoryCode?: string; field?: string },
): boolean {
  if (!(err instanceof DkCloudConflictError)) {
    return false;
  }
  const conflicts = err.details?.conflicts;
  if (!Array.isArray(conflicts)) {
    return false;
  }
  const first = conflicts[0] as
    { kind?: string; directoryCode?: string; fields?: string[] } | undefined;
  if (first === undefined) {
    return false;
  }
  if (expected.kind !== undefined && first.kind !== expected.kind) {
    return false;
  }
  if (expected.directoryCode !== undefined && first.directoryCode !== expected.directoryCode) {
    return false;
  }
  if (
    expected.field !== undefined &&
    !(Array.isArray(first.fields) && first.fields.includes(expected.field))
  ) {
    return false;
  }
  return true;
}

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
          // Record sendOk synchronously so popup.close() after Page_IsValid=false cannot abort an unawaited fetch.
          const body = (await res.text()).replace(
            "fetch('/__action?name=sendOk').then(() => { document.getElementById('lblMsg').textContent = 'Data send queued'; window.__fireEndRequest(null); });",
            `const xhr = new XMLHttpRequest(); xhr.open('GET', '/__action?name=sendOk', false); xhr.send(); ${beginExpr} window.Page_IsValid = false; window.Page_Validators = [{ isvalid: false, errormessage: 'Late validator' }];`,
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
              directoryIndex: EMPTY_DIRECTORY_INDEX,
            }),
            readCardNotes: async (_s, _id, owners) =>
              owners.map((o) => ({ tab: o.tab, directoryCode: o.directoryCode, cards: [] })),
            verifyBinding: async () => entrySystem,
            checkActiveSendSlots: async () => [],
            runApplyPlan: async () => {},
            runTransmit: transmitAndSettle,
          },
        });
        const deadline = Date.now() + 10_000;
        const opId = `op-item1-${source}`;
        try {
          await manager.startPreflight(opId, creds, binding, 5_000, deadline);
          await manager.waitForIdle();
          manager.startApply(opId, creds, binding, [], [], 10_000, deadline + 10_000);
          await manager.waitForIdle();
          manager.startTransmit(
            opId,
            creds,
            binding,
            'delta',
            deadline,
            deadline + 10_000,
            deadline + 10_000,
          );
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
      const sendOkCountBefore = portal.state.actions.filter((a) => a === 'sendOk').length;
      const portalSession = await openMockSession(browser, portal.baseUrl, 5_000);
      const context = portalSession.getContext();
      const sendOkResponse = Promise.withResolvers<void>();
      context.on('response', (res) => {
        if (res.url().includes('/__action?name=sendOk')) {
          sendOkResponse.resolve();
        }
      });
      // Keep location.href as the sole sendOk; gate popup teardown so Page_IsValid=false cannot abort the navigation mid-flight.
      context.on('page', (popup) => {
        const closePopup = popup.close.bind(popup);
        popup.close = async (opts) => {
          if (popup.url().includes('SendData.aspx')) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                sendOkResponse.promise,
                new Promise<void>((resolve) => {
                  timer = setTimeout(resolve, 2_000);
                }),
              ]);
            } finally {
              clearTimeout(timer);
            }
          }
          return closePopup(opts);
        };
      });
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
              directoryIndex: EMPTY_DIRECTORY_INDEX,
            }),
            readCardNotes: async (_s, _id, owners) =>
              owners.map((o) => ({ tab: o.tab, directoryCode: o.directoryCode, cards: [] })),
            verifyBinding: async () => entrySystem,
            checkActiveSendSlots: async () => [],
            runApplyPlan: async () => {},
            runTransmit: transmitAndSettle,
          },
        });
        const deadline = Date.now() + 10_000;
        try {
          await manager.startPreflight('op-d1', creds, binding, 5_000, deadline);
          await manager.waitForIdle();
          manager.startApply('op-d1', creds, binding, [], [], 10_000, deadline + 10_000);
          await manager.waitForIdle();
          manager.startTransmit(
            'op-d1',
            creds,
            binding,
            'delta',
            deadline,
            deadline + 10_000,
            deadline + 10_000,
          );
          await manager.waitForIdle();
          const op = manager.getOperation('op-d1');
          assert.equal(
            op.phase,
            'failed',
            `Expected phase=failed, got ${op.phase} error=${JSON.stringify(op.error)}`,
          );
          assert.equal(
            op.sendTriggered,
            true,
            `Expected sendTriggered=true, got phase=${op.phase} error=${JSON.stringify(op.error)}`,
          );
          assert.equal(
            portal.state.sendOkClicked,
            true,
            `Expected sendOkClicked=true, got phase=${op.phase} error=${JSON.stringify(op.error)}`,
          );
          const sendOkCountAfter = portal.state.actions.filter((a) => a === 'sendOk').length;
          assert.equal(
            sendOkCountAfter - sendOkCountBefore,
            1,
            'Expected exactly one sendOk action from location.href navigation',
          );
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
              directoryIndex: EMPTY_DIRECTORY_INDEX,
            }),
            readCardNotes: async (_s, _id, owners) =>
              owners.map((o) => ({ tab: o.tab, directoryCode: o.directoryCode, cards: [] })),
            verifyBinding: async () => entrySystem,
            checkActiveSendSlots: async () => [],
            runApplyPlan: async () => {},
            runTransmit: transmitAndSettle,
          },
        });
        const now = Date.now();
        try {
          await manager.startPreflight('op-r62', creds, binding, 5_000, now + 10_000);
          await manager.waitForIdle();
          manager.startApply('op-r62', creds, binding, [], [], 10_000, now + 20_000);
          await manager.waitForIdle();
          const txStart = Date.now();
          manager.startTransmit(
            'op-r62',
            creds,
            binding,
            'delta',
            txStart + 1_500,
            txStart + 1_500,
            now + 20_000,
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
      // Mock portal now exposes all 29 editable security levels (02..30) x 4 timezones (AA-14).
      assert.equal(Object.keys(projection.securityLevels).length, 116);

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
      // AA-6: holdOpen is derived from HoldOpen and ignored in diffRelaysBefore.
      // AA-10: omitted tracker1Enabled/tracker2Enabled are skipped in diffRelaysBefore.
      await executeApplyPlan(
        session,
        '10001',
        [],
        [
          {
            stepId: 'relays-ok',
            kind: 'update_relays',
            relays: [{ index: 0, description: 'Main Gate', time: '05' }],
            expectedBefore: {
              relays: [{ index: 0, header: '0', description: 'Main Gate', time: '05' }],
            },
          },
        ],
        { expectedDirectory: EMPTY_DIRECTORY_INDEX },
      );

      await assert.rejects(
        () =>
          executeApplyPlan(
            session,
            '10001',
            [],
            [
              {
                stepId: 'relays-changed-row',
                kind: 'update_relays',
                relays: [{ index: 0, description: 'Updated', time: '05' }],
                expectedBefore: {
                  relays: [{ index: 0, header: '0', description: 'Old Gate', time: '05' }],
                  tracker1Enabled: false,
                  tracker2Enabled: true,
                },
              },
            ],
            { expectedDirectory: EMPTY_DIRECTORY_INDEX },
          ),
        (err: unknown) =>
          err instanceof DkCloudConflictError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          JSON.stringify(err.details?.conflicts).includes('relay:0'),
      );

      await assert.rejects(
        () =>
          executeApplyPlan(
            session,
            '10001',
            [],
            [
              {
                stepId: 'relays-changed-enabled',
                kind: 'update_relays',
                relays: [{ index: 0, description: 'Main Gate', time: '05' }],
                expectedBefore: {
                  relays: [{ index: 0, header: '0', description: 'Main Gate', time: '05' }],
                  tracker1Enabled: false,
                  tracker2Enabled: false,
                },
              },
            ],
            { expectedDirectory: EMPTY_DIRECTORY_INDEX },
          ),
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
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [
              {
                tab: 'resident',
                directoryCode: '9999',
                before: {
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
              },
            ],
            [
              {
                stepId: 'miss-upd-res',
                kind: 'update_resident',
                directoryCode: '9999',
                data: { name: 'Missing' },
              },
            ],
            { expectedDirectory: await readDirectoryIndex(session) },
          ),
        (err: unknown) =>
          err instanceof DkCloudConflictError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          JSON.stringify(err.conflicts) ===
            JSON.stringify([
              { kind: 'resident', directoryCode: '9999', fields: ['directoryCode'] },
            ]),
      );

      await assert.rejects(
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [
              {
                tab: 'vendor',
                directoryCode: '9998',
                before: {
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
              },
            ],
            [
              {
                stepId: 'miss-upd-ven',
                kind: 'update_vendor',
                directoryCode: '9998',
                data: { name: 'Missing Vendor' },
              },
            ],
            { expectedDirectory: await readDirectoryIndex(session) },
          ),
        (err: unknown) =>
          err instanceof DkCloudConflictError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          JSON.stringify(err.conflicts) ===
            JSON.stringify([{ kind: 'vendor', directoryCode: '9998', fields: ['directoryCode'] }]),
      );

      await assert.rejects(
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [
              {
                tab: 'resident',
                directoryCode: '9997',
                before: {
                  fields: {
                    name: 'Missing',
                    hide: false,
                    areaCode: '',
                    phone: '',
                    directoryCode: '9997',
                    entryCode: '',
                    securityLevel: '01',
                    floor: '',
                    elevatorRefno: '',
                    notes: '',
                  },
                  cards: [],
                },
              },
            ],
            [
              {
                stepId: 'miss-add-dev',
                kind: 'add_device',
                tab: 'resident',
                directoryCode: '9997',
                data: { device: '12345' },
              },
            ],
            { expectedDirectory: await readDirectoryIndex(session) },
          ),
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

  test('executeApplyPlan verifies owner before-state, skips absent deletes, and checks cross-tab uniqueness (W-2, AA-3)', async () => {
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
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [
              {
                tab: 'resident',
                directoryCode: '9999',
                before: {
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
            ],
            [{ stepId: 's1', kind: 'delete_resident', directoryCode: '9999' }],
            {
              deadlineAt: Date.now() - 1,
              expectedDirectory: await readDirectoryIndex(session),
            },
          ),
        DkCloudTimeoutError,
      );

      const skippedStatuses: string[] = [];
      await executeApplyPlan(
        session,
        '10001',
        [
          {
            tab: 'resident',
            directoryCode: '9999',
            before: {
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
          {
            tab: 'vendor',
            directoryCode: '900',
            before: {
              fields: {
                name: 'Acme',
                directoryCode: '900',
                entryCode: '4321',
                securityLevel: '02',
                floor: '',
                elevatorRefno: '',
                notes: '',
              },
              cards: [{ device: '54321', notes: 'Vendor card' }],
            },
          },
        ],
        [
          { stepId: 's2', kind: 'delete_resident', directoryCode: '9999' },
          {
            stepId: 's3',
            kind: 'delete_device',
            tab: 'vendor',
            directoryCode: '900',
            device: '00000',
          },
        ],
        {
          expectedDirectory: await readDirectoryIndex(session),
          onStepComplete: (_step, status) => skippedStatuses.push(status),
        },
      );
      assert.deepEqual(skippedStatuses, ['skipped_idempotent', 'skipped_idempotent']);

      // Drifted resident before-value throws DkCloudConflictError with field names only.
      await assert.rejects(
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [
              {
                tab: 'resident',
                directoryCode: firstResident.directoryCode,
                before: {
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
              },
            ],
            [
              {
                stepId: 's-drift-res',
                kind: 'update_resident',
                directoryCode: firstResident.directoryCode,
                data: { name: 'Should Not Save' },
              },
            ],
            { expectedDirectory: await readDirectoryIndex(session) },
          ),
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
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [],
            [
              {
                stepId: 's-cross-tab',
                kind: 'add_resident',
                data: { name: 'Dup Code', directoryCode: firstVendor.directoryCode },
              },
            ],
            { expectedDirectory: await readDirectoryIndex(session) },
          ),
        DkCloudConflictError,
      );

      // update_system_message rejects inactive-mode drift in expectedBefore before saving.
      portal.state.sysMsgSaveClicked = false;
      await assert.rejects(
        () =>
          executeApplyPlan(
            session,
            '10001',
            [],
            [
              {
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
              },
            ],
            { expectedDirectory: EMPTY_DIRECTORY_INDEX },
          ),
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
      await executeApplyPlan(
        session,
        '10001',
        [],
        [
          {
            stepId: 's4',
            kind: 'update_system_message',
            config: {
              mode: 'Single Line',
              singleLineMessage: 'UPDATED MESSAGE',
              singleLineInstructions: 'PRESS CALL',
            },
            expectedBefore: projection.systemMessage,
          },
        ],
        { expectedDirectory: EMPTY_DIRECTORY_INDEX },
      );

      await assert.rejects(
        () =>
          executeApplyPlan(
            session,
            '10001',
            [],
            [
              {
                stepId: 's4-drift',
                kind: 'update_system_message',
                config: {
                  mode: 'Single Line',
                  singleLineMessage: 'NOPE',
                  singleLineInstructions: '',
                },
                expectedBefore: projection.systemMessage,
              },
            ],
            { expectedDirectory: EMPTY_DIRECTORY_INDEX },
          ),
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

  test('executeApplyPlan aborts add_resident if deadline expires during modal setup', async () => {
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
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [],
            [
              {
                stepId: 's5',
                kind: 'add_resident',
                data: { name: 'Late Entry', directoryCode: '888' },
              },
            ],
            { deadlineAt, expectedDirectory: await readDirectoryIndex(session) },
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

      const lookupIndex = await readDirectoryIndex(session);
      await page.evaluate(() => {
        const win = window as unknown as { __ownerLookupMoves?: number[] };
        if (win.__ownerLookupMoves) {
          win.__ownerLookupMoves.length = 0;
        }
      });
      let dispatched = 0;
      await assert.rejects(
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [
              {
                tab: 'resident',
                directoryCode: '199',
                before: {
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
            ],
            [{ stepId: 's-slow-owner', kind: 'delete_resident', directoryCode: '199' }],
            {
              expectedDirectory: lookupIndex,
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
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [
              {
                tab: 'resident',
                directoryCode: '101',
                before: {
                  fields: {
                    name: 'Alice',
                    hide: false,
                    areaCode: '555',
                    phone: '0101',
                    directoryCode: '101',
                    entryCode: '1234',
                    securityLevel: '02',
                    floor: '',
                    elevatorRefno: '',
                    notes: '',
                  },
                  cards: [
                    { device: '12345', notes: 'Gate card' },
                    { device: '23456', notes: 'Spare card 1' },
                    { device: '34567', notes: 'Spare card 2' },
                  ],
                },
              },
            ],
            [
              {
                stepId: 's-del-slow-readback',
                kind: 'delete_device',
                tab: 'resident',
                directoryCode: '101',
                device: '12345',
              },
            ],
            {
              expectedDirectory: await readDirectoryIndex(session),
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

  test('Y-2: projection stays summary-only, readCardNotes reads targeted/missing/multi-page owners, wildcard nulls skip non-deleted note checks, and deletes refuse null notes', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const binding = {
        entrySystemId: '10001',
        wirePhone: '5550100',
        masterCode: '1234',
      };
      const { projection } = await readFullProjection(session, binding);
      const r1 = projection.residents.find((r) => r.directoryCode === '101');
      const r2 = projection.residents.find((r) => r.directoryCode === '102');
      const v1 = projection.vendors.find((v) => v.directoryCode === '900');
      assert.ok(r1 !== undefined && r2 !== undefined && v1 !== undefined);

      // Summary-only full projection leaves every card note as null ("not read").
      assert.deepEqual(r1.cards, [
        { device: '12345', notes: null },
        { device: '23456', notes: null },
        { device: '34567', notes: null },
      ]);
      assert.deepEqual(r2.cards, [{ device: '99999', notes: null }]);
      assert.deepEqual(v1.cards, [{ device: '54321', notes: null }]);

      // Targeted readCardNotes reuses projection index with zero grid reads; missing owner conflicts (KK-1).
      const preNoteProj = await readFullProjection(session, binding);
      let noteGridReads = 0;
      const noteResults = await readCardNotes(
        session,
        '10001',
        [
          { tab: 'resident', directoryCode: '101' },
          { tab: 'resident', directoryCode: '102' },
          { tab: 'vendor', directoryCode: '900' },
        ],
        preNoteProj.directoryIndex,
        {
          onGridReadStart: async () => {
            noteGridReads += 1;
            return Date.now() + 5_000;
          },
        },
      );
      assert.equal(noteGridReads, 0);
      assert.deepEqual(noteResults, [
        {
          tab: 'resident',
          directoryCode: '101',
          cards: [
            { device: '12345', notes: 'Gate card' },
            { device: '23456', notes: 'Spare card 1' },
            { device: '34567', notes: 'Spare card 2' },
          ],
        },
        {
          tab: 'resident',
          directoryCode: '102',
          cards: [{ device: '99999', notes: 'Special card' }],
        },
        { tab: 'vendor', directoryCode: '900', cards: [{ device: '54321', notes: 'Vendor card' }] },
      ]);
      await assert.rejects(
        () =>
          readCardNotes(
            session,
            '10001',
            [{ tab: 'vendor', directoryCode: '999' }],
            preNoteProj.directoryIndex,
          ),
        (err: unknown) => hasConflict(err, { kind: 'vendor', directoryCode: '999' }),
      );
      const r1Cards = noteResults[0]?.cards ?? [];
      const r2Cards = noteResults[1]?.cards ?? [];
      const v1Cards = noteResults[2]?.cards ?? [];

      const r1OwnerFields = {
        name: r1.name,
        hide: r1.hide,
        areaCode: r1.areaCode,
        phone: r1.phone,
        directoryCode: r1.directoryCode,
        entryCode: r1.entryCode,
        securityLevel: r1.securityLevel,
        floor: r1.floor,
        elevatorRefno: r1.elevatorRefno,
        notes: r1.notes,
      };
      const r2OwnerFields = {
        name: r2.name,
        hide: r2.hide,
        areaCode: r2.areaCode,
        phone: r2.phone,
        directoryCode: r2.directoryCode,
        entryCode: r2.entryCode,
        securityLevel: r2.securityLevel,
        floor: r2.floor,
        elevatorRefno: r2.elevatorRefno,
        notes: r2.notes,
      };

      // Changed non-null note in owner before triggers CLOUD_STATE_CONFLICT with fields: ['cards'].
      await assert.rejects(
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [
              {
                tab: 'resident',
                directoryCode: r1.directoryCode,
                before: {
                  fields: r1OwnerFields,
                  cards: [
                    { device: '12345', notes: 'Gate card' },
                    { device: '23456', notes: 'STALE NOTE' },
                    { device: '34567', notes: 'Spare card 2' },
                  ],
                },
              },
            ],
            [
              {
                stepId: 'y2-note-drift-del',
                kind: 'delete_device',
                tab: 'resident',
                directoryCode: r1.directoryCode,
                device: '23456',
              },
            ],
            { expectedDirectory: await readDirectoryIndex(session) },
          ),
        (err: unknown) => {
          if (!(err instanceof DkCloudConflictError)) {
            return false;
          }
          assert.deepEqual(err.conflicts, [
            { kind: 'card', directoryCode: r1.directoryCode, fields: ['cards'] },
          ]);
          return true;
        },
      );

      // Single plan: update r1 (wildcard null notes ignored), move card 23456 to r2, and switch vendor 900 -> resident 900.
      const movedCard = r1Cards.find((c) => c.device === '23456');
      const vendorCard = v1Cards[0];
      assert.ok(movedCard !== undefined && movedCard.notes === 'Spare card 1');
      assert.ok(vendorCard !== undefined && vendorCard.notes === 'Vendor card');

      await executeApplyPlan(
        session,
        '10001',
        [
          {
            tab: 'resident',
            directoryCode: r1.directoryCode,
            before: {
              fields: r1OwnerFields,
              cards: r1Cards.map((c) =>
                c.device === movedCard.device ? c : { ...c, notes: null },
              ),
            },
          },
          {
            tab: 'resident',
            directoryCode: r2.directoryCode,
            before: { fields: r2OwnerFields, cards: r2.cards },
          },
          {
            tab: 'vendor',
            directoryCode: v1.directoryCode,
            before: {
              fields: {
                name: v1.name,
                directoryCode: v1.directoryCode,
                entryCode: v1.entryCode,
                securityLevel: v1.securityLevel,
                floor: v1.floor,
                elevatorRefno: v1.elevatorRefno,
                notes: v1.notes,
              },
              cards: v1Cards,
            },
          },
        ],
        [
          {
            stepId: 'y2-update-wildcard-null',
            kind: 'update_resident',
            directoryCode: r1.directoryCode,
            data: { name: 'Updated Name' },
          },
          {
            stepId: 'y2-move-del',
            kind: 'delete_device',
            tab: 'resident',
            directoryCode: r1.directoryCode,
            device: movedCard.device,
          },
          {
            stepId: 'y2-move-add',
            kind: 'add_device',
            tab: 'resident',
            directoryCode: r2.directoryCode,
            data: { device: movedCard.device, notes: movedCard.notes },
          },
          { stepId: 'y2-switch-del', kind: 'delete_vendor', directoryCode: v1.directoryCode },
          {
            stepId: 'y2-switch-add',
            kind: 'add_resident',
            data: { name: v1.name, directoryCode: v1.directoryCode },
          },
          {
            stepId: 'y2-switch-card',
            kind: 'add_device',
            tab: 'resident',
            directoryCode: v1.directoryCode,
            data: { device: vendorCard.device, notes: vendorCard.notes },
          },
        ],
        { expectedDirectory: await readDirectoryIndex(session) },
      );
      const r2DevicesAfterMove = await getDirectoryDevices(session, 'resident', '10001', r2.id);
      assert.equal(r2DevicesAfterMove.find((d) => d.device === '23456')?.notes, 'Spare card 1');
      const switchedProj = await readFullProjection(session, binding);
      const [switchedNotes] = await readCardNotes(
        session,
        '10001',
        [{ tab: 'resident', directoryCode: v1.directoryCode }],
        switchedProj.directoryIndex,
      );
      assert.deepEqual(switchedNotes?.cards, [{ device: '54321', notes: 'Vendor card' }]);

      // Unknown note: when device grid returns null Notes cell, readCardNotes keeps notes: null.
      await session.getPage().evaluate(() => {
        const win = window as unknown as {
          __residentDevices: Array<{ Device: string; Notes: string | null }>;
        };
        const dev = win.__residentDevices.find((d) => d.Device === '54321');
        if (dev) {
          dev.Notes = null;
        }
      });
      // AA-5: unpadded vs zero-padded lookup returns the same owner's card notes.
      const [ownerWithNull] = await readCardNotes(
        session,
        '10001',
        [{ tab: 'resident', directoryCode: `0${v1.directoryCode}` }],
        switchedProj.directoryIndex,
      );
      assert.ok(ownerWithNull !== undefined);
      assert.deepEqual(ownerWithNull.cards, [{ device: '54321', notes: null }]);

      const switchedRow = (await readFullProjection(session, binding)).projection.residents.find(
        (r) => r.directoryCode === v1.directoryCode,
      );
      assert.ok(switchedRow !== undefined);
      const switchedOwner = {
        tab: 'resident' as const,
        directoryCode: switchedRow.directoryCode,
        before: {
          fields: {
            name: switchedRow.name,
            hide: switchedRow.hide,
            areaCode: switchedRow.areaCode,
            phone: switchedRow.phone,
            directoryCode: switchedRow.directoryCode,
            entryCode: switchedRow.entryCode,
            securityLevel: switchedRow.securityLevel,
            floor: switchedRow.floor,
            elevatorRefno: switchedRow.elevatorRefno,
            notes: switchedRow.notes,
          },
          cards: ownerWithNull.cards,
        },
      };

      // Deleting the card whose note is null on both live and before is refused with zero dispatch.
      let nullDeleteDispatches = 0;
      await assert.rejects(
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [switchedOwner],
            [
              {
                stepId: 'y2-del-null-card',
                kind: 'delete_device',
                tab: 'resident',
                directoryCode: `0${ownerWithNull.directoryCode}`,
                device: '54321',
              },
            ],
            {
              expectedDirectory: await readDirectoryIndex(session),
              onDispatch: () => {
                nullDeleteDispatches += 1;
              },
            },
          ),
        DkCloudIncompleteReadError,
      );
      assert.equal(nullDeleteDispatches, 0);

      // Deleting an owner holding a card with null note on both sides is refused with zero dispatch.
      await assert.rejects(
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [switchedOwner],
            [
              {
                stepId: 'y2-del-owner-null-card',
                kind: 'delete_resident',
                directoryCode: switchedRow.directoryCode,
              },
            ],
            {
              expectedDirectory: await readDirectoryIndex(session),
              onDispatch: () => {
                nullDeleteDispatches += 1;
              },
            },
          ),
        DkCloudIncompleteReadError,
      );
      assert.equal(nullDeleteDispatches, 0);

      // Adding a known-note card beside an unrelated null-note card and deleting the known one still works.
      await executeApplyPlan(
        session,
        '10001',
        [switchedOwner],
        [
          {
            stepId: 'y2-add-beside-null',
            kind: 'add_device',
            tab: 'resident',
            directoryCode: switchedRow.directoryCode,
            data: { device: '77777', notes: 'Known note' },
          },
          {
            stepId: 'y2-del-known-beside-null',
            kind: 'delete_device',
            tab: 'resident',
            directoryCode: switchedRow.directoryCode,
            device: '77777',
          },
        ],
        { expectedDirectory: await readDirectoryIndex(session) },
      );

      // Multi-page device grid: readCardNotes reads all pages for an owner with several pages of cards.
      await session.getPage().evaluate(() => {
        const win = window as unknown as {
          __residentRows: Array<Record<string, unknown>>;
          __residentDevices: Array<Record<string, unknown>>;
          __registerGrid: (
            id: string,
            cols: string[],
            rows: Array<Record<string, unknown>>,
            options?: { pageSize?: number },
          ) => unknown;
          __renderDeviceGrid: (tab: string, ownerId?: string) => void;
        };
        const r1Row = win.__residentRows.find((r) => r.DirectoryCode === '101');
        if (r1Row) {
          r1Row.Device = '40000';
          r1Row.MultiDevice = '+';
          r1Row.ExtraDevices = 'C\t\t40001 C\t\t40002 C\t\t40003 C\t\t40004';
        }
        const pagedRows = Array.from({ length: 5 }, (_, i) => ({
          ResidentID: 'r1',
          DeviceID: `mp-${i}`,
          DeviceType: 'C',
          Device: String(40000 + i),
          Notes: i === 3 ? null : `Page note ${i}`,
        }));
        win.__residentDevices = [
          ...win.__residentDevices.filter((d) => d.ResidentID !== 'r1'),
          ...pagedRows,
        ];
        const origRegister = win.__registerGrid;
        win.__registerGrid = (id, cols, rows, options) => {
          if (id === 'tc_tpResidents_grdResidentDeviceList') {
            return origRegister(id, cols, rows, { ...options, pageSize: 2 });
          }
          return origRegister(id, cols, rows, options);
        };
      });
      const pagedProj = await readFullProjection(session, binding);
      const [pagedResult] = await readCardNotes(
        session,
        '10001',
        [{ tab: 'resident', directoryCode: '101' }],
        pagedProj.directoryIndex,
      );
      assert.deepEqual(pagedResult?.cards, [
        { device: '40000', notes: 'Page note 0' },
        { device: '40001', notes: 'Page note 1' },
        { device: '40002', notes: 'Page note 2' },
        { device: '40003', notes: null },
        { device: '40004', notes: 'Page note 4' },
      ]);
      assert.deepEqual(r2Cards, [{ device: '99999', notes: 'Special card' }]);
    } finally {
      await session.close();
    }
  });

  test('Z-1: readCardNotes reports per-owner progress and stops before the next owner when aborted', async () => {
    const session = await openMockSession(browser, portal.baseUrl);
    try {
      const proj = await readFullProjection(session, {
        entrySystemId: '10001',
        wirePhone: '5550100',
        masterCode: '1234',
      });
      const controller = new AbortController();
      const seenProgress: number[] = [];
      await assert.rejects(
        () =>
          readCardNotes(
            session,
            '10001',
            [
              { tab: 'resident', directoryCode: '101' },
              { tab: 'resident', directoryCode: '102' },
              { tab: 'vendor', directoryCode: '900' },
            ],
            proj.directoryIndex,
            {
              signal: controller.signal,
              onProgress: (completed) => {
                seenProgress.push(completed);
                if (completed === 1) {
                  controller.abort();
                }
              },
            },
          ),
        (err: unknown) => err instanceof Error && err.name === 'DkCloudBusyError',
      );
      assert.deepEqual(seenProgress, [1]);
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
            directoryIndex: EMPTY_DIRECTORY_INDEX,
          }),
          readCardNotes: async (_s, _id, owners) =>
            owners.map((o) => ({ tab: o.tab, directoryCode: o.directoryCode, cards: [] })),
          verifyBinding: async () => entrySystem,
          checkActiveSendSlots: async () => [],
          runApplyPlan: async () => {},
          runTransmit: transmitAndSettle,
        },
      });
      const deadline = Date.now() + 10_000;
      try {
        await manager.startPreflight('op-r7-1', creds, binding, 5_000, deadline);
        await manager.waitForIdle();
        manager.startApply('op-r7-1', creds, binding, [], [], 10_000, deadline + 10_000);
        await manager.waitForIdle();
        manager.startTransmit(
          'op-r7-1',
          creds,
          binding,
          'delta',
          deadline,
          deadline + 10_000,
          deadline + 10_000,
        );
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
            directoryIndex: EMPTY_DIRECTORY_INDEX,
          }),
          readCardNotes: async (_s, _id, owners) =>
            owners.map((o) => ({ tab: o.tab, directoryCode: o.directoryCode, cards: [] })),
          verifyBinding: async () => entrySystem,
          checkActiveSendSlots: async () => [],
          runApplyPlan: async () => {},
          runTransmit: transmitAndSettle,
        },
      });
      const creds = { username: 'u1', password: 'p1' };
      const binding = {
        entrySystemId: '10001',
        wirePhone: '5550100',
        masterCode: '1234',
      };
      await manager.startPreflight('op-f1-send', creds, binding, 200, Date.now() + 5_000);
      await manager.waitForIdle();
      manager.startApply('op-f1-send', creds, binding, [], [], 200, settleDeadlineAt);
      await manager.waitForIdle();
      const started = Date.now();
      const txDeadline = Math.min(started + 500, settleDeadlineAt);
      manager.startTransmit(
        'op-f1-send',
        creds,
        binding,
        'full',
        txDeadline,
        settleDeadlineAt,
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

  test('AA-3 & AA-5: single directory read per apply, normalized code matching, and 3,000-row step time stays flat', async () => {
    const bigPortal = await startMockPortal();
    const rowCount = 3000;
    const rows = Array.from({ length: rowCount }, (_, i) => ({
      ID: `r-${i + 1}`,
      Name: `Res ${i + 1}`,
      Hide: false,
      AreaCode: '555',
      Phone: '0100',
      DirectoryCode: String(i + 1).padStart(4, '0'),
      EntryCode: '1234',
      SecurityLevel: '02',
      DeviceType: 'C',
      Device: '',
      MultiDevice: ' ',
      Floor: '',
      ElevatorRefno: '',
      Notes: '',
      ExtraDevices: '',
    }));
    bigPortal.state.residentRows = rows;
    bigPortal.state.vendorRows = [];
    bigPortal.state.residentDevices = [];
    bigPortal.state.vendorDevices = [];
    const session = await openMockSession(browser, bigPortal.baseUrl, 15_000);
    try {
      const owners = rows.slice(0, 10).map((row) => ({
        tab: 'resident' as const,
        // Exercise AA-5 unpadded lookup against zero-padded 4-digit portal codes.
        directoryCode: String(Number(row.DirectoryCode)),
        before: {
          fields: {
            name: row.Name,
            hide: false,
            areaCode: row.AreaCode,
            phone: row.Phone,
            directoryCode: row.DirectoryCode,
            entryCode: row.EntryCode,
            securityLevel: row.SecurityLevel,
            floor: '',
            elevatorRefno: '',
            notes: '',
          },
          cards: [],
        },
      }));
      const steps = owners.map((o, i) => ({
        stepId: `upd-${i}`,
        kind: 'update_resident' as const,
        directoryCode: o.directoryCode,
        data: { name: `Upd ${i + 1}` },
      }));

      const stepDurations: number[] = [];
      let currentStart = 0;
      let residentGridReads = 0;
      const before3k = await readFullProjection(session, {
        entrySystemId: '10001',
        wirePhone: '5550100',
        masterCode: '1234',
      });
      await session.getPage().evaluate(() => {
        const win = window as unknown as { __dirReadCount?: number };
        win.__dirReadCount = 0;
        const nav = document.querySelector('#tvw a[href*="Resident_"]');
        if (nav) {
          nav.addEventListener('click', () => {
            win.__dirReadCount = (win.__dirReadCount ?? 0) + 1;
          });
        }
      });
      const planStart = Date.now();
      await executeApplyPlan(session, '10001', owners, steps, {
        expectedDirectory: before3k.directoryIndex,
        onStepStart: () => {
          currentStart = Date.now();
          return Date.now() + 15_000;
        },
        onStepComplete: () => {
          stepDurations.push(Date.now() - currentStart);
        },
      });
      const totalMs = Date.now() - planStart;
      residentGridReads = await session.getPage().evaluate(() => {
        const win = window as unknown as { __dirReadCount?: number };
        return win.__dirReadCount ?? 0;
      });

      assert.equal(stepDurations.length, 10);
      // JJ-3 (Neon R-4): one TreeView refresh for Residents and one for Vendors, zero per step.
      assert.equal(
        residentGridReads,
        2,
        'Expected two directory TreeView refreshes (Residents + Vendors) across 10 steps',
      );
      const avgStepMs = stepDurations.reduce((sum, ms) => sum + ms, 0) / stepDurations.length;
      console.log(
        `[AA-3 bench] 3,000 rows, 10 updates: total=${totalMs}ms avgStep=${avgStepMs.toFixed(1)}ms steps=${JSON.stringify(stepDurations)}`,
      );
      assert.ok(avgStepMs < 1_000, `Expected flat per-step time, got avg ${avgStepMs}ms`);
    } finally {
      await session.close();
      await bigPortal.close();
    }
  });

  test('BB-7: 3,000-row paginated grid (50/page) uses constant page changes per step including after delete and add', async () => {
    const pagedPortal = await startMockPortal();
    const rowCount = 3000;
    const pageSize = 50;
    const rows = Array.from({ length: rowCount }, (_, i) => ({
      ID: `rp-${i + 1}`,
      Name: `Res ${i + 1}`,
      Hide: false,
      AreaCode: '555',
      Phone: '0100',
      DirectoryCode: String(i + 1).padStart(4, '0'),
      EntryCode: '1234',
      SecurityLevel: '02',
      DeviceType: 'C',
      Device: '',
      MultiDevice: ' ',
      Floor: '',
      ElevatorRefno: '',
      Notes: '',
      ExtraDevices: '',
    }));
    pagedPortal.state.residentRows = rows;
    pagedPortal.state.vendorRows = [];
    pagedPortal.state.residentDevices = [];
    pagedPortal.state.vendorDevices = [];
    pagedPortal.state.directoryPageSize = pageSize;
    const session = await openMockSession(browser, pagedPortal.baseUrl, 20_000);
    try {
      const targetIndices = [0, 500, 1250, 2000, 2750, 2999];
      const deleteIndex = 100; // page 2, slot 0
      const shiftedIndex = 500; // page 10, slot 0 -> shifts to page 9, slot 49 after delete
      const ownerOf = (row: (typeof rows)[number]) => ({
        tab: 'resident' as const,
        directoryCode: row.DirectoryCode,
        before: {
          fields: {
            name: row.Name,
            hide: false,
            areaCode: row.AreaCode,
            phone: row.Phone,
            directoryCode: row.DirectoryCode,
            entryCode: row.EntryCode,
            securityLevel: row.SecurityLevel,
            floor: '',
            elevatorRefno: '',
            notes: '',
          },
          cards: [],
        },
      });
      const owners = [
        ...targetIndices.map((idx) => ownerOf(rows[idx] as (typeof rows)[number])),
        ownerOf(rows[deleteIndex] as (typeof rows)[number]),
      ];
      const steps: CloudStep[] = [
        ...targetIndices.map((idx, n) => ({
          stepId: `p-upd-${n}`,
          kind: 'update_resident' as const,
          directoryCode: (rows[idx] as (typeof rows)[number]).DirectoryCode,
          data: { name: `Paged ${n + 1}` },
        })),
        {
          stepId: 'p-del',
          kind: 'delete_resident',
          directoryCode: (rows[deleteIndex] as (typeof rows)[number]).DirectoryCode,
        },
        {
          stepId: 'p-upd-shifted',
          kind: 'update_resident',
          directoryCode: (rows[shiftedIndex] as (typeof rows)[number]).DirectoryCode,
          data: { name: 'Shifted OK' },
        },
        {
          stepId: 'p-add',
          kind: 'add_resident',
          data: { name: 'NewPaged', directoryCode: '3999', securityLevel: '02' },
        },
        {
          stepId: 'p-add-dev',
          kind: 'add_device',
          tab: 'resident',
          directoryCode: '3999',
          data: { device: '77777', notes: 'New card' },
        },
      ];

      const readPages = async () =>
        session.getPage().evaluate(() => {
          const win = window as unknown as { __pageChangeCount?: number };
          return win.__pageChangeCount ?? 0;
        });
      const gridLabels: string[] = [];
      let reloadStartPages = 0;
      let reloadDelta = 0;
      let reloadPending = false;
      const stepPageCounts: Array<{ stepId: string; pageChanges: number }> = [];
      let prevTotalPages = 0;
      let prevStepId = '';
      const pagedIndex = await readDirectoryIndex(session);
      await executeApplyPlan(session, '10001', owners, steps, {
        expectedDirectory: pagedIndex,
        onGridReadStart: async (label) => {
          const name = label ?? 'read_directory';
          gridLabels.push(name);
          if (name === 'reload_resident') {
            reloadStartPages = await readPages();
            reloadPending = true;
          }
          return Date.now() + 20_000;
        },
        onStepStart: async (step) => {
          const curPages = await readPages();
          let stepReloadDelta = 0;
          if (reloadPending) {
            reloadPending = false;
            stepReloadDelta = curPages - reloadStartPages;
            reloadDelta += stepReloadDelta;
          }
          if (prevStepId !== '') {
            stepPageCounts.push({
              stepId: prevStepId,
              pageChanges: curPages - prevTotalPages - stepReloadDelta,
            });
          }
          prevStepId = step.stepId;
          prevTotalPages = curPages;
          return Date.now() + 20_000;
        },
      });
      const totalPagesAfter = await readPages();
      if (prevStepId !== '') {
        stepPageCounts.push({
          stepId: prevStepId,
          pageChanges: totalPagesAfter - prevTotalPages,
        });
      }
      assert.deepEqual(gridLabels, ['read_residents', 'read_vendors', 'reload_resident']);
      const perStepTotal = stepPageCounts.reduce((sum, entry) => sum + entry.pageChanges, 0);
      const perStepBudget = steps.length * 2;
      console.log(
        `[BB-7 paginated] 3,000 rows (${pageSize}/page, 60 pages), ${steps.length} steps: totalPageChanges=${totalPagesAfter} (gridReload=${reloadDelta}, perStep=${perStepTotal}) perStep=${JSON.stringify(stepPageCounts)}`,
      );
      assert.ok(
        perStepTotal <= perStepBudget,
        `Expected O(1) page changes per step (<= ${perStepBudget}), got ${perStepTotal}`,
      );
    } finally {
      await session.close();
      await pagedPortal.close();
    }
  });

  test('BB-7: prechecks all owners and cross-tab uniqueness before first write, and advances state on skipped delete_device', async () => {
    const prePortal = await startMockPortal();
    const session = await openMockSession(browser, prePortal.baseUrl, 10_000);
    try {
      const projection = (
        await readFullProjection(session, {
          entrySystemId: '10001',
          wirePhone: '5550100',
          masterCode: '1234',
        })
      ).projection;
      const r1 = projection.residents.find((r) => r.directoryCode === '101');
      const r2 = projection.residents.find((r) => r.directoryCode === '102');
      assert.ok(r1 !== undefined && r2 !== undefined);

      // Drift on r2 must fail BEFORE writing r1.
      prePortal.state.actions = [];
      await assert.rejects(
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [
              {
                tab: 'resident',
                directoryCode: '101',
                before: {
                  fields: {
                    name: r1.name,
                    hide: r1.hide,
                    areaCode: r1.areaCode,
                    phone: r1.phone,
                    directoryCode: r1.directoryCode,
                    entryCode: r1.entryCode,
                    securityLevel: r1.securityLevel,
                    floor: r1.floor,
                    elevatorRefno: r1.elevatorRefno,
                    notes: r1.notes,
                  },
                  cards: [],
                },
              },
              {
                tab: 'resident',
                directoryCode: '102',
                before: {
                  fields: {
                    name: 'DRIFTED NAME',
                    hide: r2.hide,
                    areaCode: r2.areaCode,
                    phone: r2.phone,
                    directoryCode: r2.directoryCode,
                    entryCode: r2.entryCode,
                    securityLevel: r2.securityLevel,
                    floor: r2.floor,
                    elevatorRefno: r2.elevatorRefno,
                    notes: r2.notes,
                  },
                  cards: [],
                },
              },
            ],
            [
              {
                stepId: 's-r1',
                kind: 'update_resident',
                directoryCode: '101',
                data: { name: 'ShouldNotWrite' },
              },
              {
                stepId: 's-r2',
                kind: 'update_resident',
                directoryCode: '102',
                data: { name: 'Never' },
              },
            ],
            { expectedDirectory: await readDirectoryIndex(session) },
          ),
        DkCloudConflictError,
      );
      assert.equal(prePortal.state.actions.includes('saveResident'), false);

      // Cross-tab duplicate on an existing owner fails before writing.
      prePortal.state.vendorRows = [
        {
          ID: 'v-dup',
          Name: 'Dup Vendor',
          DirectoryCode: '0101',
          EntryCode: '4321',
          SecurityLevel: '02',
          DeviceType: '',
          Device: '',
          MultiDevice: ' ',
          Floor: '',
          ElevatorRefno: '',
          Notes: '',
          ExtraDevices: '',
        },
      ];
      await assert.rejects(
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [
              {
                tab: 'resident',
                directoryCode: '101',
                before: {
                  fields: {
                    name: r1.name,
                    hide: r1.hide,
                    areaCode: r1.areaCode,
                    phone: r1.phone,
                    directoryCode: r1.directoryCode,
                    entryCode: r1.entryCode,
                    securityLevel: r1.securityLevel,
                    floor: r1.floor,
                    elevatorRefno: r1.elevatorRefno,
                    notes: r1.notes,
                  },
                  cards: [],
                },
              },
            ],
            [
              {
                stepId: 's-xtab',
                kind: 'update_resident',
                directoryCode: '101',
                data: { name: 'X' },
              },
            ],
            { expectedDirectory: await readDirectoryIndex(session) },
          ),
        DkCloudConflictError,
      );

      // Skipped delete_device (card disappears AFTER initial read) advances expected.cards when remaining cards match.
      prePortal.state.vendorRows = [];
      prePortal.state.residentDevices = [
        { ResidentID: 'r1', DeviceID: 'rd1', DeviceType: 'C', Device: '12345', Notes: 'Old card' },
        { ResidentID: 'r1', DeviceID: 'rd2', DeviceType: 'C', Device: '23456', Notes: 'Spare 1' },
      ];
      await session.getPage().goto(`${prePortal.baseUrl}/EntrySystemManager.aspx`, {
        waitUntil: 'domcontentloaded',
      });
      const statuses: string[] = [];
      let disappeared = false;
      await executeApplyPlan(
        session,
        '10001',
        [
          {
            tab: 'resident',
            directoryCode: '101',
            before: {
              fields: {
                name: r1.name,
                hide: r1.hide,
                areaCode: r1.areaCode,
                phone: r1.phone,
                directoryCode: r1.directoryCode,
                entryCode: r1.entryCode,
                securityLevel: r1.securityLevel,
                floor: r1.floor,
                elevatorRefno: r1.elevatorRefno,
                notes: r1.notes,
              },
              cards: [
                { device: '12345', notes: 'Old card' },
                { device: '23456', notes: 'Spare 1' },
              ],
            },
          },
        ],
        [
          {
            stepId: 's-del-gone',
            kind: 'delete_device',
            tab: 'resident',
            directoryCode: '101',
            device: '12345',
          },
          {
            stepId: 's-add-new',
            kind: 'add_device',
            tab: 'resident',
            directoryCode: '101',
            data: { device: '88888', notes: 'Replacement' },
          },
        ],
        {
          expectedDirectory: await readDirectoryIndex(session),
          onStepStart: async (step) => {
            if (step.stepId === 's-del-gone' && !disappeared) {
              disappeared = true;
              await session.getPage().evaluate(() => {
                const win = window as unknown as {
                  __residentDevices?: Array<{ Device: string }>;
                };
                if (win.__residentDevices) {
                  win.__residentDevices = win.__residentDevices.filter((d) => d.Device !== '12345');
                }
              });
            }
            return Date.now() + 10_000;
          },
          onStepComplete: (_step, status) => {
            statuses.push(status);
          },
        },
      );
      assert.deepEqual(statuses, ['skipped_idempotent', 'applied']);
    } finally {
      await session.close();
      await prePortal.close();
    }
  });

  test('BB-2, BB-5, BB-6, BB-9, BB-12 & KK-1: zero-grid-read readCardNotes from projection index, omitted relay times, toggledTrackerRanges, required securityLevel, and reload-once after add', async () => {
    const mock = await startMockPortal();
    mock.state.trackerEnabled = false;
    mock.state.tracker1Enabled = true;
    mock.state.tracker2Enabled = false;
    mock.state.relays[1] = { header: '1', holdOpen: false, description: 'Relay 1', time: '05' };
    mock.state.requireSecurityLevel = true;
    mock.state.seedApb = {
      mode: 'Off',
      modeOptions: ['Off'],
      recordFacilityCounterEvery: 'Never',
      recordFacilityCounterEveryOptions: ['Never'],
      relaysIn: { 0: false, 3: true },
      relaysOut: { 0: false, 11: true },
      resyncAllDevices: false,
      enableResyncList: false,
      resyncList: ['', '', '', '', ''],
      resetFacilityCounter: false,
      facilityCounter: '',
      enableScheduledResyncAll: false,
      scheduledResyncDays: {
        sun: false,
        mon: false,
        tue: false,
        wed: false,
        thu: false,
        fri: false,
        sat: false,
      },
      scheduledResyncTime: '',
    };
    const session = await openMockSession(browser, mock.baseUrl, 10_000);
    try {
      // KK-1 / KK-6: readCardNotes reuses the stored projection index and performs zero grid reads.
      const page = session.getPage();
      await page.goto(`${mock.baseUrl}/EntrySystemManager.aspx`, { waitUntil: 'domcontentloaded' });
      const bbProj = await readFullProjection(session, {
        entrySystemId: '10001',
        wirePhone: '5550100',
        masterCode: '1234',
      });
      let noteGridReads = 0;
      await readCardNotes(
        session,
        '10001',
        [
          { tab: 'resident', directoryCode: '101' },
          { tab: 'vendor', directoryCode: '900' },
        ],
        bbProj.directoryIndex,
        {
          onGridReadStart: async () => {
            noteGridReads += 1;
            return Date.now() + 5_000;
          },
        },
      );
      assert.equal(
        noteGridReads,
        0,
        'readCardNotes must not perform a grid read when projection index hints match (KK-1)',
      );

      // BB-5: omitted time on relays 1..2 passes pre-write check even when hidden T1 is true, and writes wanted time.
      mock.state.trackerEnabled = true;
      const relaysBefore = await getRelaysConfig(session, '10001');
      await executeApplyPlan(
        session,
        '10001',
        [],
        [
          {
            stepId: 'bb5-relays',
            kind: 'update_relays',
            options: { tracker1Enabled: true, tracker2Enabled: false },
            relays: [{ index: 1, time: '07' }],
            expectedBefore: {
              relays: relaysBefore.relays.map(({ index, header, description }) => ({
                index,
                header,
                description,
              })),
            },
          },
        ],
        { expectedDirectory: EMPTY_DIRECTORY_INDEX },
      );
      assert.equal(mock.state.relays[1]?.time, '07');

      // BB-6: toggledTrackerRanges ignores relay keys in 3..18 present on only one side.
      await executeApplyPlan(
        session,
        '10001',
        [],
        [
          {
            stepId: 'bb6-apb',
            kind: 'update_anti_pass_back',
            toggledTrackerRanges: ['tracker1', 'tracker2'],
            config: {
              mode: 'Off',
              recordFacilityCounterEvery: 'Never',
              relaysIn: { 0: true },
              relaysOut: { 0: false },
              resyncAllDevices: false,
              enableResyncList: false,
              resyncList: ['', '', '', '', ''],
              resetFacilityCounter: false,
              facilityCounter: '',
              enableScheduledResyncAll: false,
              scheduledResyncDays: {
                sun: false,
                mon: false,
                tue: false,
                wed: false,
                thu: false,
                fri: false,
                sat: false,
              },
              scheduledResyncTime: '',
            },
            expectedBefore: {
              ...mock.state.seedApb,
              relaysIn: { 0: false },
              relaysOut: { 0: false },
            },
          },
        ],
        { expectedDirectory: EMPTY_DIRECTORY_INDEX },
      );
      assert.equal(mock.state.seedApb.relaysIn[0], true);

      // BB-9: mock portal rejects blank securityLevel when requireSecurityLevel is enabled.
      await assert.rejects(async () =>
        executeApplyPlan(
          session,
          '10001',
          [],
          [
            {
              stepId: 'bb9-blank-sec',
              kind: 'add_resident',
              data: { name: 'NoSec', directoryCode: '777', securityLevel: '' },
            },
          ],
          { expectedDirectory: await readDirectoryIndex(session) },
        ),
      );

      // BB-12: if a newly added row does not appear until reload, executeApplyPlan reloads once.
      await page.evaluate(() => {
        const win = window as unknown as {
          __saveOwner?: (tab: string) => boolean;
          __residentRows?: Array<Record<string, unknown>>;
          __renderOwnerGrid?: (tab: string) => void;
          __deferredRow?: Record<string, unknown> | null;
        };
        const origSave = win.__saveOwner;
        if (!origSave) {
          return;
        }
        win.__saveOwner = (tab: string) => {
          const ok = origSave(tab);
          if (ok && tab === 'resident' && win.__residentRows) {
            const idx = win.__residentRows.findIndex((r) => r.DirectoryCode === '778');
            if (idx >= 0) {
              win.__deferredRow = win.__residentRows.splice(idx, 1)[0] ?? null;
              win.__renderOwnerGrid?.('resident');
            }
          }
          return ok;
        };
        const nav = document.querySelector('#tvw a[href*="Resident_"]');
        if (nav) {
          nav.addEventListener('click', () => {
            if (win.__deferredRow && win.__residentRows) {
              win.__residentRows.push(win.__deferredRow);
              win.__deferredRow = null;
              win.__renderOwnerGrid?.('resident');
            }
          });
        }
      });
      await executeApplyPlan(
        session,
        '10001',
        [],
        [
          {
            stepId: 'bb12-add',
            kind: 'add_resident',
            data: { name: 'Delayed', directoryCode: '778', securityLevel: '02' },
          },
          {
            stepId: 'bb12-card',
            kind: 'add_device',
            tab: 'resident',
            directoryCode: '778',
            data: { device: '66666', notes: 'After reload' },
          },
        ],
        { expectedDirectory: await readDirectoryIndex(session) },
      );
      const addedDev = mock.state.residentDevices?.find((d) => d.Device === '66666');
      assert.equal(addedDev, undefined); // In-memory mock grid held the deferred row.
      const cardCheck = await page.evaluate(() => {
        const win = window as unknown as {
          __residentDevices?: Array<{ Device: string; Notes: string }>;
        };
        return win.__residentDevices?.find((d) => d.Device === '66666')?.Notes ?? null;
      });
      assert.equal(cardCheck, 'After reload');
    } finally {
      await session.close();
      await mock.close();
    }
  });

  test('CC-1: apply write answer times out at step deadline and click refuses inside answer reserve before onDispatch', async () => {
    const slowPortal = await startMockPortal();
    const session = await openMockSession(browser, slowPortal.baseUrl, 30_000);
    try {
      // 1) Slow answer (> step limit, << 30 s session timeout) fails at step deadline with dispatch evidence.
      await session.getContext().route('**/EntrySystemManager.aspx*', async (route) => {
        const res = await route.fetch();
        const original = await res.text();
        const patched = original.replace(
          "fetch('/__action?name=saveResident'); window.__fireEndRequest(null);",
          "fetch('/__action?name=saveResident'); window.__fireEndRequest(null, 4000);",
        );
        await route.fulfill({ response: res, body: patched });
      });
      await session.getPage().reload({ waitUntil: 'domcontentloaded' });
      const startMs = Date.now();
      let dispatchedSlow = false;
      await assert.rejects(
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [],
            [
              {
                stepId: 'cc1-slow-answer',
                kind: 'add_resident',
                data: { name: 'Slow', directoryCode: '501', securityLevel: '02' },
              },
            ],
            {
              expectedDirectory: await readDirectoryIndex(session),
              stepTimeoutMs: 1_500,
              onStepStart: () => Date.now() + 1_500,
              onDispatch: () => {
                dispatchedSlow = true;
              },
            },
          ),
        DkCloudTimeoutError,
      );
      const elapsedMs = Date.now() - startMs;
      assert.equal(dispatchedSlow, true);
      assert.ok(
        elapsedMs < 3_500,
        `Expected answer timeout near 1.5s step limit, took ${elapsedMs}ms`,
      );

      // 2) Click attempted with less than stepTimeoutMs / 4 remaining refuses before onDispatch.
      const freshSession = await openMockSession(browser, slowPortal.baseUrl, 30_000);
      try {
        let dispatchedLate = false;
        await assert.rejects(
          async () =>
            executeApplyPlan(
              freshSession,
              '10001',
              [],
              [
                {
                  stepId: 'cc1-late-click',
                  kind: 'add_resident',
                  data: { name: 'Late', directoryCode: '502', securityLevel: '02' },
                },
              ],
              {
                expectedDirectory: await readDirectoryIndex(freshSession),
                stepTimeoutMs: 10_000,
                onStepStart: () => Date.now() + 1_000, // < 10_000 / 4 = 2_500 ms reserve
                onDispatch: () => {
                  dispatchedLate = true;
                },
              },
            ),
          (err: unknown) =>
            err instanceof DkCloudTimeoutError && err.details?.reason === 'answer_reserve_exceeded',
        );
        assert.equal(dispatchedLate, false);
      } finally {
        await freshSession.close();
      }
    } finally {
      await session.close();
      await slowPortal.close();
    }
  });

  test('CC-5: 3,000-row sorted/hidden paginated grids reload once as grid reads and retry displaced rows without full step scans', async () => {
    const totalRows = 3_000;
    const pageSize = 50;
    const makeRows = () =>
      Array.from({ length: totalRows }, (_, i) => ({
        ID: `ri-${i + 1}`,
        Name: `Res ${i + 1}`,
        Hide: false,
        AreaCode: '555',
        Phone: '555-0100',
        DirectoryCode: String(1000 + i * 2),
        EntryCode: String(1000 + (i % 9000)),
        SecurityLevel: '02',
        Floor: '',
        ElevatorRefno: '',
        Notes: '',
        DeviceType: '',
        Device: '',
        MultiDevice: ' ',
        ExtraDevices: '',
      }));

    const buildOwner = (code: string, name: string): PlannedOwnerBefore => ({
      tab: 'resident',
      directoryCode: code,
      before: {
        fields: {
          name,
          hide: false,
          areaCode: '555',
          phone: '555-0100',
          directoryCode: code,
          entryCode: String(1000 + (((Number(code) - 1000) / 2) % 9000)),
          securityLevel: '02',
          floor: '',
          elevatorRefno: '',
          notes: '',
        },
        cards: [],
      },
    });

    // Subcase A: middle insert in sorted grid with multiple card-bearing adds (canonical step order).
    const sortedPortal = await startMockPortal();
    sortedPortal.state.directoryPageSize = pageSize;
    sortedPortal.state.sortDirectoryByCode = true;
    sortedPortal.state.residentRows = makeRows();
    sortedPortal.state.residentDevices = [];
    sortedPortal.state.vendorRows = [];
    sortedPortal.state.vendorDevices = [];
    const sortedSession = await openMockSession(browser, sortedPortal.baseUrl, 10_000);
    try {
      const gridLabels: string[] = [];
      let pagesBeforeFirstStep = 0;
      const steps: CloudStep[] = [
        {
          stepId: 'cc5-add-mid-1',
          kind: 'add_resident',
          data: { name: 'Mid A', directoryCode: '3001', securityLevel: '02' },
        },
        {
          stepId: 'cc5-add-mid-2',
          kind: 'add_resident',
          data: { name: 'Mid B', directoryCode: '3003', securityLevel: '02' },
        },
        {
          stepId: 'cc5-upd-mid',
          kind: 'update_resident',
          directoryCode: '3001',
          data: { notes: 'Updated after reload' },
        },
        {
          stepId: 'cc5-card-1',
          kind: 'add_device',
          tab: 'resident',
          directoryCode: '3001',
          data: { device: '71001', notes: 'Card A' },
        },
        {
          stepId: 'cc5-card-2',
          kind: 'add_device',
          tab: 'resident',
          directoryCode: '3003',
          data: { device: '71002', notes: 'Card B' },
        },
      ];
      const sortedIndex = await readDirectoryIndex(sortedSession);
      await executeApplyPlan(sortedSession, '10001', [], steps, {
        expectedDirectory: sortedIndex,
        onGridReadStart: async (label) => {
          gridLabels.push(label ?? 'read_directory');
          return Date.now() + 30_000;
        },
        onStepStart: async (step) => {
          if (step.stepId === 'cc5-add-mid-1') {
            pagesBeforeFirstStep = await sortedSession.getPage().evaluate(() => {
              const win = window as unknown as { __pageChangeCount?: number };
              return win.__pageChangeCount ?? 0;
            });
          }
          return Date.now() + 5_000; // step limit << 30s grid limit
        },
      });
      assert.deepEqual(gridLabels, ['read_residents', 'read_vendors', 'reload_resident']);
      const totalPages = await sortedSession.getPage().evaluate(() => {
        const win = window as unknown as { __pageChangeCount?: number };
        return win.__pageChangeCount ?? 0;
      });
      // Expect ~1 initial scan (59) + 1 batched reload after last add (60) + <= 4 neighbor moves.
      assert.ok(
        totalPages - pagesBeforeFirstStep <= 70,
        `Expected single batched reload + neighbor lookups, got ${totalPages - pagesBeforeFirstStep} page changes after first step`,
      );
    } finally {
      await sortedSession.close();
      await sortedPortal.close();
    }

    // Subcase B: updates that re-sort trigger one grid reload before retry (never a full step scan).
    const resortPortal = await startMockPortal();
    resortPortal.state.directoryPageSize = pageSize;
    resortPortal.state.sortDirectoryByCode = true;
    resortPortal.state.residentRows = makeRows();
    resortPortal.state.residentDevices = [];
    resortPortal.state.vendorRows = [];
    resortPortal.state.vendorDevices = [];
    const resortSession = await openMockSession(browser, resortPortal.baseUrl, 10_000);
    try {
      const gridLabels: string[] = [];
      const owners = [buildOwner('1000', 'Res 1'), buildOwner('6998', 'Res 3000')];
      await executeApplyPlan(
        resortSession,
        '10001',
        owners,
        [
          {
            stepId: 'cc5-delete-first',
            kind: 'delete_resident',
            directoryCode: '1000',
          },
          {
            stepId: 'cc5-update-shifted',
            kind: 'update_resident',
            directoryCode: '6998',
            data: { notes: 'Still found' },
          },
          {
            stepId: 'cc5-add-end',
            kind: 'add_resident',
            data: {
              name: 'Res Moved',
              directoryCode: '9999',
              securityLevel: '01',
              elevatorRefno: '',
            },
          },
        ],
        {
          expectedDirectory: await readDirectoryIndex(resortSession),
          onGridReadStart: async (label) => {
            gridLabels.push(label ?? 'read_directory');
            return Date.now() + 30_000;
          },
          onStepStart: async () => Date.now() + 5_000,
        },
      );
      assert.ok(gridLabels.includes('read_residents'));
      assert.ok(gridLabels.includes('read_vendors'));
    } finally {
      await resortSession.close();
      await resortPortal.close();
    }

    // Subcase C: new rows hidden until reload appear after the single batched grid reload.
    const hiddenPortal = await startMockPortal();
    hiddenPortal.state.directoryPageSize = pageSize;
    hiddenPortal.state.hideNewOwnersUntilReload = true;
    hiddenPortal.state.residentRows = makeRows();
    hiddenPortal.state.residentDevices = [];
    hiddenPortal.state.vendorRows = [];
    hiddenPortal.state.vendorDevices = [];
    const hiddenSession = await openMockSession(browser, hiddenPortal.baseUrl, 10_000);
    try {
      const gridLabels: string[] = [];
      await executeApplyPlan(
        hiddenSession,
        '10001',
        [],
        [
          {
            stepId: 'cc5-hidden-add-1',
            kind: 'add_resident',
            data: { name: 'Hidden 1', directoryCode: '9001', securityLevel: '02' },
          },
          {
            stepId: 'cc5-hidden-add-2',
            kind: 'add_resident',
            data: { name: 'Hidden 2', directoryCode: '9002', securityLevel: '02' },
          },
          {
            stepId: 'cc5-hidden-card-1',
            kind: 'add_device',
            tab: 'resident',
            directoryCode: '9001',
            data: { device: '81001', notes: 'Hidden card 1' },
          },
          {
            stepId: 'cc5-hidden-card-2',
            kind: 'add_device',
            tab: 'resident',
            directoryCode: '9002',
            data: { device: '81002', notes: 'Hidden card 2' },
          },
        ],
        {
          expectedDirectory: await readDirectoryIndex(hiddenSession),
          onGridReadStart: async (label) => {
            gridLabels.push(label ?? 'read_directory');
            return Date.now() + 30_000;
          },
          onStepStart: async () => Date.now() + 5_000,
        },
      );
      assert.deepEqual(gridLabels, ['read_residents', 'read_vendors', 'reload_resident']);
      const devices = await hiddenSession.getPage().evaluate(() => {
        const win = window as unknown as {
          __residentDevices?: Array<{ Device: string }>;
        };
        return (win.__residentDevices ?? []).map((d) => d.Device).sort();
      });
      assert.deepEqual(devices, ['81001', '81002']);
    } finally {
      await hiddenSession.close();
      await hiddenPortal.close();
    }
  });

  test('CC-6: delete_device requires its owner in the first read before the first write', async () => {
    const cc6Portal = await startMockPortal();
    cc6Portal.state.vendorRows = [];
    cc6Portal.state.vendorDevices = [];
    const session = await openMockSession(browser, cc6Portal.baseUrl, 5_000);
    try {
      let dispatched = 0;
      await assert.rejects(
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [
              {
                tab: 'resident',
                directoryCode: '999',
                before: {
                  fields: {
                    name: 'Missing',
                    hide: false,
                    areaCode: '',
                    phone: '',
                    directoryCode: '999',
                    entryCode: '',
                    securityLevel: '02',
                    floor: '',
                    elevatorRefno: '',
                    notes: '',
                  },
                  cards: [{ device: '12345', notes: 'Gone' }],
                },
              },
            ],
            [
              {
                stepId: 'cc6-valid-add-first',
                kind: 'add_resident',
                data: { name: 'ShouldNotRun', directoryCode: '888', securityLevel: '02' },
              },
              {
                stepId: 'cc6-del-dev-missing-owner',
                kind: 'delete_device',
                tab: 'resident',
                directoryCode: '999',
                device: '12345',
              },
            ],
            {
              expectedDirectory: await readDirectoryIndex(session),
              onDispatch: () => {
                dispatched += 1;
              },
            },
          ),
        DkCloudConflictError,
      );
      assert.equal(dispatched, 0);
    } finally {
      await session.close();
      await cc6Portal.close();
    }
  });

  test('DD-1: /cancel during a slow apply save waits for the answer and marks the step applied', async () => {
    const slowPortal = await startMockPortal();
    const portalSession = await openMockSession(browser, slowPortal.baseUrl, 5_000);
    const dispatched = Promise.withResolvers<void>();
    try {
      await portalSession.getContext().route('**/EntrySystemManager.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          "fetch('/__action?name=saveResident'); window.__fireEndRequest(null);",
          "fetch('/__action?name=saveResident'); window.__fireEndRequest(null, 350);",
        );
        await route.fulfill({ response: res, body });
      });
      await portalSession.getPage().reload({ waitUntil: 'domcontentloaded' });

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
            projection: makeProjection('dd1-cancel'),
            activeSendSlots: [],
            directoryIndex: {
              resident: buildLiveTabIndex(await getResidentsWithPages(portalSession, '10001')),
              vendor: buildLiveTabIndex(await getVendorsWithPages(portalSession, '10001')),
            },
          }),
          readCardNotes: async (_s, _id, owners) =>
            owners.map((o) => ({ tab: o.tab, directoryCode: o.directoryCode, cards: [] })),
          verifyBinding: async () => ({
            id: '10001',
            entrySystemName: 'Synthetic Gate',
            contactName: '',
            contactPhone: '',
            systemPhone: '5550100',
            masterCode: '1234',
            permission: 'Full',
            status: 'Active',
            ownerName: '',
          }),
          checkActiveSendSlots: async () => [],
          runApplyPlan: (session, entrySystemId, owners, steps, opts) =>
            executeApplyPlan(session, entrySystemId, owners, steps, {
              ...opts,
              onDispatch: (step) => {
                opts.onDispatch?.(step);
                dispatched.resolve();
              },
            }),
          runTransmit: transmitAndSettle,
        },
      });
      const creds = { username: 'u-dd1', password: 'p1' };
      const binding = { entrySystemId: '10001', wirePhone: '5550100', masterCode: '1234' };
      const now = Date.now();
      try {
        await manager.startPreflight('op-dd1-cancel', creds, binding, 5_000, now + 10_000);
        await manager.waitForIdle();
        manager.startApply(
          'op-dd1-cancel',
          creds,
          binding,
          [],
          [
            {
              stepId: 'dd1-save',
              kind: 'add_resident',
              data: { name: 'Slow Save', directoryCode: '510', securityLevel: '02' },
            },
          ],
          5_000,
          now + 10_000,
        );
        await dispatched.promise;
        const cancelStarted = Date.now();
        const cancelled = await manager.cancelOperation('op-dd1-cancel');
        const waitedMs = Date.now() - cancelStarted;
        assert.equal(cancelled.phase, 'cancelled');
        assert.ok(waitedMs >= 250, `Expected cancel to wait for slow save, waited ${waitedMs}ms`);
        assert.equal(cancelled.appliedSteps.length, 1);
        assert.equal(cancelled.appliedSteps[0]?.status, 'applied');
      } finally {
        await manager.shutdown();
        await pool.shutdown();
      }
    } finally {
      await portalSession.close();
      await slowPortal.close();
    }
  });

  test('DD-6: page_count_changed rebuilds once with fresh deadline, duplicates conflict before click, and interleaved add->update->add is refused', async () => {
    // 1) page_count_changed before dispatch triggers reloadTabIndex once and refreshes step deadline.
    {
      const dd6Portal = await startMockPortal();
      dd6Portal.state.residentRows = [
        {
          ID: 'r1',
          Name: 'One',
          Hide: false,
          AreaCode: '',
          Phone: '555-0101',
          DirectoryCode: '101',
          EntryCode: '',
          SecurityLevel: '02',
          DeviceType: '',
          Device: '',
          MultiDevice: '',
          Floor: '',
          ElevatorRefno: '',
          Notes: '',
          ExtraDevices: '',
        },
        {
          ID: 'r2',
          Name: 'Two',
          Hide: false,
          AreaCode: '',
          Phone: '555-0102',
          DirectoryCode: '102',
          EntryCode: '',
          SecurityLevel: '02',
          DeviceType: '',
          Device: '',
          MultiDevice: '',
          Floor: '',
          ElevatorRefno: '',
          Notes: '',
          ExtraDevices: '',
        },
        {
          ID: 'r3',
          Name: 'Three',
          Hide: false,
          AreaCode: '',
          Phone: '555-0103',
          DirectoryCode: '103',
          EntryCode: '',
          SecurityLevel: '02',
          DeviceType: '',
          Device: '',
          MultiDevice: '',
          Floor: '',
          ElevatorRefno: '',
          Notes: '',
          ExtraDevices: '',
        },
      ];
      dd6Portal.state.residentDevices = [];
      dd6Portal.state.directoryPageSize = 1;
      const session = await openMockSession(browser, dd6Portal.baseUrl, 5_000);
      try {
        const dd6Index = await readDirectoryIndex(session);
        // Initial read lands on page 2 (pageChangeCount=2); flip pageCount on the step's first page jump (pageChangeCount=3).
        await session.getContext().route('**/EntrySystemManager.aspx*', async (route) => {
          const res = await route.fetch();
          const body = (await res.text()).replace(
            'get_pageCount: () => pageCount,',
            'get_pageCount: () => { if (!window.__dd6Bumped && window.__pageChangeCount === 3) { window.__dd6Bumped = true; return pageCount + 1; } return pageCount; },',
          );
          await route.fulfill({ response: res, body });
        });
        await session.getPage().reload({ waitUntil: 'domcontentloaded' });
        const gridReads: string[] = [];
        let stepStarts = 0;
        let dispatched = 0;
        await executeApplyPlan(
          session,
          '10001',
          [
            {
              tab: 'resident',
              directoryCode: '101',
              before: {
                fields: {
                  name: 'One',
                  hide: false,
                  areaCode: '',
                  phone: '555-0101',
                  directoryCode: '101',
                  entryCode: '',
                  securityLevel: '02',
                  floor: '',
                  elevatorRefno: '',
                  notes: '',
                },
                cards: [],
              },
            },
          ],
          [
            {
              stepId: 'dd6-upd',
              kind: 'update_resident',
              directoryCode: '101',
              data: { name: 'One Updated', securityLevel: '02' },
            },
          ],
          {
            expectedDirectory: dd6Index,
            onGridReadStart: (label) => {
              if (label !== undefined) {
                gridReads.push(label);
              }
              return Date.now() + 5_000;
            },
            onStepStart: () => {
              stepStarts += 1;
              return Date.now() + 5_000;
            },
            onDispatch: () => {
              dispatched += 1;
            },
          },
        );
        assert.ok(
          gridReads.includes('reload_resident'),
          `expected reload_resident in ${gridReads.join(',')}`,
        );
        assert.equal(stepStarts, 2);
        assert.equal(dispatched, 1);
      } finally {
        await session.close();
        await dd6Portal.close();
      }
    }

    // 2) Duplicate live match discovered on reload throws CONFLICT before click.
    {
      const dupPortal = await startMockPortal();
      dupPortal.state.residentDevices = [];
      dupPortal.state.residentRows = [
        {
          ID: 'r1',
          Name: 'One',
          Hide: false,
          AreaCode: '',
          Phone: '555-0101',
          DirectoryCode: '201',
          EntryCode: '',
          SecurityLevel: '02',
          DeviceType: '',
          Device: '',
          MultiDevice: '',
          Floor: '',
          ElevatorRefno: '',
          Notes: '',
          ExtraDevices: '',
        },
        {
          ID: 'r2',
          Name: 'Dup',
          Hide: false,
          AreaCode: '',
          Phone: '555-0102',
          DirectoryCode: '201',
          EntryCode: '',
          SecurityLevel: '02',
          DeviceType: '',
          Device: '',
          MultiDevice: '',
          Floor: '',
          ElevatorRefno: '',
          Notes: '',
          ExtraDevices: '',
        },
      ];
      const session = await openMockSession(browser, dupPortal.baseUrl, 5_000);
      try {
        let dispatched = 0;
        await assert.rejects(
          async () =>
            executeApplyPlan(
              session,
              '10001',
              [
                {
                  tab: 'resident',
                  directoryCode: '201',
                  before: {
                    fields: {
                      name: 'One',
                      hide: false,
                      areaCode: '',
                      phone: '555-0101',
                      directoryCode: '201',
                      entryCode: '',
                      securityLevel: '02',
                      floor: '',
                      elevatorRefno: '',
                      notes: '',
                    },
                    cards: [],
                  },
                },
              ],
              [
                {
                  stepId: 'dd6-dup',
                  kind: 'update_resident',
                  directoryCode: '201',
                  data: { name: 'Should Not Write', securityLevel: '02' },
                },
              ],
              {
                expectedDirectory: await readDirectoryIndex(session),
                onDispatch: () => {
                  dispatched += 1;
                },
              },
            ),
          DkCloudConflictError,
        );
        assert.equal(dispatched, 0);
      } finally {
        await session.close();
        await dupPortal.close();
      }
    }

    // 3) Post-add reload runs as grid work before the following delete step starts, giving the delete a fresh deadline.
    {
      const idPortal = await startMockPortal();
      idPortal.state.residentRows = [];
      const session = await openMockSession(browser, idPortal.baseUrl, 5_000);
      try {
        const gridReads: string[] = [];
        let delStepStarts = 0;
        await executeApplyPlan(
          session,
          '10001',
          [],
          [
            {
              stepId: 'dd6-add',
              kind: 'add_resident',
              data: { name: 'NewOne', directoryCode: '301', securityLevel: '02' },
            },
            {
              stepId: 'dd6-del',
              kind: 'delete_resident',
              directoryCode: '301',
            },
          ],
          {
            expectedDirectory: await readDirectoryIndex(session),
            onGridReadStart: async (label) => {
              if (label !== undefined) {
                gridReads.push(label);
              }
              if (label === 'reload_resident') {
                await new Promise<void>((resolve) => setTimeout(resolve, 250));
              }
              return Date.now() + 5_000;
            },
            onStepStart: (step) => {
              if (step.stepId === 'dd6-del') {
                delStepStarts += 1;
              }
              return Date.now() + 5_000;
            },
          },
        );
        assert.ok(
          gridReads.includes('reload_resident'),
          `expected reload_resident in ${gridReads.join(',')}`,
        );
        assert.equal(delStepStarts, 1);
      } finally {
        await session.close();
        await idPortal.close();
      }
    }

    // 4) Interleaved add(301) -> update(301) -> add(302) is invalid input and refused before any write.
    {
      const interleavedPortal = await startMockPortal();
      interleavedPortal.state.residentRows = [];
      interleavedPortal.state.residentDevices = [];
      const session = await openMockSession(browser, interleavedPortal.baseUrl, 5_000);
      try {
        let dispatched = 0;
        await assert.rejects(
          async () =>
            executeApplyPlan(
              session,
              '10001',
              [],
              [
                {
                  stepId: 'dd6-int-add-1',
                  kind: 'add_resident',
                  data: { name: 'FirstNew', directoryCode: '301', securityLevel: '02' },
                },
                {
                  stepId: 'dd6-int-upd-1',
                  kind: 'update_resident',
                  directoryCode: '301',
                  data: { name: 'FirstUpdated', securityLevel: '02' },
                },
                {
                  stepId: 'dd6-int-add-2',
                  kind: 'add_resident',
                  data: { name: 'SecondNew', directoryCode: '302', securityLevel: '02' },
                },
              ],
              {
                expectedDirectory: await readDirectoryIndex(session),
                onDispatch: () => {
                  dispatched += 1;
                },
              },
            ),
          (err: unknown) => err instanceof DkCloudOperationError && err.code === 'VALIDATION_ERROR',
        );
        assert.equal(dispatched, 0);
      } finally {
        await session.close();
        await interleavedPortal.close();
      }
    }
  });

  test('DD-1: abort during SendData #btnOK trial click leaves sendTriggered=false and no sendOk', async () => {
    const abortPortal = await startMockPortal();
    abortPortal.state.sendOkClicked = false;
    const portalSession = await openMockSession(browser, abortPortal.baseUrl, 5_000);
    const originalNewPage = portalSession.getContext().newPage.bind(portalSession.getContext());
    const controller = new AbortController();
    let trialSeen = false;
    try {
      portalSession.getContext().newPage = async () => {
        const popup = await originalNewPage();
        const realLocator = popup.locator.bind(popup);
        popup.locator = (selector: string) => {
          const loc = realLocator(selector);
          if (selector !== '#btnOK') {
            return loc;
          }
          return new Proxy(loc, {
            get(target, prop, receiver) {
              if (prop === 'click') {
                return async (opts?: { trial?: boolean; timeout?: number }) => {
                  if (opts?.trial === true) {
                    await target.click(opts);
                    trialSeen = true;
                    controller.abort(new Error('shutdown during #btnOK trial'));
                    return;
                  }
                  return target.click(opts);
                };
              }
              const value: unknown = Reflect.get(target, prop, receiver);
              if (typeof value === 'function') {
                return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
              }
              return value;
            },
          });
        };
        return popup;
      };

      let sendTriggered = false;
      const deadline = Date.now() + 10_000;
      await assert.rejects(
        () =>
          transmitAndSettle(portalSession, '10001', 'delta', {
            deadlineAt: deadline,
            settleDeadlineAt: deadline + 10_000,
            signal: controller.signal,
            onDispatch: () => {
              sendTriggered = true;
            },
            onSessionId: () => {},
          }),
        /shutdown during #btnOK trial/,
      );
      assert.equal(trialSeen, true);
      assert.equal(sendTriggered, false);
      assert.equal(abortPortal.state.sendOkClicked, false);
    } finally {
      portalSession.getContext().newPage = originalNewPage;
      await portalSession.close();
      await abortPortal.close();
    }
  });

  test('GG-1: SendNow and #btnOK refuse to mutate when evaluate is delayed past transmit deadlineAt inside settleDeadlineAt', async () => {
    for (const targetKind of ['gridCellCommit', 'click'] as const) {
      const gg1Portal = await startMockPortal();
      const session = await openMockSession(browser, gg1Portal.baseUrl, 5_000);
      const ctx = session.getContext();
      const originalNewPage = ctx.newPage.bind(ctx);
      let delayedTrigger = false;
      let browserResult: unknown;
      const transmitDeadlineAt = Date.now() + 1_500;
      const settleDeadlineAt = Date.now() + 10_000;

      ctx.newPage = async () => {
        const popup = await originalNewPage();
        const realEvaluate = popup.evaluate.bind(popup);
        popup.evaluate = (async (fn: unknown, arg?: unknown) => {
          const isTargetTrigger =
            typeof arg === 'object' &&
            arg !== null &&
            'timerSlotId' in arg &&
            arg.timerSlotId !== undefined &&
            'action' in arg &&
            typeof arg.action === 'object' &&
            arg.action !== null &&
            'kind' in arg.action &&
            arg.action.kind === targetKind;
          if (isTargetTrigger) {
            delayedTrigger = true;
            const waitMs = Math.max(0, transmitDeadlineAt + 40 - Date.now());
            await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
          }
          const res: unknown = await Reflect.apply(realEvaluate, popup, [fn, arg]);
          if (isTargetTrigger) {
            browserResult = res;
          }
          return res;
        }) as typeof popup.evaluate;
        return popup;
      };

      try {
        await assert.rejects(
          () =>
            sendData(session, '10001', {
              deadlineAt: transmitDeadlineAt,
              settleDeadlineAt,
            }),
          DkCloudTimeoutError,
          targetKind,
        );
        assert.equal(delayedTrigger, true, `${targetKind} trigger must have been delayed`);
        assert.deepEqual(browserResult, {
          kind: 'deadline_exceeded',
          deadlineAt: transmitDeadlineAt,
        });
        assert.equal(
          gg1Portal.state.sendOkClicked,
          false,
          `${targetKind} must not click #btnOK past transmit deadlineAt`,
        );
      } finally {
        ctx.newPage = originalNewPage;
        await session.close();
        await gg1Portal.close();
      }
    }
  });

  test('HH-6: sendData #btnClear click uses trigger deadline rather than popup opening deadline', async () => {
    const hh6Portal = await startMockPortal();
    const session = await openMockSession(browser, hh6Portal.baseUrl, 400);
    const ctx = session.getContext();
    const originalNewPage = ctx.newPage.bind(ctx);
    let delayedClearCheck = false;

    await ctx.route('**/SendData.aspx*', async (route) => {
      const res = await route.fetch();
      const body = (await res.text())
        .replace(
          '</body>',
          `<script>
            (function () {
              var origFire = window.__fireEndRequest;
              window.__fireEndRequest = function (err, _delayMs, sourceEl) {
                return origFire(err, 250, sourceEl);
              };
            })();
          </script></body>`,
        )
        .replace(
          "document.getElementById('lblMsg').textContent = 'Data send queued';",
          "document.getElementById('hdnDataCommSessionID').value = '12-30-600'; document.getElementById('lblMsg').textContent = 'Data send queued';",
        );
      await route.fulfill({ response: res, body });
    });

    ctx.newPage = async () => {
      const popup = await originalNewPage();
      const realLocator = popup.locator.bind(popup);
      popup.locator = (selector: string) => {
        const loc = realLocator(selector);
        if (selector !== '#btnClear') {
          return loc;
        }
        return new Proxy(loc, {
          get(target, prop, receiver) {
            if (prop === 'count') {
              return async () => {
                // Consume 220ms of the 400ms popupDeadlineAt so #btnClear's 250ms click/answer exceeds popupDeadlineAt (470ms > 400ms).
                if (!delayedClearCheck) {
                  delayedClearCheck = true;
                  await new Promise<void>((resolve) => setTimeout(resolve, 220));
                }
                return target.count();
              };
            }
            const value: unknown = Reflect.get(target, prop, receiver);
            if (typeof value === 'function') {
              return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
            }
            return value;
          },
        });
      };
      return popup;
    };

    try {
      const now = Date.now();
      const res = await sendData(session, '10001', {
        deadlineAt: now + 5_000,
        settleDeadlineAt: now + 10_000,
      });
      assert.equal(delayedClearCheck, true);
      assert.equal(hh6Portal.state.sendOkClicked, true);
      assert.equal(res.dataCommSessionId, '12-30-600');
    } finally {
      ctx.newPage = originalNewPage;
      await ctx.unroute('**/SendData.aspx*');
      await session.close();
      await hh6Portal.close();
    }
  });

  test('II-1: each tab read gets its own grid limit before apply, in card notes, and in projection reads', async () => {
    const ii1Portal = await startMockPortal();
    const session = await openMockSession(browser, ii1Portal.baseUrl, 2_000);
    try {
      const ctx = session.getContext();
      await ctx.route('**/EntrySystemManager.aspx*', async (route) => {
        const res = await route.fetch();
        const body = (await res.text()).replace(
          '</body>',
          `<script>
            (function () {
              var origFire = window.__fireEndRequest;
              window.__fireEndRequest = function (err, _delayMs, sourceEl) {
                var id = sourceEl && sourceEl.id ? sourceEl.id : '';
                var delay = id.indexOf('Resident') >= 0 || id.indexOf('Vendor') >= 0 ? 220 : 10;
                return origFire(err, delay, sourceEl);
              };
            })();
          </script></body>`,
        );
        await route.fulfill({ response: res, body });
      });

      const applyLabels: string[] = [];
      const applyDeadlines: number[] = [];
      await executeApplyPlan(session, '10001', [], [], {
        expectedDirectory: EMPTY_DIRECTORY_INDEX,
        onGridReadStart: async (label) => {
          applyLabels.push(label ?? '');
          const d = Date.now() + 400;
          applyDeadlines.push(d);
          return d;
        },
      });
      assert.equal(applyLabels.length, 0);
      // With one owner on resident tab, both tabs are read under separate 400ms limits (>400ms combined).
      const ii1Index = await readDirectoryIndex(session);
      await executeApplyPlan(
        session,
        '10001',
        [],
        [
          {
            stepId: 'ii1-add-only',
            kind: 'add_resident',
            data: {
              name: 'II One',
              directoryCode: '777',
              securityLevel: '01',
              elevatorRefno: '',
            },
          },
        ],
        {
          expectedDirectory: ii1Index,
          onGridReadStart: async (label) => {
            applyLabels.push(label ?? '');
            const d = Date.now() + 400;
            applyDeadlines.push(d);
            return d;
          },
          onStepStart: async () => Date.now() + 5_000,
        },
      );
      assert.deepEqual(applyLabels, ['read_residents', 'read_vendors']);
      assert.equal(applyDeadlines.length, 2);
      assert.ok((applyDeadlines[1] ?? 0) > (applyDeadlines[0] ?? 0));

      const projLabels: string[] = [];
      const proj = await readFullProjection(
        session,
        { entrySystemId: '10001', wirePhone: '5550100', masterCode: '1234' },
        {
          onItemStart: async (name) => {
            projLabels.push(name);
            return Date.now() + 400;
          },
        },
      );
      assert.ok(proj.projection.residents.length >= 0);
      assert.ok(projLabels.includes('residents'));
      assert.ok(projLabels.includes('vendors'));

      const noteLabels: string[] = [];
      const notes = await readCardNotes(
        session,
        '10001',
        [
          { tab: 'resident', directoryCode: '101' },
          { tab: 'vendor', directoryCode: '900' },
        ],
        proj.directoryIndex,
        {
          onGridReadStart: async (label) => {
            noteLabels.push(label ?? '');
            return Date.now() + 400;
          },
        },
      );
      assert.equal(notes.length, 2);
      assert.deepEqual(noteLabels, []);
    } finally {
      await session.getContext().unroute('**/EntrySystemManager.aspx*');
      await session.close();
      await ii1Portal.close();
    }
  });

  test('II-3: executeApplyPlan rejects update_resident/update_vendor changing directoryCode before any portal read', async () => {
    const ii3Portal = await startMockPortal();
    const session = await openMockSession(browser, ii3Portal.baseUrl, 2_000);
    let gridReads = 0;
    try {
      for (const kind of ['update_resident', 'update_vendor'] as const) {
        await assert.rejects(
          () =>
            executeApplyPlan(
              session,
              '10001',
              [],
              [
                {
                  stepId: `bad-${kind}`,
                  kind,
                  directoryCode: '101',
                  data: { name: 'Rename Attempt', directoryCode: '102' },
                },
              ],
              {
                expectedDirectory: EMPTY_DIRECTORY_INDEX,
                onGridReadStart: async () => {
                  gridReads += 1;
                  return Date.now() + 5_000;
                },
              },
            ),
          DkCloudValidationError,
        );
      }
      assert.equal(gridReads, 0);
    } finally {
      await session.close();
      await ii3Portal.close();
    }
  });

  test('KK-1: readCardNotes uses projection index with zero grid reads, returns duplicates, nulls unreadable device grids, and conflicts on any field/card/row drift', async () => {
    const mkResident = (id: string, code: string) => ({
      ID: id,
      Name: `Res ${code}`,
      Hide: false,
      AreaCode: '555',
      Phone: '0101',
      DirectoryCode: code,
      EntryCode: '',
      SecurityLevel: '02',
      DeviceType: 'C',
      Device: '',
      MultiDevice: ' ',
      Floor: '',
      ElevatorRefno: '',
      Notes: '',
      ExtraDevices: '',
    });
    const mkVendor = (id: string, code: string) => ({
      ID: id,
      Name: `Ven ${code}`,
      DirectoryCode: code,
      EntryCode: '',
      SecurityLevel: '02',
      DeviceType: 'C',
      Device: '',
      MultiDevice: ' ',
      Floor: '',
      ElevatorRefno: '',
      Notes: '',
      ExtraDevices: '',
    });

    const kk1Portal = await startMockPortal();
    kk1Portal.state.residentRows = [
      mkResident('r-add', '101'),
      mkResident('r-rem', '102'),
      mkResident('r-dup', '103'),
      mkResident('r-chg', '104'),
      mkResident('r-b', '105'),
    ];
    kk1Portal.state.residentDevices = [
      { ResidentID: 'r-add', DeviceID: 'd1', DeviceType: 'C', Device: '11111', Notes: 'Orig' },
      { ResidentID: 'r-rem', DeviceID: 'd2', DeviceType: 'C', Device: '22222', Notes: 'RemoveMe' },
      { ResidentID: 'r-dup', DeviceID: 'd3', DeviceType: 'C', Device: '33333', Notes: 'One' },
      { ResidentID: 'r-dup', DeviceID: 'd4', DeviceType: 'C', Device: '33333', Notes: 'Two' },
      { ResidentID: 'r-b', DeviceID: 'd5', DeviceType: 'C', Device: '55555', Notes: 'B Orig' },
    ];
    kk1Portal.state.vendorRows = [mkVendor('v-empty', '201')];
    kk1Portal.state.vendorDevices = [];

    const session = await openMockSession(browser, kk1Portal.baseUrl, 5_000);
    try {
      const page = session.getPage();
      const baseProj = await readFullProjection(session, {
        entrySystemId: '10001',
        wirePhone: '5550100',
        masterCode: '1234',
      });

      // Exact match including duplicate cards returns both notes with zero grid reads.
      let gridReads = 0;
      const dupNotes = await readCardNotes(
        session,
        '10001',
        [
          { tab: 'resident', directoryCode: '103' },
          { tab: 'vendor', directoryCode: '201' },
        ],
        baseProj.directoryIndex,
        {
          onGridReadStart: async () => {
            gridReads += 1;
            return Date.now() + 5_000;
          },
        },
      );
      assert.equal(gridReads, 0);
      assert.deepEqual(dupNotes, [
        {
          tab: 'resident',
          directoryCode: '103',
          cards: [
            { device: '33333', notes: 'One' },
            { device: '33333', notes: 'Two' },
          ],
        },
        { tab: 'vendor', directoryCode: '201', cards: [] },
      ]);

      // Card added between projection and panel read must conflict with fields: ['cards'].
      await assert.rejects(
        () =>
          readCardNotes(
            session,
            '10001',
            [{ tab: 'resident', directoryCode: '101' }],
            baseProj.directoryIndex,
            {
              onOwnerStart: async () => {
                await page.evaluate(() => {
                  const win = window as unknown as {
                    __residentDevices: Array<Record<string, unknown>>;
                  };
                  win.__residentDevices.push({
                    ResidentID: 'r-add',
                    DeviceID: 'd-new',
                    DeviceType: 'C',
                    Device: '99999',
                    Notes: 'Added',
                  });
                });
                return Date.now() + 5_000;
              },
            },
          ),
        (err: unknown) => hasConflict(err, { directoryCode: '101', field: 'cards' }),
      );

      // Card removed between projection and panel read must conflict.
      await assert.rejects(
        () =>
          readCardNotes(
            session,
            '10001',
            [{ tab: 'resident', directoryCode: '102' }],
            baseProj.directoryIndex,
            {
              onOwnerStart: async () => {
                await page.evaluate(() => {
                  const win = window as unknown as {
                    __residentDevices: Array<{ DeviceID: string }>;
                  };
                  win.__residentDevices = win.__residentDevices.filter((d) => d.DeviceID !== 'd2');
                });
                return Date.now() + 5_000;
              },
            },
          ),
        (err: unknown) => hasConflict(err, { directoryCode: '102', field: 'cards' }),
      );

      // Card added to empty owner between projection and panel read must conflict.
      await assert.rejects(
        () =>
          readCardNotes(
            session,
            '10001',
            [{ tab: 'vendor', directoryCode: '201' }],
            baseProj.directoryIndex,
            {
              onOwnerStart: async () => {
                await page.evaluate(() => {
                  const win = window as unknown as {
                    __vendorDevices: Array<Record<string, unknown>>;
                  };
                  win.__vendorDevices.push({
                    VendorID: 'v-empty',
                    DeviceID: 'vd-new',
                    DeviceType: 'C',
                    Device: '44444',
                    Notes: 'Late card',
                  });
                });
                return Date.now() + 5_000;
              },
            },
          ),
        (err: unknown) =>
          hasConflict(err, { kind: 'vendor', directoryCode: '201', field: 'cards' }),
      );

      // Changed securityLevel on owner A between projection and panel read must conflict.
      await assert.rejects(
        () =>
          readCardNotes(
            session,
            '10001',
            [{ tab: 'resident', directoryCode: '104' }],
            baseProj.directoryIndex,
            {
              onOwnerStart: async () => {
                await page.evaluate(() => {
                  const win = window as unknown as {
                    __residentRows: Array<{ ID: string; SecurityLevel: string }>;
                  };
                  const target = win.__residentRows.find((r) => r.ID === 'r-chg');
                  if (target) {
                    target.SecurityLevel = '09';
                  }
                });
                return Date.now() + 5_000;
              },
            },
          ),
        (err: unknown) => hasConflict(err, { directoryCode: '104', field: 'securityLevel' }),
      );

      // Re-index path on a multi-page grid: when owner 104 is outside its hint window, readCardNotes
      // reloads the tab once and conflicts when untouched owner 105 gained a card.
      const reindexPortal = await startMockPortal();
      reindexPortal.state.directoryPageSize = 1;
      reindexPortal.state.residentRows = [
        mkResident('r-1', '101'),
        mkResident('r-2', '102'),
        mkResident('r-3', '103'),
        mkResident('r-4', '104'),
        mkResident('r-5', '105'),
      ];
      reindexPortal.state.residentDevices = [
        { ResidentID: 'r-5', DeviceID: 'd-b', DeviceType: 'C', Device: '55555', Notes: 'B Orig' },
      ];
      reindexPortal.state.vendorRows = [];
      reindexPortal.state.vendorDevices = [];
      const reindexSession = await openMockSession(browser, reindexPortal.baseUrl, 5_000);
      try {
        const reindexProj = await readFullProjection(reindexSession, {
          entrySystemId: '10001',
          wirePhone: '5550100',
          masterCode: '1234',
        });
        await reindexSession.getPage().evaluate(() => {
          const win = window as unknown as {
            __residentRows: Array<Record<string, unknown>>;
            __residentDevices: Array<Record<string, unknown>>;
            __renderOwnerGrid: (tab: string) => void;
          };
          win.__residentDevices.push({
            ResidentID: 'r-5',
            DeviceID: 'd-b-extra',
            DeviceType: 'C',
            Device: '66666',
            Notes: 'Sneaky',
          });
          const b = win.__residentRows.find((r) => r.ID === 'r-5');
          if (b) {
            b.MultiDevice = '+';
            b.ExtraDevices = 'C\t\t66666';
          }
          win.__renderOwnerGrid('resident');
        });
        const shiftedIndex: ProjectionDirectoryIndex = {
          resident: {
            pageSize: 1,
            byCode: new Map(
              [...reindexProj.directoryIndex.resident.byCode.entries()].map(([k, list]) => [
                k,
                list.map((e) => ({
                  ...e,
                  pageIndex: e.directoryCode === '104' ? 0 : e.pageIndex,
                })),
              ]),
            ),
          },
          vendor: reindexProj.directoryIndex.vendor,
        };
        let reindexReads = 0;
        await assert.rejects(
          () =>
            readCardNotes(
              reindexSession,
              '10001',
              [{ tab: 'resident', directoryCode: '104' }],
              shiftedIndex,
              {
                onGridReadStart: async () => {
                  reindexReads += 1;
                  return Date.now() + 5_000;
                },
              },
            ),
          (err: unknown) => hasConflict(err, { directoryCode: '105', field: 'cards' }),
        );
        assert.equal(reindexReads, 1);
      } finally {
        await reindexSession.close();
        await reindexPortal.close();
      }

      // Unreadable device grid after verified form open returns notes: null for the projection's cards.
      await page.evaluate(() => {
        const win = window as unknown as {
          __registerGrid: (
            id: string,
            cols: string[],
            rows: Array<Record<string, unknown>>,
            options?: Record<string, unknown>,
          ) => unknown;
          __grids: Record<string, unknown>;
        };
        const orig = win.__registerGrid;
        win.__registerGrid = (id, cols, rows, options) => {
          if (id === 'tc_tpResidents_grdResidentDeviceList') {
            win.__grids[id] = {
              get_columns: () => ({ get_length: () => 0, get_column: () => null }),
              get_rows: () => ({ get_length: () => 0, get_row: () => null }),
              get_behaviors: () => ({ get_paging: () => null }),
            };
            return win.__grids[id];
          }
          return orig(id, cols, rows, options);
        };
        win.__grids['tc_tpResidents_grdResidentDeviceList'] = {
          get_columns: () => ({ get_length: () => 0, get_column: () => null }),
          get_rows: () => ({ get_length: () => 0, get_row: () => null }),
          get_behaviors: () => ({ get_paging: () => null }),
        };
      });
      const [unreadable] = await readCardNotes(
        session,
        '10001',
        [{ tab: 'resident', directoryCode: '103' }],
        baseProj.directoryIndex,
      );
      assert.deepEqual(unreadable?.cards, [
        { device: '33333', notes: null },
        { device: '33333', notes: null },
      ]);
    } finally {
      await session.close();
      await kk1Portal.close();
    }
  });

  test('KK-1: executeApplyPlan rejects drift on untouched/touched/added/removed owners before apply and before reload', async () => {
    const mkResident = (id: string, code: string) => ({
      ID: id,
      Name: `Res ${code}`,
      Hide: false,
      AreaCode: '555',
      Phone: '0101',
      DirectoryCode: code,
      EntryCode: '',
      SecurityLevel: '02',
      DeviceType: 'C',
      Device: '',
      MultiDevice: ' ',
      Floor: '',
      ElevatorRefno: '',
      Notes: '',
      ExtraDevices: '',
    });

    for (const mode of ['card_on_b', 'level_on_a', 'added', 'removed'] as const) {
      for (const stage of ['pre_apply', 'reload'] as const) {
        const p = await startMockPortal();
        p.state.residentRows = [mkResident('r-a', '101'), mkResident('r-b', '102')];
        p.state.residentDevices = [
          { ResidentID: 'r-a', DeviceID: 'd-a', DeviceType: 'C', Device: '11111', Notes: 'A' },
          { ResidentID: 'r-b', DeviceID: 'd-b', DeviceType: 'C', Device: '22222', Notes: 'B' },
        ];
        p.state.vendorRows = [];
        p.state.vendorDevices = [];
        p.state.hideNewOwnersUntilReload = stage === 'reload';

        const session = await openMockSession(browser, p.baseUrl, 5_000);
        try {
          const pre = await readFullProjection(session, {
            entrySystemId: '10001',
            wirePhone: '5550100',
            masterCode: '1234',
          });
          const mutate = async (): Promise<void> => {
            await session.getPage().evaluate((m) => {
              const win = window as unknown as {
                __residentRows: Array<Record<string, unknown>>;
                __residentDevices: Array<Record<string, unknown>>;
                __renderOwnerGrid: (tab: string) => void;
              };
              if (m === 'card_on_b') {
                win.__residentDevices.push({
                  ResidentID: 'r-b',
                  DeviceID: 'd-extra',
                  DeviceType: 'C',
                  Device: '99999',
                  Notes: 'Extra',
                });
                const b = win.__residentRows.find((r) => r.ID === 'r-b');
                if (b) {
                  b.MultiDevice = '+';
                  b.ExtraDevices = 'C\t\t99999';
                }
              } else if (m === 'level_on_a') {
                const a = win.__residentRows.find((r) => r.ID === 'r-a');
                if (a) {
                  a.SecurityLevel = '08';
                }
              } else if (m === 'added') {
                win.__residentRows.push({
                  ID: 'r-c',
                  Name: 'Res 103',
                  Hide: false,
                  AreaCode: '555',
                  Phone: '0101',
                  DirectoryCode: '103',
                  EntryCode: '',
                  SecurityLevel: '02',
                  DeviceType: 'C',
                  Device: '',
                  MultiDevice: ' ',
                  Floor: '',
                  ElevatorRefno: '',
                  Notes: '',
                  ExtraDevices: '',
                });
              } else {
                win.__residentRows.splice(
                  win.__residentRows.findIndex((r) => r.ID === 'r-b'),
                  1,
                );
              }
              win.__renderOwnerGrid('resident');
            }, mode);
          };

          if (stage === 'pre_apply') {
            await mutate();
          }

          let stepStarted = false;
          const steps: CloudStep[] =
            stage === 'reload'
              ? [
                  {
                    stepId: 'add-200',
                    kind: 'add_resident',
                    data: {
                      name: 'New 200',
                      directoryCode: '200',
                      securityLevel: '02',
                      elevatorRefno: '',
                    },
                  },
                  {
                    stepId: 'upd-200',
                    kind: 'update_resident',
                    directoryCode: '200',
                    data: { name: 'New 200 Upd' },
                  },
                ]
              : [
                  {
                    stepId: 'upd-a',
                    kind: 'update_resident',
                    directoryCode: '101',
                    data: { name: 'Res 101 Upd' },
                  },
                ];
          const owners: PlannedOwnerBefore[] =
            stage === 'pre_apply'
              ? [
                  {
                    tab: 'resident',
                    directoryCode: '101',
                    before: {
                      fields: {
                        name: 'Res 101',
                        hide: false,
                        areaCode: '555',
                        phone: '0101',
                        directoryCode: '101',
                        entryCode: '',
                        securityLevel: '02',
                        floor: '',
                        elevatorRefno: '',
                        notes: '',
                      },
                      cards: [{ device: '11111', notes: 'A' }],
                    },
                  },
                ]
              : [];

          await assert.rejects(
            () =>
              executeApplyPlan(session, '10001', owners, steps, {
                expectedDirectory: pre.directoryIndex,
                onGridReadStart: async (label) => {
                  if (stage === 'reload' && label === 'reload_resident') {
                    await mutate();
                  }
                  return Date.now() + 5_000;
                },
                onStepStart: () => {
                  stepStarted = true;
                  return Date.now() + 5_000;
                },
              }),
            DkCloudConflictError,
            `expected conflict for ${stage}:${mode}`,
          );
          if (stage === 'pre_apply') {
            assert.equal(stepStarted, false, `must not write before conflict on ${mode}`);
          }
        } finally {
          await session.close();
          await p.close();
        }
      }
    }
  });

  test('KK-2: readFullProjection refreshes Vendors across two pages when changed during Residents read', async () => {
    const p = await startMockPortal();
    p.state.directoryPageSize = 1;
    p.state.residentRows = [];
    p.state.residentDevices = [];
    p.state.vendorRows = [
      {
        ID: 'v1',
        Name: 'Ven One',
        DirectoryCode: '900',
        EntryCode: '',
        SecurityLevel: '02',
        DeviceType: 'C',
        Device: '',
        MultiDevice: ' ',
        Floor: '',
        ElevatorRefno: '',
        Notes: '',
        ExtraDevices: '',
      },
      {
        ID: 'v2',
        Name: 'Ven Two',
        DirectoryCode: '901',
        EntryCode: '',
        SecurityLevel: '02',
        DeviceType: 'C',
        Device: '',
        MultiDevice: ' ',
        Floor: '',
        ElevatorRefno: '',
        Notes: '',
        ExtraDevices: '',
      },
    ];
    p.state.vendorDevices = [];
    const session = await openMockSession(browser, p.baseUrl, 5_000);
    try {
      const proj = await readFullProjection(
        session,
        { entrySystemId: '10001', wirePhone: '5550100', masterCode: '1234' },
        {
          onItemStart: async (item) => {
            if (item === 'vendors') {
              await session.getPage().evaluate(() => {
                const nav = document.getElementById('tvw_2');
                if (!nav) {
                  return;
                }
                nav.addEventListener(
                  'click',
                  () => {
                    const win = window as unknown as {
                      __vendorRows: Array<Record<string, unknown>>;
                      __renderOwnerGrid: (tab: string) => void;
                    };
                    const kept = win.__vendorRows.filter((r) => r.ID !== 'v1');
                    win.__vendorRows.splice(
                      0,
                      win.__vendorRows.length,
                      {
                        ID: 'v3',
                        Name: 'Ven Three',
                        DirectoryCode: '902',
                        EntryCode: '',
                        SecurityLevel: '02',
                        DeviceType: 'C',
                        Device: '',
                        MultiDevice: ' ',
                        Floor: '',
                        ElevatorRefno: '',
                        Notes: '',
                        ExtraDevices: '',
                      },
                      ...kept,
                    );
                    win.__renderOwnerGrid('vendor');
                  },
                  { capture: true, once: true },
                );
              });
            }
            return Date.now() + 5_000;
          },
        },
      );
      assert.deepEqual(
        proj.projection.vendors.map((v) => v.directoryCode),
        ['902', '901'],
      );
    } finally {
      await session.close();
      await p.close();
    }
  });

  test('JJ-3: executeApplyPlan balances onGridReadStart/Complete and refreshes Vendors when changed during Residents read', async () => {
    const r4Portal = await startMockPortal();
    r4Portal.state.directoryPageSize = 1;
    r4Portal.state.residentRows = [];
    r4Portal.state.residentDevices = [];
    r4Portal.state.vendorRows = [
      {
        ID: 'v1',
        Name: 'Ven One',
        DirectoryCode: '900',
        EntryCode: '',
        SecurityLevel: '02',
        DeviceType: 'C',
        Device: '',
        MultiDevice: ' ',
        Floor: '',
        ElevatorRefno: '',
        Notes: '',
        ExtraDevices: '',
      },
      {
        ID: 'v2',
        Name: 'Ven Two',
        DirectoryCode: '901',
        EntryCode: '',
        SecurityLevel: '02',
        DeviceType: 'C',
        Device: '',
        MultiDevice: ' ',
        Floor: '',
        ElevatorRefno: '',
        Notes: '',
        ExtraDevices: '',
      },
    ];
    r4Portal.state.vendorDevices = [];
    const session = await openMockSession(browser, r4Portal.baseUrl, 5_000);
    let starts = 0;
    let completes = 0;
    let stepStarted = false;
    try {
      // Simulate vendor v1 removed and v3 added on the server right after Residents read;
      // only a TreeView refresh on read_vendors observes the new server list.
      await assert.rejects(
        async () =>
          executeApplyPlan(
            session,
            '10001',
            [
              {
                tab: 'vendor',
                directoryCode: '900',
                before: {
                  fields: {
                    name: 'Ven One',
                    directoryCode: '900',
                    entryCode: '',
                    securityLevel: '02',
                    floor: '',
                    elevatorRefno: '',
                    notes: '',
                  },
                  cards: [],
                },
              },
            ],
            [
              {
                stepId: 'upd-v1',
                kind: 'update_vendor',
                directoryCode: '900',
                data: { name: 'Ven One Updated' },
              },
            ],
            {
              expectedDirectory: await readDirectoryIndex(session),
              onGridReadStart: async (label) => {
                starts += 1;
                if (label === 'read_vendors') {
                  await session.getPage().evaluate(() => {
                    const nav = document.getElementById('tvw_2');
                    if (!nav) {
                      return;
                    }
                    nav.addEventListener(
                      'click',
                      () => {
                        const win = window as unknown as {
                          __vendorRows: Array<Record<string, unknown>>;
                          __renderOwnerGrid: (tab: string) => void;
                        };
                        const kept = win.__vendorRows.filter((r) => r.ID !== 'v1');
                        win.__vendorRows.splice(
                          0,
                          win.__vendorRows.length,
                          {
                            ID: 'v3',
                            Name: 'Ven Three',
                            DirectoryCode: '902',
                            EntryCode: '',
                            SecurityLevel: '02',
                            DeviceType: 'C',
                            Device: '',
                            MultiDevice: ' ',
                            Floor: '',
                            ElevatorRefno: '',
                            Notes: '',
                            ExtraDevices: '',
                          },
                          ...kept,
                        );
                        win.__renderOwnerGrid('vendor');
                      },
                      { capture: true, once: true },
                    );
                  });
                }
                return Date.now() + 5_000;
              },
              onGridReadComplete: () => {
                completes += 1;
              },
              onStepStart: () => {
                stepStarted = true;
                return Date.now() + 5_000;
              },
            },
          ),
        DkCloudConflictError,
      );
      assert.equal(stepStarted, false);
      assert.equal(starts, 2);
      assert.equal(completes, 2);
    } finally {
      await session.close();
      await r4Portal.close();
    }
  });

  test('LL-1: readCardNotes grants a fresh owner deadline after reindex longer than the initial owner limit', async () => {
    const mkResident = (id: string, code: string) => ({
      ID: id,
      Name: `Res ${code}`,
      Hide: false,
      AreaCode: '555',
      Phone: '0101',
      DirectoryCode: code,
      EntryCode: '',
      SecurityLevel: '02',
      DeviceType: 'C',
      Device: '',
      MultiDevice: ' ',
      Floor: '',
      ElevatorRefno: '',
      Notes: '',
      ExtraDevices: '',
    });
    const ll1Portal = await startMockPortal();
    ll1Portal.state.directoryPageSize = 1;
    ll1Portal.state.residentRows = [
      mkResident('r-1', '101'),
      mkResident('r-2', '102'),
      mkResident('r-3', '103'),
      { ...mkResident('r-4', '104'), Device: '44444' },
    ];
    ll1Portal.state.residentDevices = [
      { ResidentID: 'r-4', DeviceID: 'd-4', DeviceType: 'C', Device: '44444', Notes: 'Note 4' },
    ];
    ll1Portal.state.vendorRows = [];
    ll1Portal.state.vendorDevices = [];
    const session = await openMockSession(browser, ll1Portal.baseUrl, 5_000);
    try {
      const index = await readDirectoryIndex(session);
      const staleIndex: ProjectionDirectoryIndex = {
        resident: {
          pageSize: 1,
          byCode: new Map(
            [...index.resident.byCode.entries()].map(([k, list]) => [
              k,
              list.map((e) => ({
                ...e,
                pageIndex: e.directoryCode === '104' ? 0 : e.pageIndex,
              })),
            ]),
          ),
        },
        vendor: index.vendor,
      };
      let ownerStarts = 0;
      let reindexReads = 0;
      const notes = await readCardNotes(
        session,
        '10001',
        [{ tab: 'resident', directoryCode: '104' }],
        staleIndex,
        {
          onOwnerStart: async () => {
            ownerStarts += 1;
            // First owner deadline is shorter than the reindex delay; retry gets a fresh 5s deadline.
            return ownerStarts === 1 ? Date.now() + 150 : Date.now() + 5_000;
          },
          onGridReadStart: async () => {
            reindexReads += 1;
            await new Promise<void>((resolve) => setTimeout(resolve, 250));
            return Date.now() + 5_000;
          },
        },
      );
      assert.equal(reindexReads, 1);
      assert.equal(ownerStarts, 2);
      assert.deepEqual(notes, [
        { tab: 'resident', directoryCode: '104', cards: [{ device: '44444', notes: 'Note 4' }] },
      ]);
    } finally {
      await session.close();
      await ll1Portal.close();
    }
  });
});
