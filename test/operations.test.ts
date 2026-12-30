import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DkCloudBusyError,
  DkCloudConflictError,
  DkCloudOperationError,
  DkCloudTimeoutError,
  DkCloudValidationError,
} from '../src/sdk/errors.ts';
import {
  OperationManager,
  type AdmitLeaseOptions,
  type LeaseDisposition,
  type OperationBackend,
  type OperationLeaseProvider,
  type SessionLease,
} from '../src/sdk/operations.ts';
import type { CloudStep, DkCloudCredentials, EntrySystem, GateBinding } from '../src/sdk/types.ts';
import { SessionPool, type ManagedSession, type PoolBrowser } from '../src/server/session-pool.ts';
import { makeProjection } from './fixtures/projection.ts';

interface FakeSession {
  id: string;
}

const BINDING: GateBinding = {
  entrySystemId: '10001',
  wirePhone: '5550100',
  masterCode: '1234',
};

const SECOND_BINDING: GateBinding = {
  entrySystemId: '10002',
  wirePhone: '5550100',
  masterCode: '1234',
};

const CREDS: DkCloudCredentials = {
  username: 'synth-user',
  password: 'synth-password-1',
};

const ENTRY_SYSTEM: EntrySystem = {
  id: BINDING.entrySystemId,
  entrySystemName: 'Synthetic Gate',
  contactName: 'Test Owner',
  contactPhone: '5550100',
  systemPhone: BINDING.wirePhone,
  masterCode: BINDING.masterCode,
  permission: 'Admin',
  status: 'Active',
  ownerName: 'Synthetic Org',
};

function makeSteps(count = 2): CloudStep[] {
  return Array.from({ length: count }, (_, idx) => ({
    stepId: `step-${idx + 1}`,
    kind: 'add_resident',
    data: { name: `Resident ${idx + 1}`, directoryCode: String(100 + idx) },
    expectedBefore: null,
  }));
}

interface FakeLeaseRecord {
  id: number;
  session: FakeSession | null;
  released: boolean;
  disposition: LeaseDisposition | null;
}

function createHarness(
  options: {
    backendOverrides?: Partial<OperationBackend<FakeSession>>;
    admitOverride?: (
      credentials: DkCloudCredentials,
      admitOptions?: AdmitLeaseOptions,
    ) => Promise<void>;
    now?: () => number;
    retentionMs?: number;
    onLeaseRelease?: (id: number, disposition: LeaseDisposition) => void;
  } = {},
) {
  const events: string[] = [];
  const activeLeases = new Set<FakeLeaseRecord>();
  const releaseCalls: Array<{ id: number; disposition: LeaseDisposition }> = [];
  let leaseSeq = 0;

  const leaseProvider: OperationLeaseProvider<FakeSession> = {
    async admit(credentials, admitOptions): Promise<SessionLease<FakeSession>> {
      const id = ++leaseSeq;
      events.push(`lease:admit:${id}`);
      if (options.admitOverride !== undefined) {
        await options.admitOverride(credentials, admitOptions);
      }
      const record: FakeLeaseRecord = { id, session: null, released: false, disposition: null };
      activeLeases.add(record);
      return {
        async open() {
          events.push(`lease:open:${id}`);
          record.session = { id: `session-${id}` };
          return record.session;
        },
        current() {
          return record.released ? null : record.session;
        },
        release(disposition) {
          if (record.released) {
            return;
          }
          record.released = true;
          record.disposition = disposition;
          activeLeases.delete(record);
          releaseCalls.push({ id, disposition });
          events.push(`lease:release:${id}:${disposition}`);
          options.onLeaseRelease?.(id, disposition);
        },
      };
    },
  };

  let readCount = 0;
  const backend: OperationBackend<FakeSession> = {
    async verifyBinding() {
      events.push('verifyBinding');
      return ENTRY_SYSTEM;
    },
    async checkActiveSendSlots() {
      events.push('checkActiveSendSlots');
      return [];
    },
    async readProjection() {
      readCount += 1;
      const label = readCount % 2 === 1 ? 'preflight' : 'applied';
      events.push(`readProjection:${label}`);
      return { projection: makeProjection(label), activeSendSlots: [] };
    },
    async runApplyStep(_session, _id, step, opts) {
      events.push(`apply:${step.stepId}`);
      opts.onDispatch();
      return 'applied';
    },
    async runTransmit(_session, _id, mode, opts) {
      events.push(`transmit:before-trigger:${mode}`);
      opts.onDispatch();
      events.push('transmit:triggered');
      opts.onSessionId('DC-42');
    },
    ...options.backendOverrides,
  };

  const manager = new OperationManager<FakeSession>({
    leaseProvider,
    backend,
    now: options.now,
    retentionMs: options.retentionMs,
  });

  return { manager, events, activeLeases, releaseCalls };
}

function createRealPoolFixture(options: {
  maxSessions?: number;
  acquireTimeoutMs?: number;
  onLogin?: () => Promise<void> | void;
}) {
  let loginCalls = 0;
  const browser: PoolBrowser<ManagedSession> = {
    isConnected: () => true,
    onDisconnected() {},
    async close() {},
    async login() {
      loginCalls += 1;
      await options.onLogin?.();
      return {
        async ensureAuthenticated() {},
        async logout() {},
        async close() {},
      };
    },
  };
  const pool = new SessionPool<ManagedSession>({
    maxSessions: options.maxSessions,
    acquireTimeoutMs: options.acquireTimeoutMs,
    launchBrowser: async () => browser,
  });
  const backend: OperationBackend<ManagedSession> = {
    async verifyBinding() {
      return ENTRY_SYSTEM;
    },
    async checkActiveSendSlots() {
      return [];
    },
    async readProjection() {
      return { projection: makeProjection('p'), activeSendSlots: [] };
    },
    async runApplyStep(_s, _id, _step, opts) {
      opts.onDispatch();
      return 'applied';
    },
    async runTransmit(_s, _id, _mode, opts) {
      opts.onDispatch();
    },
  };
  return { pool, backend, getLoginCalls: () => loginCalls };
}

describe('OperationManager', () => {
  it('runs preflight -> apply -> transmit, skips duplicate preflight verifyBinding, and releases with reuse', async () => {
    const { manager, events, activeLeases, releaseCalls } = createHarness();
    const deadline = Date.now() + 30_000;
    const settleDeadline = deadline + 900_000;

    const p1 = await manager.startPreflight('op-1', CREDS, BINDING, deadline);
    assert.deepEqual(p1, { operationId: 'op-1', phase: 'preflight' });
    await manager.waitForIdle();

    assert.equal(manager.getOperation('op-1').phase, 'preflight_ready');
    assert.equal(events.includes('verifyBinding'), false);
    assert.equal(activeLeases.size, 1);
    assert.equal(
      manager.getProjection('op-1', 'preflight').projection.residentSettings.residentHeader,
      'preflight',
    );
    assert.throws(
      () => manager.getProjection('op-1', 'applied'),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'PROJECTION_NOT_READY',
    );

    const a1 = manager.startApply('op-1', CREDS, BINDING, makeSteps(2), deadline);
    assert.deepEqual(a1, { operationId: 'op-1', phase: 'applying' });
    await manager.waitForIdle();

    const afterApply = manager.getOperation('op-1');
    assert.equal(afterApply.phase, 'applied');
    assert.equal(afterApply.appliedSteps.length, 2);
    assert.equal(activeLeases.size, 1);
    assert.equal(
      manager.getProjection('op-1', 'applied').projection.residentSettings.residentHeader,
      'applied',
    );

    const t1 = manager.startTransmit('op-1', CREDS, BINDING, 'delta', deadline, settleDeadline);
    assert.deepEqual(t1, { operationId: 'op-1', phase: 'transmitting' });
    await manager.waitForIdle();

    const done = manager.getOperation('op-1');
    assert.equal(done.phase, 'transmit_complete');
    assert.equal(done.terminalStatus, 'completed');
    assert.equal(done.sendTriggered, true);
    assert.equal(done.dataCommSessionId, 'DC-42');
    assert.equal(activeLeases.size, 0);
    assert.deepEqual(releaseCalls, [{ id: 1, disposition: 'reuse' }]);

    assert.throws(
      () => manager.getProjection('op-1', 'preflight'),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'PROJECTION_NOT_READY',
    );

    const triggerIdx = events.indexOf('transmit:triggered');
    const releaseIdx = events.indexOf('lease:release:1:reuse');
    assert.ok(triggerIdx > events.indexOf('transmit:before-trigger:delta'));
    assert.ok(releaseIdx > triggerIdx);
  });

  it('W-19: awaits admit before returning, deletes record on busy, and shares concurrent repeats', async () => {
    let calls = 0;
    const gate = Promise.withResolvers<void>();
    const { manager } = createHarness({
      admitOverride: async () => {
        calls += 1;
        if (calls === 1) {
          throw new DkCloudBusyError('Pool saturated.');
        }
        await gate.promise;
      },
    });
    const deadline = Date.now() + 30_000;

    await assert.rejects(
      () => manager.startPreflight('op-busy', CREDS, BINDING, deadline),
      DkCloudBusyError,
    );
    assert.throws(
      () => manager.getOperation('op-busy'),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'OPERATION_NOT_FOUND',
    );

    const first = manager.startPreflight('op-busy', CREDS, BINDING, deadline);
    const second = manager.startPreflight('op-busy', CREDS, BINDING, deadline);
    gate.resolve();
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.operationId, 'op-busy');
    assert.equal(r2.operationId, 'op-busy');
    assert.equal(calls, 2);
    await manager.waitForIdle();
    assert.equal(manager.getOperation('op-busy').phase, 'preflight_ready');
  });

  it('W-3: rejects a different binding on apply or transmit with 409 BINDING_MISMATCH before any phase change', async () => {
    const { manager } = createHarness();
    const deadline = Date.now() + 30_000;

    await manager.startPreflight('op-bind', CREDS, BINDING, deadline);
    await manager.waitForIdle();

    assert.throws(
      () => manager.startApply('op-bind', CREDS, SECOND_BINDING, makeSteps(1), deadline),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'BINDING_MISMATCH',
    );
    assert.equal(manager.getOperation('op-bind').phase, 'preflight_ready');

    manager.startApply('op-bind', CREDS, BINDING, makeSteps(1), deadline);
    await manager.waitForIdle();

    assert.throws(
      () =>
        manager.startTransmit(
          'op-bind',
          CREDS,
          SECOND_BINDING,
          'delta',
          deadline,
          deadline + 60_000,
        ),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'BINDING_MISMATCH',
    );
    assert.equal(manager.getOperation('op-bind').phase, 'applied');
  });

  it('W-1: records indeterminate write on dispatched timeout for both failure and cancel', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { manager, releaseCalls } = createHarness({
      backendOverrides: {
        async runApplyStep(_s, _id, _step, opts) {
          opts.onDispatch();
          throw new DkCloudTimeoutError('Postback timed out after dispatch.');
        },
      },
    });
    const deadline = Date.now() + 30_000;

    await manager.startPreflight('op-indet-fail', CREDS, BINDING, deadline);
    await manager.waitForIdle();
    manager.startApply('op-indet-fail', CREDS, BINDING, makeSteps(1), deadline);
    await manager.waitForIdle();

    const failed = manager.getOperation('op-indet-fail');
    assert.equal(failed.phase, 'failed');
    assert.equal(failed.error?.code, 'CLOUD_PARTIAL_APPLY');
    assert.equal(failed.appliedSteps.length, 1);
    assert.equal(failed.appliedSteps[0]?.status, 'indeterminate');
    assert.equal(releaseCalls.at(-1)?.disposition, 'discard');

    const { manager: cancelMgr } = createHarness({
      backendOverrides: {
        async runApplyStep(_s, _id, _step, opts) {
          opts.onDispatch();
          started.resolve();
          await release.promise;
          throw new DkCloudTimeoutError('Timed out during cancel.');
        },
      },
    });
    await cancelMgr.startPreflight('op-indet-cancel', CREDS, BINDING, deadline);
    await cancelMgr.waitForIdle();
    cancelMgr.startApply('op-indet-cancel', CREDS, BINDING, makeSteps(1), deadline);
    await started.promise;

    const cancelPromise = cancelMgr.cancelOperation('op-indet-cancel');
    release.resolve();
    const cancelled = await cancelPromise;
    assert.equal(cancelled.phase, 'cancelled');
    assert.equal(cancelled.appliedSteps.length, 1);
    assert.equal(cancelled.appliedSteps[0]?.status, 'indeterminate');

    const { manager: multiMgr } = createHarness({
      backendOverrides: {
        async runApplyStep(_s, _id, _step, opts) {
          opts.onDispatch();
          opts.onDispatch();
          throw new DkCloudTimeoutError('Second click blocked after first fired.');
        },
      },
    });
    await multiMgr.startPreflight('op-multi', CREDS, BINDING, deadline);
    await multiMgr.waitForIdle();
    multiMgr.startApply('op-multi', CREDS, BINDING, makeSteps(1), deadline);
    await multiMgr.waitForIdle();
    assert.equal(multiMgr.getOperation('op-multi').error?.code, 'CLOUD_PARTIAL_APPLY');
    assert.equal(multiMgr.getOperation('op-multi').appliedSteps[0]?.status, 'indeterminate');
  });

  it('W-1: routes skipped steps to progress only so skip-then-conflict yields CLOUD_STATE_CONFLICT', async () => {
    const { manager } = createHarness({
      backendOverrides: {
        async runApplyStep(_s, _id, step) {
          if (step.stepId === 'step-1') {
            return 'skipped_idempotent';
          }
          throw new DkCloudConflictError('Row drifted.', {
            conflicts: [{ kind: 'resident', directoryCode: '101', fields: ['name'] }],
          });
        },
      },
    });
    const deadline = Date.now() + 30_000;

    await manager.startPreflight('op-skip-conflict', CREDS, BINDING, deadline);
    await manager.waitForIdle();
    manager.startApply('op-skip-conflict', CREDS, BINDING, makeSteps(2), deadline);
    await manager.waitForIdle();

    const state = manager.getOperation('op-skip-conflict');
    assert.equal(state.phase, 'failed');
    assert.equal(state.error?.code, 'CLOUD_STATE_CONFLICT');
    assert.equal(state.appliedSteps.length, 0);
    assert.equal(state.progress.completed, 1);
    assert.equal(state.progress.skipped, 1);
  });

  it('enforces per-(operationId, command) idempotency excluding credentials, deadlineAt, and settleDeadlineAt', async () => {
    let preflightCalls = 0;
    let applyCalls = 0;
    let transmitCalls = 0;
    const { manager } = createHarness({
      backendOverrides: {
        async readProjection() {
          preflightCalls += 1;
          return { projection: makeProjection('p'), activeSendSlots: [] };
        },
        async runApplyStep(_s, _id, _step, opts) {
          applyCalls += 1;
          opts.onDispatch();
          return 'applied';
        },
        async runTransmit(_s, _id, _mode, opts) {
          transmitCalls += 1;
          opts.onDispatch();
          opts.onSessionId('DC-77');
        },
      },
    });

    const d1 = Date.now() + 10_000;
    const d2 = Date.now() + 99_000;
    const altCreds = { username: 'other-user', password: 'other-password' };
    const steps = makeSteps(1);

    await manager.startPreflight('op-idem', CREDS, BINDING, d1);
    await manager.waitForIdle();

    const preflightRepeat = await manager.startPreflight('op-idem', altCreds, BINDING, d2);
    assert.deepEqual(preflightRepeat, { operationId: 'op-idem', phase: 'preflight_ready' });
    assert.equal(preflightCalls, 1);

    await assert.rejects(
      () => manager.startPreflight('op-idem', CREDS, { ...BINDING, entrySystemId: '99999' }, d1),
      (err: unknown) =>
        err instanceof DkCloudOperationError && err.code === 'OPERATION_PAYLOAD_MISMATCH',
    );

    manager.startApply('op-idem', CREDS, BINDING, steps, d1);
    await manager.waitForIdle();

    assert.deepEqual(await manager.startPreflight('op-idem', altCreds, BINDING, d2), {
      operationId: 'op-idem',
      phase: 'applied',
    });
    assert.deepEqual(manager.startApply('op-idem', altCreds, BINDING, steps, d2), {
      operationId: 'op-idem',
      phase: 'applied',
    });
    assert.equal(applyCalls, 1);
    assert.equal(preflightCalls, 2);

    assert.throws(
      () => manager.startApply('op-idem', CREDS, BINDING, makeSteps(2), d1),
      (err: unknown) =>
        err instanceof DkCloudOperationError && err.code === 'OPERATION_PAYLOAD_MISMATCH',
    );

    manager.startTransmit('op-idem', CREDS, BINDING, 'delta', d1, d1 + 60_000);
    await manager.waitForIdle();

    assert.deepEqual(
      manager.startTransmit('op-idem', altCreds, BINDING, 'delta', d2, d2 + 120_000),
      {
        operationId: 'op-idem',
        phase: 'transmit_complete',
      },
    );
    assert.equal(transmitCalls, 1);

    assert.throws(
      () => manager.startTransmit('op-idem', CREDS, BINDING, 'full', d1, d1 + 60_000),
      (err: unknown) =>
        err instanceof DkCloudOperationError && err.code === 'OPERATION_PAYLOAD_MISMATCH',
    );
  });

  it('W-8 & W-14: keeps sendTriggered false on pre-dispatch failure and separates click deadlineAt from settleDeadlineAt', async () => {
    let clock = 1_000;
    let seenSettle = 0;

    const { manager: prepFailMgr } = createHarness({
      backendOverrides: {
        async runTransmit() {
          throw new Error('SendData.aspx popup failed before #btnOK.');
        },
      },
    });
    const d = Date.now() + 30_000;
    await prepFailMgr.startPreflight('op-prep-fail', CREDS, BINDING, d);
    await prepFailMgr.waitForIdle();
    prepFailMgr.startApply('op-prep-fail', CREDS, BINDING, makeSteps(1), d);
    await prepFailMgr.waitForIdle();
    prepFailMgr.startTransmit('op-prep-fail', CREDS, BINDING, 'delta', d, d + 60_000);
    await prepFailMgr.waitForIdle();
    assert.equal(prepFailMgr.getOperation('op-prep-fail').sendTriggered, false);

    const { manager: settleMgr } = createHarness({
      now: () => clock,
      backendOverrides: {
        async runTransmit(_s, _id, _mode, opts) {
          seenSettle = opts.settleDeadlineAt;
          opts.onDispatch();
          clock = 5_000;
          assert.ok(clock < opts.settleDeadlineAt);
          opts.onSessionId('DC-88');
        },
      },
    });
    await settleMgr.startPreflight('op-settle', CREDS, BINDING, 2_000);
    await settleMgr.waitForIdle();
    settleMgr.startApply('op-settle', CREDS, BINDING, makeSteps(1), 2_000);
    await settleMgr.waitForIdle();
    settleMgr.startTransmit('op-settle', CREDS, BINDING, 'delta', 2_000, 900_000);
    await settleMgr.waitForIdle();

    assert.equal(seenSettle, 900_000);
    assert.equal(settleMgr.getOperation('op-settle').phase, 'transmit_complete');
  });

  it('W-26: reports CLOUD_STATE_CONFLICT with activeSendSlots when portal schedule is active', async () => {
    const { manager, events } = createHarness({
      backendOverrides: {
        async checkActiveSendSlots() {
          return ['A', 'C'];
        },
      },
    });
    const deadline = Date.now() + 30_000;
    await manager.startPreflight('op-sched', CREDS, BINDING, deadline);
    await manager.waitForIdle();
    manager.startApply('op-sched', CREDS, BINDING, makeSteps(1), deadline);
    await manager.waitForIdle();

    const schedState = manager.getOperation('op-sched');
    assert.equal(schedState.error?.code, 'CLOUD_STATE_CONFLICT');
    assert.deepEqual(schedState.activeSendSlots, ['A', 'C']);
    assert.equal(events.includes('apply:step-1'), false);
  });

  it('W-7: expires waiting preflight_ready and applied leases with reuse disposition and evicts terminal records', async () => {
    let clock = 1_000;
    const { manager, activeLeases, releaseCalls } = createHarness({
      now: () => clock,
      retentionMs: 1_000,
    });

    await manager.startPreflight('op-abandon-pre', CREDS, BINDING, 2_000);
    await manager.waitForIdle();
    assert.equal(activeLeases.size, 1);

    clock = 2_000;
    const preState = manager.getOperation('op-abandon-pre');
    assert.equal(preState.phase, 'failed');
    assert.equal(preState.error?.code, 'TIMEOUT');
    assert.equal(activeLeases.size, 0);
    assert.deepEqual(releaseCalls.at(-1), { id: 1, disposition: 'reuse' });

    clock = 3_000;
    assert.throws(
      () => manager.getOperation('op-abandon-pre'),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'OPERATION_NOT_FOUND',
    );

    await manager.startPreflight('op-abandon-app', CREDS, BINDING, 4_000);
    await manager.waitForIdle();
    manager.startApply('op-abandon-app', CREDS, BINDING, makeSteps(1), 5_000);
    await manager.waitForIdle();
    assert.equal(manager.getOperation('op-abandon-app').phase, 'applied');

    clock = 4_500;
    assert.equal(manager.getOperation('op-abandon-app').phase, 'applied');
    clock = 5_000;
    const appState = manager.getOperation('op-abandon-app');
    assert.equal(appState.phase, 'failed');
    assert.equal(appState.error?.code, 'CLOUD_PARTIAL_APPLY');
    assert.equal(activeLeases.size, 0);
    assert.deepEqual(releaseCalls.at(-1), { id: 2, disposition: 'reuse' });
  });

  it('abandoned lease expires on real timers without any GET', async () => {
    const released = Promise.withResolvers<LeaseDisposition>();
    const { manager, activeLeases } = createHarness({
      onLeaseRelease: (_id, disposition) => {
        released.resolve(disposition);
      },
    });

    const deadline = Date.now() + 50;
    await manager.startPreflight('op-real-expiry', CREDS, BINDING, deadline);
    await manager.waitForIdle();
    assert.equal(activeLeases.size, 1);

    // Wait purely on the real expiry timer — never call getOperation or any getter/sweep.
    const disposition = await Promise.race([
      released.promise,
      delay(2_000).then(() => {
        throw new Error('Abandoned lease did not expire on real timers.');
      }),
    ]);
    assert.equal(disposition, 'reuse');
    assert.equal(activeLeases.size, 0);
  });

  it('far-future deadline does not overflow the expiry timer', async () => {
    const warnings: string[] = [];
    const onWarning = (warning: Error): void => {
      warnings.push(warning.name);
    };
    process.on('warning', onWarning);
    try {
      const { manager, activeLeases, releaseCalls } = createHarness();
      const farFuture = Date.now() + 30 * 86_400_000;
      await manager.startPreflight('op-far', CREDS, BINDING, farFuture);
      await manager.waitForIdle();

      await delay(50);
      assert.equal(activeLeases.size, 1);
      assert.equal(releaseCalls.length, 0);
      assert.equal(warnings.includes('TimeoutOverflowWarning'), false);

      await manager.cancelOperation('op-far');
      assert.equal(activeLeases.size, 0);
    } finally {
      process.off('warning', onWarning);
    }
  });

  it('cancel during admission releases the account and never logs in', async () => {
    const { pool, backend, getLoginCalls } = createRealPoolFixture({
      maxSessions: 1,
      acquireTimeoutMs: 5_000,
    });
    const manager = new OperationManager<ManagedSession>({
      leaseProvider: pool,
      backend,
    });
    const deadline = Date.now() + 5_000;

    // Hold the account lock with op-1.
    await manager.startPreflight('op-1', CREDS, BINDING, deadline);
    await manager.waitForIdle();
    assert.equal(getLoginCalls(), 1);

    // op-2 waits in admission behind op-1.
    const op2Post = manager.startPreflight('op-2', CREDS, BINDING, deadline);
    await delay(10);

    const cancelRes = await manager.cancelOperation('op-2');
    assert.deepEqual(cancelRes, {
      operationId: 'op-2',
      phase: 'cancelled',
      appliedSteps: [],
    });

    const postRes = await op2Post;
    assert.deepEqual(postRes, { operationId: 'op-2', phase: 'cancelled' });
    assert.equal(manager.getOperation('op-2').phase, 'cancelled');
    assert.equal(getLoginCalls(), 1);

    // Releasing op-1 frees the account immediately for op-3 without hanging.
    await manager.cancelOperation('op-1');
    const op3 = await manager.startPreflight('op-3', CREDS, BINDING, deadline);
    assert.equal(op3.phase, 'preflight');
    await manager.waitForIdle();
    assert.equal(manager.getOperation('op-3').phase, 'preflight_ready');
    assert.equal(getLoginCalls(), 1);

    await manager.shutdown();
    await pool.shutdown();
  });

  it('cancel racing a failed step discards the session and keeps the indeterminate step', async () => {
    const stepStarted = Promise.withResolvers<void>();
    const releaseStep = Promise.withResolvers<void>();
    const { manager, releaseCalls } = createHarness({
      backendOverrides: {
        async runApplyStep(_s, _id, _step, opts) {
          opts.onDispatch();
          stepStarted.resolve();
          await releaseStep.promise;
          throw new DkCloudTimeoutError('Step failed after dispatch.');
        },
      },
    });
    const deadline = Date.now() + 30_000;

    await manager.startPreflight('op-race-fail', CREDS, BINDING, deadline);
    await manager.waitForIdle();
    manager.startApply('op-race-fail', CREDS, BINDING, makeSteps(2), deadline);
    await stepStarted.promise;

    const cancelPromise = manager.cancelOperation('op-race-fail');
    releaseStep.resolve();
    const cancelled = await cancelPromise;

    assert.equal(cancelled.phase, 'cancelled');
    assert.equal(cancelled.appliedSteps.length, 1);
    assert.equal(cancelled.appliedSteps[0]?.status, 'indeterminate');
    assert.deepEqual(releaseCalls, [{ id: 1, disposition: 'discard' }]);
  });

  it('cancel on a failed operation returns INVALID_PHASE and keeps the error', async () => {
    const { manager } = createHarness({
      backendOverrides: {
        async readProjection() {
          throw new DkCloudConflictError('Portal drifted.', {
            conflicts: [{ kind: 'resident', directoryCode: '101', fields: ['name'] }],
          });
        },
      },
    });
    const deadline = Date.now() + 30_000;

    await manager.startPreflight('op-failed', CREDS, BINDING, deadline);
    await manager.waitForIdle();

    const before = manager.getOperation('op-failed');
    assert.equal(before.phase, 'failed');
    assert.equal(before.error?.code, 'CLOUD_STATE_CONFLICT');

    await assert.rejects(
      () => manager.cancelOperation('op-failed'),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'INVALID_PHASE',
    );

    const after = manager.getOperation('op-failed');
    assert.equal(after.phase, 'failed');
    assert.equal(after.terminalStatus, 'failed');
    assert.deepEqual(after.error, before.error);
  });

  it('shutdown releases waiting leases before queued admissions time out', async () => {
    const { pool, backend } = createRealPoolFixture({
      maxSessions: 1,
      acquireTimeoutMs: 5_000,
    });
    const events: string[] = [];
    const leaseProvider: OperationLeaseProvider<ManagedSession> = {
      async admit(credentials, opts) {
        const lease = await pool.admit(credentials, opts);
        return {
          open: () => lease.open(),
          current: () => lease.current(),
          release(disposition) {
            events.push(`release:${disposition}`);
            lease.release(disposition);
          },
        };
      },
    };
    const manager = new OperationManager<ManagedSession>({
      leaseProvider,
      backend,
    });
    const deadline = Date.now() + 5_000;

    await manager.startPreflight('op-holder', CREDS, BINDING, deadline);
    await manager.waitForIdle();

    const queuedPost = manager
      .startPreflight('op-queued', CREDS, BINDING, deadline)
      .catch((err) => {
        events.push('queued:rejected');
        throw err;
      });
    await delay(10);

    const startMs = Date.now();
    await manager.shutdown();
    const elapsedMs = Date.now() - startMs;

    assert.ok(elapsedMs < 500, `Expected prompt shutdown, took ${elapsedMs}ms`);
    await assert.rejects(queuedPost, DkCloudBusyError);
    assert.deepEqual(events, ['release:reuse', 'queued:rejected']);
    // Session was returned warm for reuse; pool.shutdown() closes it.
    assert.equal(pool.getStats().activeSessions, 1);
    await pool.shutdown();
    assert.equal(pool.getStats().activeSessions, 0);
  });

  it('W-7: shutdown refuses new commands, aborts completion polling after trigger, and releases waiting leases', async () => {
    const pollingStarted = Promise.withResolvers<void>();
    const { manager, activeLeases } = createHarness({
      backendOverrides: {
        async runTransmit(_s, _id, _mode, opts) {
          opts.onDispatch();
          pollingStarted.resolve();
          const aborted = Promise.withResolvers<never>();
          opts.signal.addEventListener('abort', () => {
            aborted.reject(new DkCloudBusyError('Sidecar is shutting down.'));
          });
          await aborted.promise;
        },
      },
    });
    const deadline = Date.now() + 30_000;

    await manager.startPreflight('op-wait-lease', CREDS, BINDING, deadline);
    await manager.waitForIdle();
    assert.equal(activeLeases.size, 1);

    await manager.startPreflight('op-polling', CREDS, BINDING, deadline);
    await manager.waitForIdle();
    manager.startApply('op-polling', CREDS, BINDING, makeSteps(1), deadline);
    await manager.waitForIdle();
    manager.startTransmit('op-polling', CREDS, BINDING, 'full', deadline, deadline + 900_000);
    await pollingStarted.promise;

    await manager.shutdown();

    assert.equal(activeLeases.size, 0);
    assert.equal(manager.getOperation('op-polling').sendTriggered, true);
    await assert.rejects(
      () => manager.startPreflight('op-after', CREDS, BINDING, deadline),
      DkCloudBusyError,
    );
  });

  it('starts no portal write or #btnOK trigger after deadlineAt', async () => {
    let clock = 1_000;
    let applyStepCount = 0;
    let transmitCalled = false;

    const { manager } = createHarness({
      now: () => clock,
      backendOverrides: {
        async runApplyStep(_s, _id, _step, opts) {
          applyStepCount += 1;
          opts.onDispatch();
          clock = 5_000;
          return 'applied';
        },
        async runTransmit() {
          transmitCalled = true;
        },
      },
    });

    await manager.startPreflight('op-deadline-apply', CREDS, BINDING, 2_000);
    await manager.waitForIdle();
    manager.startApply('op-deadline-apply', CREDS, BINDING, makeSteps(2), 2_000);
    await manager.waitForIdle();

    assert.equal(applyStepCount, 1);
    const applyState = manager.getOperation('op-deadline-apply');
    assert.equal(applyState.phase, 'failed');
    assert.equal(applyState.error?.code, 'CLOUD_PARTIAL_APPLY');
    assert.equal(applyState.appliedSteps.length, 1);

    clock = 1_000;
    const { manager: txManager } = createHarness({
      now: () => clock,
      backendOverrides: {
        async runTransmit() {
          transmitCalled = true;
        },
      },
    });
    await txManager.startPreflight('op-tx', CREDS, BINDING, 5_000);
    await txManager.waitForIdle();
    txManager.startApply('op-tx', CREDS, BINDING, makeSteps(1), 5_000);
    await txManager.waitForIdle();
    clock = 3_000;
    txManager.startTransmit('op-tx', CREDS, BINDING, 'delta', 2_000, 900_000);
    await txManager.waitForIdle();

    const txState = txManager.getOperation('op-tx');
    assert.equal(transmitCalled, false);
    assert.equal(txState.sendTriggered, false);
    assert.equal(txState.error?.code, 'TIMEOUT');
  });

  it('Y-1: preflight read finishing after deadline releases lease on real timers and admits next op', async () => {
    const { pool, backend } = createRealPoolFixture({
      maxSessions: 1,
      acquireTimeoutMs: 500,
    });
    const released = Promise.withResolvers<LeaseDisposition>();
    const leaseProvider: OperationLeaseProvider<ManagedSession> = {
      async admit(credentials, opts) {
        const lease = await pool.admit(credentials, opts);
        return {
          open: () => lease.open(),
          current: () => lease.current(),
          release(disposition) {
            released.resolve(disposition);
            lease.release(disposition);
          },
        };
      },
    };
    let readCount = 0;
    const manager = new OperationManager<ManagedSession>({
      leaseProvider,
      backend: {
        ...backend,
        async readProjection() {
          readCount += 1;
          if (readCount === 1) {
            await delay(100);
          }
          return {
            projection: makeProjection(`p-${readCount}`),
            activeSendSlots: [],
          };
        },
      },
    });

    try {
      await manager.startPreflight('op-y1-pre', CREDS, BINDING, Date.now() + 40);

      // No getOperation / getProjection call — wait purely on real timers for lease release.
      const disposition = await Promise.race([
        released.promise,
        delay(2_000).then(() => {
          throw new Error('Preflight lease leaked after read finished past deadline.');
        }),
      ]);
      assert.equal(disposition, 'reuse');

      const second = await manager.startPreflight(
        'op-y1-pre-next',
        CREDS,
        BINDING,
        Date.now() + 5_000,
      );
      assert.deepEqual(second, { operationId: 'op-y1-pre-next', phase: 'preflight' });
      await manager.waitForIdle();
    } finally {
      await manager.shutdown();
      await pool.shutdown();
    }
  });

  it('Y-1: post-apply read finishing after deadline releases lease on real timers and admits next op', async () => {
    const { pool, backend } = createRealPoolFixture({
      maxSessions: 1,
      acquireTimeoutMs: 500,
    });
    const released = Promise.withResolvers<LeaseDisposition>();
    const leaseProvider: OperationLeaseProvider<ManagedSession> = {
      async admit(credentials, opts) {
        const lease = await pool.admit(credentials, opts);
        return {
          open: () => lease.open(),
          current: () => lease.current(),
          release(disposition) {
            released.resolve(disposition);
            lease.release(disposition);
          },
        };
      },
    };
    let readCount = 0;
    const manager = new OperationManager<ManagedSession>({
      leaseProvider,
      backend: {
        ...backend,
        async readProjection() {
          readCount += 1;
          if (readCount === 2) {
            await delay(100);
          }
          return {
            projection: makeProjection(`p-${readCount}`),
            activeSendSlots: [],
          };
        },
      },
    });

    try {
      // Longer preflight deadline than apply deadline also proves current phase deadline is used.
      await manager.startPreflight('op-y1-app', CREDS, BINDING, Date.now() + 5_000);
      await manager.waitForIdle();
      manager.startApply('op-y1-app', CREDS, BINDING, makeSteps(1), Date.now() + 40);

      // No getOperation / getProjection call — wait purely on real timers for lease release.
      const disposition = await Promise.race([
        released.promise,
        delay(2_000).then(() => {
          throw new Error('Post-apply lease leaked after read finished past deadline.');
        }),
      ]);
      assert.equal(disposition, 'reuse');

      const second = await manager.startPreflight(
        'op-y1-app-next',
        CREDS,
        BINDING,
        Date.now() + 5_000,
      );
      assert.deepEqual(second, { operationId: 'op-y1-app-next', phase: 'preflight' });
      await manager.waitForIdle();
    } finally {
      await manager.shutdown();
      await pool.shutdown();
    }
  });

  it('Y-12: dead session between phases reports SESSION_EXPIRED instead of INVALID_PHASE', async () => {
    const browserState: { connected: boolean; listener: (() => void) | null } = {
      connected: true,
      listener: null,
    };
    const browser: PoolBrowser<ManagedSession> = {
      isConnected: () => browserState.connected,
      onDisconnected(listener) {
        browserState.listener = listener;
      },
      async close() {
        browserState.connected = false;
      },
      async login() {
        return {
          async ensureAuthenticated() {},
          async logout() {},
          async close() {},
        };
      },
    };
    const disconnect = (): void => {
      browserState.connected = false;
      browserState.listener?.();
    };
    const pool = new SessionPool<ManagedSession>({
      maxSessions: 1,
      launchBrowser: async () => browser,
    });
    const { backend } = createRealPoolFixture({});
    const manager = new OperationManager<ManagedSession>({
      leaseProvider: pool,
      backend,
    });
    const deadline = Date.now() + 30_000;

    try {
      await manager.startPreflight('op-y12-apply', CREDS, BINDING, deadline);
      await manager.waitForIdle();
      assert.equal(manager.getOperation('op-y12-apply').phase, 'preflight_ready');

      disconnect();

      manager.startApply('op-y12-apply', CREDS, BINDING, makeSteps(1), deadline);
      await manager.waitForIdle();
      const applyState = manager.getOperation('op-y12-apply');
      assert.equal(applyState.phase, 'failed');
      assert.equal(applyState.error?.code, 'SESSION_EXPIRED');

      browserState.connected = true;
      await manager.startPreflight('op-y12-tx', CREDS, BINDING, deadline);
      await manager.waitForIdle();
      manager.startApply('op-y12-tx', CREDS, BINDING, makeSteps(1), deadline);
      await manager.waitForIdle();
      assert.equal(manager.getOperation('op-y12-tx').phase, 'applied');

      disconnect();

      manager.startTransmit('op-y12-tx', CREDS, BINDING, 'delta', deadline, deadline + 60_000);
      await manager.waitForIdle();
      const txState = manager.getOperation('op-y12-tx');
      assert.equal(txState.phase, 'failed');
      assert.equal(txState.error?.code, 'SESSION_EXPIRED');
      assert.equal(txState.sendTriggered, false);
    } finally {
      await manager.shutdown();
      await pool.shutdown();
    }
  });

  it('cancels synchronously pre-transmit after settling active step and refuses post-transmit', async () => {
    const stepStarted = Promise.withResolvers<void>();
    const releaseStep = Promise.withResolvers<void>();
    const events: string[] = [];

    const { manager, activeLeases } = createHarness({
      backendOverrides: {
        async runApplyStep(_s, _id, step, opts) {
          events.push(`start:${step.stepId}`);
          opts.onDispatch();
          if (step.stepId === 'step-1') {
            stepStarted.resolve();
            await releaseStep.promise;
          }
          events.push(`end:${step.stepId}`);
          return 'applied';
        },
      },
    });

    const deadline = Date.now() + 30_000;
    await manager.startPreflight('op-cancel', CREDS, BINDING, deadline);
    await manager.waitForIdle();

    manager.startApply('op-cancel', CREDS, BINDING, makeSteps(2), deadline);
    await stepStarted.promise;

    let cancelResolved = false;
    const cancelPromise = manager.cancelOperation('op-cancel').then((res) => {
      cancelResolved = true;
      return res;
    });

    await Promise.resolve();
    assert.equal(cancelResolved, false);
    assert.equal(activeLeases.size, 1);

    releaseStep.resolve();
    const cancelled = await cancelPromise;
    assert.equal(cancelled.phase, 'cancelled');
    assert.equal(cancelled.appliedSteps.length, 1);
    assert.equal(cancelled.appliedSteps[0]?.stepId, 'step-1');
    assert.equal(events.includes('start:step-2'), false);
    assert.equal(activeLeases.size, 0);

    const cancelAgain = await manager.cancelOperation('op-cancel');
    assert.equal(cancelAgain.phase, 'cancelled');

    const txStarted = Promise.withResolvers<void>();
    const releaseTx = Promise.withResolvers<void>();
    const { manager: txManager } = createHarness({
      backendOverrides: {
        async runTransmit(_s, _id, _mode, opts) {
          opts.onDispatch();
          txStarted.resolve();
          await releaseTx.promise;
        },
      },
    });
    await txManager.startPreflight('op-no-cancel', CREDS, BINDING, deadline);
    await txManager.waitForIdle();
    txManager.startApply('op-no-cancel', CREDS, BINDING, makeSteps(1), deadline);
    await txManager.waitForIdle();
    txManager.startTransmit('op-no-cancel', CREDS, BINDING, 'full', deadline, deadline + 60_000);
    await txStarted.promise;

    await assert.rejects(
      () => txManager.cancelOperation('op-no-cancel'),
      (err: unknown) =>
        err instanceof DkCloudOperationError && err.code === 'CANNOT_CANCEL_AFTER_TRANSMIT',
    );
    releaseTx.resolve();
    await txManager.waitForIdle();

    await assert.rejects(
      () => txManager.cancelOperation('op-no-cancel'),
      (err: unknown) =>
        err instanceof DkCloudOperationError && err.code === 'CANNOT_CANCEL_AFTER_TRANSMIT',
    );
  });

  it('D-2: passes phase deadlineAt to verifyBinding and checkActiveSendSlots', async () => {
    const seenDeadlines: Array<{ fn: string; deadlineAt: number | undefined }> = [];
    const { manager } = createHarness({
      backendOverrides: {
        async verifyBinding(_s, _b, d) {
          seenDeadlines.push({ fn: 'verifyBinding', deadlineAt: d });
          return ENTRY_SYSTEM;
        },
        async checkActiveSendSlots(_s, _id, d) {
          seenDeadlines.push({ fn: 'checkActiveSendSlots', deadlineAt: d });
          return [];
        },
      },
    });
    const preDeadline = Date.now() + 30_000;
    const applyDeadline = preDeadline + 5_000;
    await manager.startPreflight('op-d2', CREDS, BINDING, preDeadline);
    await manager.waitForIdle();
    manager.startApply('op-d2', CREDS, BINDING, makeSteps(1), applyDeadline);
    await manager.waitForIdle();
    assert.deepEqual(seenDeadlines, [
      { fn: 'verifyBinding', deadlineAt: applyDeadline },
      { fn: 'checkActiveSendSlots', deadlineAt: applyDeadline },
    ]);
  });

  it('F-3: CLOUD_PARTIAL_APPLY preserves original error code in details.reason', async () => {
    const { manager } = createHarness({
      backendOverrides: {
        async runApplyStep(_s, _id, step, opts) {
          opts?.onDispatch?.();
          if (step.stepId === 'step-2') {
            throw new DkCloudValidationError('Field rejected by portal.');
          }
          return 'applied';
        },
      },
    });
    const preDeadline = Date.now() + 30_000;
    const applyDeadline = preDeadline + 5_000;
    await manager.startPreflight('op-f3', CREDS, BINDING, preDeadline);
    await manager.waitForIdle();
    manager.startApply('op-f3', CREDS, BINDING, makeSteps(2), applyDeadline);
    await manager.waitForIdle();

    const op = manager.getOperation('op-f3');
    assert.equal(op.phase, 'failed');
    assert.equal(op.error?.code, 'CLOUD_PARTIAL_APPLY');
    assert.equal(op.error?.details?.reason, 'CLOUD_VALIDATION_ERROR');
  });
});
