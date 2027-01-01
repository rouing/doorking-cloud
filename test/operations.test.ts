import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DkCloudBusyError,
  DkCloudConflictError,
  DkCloudIncompleteReadError,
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
import type { ProjectionDirectoryIndex } from '../src/sdk/transfer.ts';
import type {
  CloudStep,
  DkCloudCredentials,
  EntrySystem,
  GateBinding,
  PlannedOwnerBefore,
} from '../src/sdk/types.ts';
import { SessionPool, type ManagedSession, type PoolBrowser } from '../src/server/session-pool.ts';
import { makeProjection } from './fixtures/projection.ts';

const EMPTY_DIRECTORY_INDEX: ProjectionDirectoryIndex = {
  resident: { byCode: new Map(), pageSize: 1 },
  vendor: { byCode: new Map(), pageSize: 1 },
};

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
  }));
}

const NO_OWNERS: PlannedOwnerBefore[] = [];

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
    onDiagnostic?: (message: string) => void;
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
      return {
        projection: makeProjection(label),
        activeSendSlots: [],
        directoryIndex: EMPTY_DIRECTORY_INDEX,
      };
    },
    async readCardNotes(_session, _id, owners, _index, opts) {
      events.push(`readCardNotes:${owners.map((o) => `${o.tab}:${o.directoryCode}`).join(',')}`);
      opts.onProgress(owners.length);
      return owners.map((o) => ({
        tab: o.tab,
        directoryCode: o.directoryCode,
        cards: [{ device: '12345', notes: 'Gate card' }],
      }));
    },
    async runApplyPlan(_session, _id, _owners, steps, opts) {
      for (const step of steps) {
        if (opts.signal?.aborted) {
          throw new DkCloudBusyError('Apply aborted.');
        }
        await opts.onStepStart?.(step);
        events.push(`apply:${step.stepId}`);
        opts.onDispatch?.(step);
        opts.onStepComplete?.(step, 'applied');
      }
    },
    async runTransmit(_session, _id, mode, opts) {
      events.push(`transmit:before-trigger:${mode}`);
      opts.onDispatch();
      events.push('transmit:triggered');
      opts.onSendAccepted?.('7000042');
      opts.onSessionId('900000042');
      opts.onSessionLog?.('Sending All Data: 1-2-3\nSession Complete: Success');
    },
    ...options.backendOverrides,
  };

  const manager = new OperationManager<FakeSession>({
    leaseProvider,
    backend,
    now: options.now,
    retentionMs: options.retentionMs,
    onDiagnostic: options.onDiagnostic,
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
      return {
        projection: makeProjection('p'),
        activeSendSlots: [],
        directoryIndex: EMPTY_DIRECTORY_INDEX,
      };
    },
    async readCardNotes(_s, _id, owners, _index, opts) {
      opts.onProgress(owners.length);
      return owners.map((o) => ({ tab: o.tab, directoryCode: o.directoryCode, cards: [] }));
    },
    async runApplyPlan(_s, _id, _owners, steps, opts) {
      for (const step of steps) {
        await opts.onStepStart?.(step);
        opts.onDispatch?.(step);
        opts.onStepComplete?.(step, 'applied');
      }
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

    const p1 = await manager.startPreflight('op-1', CREDS, BINDING, 15_000, deadline);
    assert.deepEqual(p1, {
      operationId: 'op-1',
      phase: 'preflight',
      applyCompleted: false,
      appliedSteps: [],
    });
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

    const a1 = manager.startApply(
      'op-1',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(2),
      'delta',
      30_000,
      settleDeadline,
    );
    assert.deepEqual(a1, {
      operationId: 'op-1',
      phase: 'applying',
      applyCompleted: false,
      appliedSteps: [],
    });
    await manager.waitForIdle();

    const afterApply = manager.getOperation('op-1');
    assert.equal(afterApply.phase, 'applied');
    assert.equal(afterApply.appliedSteps.length, 2);
    assert.equal(activeLeases.size, 1);
    assert.equal(
      manager.getProjection('op-1', 'applied').projection.residentSettings.residentHeader,
      'applied',
    );

    const t1 = manager.startTransmit(
      'op-1',
      CREDS,
      BINDING,
      'delta',
      deadline,
      settleDeadline,
      settleDeadline,
    );
    assert.equal(t1.operationId, 'op-1');
    assert.equal(t1.phase, 'transmitting');
    assert.equal(t1.applyCompleted, true);
    assert.deepEqual(
      t1.appliedSteps.map((s) => ({ stepId: s.stepId, status: s.status })),
      [
        { stepId: 'step-1', status: 'applied' },
        { stepId: 'step-2', status: 'applied' },
      ],
    );
    await manager.waitForIdle();

    const done = manager.getOperation('op-1');
    assert.equal(done.phase, 'transmit_complete');
    assert.equal(done.terminalStatus, 'completed');
    assert.equal(done.sendTriggered, true);
    assert.equal(done.dataCommSessionId, '900000042');
    assert.equal(done.sendReceiptId, '7000042');
    assert.equal(done.sessionLog, 'Sending All Data: 1-2-3\nSession Complete: Success');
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

  it('logs only bounded numeric SessionLog IDs in diagnostics while keeping opaque IDs for correlation', async () => {
    const diagnostics: string[] = [];
    const { manager } = createHarness({
      onDiagnostic: (message) => {
        diagnostics.push(message);
      },
      backendOverrides: {
        async runTransmit(_s, _id, _mode, opts) {
          opts.onDispatch();
          opts.onSessionId('abc\nsecret-token');
          opts.onSessionLogStatus?.('appeared', {
            sessionLogId: 'abc\nsecret-token',
            status: 'running',
            rows: 1,
            elapsedS: '1.2',
          });
          opts.onSessionLogStatus?.('status_change', {
            sessionLogId: '12-34-567',
            status: 'running',
            rows: 1,
            elapsedS: '1.8',
          });
          opts.onSessionLogStatus?.('status_change', {
            sessionLogId: '900000042',
            status: 'succeeded',
            rows: 1,
            elapsedS: '2.4',
          });
        },
      },
    });
    const deadline = Date.now() + 30_000;
    const settleDeadline = deadline + 900_000;
    await manager.startPreflight('op-diag', CREDS, BINDING, 15_000, deadline);
    await manager.waitForIdle();
    manager.startApply(
      'op-diag',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(1),
      'delta',
      30_000,
      settleDeadline,
    );
    await manager.waitForIdle();
    manager.startTransmit(
      'op-diag',
      CREDS,
      BINDING,
      'delta',
      deadline,
      settleDeadline,
      settleDeadline,
    );
    await manager.waitForIdle();

    const done = manager.getOperation('op-diag');
    assert.equal(done.dataCommSessionId, 'abc\nsecret-token');
    assert.deepEqual(diagnostics, [
      'dk-cloud sessionLog event=appeared sessionLogId=non-numeric status=running rows=1 elapsedS=1.2',
      'dk-cloud sessionLog event=status_change sessionLogId=12-34-567 status=running rows=1 elapsedS=1.8',
      'dk-cloud sessionLog event=status_change sessionLogId=900000042 status=succeeded rows=1 elapsedS=2.4',
    ]);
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
      () => manager.startPreflight('op-busy', CREDS, BINDING, 5_000, deadline),
      DkCloudBusyError,
    );
    assert.throws(
      () => manager.getOperation('op-busy'),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'OPERATION_NOT_FOUND',
    );

    const first = manager.startPreflight('op-busy', CREDS, BINDING, 5_000, deadline);
    const second = manager.startPreflight('op-busy', CREDS, BINDING, 5_000, deadline);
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

    await manager.startPreflight('op-bind', CREDS, BINDING, 5_000, deadline);
    await manager.waitForIdle();

    assert.throws(
      () =>
        manager.startApply(
          'op-bind',
          CREDS,
          SECOND_BINDING,
          NO_OWNERS,
          makeSteps(1),
          'delta',
          30_000,
          deadline + 60_000,
        ),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'BINDING_MISMATCH',
    );
    assert.equal(manager.getOperation('op-bind').phase, 'preflight_ready');

    manager.startApply(
      'op-bind',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(1),
      'delta',
      30_000,
      deadline + 60_000,
    );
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
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          const step = steps[0] as CloudStep;
          await opts.onStepStart?.(step);
          opts.onDispatch?.(step);
          throw new DkCloudTimeoutError('Postback timed out after dispatch.');
        },
      },
    });
    const deadline = Date.now() + 30_000;

    await manager.startPreflight('op-indet-fail', CREDS, BINDING, 5_000, deadline);
    await manager.waitForIdle();
    manager.startApply(
      'op-indet-fail',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(1),
      'delta',
      30_000,
      deadline + 60_000,
    );
    await manager.waitForIdle();

    const failed = manager.getOperation('op-indet-fail');
    assert.equal(failed.phase, 'failed');
    assert.equal(failed.error?.code, 'CLOUD_PARTIAL_APPLY');
    assert.equal(failed.appliedSteps.length, 1);
    assert.equal(failed.appliedSteps[0]?.status, 'indeterminate');
    assert.equal(failed.grantUntil, null);
    assert.equal(releaseCalls.at(-1)?.disposition, 'discard');

    const { manager: cancelMgr } = createHarness({
      backendOverrides: {
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          const step = steps[0] as CloudStep;
          await opts.onStepStart?.(step);
          opts.onDispatch?.(step);
          started.resolve();
          await release.promise;
          throw new DkCloudTimeoutError('Timed out during cancel.');
        },
      },
    });
    await cancelMgr.startPreflight('op-indet-cancel', CREDS, BINDING, 5_000, deadline);
    await cancelMgr.waitForIdle();
    cancelMgr.startApply(
      'op-indet-cancel',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(1),
      'delta',
      30_000,
      deadline + 60_000,
    );
    await started.promise;

    const cancelPromise = cancelMgr.cancelOperation('op-indet-cancel');
    release.resolve();
    const cancelled = await cancelPromise;
    assert.equal(cancelled.phase, 'cancelled');
    assert.equal(cancelled.appliedSteps.length, 1);
    assert.equal(cancelled.appliedSteps[0]?.status, 'indeterminate');

    const { manager: multiMgr } = createHarness({
      backendOverrides: {
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          const step = steps[0] as CloudStep;
          await opts.onStepStart?.(step);
          opts.onDispatch?.(step);
          opts.onDispatch?.(step);
          throw new DkCloudTimeoutError('Second click blocked after first fired.');
        },
      },
    });
    await multiMgr.startPreflight('op-multi', CREDS, BINDING, 5_000, deadline);
    await multiMgr.waitForIdle();
    multiMgr.startApply(
      'op-multi',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(1),
      'delta',
      30_000,
      deadline + 60_000,
    );
    await multiMgr.waitForIdle();
    assert.equal(multiMgr.getOperation('op-multi').error?.code, 'CLOUD_PARTIAL_APPLY');
    assert.equal(multiMgr.getOperation('op-multi').appliedSteps[0]?.status, 'indeterminate');
  });

  it('W-1: routes skipped steps to progress only so skip-then-conflict yields CLOUD_STATE_CONFLICT', async () => {
    const { manager } = createHarness({
      backendOverrides: {
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          for (const step of steps) {
            await opts.onStepStart?.(step);
            if (step.stepId === 'step-1') {
              opts.onStepComplete?.(step, 'skipped_idempotent');
              continue;
            }
            throw new DkCloudConflictError('Row drifted.', {
              conflicts: [{ kind: 'resident', directoryCode: '101', fields: ['name'] }],
            });
          }
        },
      },
    });
    const deadline = Date.now() + 30_000;

    await manager.startPreflight('op-skip-conflict', CREDS, BINDING, 15_000, deadline);
    await manager.waitForIdle();
    manager.startApply(
      'op-skip-conflict',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(2),
      'delta',
      30_000,
      deadline + 60_000,
    );
    await manager.waitForIdle();

    const state = manager.getOperation('op-skip-conflict');
    assert.equal(state.phase, 'failed');
    assert.equal(state.error?.code, 'CLOUD_STATE_CONFLICT');
    assert.equal(state.appliedSteps.length, 0);
    assert.equal(state.progress.completed, 1);
    assert.equal(state.progress.skipped, 1);
  });

  it('enforces per-(operationId, command) idempotency excluding credentials, deadlineAt, and settleDeadlineAt', async () => {
    const clock = Date.parse('2026-12-30T00:00:00.000Z');
    let preflightCalls = 0;
    let applyCalls = 0;
    let transmitCalls = 0;
    const { manager } = createHarness({
      now: () => clock,
      backendOverrides: {
        async readProjection() {
          preflightCalls += 1;
          return {
            projection: makeProjection('p'),
            activeSendSlots: [],
            directoryIndex: EMPTY_DIRECTORY_INDEX,
          };
        },
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          for (const step of steps) {
            applyCalls += 1;
            await opts.onStepStart?.(step);
            opts.onDispatch?.(step);
            opts.onStepComplete?.(step, 'applied');
          }
        },
        async runTransmit(_s, _id, _mode, opts) {
          transmitCalls += 1;
          opts.onDispatch();
          opts.onSessionId('DC-77');
        },
      },
    });

    const d1 = clock + 10_000;
    const d2 = clock + 99_000;
    const altCreds = { username: 'other-user', password: 'other-password' };
    const steps = makeSteps(1);

    await manager.startPreflight('op-idem', CREDS, BINDING, 10_000, d1);
    await manager.waitForIdle();

    const preflightRepeat = await manager.startPreflight('op-idem', altCreds, BINDING, 50_000, d2);
    assert.deepEqual(preflightRepeat, {
      operationId: 'op-idem',
      phase: 'preflight_ready',
      applyCompleted: false,
      appliedSteps: [],
    });
    assert.equal(preflightCalls, 1);

    await assert.rejects(
      () =>
        manager.startPreflight(
          'op-idem',
          CREDS,
          { ...BINDING, entrySystemId: '99999' },
          10_000,
          d1,
        ),
      (err: unknown) =>
        err instanceof DkCloudOperationError && err.code === 'OPERATION_PAYLOAD_MISMATCH',
    );

    manager.startApply('op-idem', CREDS, BINDING, NO_OWNERS, steps, 'delta', 10_000, d1 + 60_000);
    await manager.waitForIdle();

    const preflightApplied = await manager.startPreflight('op-idem', altCreds, BINDING, 50_000, d2);
    assert.equal(preflightApplied.operationId, 'op-idem');
    assert.equal(preflightApplied.phase, 'applied');
    assert.equal(preflightApplied.applyCompleted, true);
    assert.deepEqual(
      preflightApplied.appliedSteps.map((s) => ({ stepId: s.stepId, status: s.status })),
      [{ stepId: 'step-1', status: 'applied' }],
    );
    const applyRepeat = manager.startApply(
      'op-idem',
      altCreds,
      BINDING,
      NO_OWNERS,
      steps,
      'delta',
      99_000,
      d2 + 60_000,
    );
    assert.equal(applyRepeat.operationId, 'op-idem');
    assert.equal(applyRepeat.phase, 'applied');
    assert.equal(applyRepeat.applyCompleted, true);
    assert.deepEqual(
      applyRepeat.appliedSteps.map((s) => ({ stepId: s.stepId, status: s.status })),
      [{ stepId: 'step-1', status: 'applied' }],
    );
    assert.equal(applyCalls, 1);
    assert.equal(preflightCalls, 2);

    assert.throws(
      () =>
        manager.startApply(
          'op-idem',
          CREDS,
          BINDING,
          NO_OWNERS,
          makeSteps(2),
          'delta',
          10_000,
          d1 + 60_000,
        ),
      (err: unknown) =>
        err instanceof DkCloudOperationError && err.code === 'OPERATION_PAYLOAD_MISMATCH',
    );

    manager.startTransmit('op-idem', CREDS, BINDING, 'delta', d1, d1 + 60_000, d1 + 60_000);
    await manager.waitForIdle();

    const transmitRepeat = manager.startTransmit(
      'op-idem',
      altCreds,
      BINDING,
      'delta',
      d2,
      d2 + 120_000,
      d2 + 120_000,
    );
    assert.equal(transmitRepeat.operationId, 'op-idem');
    assert.equal(transmitRepeat.phase, 'transmit_complete');
    assert.equal(transmitRepeat.applyCompleted, true);
    assert.deepEqual(
      transmitRepeat.appliedSteps.map((s) => ({ stepId: s.stepId, status: s.status })),
      [{ stepId: 'step-1', status: 'applied' }],
    );
    assert.equal(transmitCalls, 1);

    assert.throws(
      () => manager.startTransmit('op-idem', CREDS, BINDING, 'full', d1, d1 + 60_000, d1 + 60_000),
      (err: unknown) =>
        err instanceof DkCloudOperationError && err.code === 'OPERATION_PAYLOAD_MISMATCH',
    );
  });

  it('refuses unsupported delta transferMode during apply before the first portal write', async () => {
    const { manager } = createHarness({
      backendOverrides: {
        async runApplyPlan(_s, _id, _owners, _steps, opts) {
          assert.equal(opts.transferMode, 'delta');
          throw new DkCloudIncompleteReadError(
            'Portal contract is unverified (missing: sendSessionEvents.delta).',
            {
              reason: 'portal_contract_unverified',
              missing: ['sendSessionEvents.delta'],
            },
          );
        },
      },
    });
    const d = Date.now() + 60_000;
    await manager.startPreflight('op-delta-refused', CREDS, BINDING, 5_000, d);
    await manager.waitForIdle();
    manager.startApply(
      'op-delta-refused',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(1),
      'delta',
      5_000,
      d + 60_000,
    );
    await manager.waitForIdle();
    const state = manager.getOperation('op-delta-refused');
    assert.equal(state.phase, 'failed');
    assert.equal(state.appliedSteps.length, 0);
    assert.equal(state.error?.code, 'CLOUD_INCOMPLETE_READ');
    assert.deepEqual(state.error?.details?.missing, ['sendSessionEvents.delta']);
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
    await prepFailMgr.startPreflight('op-prep-fail', CREDS, BINDING, 5_000, d);
    await prepFailMgr.waitForIdle();
    prepFailMgr.startApply(
      'op-prep-fail',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(1),
      'delta',
      30_000,
      d + 60_000,
    );
    await prepFailMgr.waitForIdle();
    prepFailMgr.startTransmit('op-prep-fail', CREDS, BINDING, 'delta', d, d + 60_000, d + 60_000);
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
    await settleMgr.startPreflight('op-settle', CREDS, BINDING, 1_000, 2_000);
    await settleMgr.waitForIdle();
    settleMgr.startApply(
      'op-settle',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(1),
      'delta',
      1_000,
      5_000,
    );
    await settleMgr.waitForIdle();
    settleMgr.startTransmit('op-settle', CREDS, BINDING, 'delta', 2_000, 900_000, 900_000);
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
    await manager.startPreflight('op-sched', CREDS, BINDING, 5_000, deadline);
    await manager.waitForIdle();
    manager.startApply(
      'op-sched',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(1),
      'delta',
      30_000,
      deadline + 60_000,
    );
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

    await manager.startPreflight('op-abandon-pre', CREDS, BINDING, 1_000, 2_000);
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

    await manager.startPreflight('op-abandon-app', CREDS, BINDING, 1_000, 4_000);
    await manager.waitForIdle();
    manager.startApply(
      'op-abandon-app',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(1),
      'delta',
      2_000,
      5_000,
    );
    await manager.waitForIdle();
    assert.equal(manager.getOperation('op-abandon-app').phase, 'applied');

    clock = 4_500;
    assert.equal(manager.getOperation('op-abandon-app').phase, 'applied');
    clock = 5_000;
    const appState = manager.getOperation('op-abandon-app');
    assert.equal(appState.phase, 'failed');
    assert.equal(appState.error?.code, 'CLOUD_PARTIAL_APPLY');
    assert.equal(appState.grantUntil, null);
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
    await manager.startPreflight('op-real-expiry', CREDS, BINDING, 10, deadline);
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
      await manager.startPreflight('op-far', CREDS, BINDING, 30_000, farFuture);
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
    await manager.startPreflight('op-1', CREDS, BINDING, 1_000, deadline);
    await manager.waitForIdle();
    assert.equal(getLoginCalls(), 1);

    // op-2 waits in admission behind op-1.
    const op2Post = manager.startPreflight('op-2', CREDS, BINDING, 1_000, deadline);
    await delay(10);

    const cancelRes = await manager.cancelOperation('op-2');
    assert.deepEqual(cancelRes, {
      operationId: 'op-2',
      phase: 'cancelled',
      applyCompleted: false,
      appliedSteps: [],
    });

    const postRes = await op2Post;
    assert.deepEqual(postRes, {
      operationId: 'op-2',
      phase: 'cancelled',
      applyCompleted: false,
      appliedSteps: [],
    });
    assert.equal(manager.getOperation('op-2').phase, 'cancelled');
    assert.equal(getLoginCalls(), 1);

    // Releasing op-1 frees the account immediately for op-3 without hanging.
    await manager.cancelOperation('op-1');
    const op3 = await manager.startPreflight('op-3', CREDS, BINDING, 1_000, deadline);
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
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          const step = steps[0] as CloudStep;
          await opts.onStepStart?.(step);
          opts.onDispatch?.(step);
          stepStarted.resolve();
          await releaseStep.promise;
          throw new DkCloudTimeoutError('Step failed after dispatch.');
        },
      },
    });
    const deadline = Date.now() + 30_000;

    await manager.startPreflight('op-race-fail', CREDS, BINDING, 5_000, deadline);
    await manager.waitForIdle();
    manager.startApply(
      'op-race-fail',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(2),
      'delta',
      30_000,
      deadline + 60_000,
    );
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

    await manager.startPreflight('op-failed', CREDS, BINDING, 5_000, deadline);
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

    await manager.startPreflight('op-holder', CREDS, BINDING, 1_000, deadline);
    await manager.waitForIdle();

    const queuedPost = manager
      .startPreflight('op-queued', CREDS, BINDING, 1_000, deadline)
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

    await manager.startPreflight('op-wait-lease', CREDS, BINDING, 5_000, deadline);
    await manager.waitForIdle();
    assert.equal(activeLeases.size, 1);

    await manager.startPreflight('op-polling', CREDS, BINDING, 5_000, deadline);
    await manager.waitForIdle();
    manager.startApply(
      'op-polling',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(1),
      'full',
      30_000,
      deadline + 60_000,
    );
    await manager.waitForIdle();
    manager.startTransmit(
      'op-polling',
      CREDS,
      BINDING,
      'full',
      deadline,
      deadline + 900_000,
      deadline + 900_000,
    );
    await pollingStarted.promise;

    await manager.shutdown();

    assert.equal(activeLeases.size, 0);
    assert.equal(manager.getOperation('op-polling').sendTriggered, true);
    await assert.rejects(
      () => manager.startPreflight('op-after', CREDS, BINDING, 5_000, deadline),
      DkCloudBusyError,
    );
  });

  it('starts no portal write or #btnOK trigger after grantUntil (BB-1)', async () => {
    let clock = 1_000;
    let applyStepCount = 0;
    let transmitCalled = false;

    const { manager, releaseCalls } = createHarness({
      now: () => clock,
      backendOverrides: {
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          for (const step of steps) {
            await opts.onStepStart?.(step);
            applyStepCount += 1;
            opts.onDispatch?.(step);
            // Jump clock past grantUntil without any api lease renewal.
            clock = 5_000;
            opts.onStepComplete?.(step, 'applied');
          }
        },
        async runTransmit() {
          transmitCalled = true;
        },
      },
    });

    await manager.startPreflight('op-deadline-apply', CREDS, BINDING, 1_000, 2_000);
    await manager.waitForIdle();
    manager.startApply(
      'op-deadline-apply',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(2),
      'delta',
      1_000,
      4_000,
    );
    await manager.waitForIdle();

    // BB-1: sidecar never self-extends past grantUntil (4_000), so step 2 never starts.
    assert.equal(applyStepCount, 1);
    const applyState = manager.getOperation('op-deadline-apply');
    assert.equal(applyState.phase, 'failed');
    assert.equal(applyState.error?.code, 'CLOUD_PARTIAL_APPLY');
    assert.equal(applyState.appliedSteps.length, 1);
    assert.equal(applyState.grantUntil, null);
    assert.equal(releaseCalls.at(-1)?.disposition, 'discard');

    clock = 1_000;
    const { manager: txManager } = createHarness({
      now: () => clock,
      backendOverrides: {
        async runTransmit() {
          transmitCalled = true;
        },
      },
    });
    await txManager.startPreflight('op-tx', CREDS, BINDING, 4_000, 5_000);
    await txManager.waitForIdle();
    txManager.startApply('op-tx', CREDS, BINDING, NO_OWNERS, makeSteps(1), 'delta', 4_000, 10_000);
    await txManager.waitForIdle();
    clock = 3_000;
    txManager.startTransmit('op-tx', CREDS, BINDING, 'delta', 2_000, 900_000, 900_000);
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
            directoryIndex: EMPTY_DIRECTORY_INDEX,
          };
        },
      },
    });

    try {
      await manager.startPreflight('op-y1-pre', CREDS, BINDING, 20, Date.now() + 40);

      // No getOperation / getProjection call — wait purely on real timers for lease release.
      const disposition = await Promise.race([
        released.promise,
        delay(2_000).then(() => {
          throw new Error('Preflight lease leaked after read finished past deadline.');
        }),
      ]);
      assert.equal(disposition, 'discard');

      const second = await manager.startPreflight(
        'op-y1-pre-next',
        CREDS,
        BINDING,
        1_000,
        Date.now() + 5_000,
      );
      assert.deepEqual(second, {
        operationId: 'op-y1-pre-next',
        phase: 'preflight',
        applyCompleted: false,
        appliedSteps: [],
      });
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
            directoryIndex: EMPTY_DIRECTORY_INDEX,
          };
        },
      },
    });

    try {
      await manager.startPreflight('op-y1-app', CREDS, BINDING, 40, Date.now() + 60);
      await manager.waitForIdle();
      manager.startApply(
        'op-y1-app',
        CREDS,
        BINDING,
        NO_OWNERS,
        makeSteps(1),
        'delta',
        40,
        Date.now() + 60,
      );

      // No getOperation / getProjection call — wait purely on real timers for lease release.
      const disposition = await Promise.race([
        released.promise,
        delay(2_000).then(() => {
          throw new Error('Post-apply lease leaked after read finished past deadline.');
        }),
      ]);
      assert.equal(disposition, 'discard');

      const second = await manager.startPreflight(
        'op-y1-app-next',
        CREDS,
        BINDING,
        1_000,
        Date.now() + 5_000,
      );
      assert.deepEqual(second, {
        operationId: 'op-y1-app-next',
        phase: 'preflight',
        applyCompleted: false,
        appliedSteps: [],
      });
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
      await manager.startPreflight('op-y12-apply', CREDS, BINDING, 5_000, deadline);
      await manager.waitForIdle();
      assert.equal(manager.getOperation('op-y12-apply').phase, 'preflight_ready');

      disconnect();

      manager.startApply(
        'op-y12-apply',
        CREDS,
        BINDING,
        NO_OWNERS,
        makeSteps(1),
        'delta',
        30_000,
        deadline + 60_000,
      );
      await manager.waitForIdle();
      const applyState = manager.getOperation('op-y12-apply');
      assert.equal(applyState.phase, 'failed');
      assert.equal(applyState.error?.code, 'SESSION_EXPIRED');

      browserState.connected = true;
      await manager.startPreflight('op-y12-tx', CREDS, BINDING, 5_000, deadline);
      await manager.waitForIdle();
      manager.startApply(
        'op-y12-tx',
        CREDS,
        BINDING,
        NO_OWNERS,
        makeSteps(1),
        'delta',
        30_000,
        deadline + 60_000,
      );
      await manager.waitForIdle();
      assert.equal(manager.getOperation('op-y12-tx').phase, 'applied');

      disconnect();

      manager.startTransmit(
        'op-y12-tx',
        CREDS,
        BINDING,
        'delta',
        deadline,
        deadline + 60_000,
        deadline + 60_000,
      );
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
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          for (const step of steps) {
            if (opts.signal?.aborted) {
              break;
            }
            await opts.onStepStart?.(step);
            events.push(`start:${step.stepId}`);
            opts.onDispatch?.(step);
            if (step.stepId === 'step-1') {
              stepStarted.resolve();
              await releaseStep.promise;
            }
            events.push(`end:${step.stepId}`);
            opts.onStepComplete?.(step, 'applied');
          }
        },
      },
    });

    const deadline = Date.now() + 30_000;
    await manager.startPreflight('op-cancel', CREDS, BINDING, 5_000, deadline);
    await manager.waitForIdle();

    manager.startApply(
      'op-cancel',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(2),
      'delta',
      30_000,
      deadline + 60_000,
    );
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
    await txManager.startPreflight('op-no-cancel', CREDS, BINDING, 5_000, deadline);
    await txManager.waitForIdle();
    txManager.startApply(
      'op-no-cancel',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(1),
      'full',
      30_000,
      deadline + 60_000,
    );
    await txManager.waitForIdle();
    txManager.startTransmit(
      'op-no-cancel',
      CREDS,
      BINDING,
      'full',
      deadline,
      deadline + 60_000,
      deadline + 60_000,
    );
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
    await manager.startPreflight('op-d2', CREDS, BINDING, 5_000, preDeadline);
    await manager.waitForIdle();
    const beforeApply = Date.now();
    manager.startApply(
      'op-d2',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(1),
      'delta',
      5_000,
      preDeadline + 60_000,
    );
    await manager.waitForIdle();
    assert.equal(seenDeadlines.length, 2);
    assert.equal(seenDeadlines[0]?.fn, 'verifyBinding');
    assert.equal(seenDeadlines[1]?.fn, 'checkActiveSendSlots');
    assert.ok((seenDeadlines[0]?.deadlineAt ?? 0) >= beforeApply + 5_000);
    assert.equal(seenDeadlines[0]?.deadlineAt, seenDeadlines[1]?.deadlineAt);
  });

  it('F-3: CLOUD_PARTIAL_APPLY preserves original error code in details.reason', async () => {
    const { manager } = createHarness({
      backendOverrides: {
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          for (const step of steps) {
            await opts.onStepStart?.(step);
            opts.onDispatch?.(step);
            if (step.stepId === 'step-2') {
              throw new DkCloudValidationError('Field rejected by portal.');
            }
            opts.onStepComplete?.(step, 'applied');
          }
        },
      },
    });
    const preDeadline = Date.now() + 30_000;
    await manager.startPreflight('op-f3', CREDS, BINDING, 5_000, preDeadline);
    await manager.waitForIdle();
    manager.startApply(
      'op-f3',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(2),
      'delta',
      5_000,
      preDeadline + 60_000,
    );
    await manager.waitForIdle();

    const op = manager.getOperation('op-f3');
    assert.equal(op.phase, 'failed');
    assert.equal(op.error?.code, 'CLOUD_PARTIAL_APPLY');
    assert.equal(op.error?.details?.reason, 'CLOUD_VALIDATION_ERROR');
  });

  it('Z-1: async card-notes supports idempotency, replacement after done/failed, busy guards, and preserves phase/evidence on failure', async () => {
    let nowMs = 10_000;
    const readGate = Promise.withResolvers<void>();
    const readStarted = Promise.withResolvers<void>();
    let failNextRead: Error | null = null;
    let blockNextRead = false;
    let backendCalls = 0;

    const { manager } = createHarness({
      now: () => nowMs,
      backendOverrides: {
        async readCardNotes(_session, _id, owners, _index, opts) {
          backendCalls += 1;
          assert.equal(opts.deadlineAt > nowMs, true);
          if (blockNextRead) {
            blockNextRead = false;
            readStarted.resolve();
            await readGate.promise;
          }
          if (failNextRead !== null) {
            const err = failNextRead;
            failNextRead = null;
            throw err;
          }
          const out = owners.map((o) => ({
            tab: o.tab,
            directoryCode: o.directoryCode,
            cards: [{ device: '12345', notes: 'Gate card' }],
          }));
          opts.onProgress(out.length);
          return out;
        },
      },
    });

    await manager.startPreflight('op-cn', CREDS, BINDING, 1_000, nowMs + 1_000);
    await manager.waitForIdle();

    // GET before any POST throws PROJECTION_NOT_READY.
    assert.throws(
      () => manager.getCardNotes('op-cn'),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'PROJECTION_NOT_READY',
    );

    // Start in preflight_ready, verify running state hides owners/error, busy on different owners/apply.
    blockNextRead = true;
    const accepted = manager.startCardNotes(
      'op-cn',
      [{ tab: 'resident', directoryCode: '101' }],
      2_000,
      nowMs + 2_000,
    );
    assert.deepEqual(accepted, {
      operationId: 'op-cn',
      phase: 'preflight_ready',
      applyCompleted: false,
      appliedSteps: [],
    });
    await readStarted.promise;

    const running = manager.getCardNotes('op-cn');
    assert.deepEqual(running, {
      operationId: 'op-cn',
      phase: 'preflight_ready',
      applyCompleted: false,
      appliedSteps: [],
      status: 'running',
      completed: 0,
      total: 1,
      grantUntil: 12_000,
    });
    assert.equal('owners' in running, false);
    assert.equal('error' in running, false);

    // Same owners while running is idempotent (no second backend call).
    assert.deepEqual(
      manager.startCardNotes(
        'op-cn',
        [{ tab: 'resident', directoryCode: '101' }],
        2_000,
        nowMs + 2_000,
      ),
      {
        operationId: 'op-cn',
        phase: 'preflight_ready',
        applyCompleted: false,
        appliedSteps: [],
      },
    );
    // Different owners or apply while running gets SIDECAR_BUSY.
    assert.throws(
      () =>
        manager.startCardNotes(
          'op-cn',
          [{ tab: 'vendor', directoryCode: '900' }],
          2_000,
          nowMs + 2_000,
        ),
      DkCloudBusyError,
    );
    assert.throws(
      () =>
        manager.startApply('op-cn', CREDS, BINDING, NO_OWNERS, [], 'delta', 2_000, nowMs + 2_000),
      DkCloudBusyError,
    );

    readGate.resolve();
    await manager.waitForIdle();

    const done = manager.getCardNotes('op-cn');
    assert.deepEqual(done, {
      operationId: 'op-cn',
      phase: 'preflight_ready',
      applyCompleted: false,
      appliedSteps: [],
      status: 'done',
      completed: 1,
      total: 1,
      grantUntil: 12_000,
      owners: [
        { tab: 'resident', directoryCode: '101', cards: [{ device: '12345', notes: 'Gate card' }] },
      ],
    });
    assert.equal(backendCalls, 1);
    assert.equal(manager.getOperation('op-cn').phase, 'preflight_ready');
    assert.equal(manager.getOperation('op-cn').appliedSteps.length, 0);
    assert.equal(manager.getOperation('op-cn').sendTriggered, false);

    // New owners after done replaces result; read failure preserves phase and dispatch evidence.
    failNextRead = new DkCloudIncompleteReadError('Missing Notes column.');
    manager.startCardNotes(
      'op-cn',
      [{ tab: 'vendor', directoryCode: '900' }],
      3_000,
      nowMs + 3_000,
    );
    await manager.waitForIdle();
    const failed = manager.getCardNotes('op-cn');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error?.code, 'CLOUD_INCOMPLETE_READ');
    assert.equal('owners' in failed, false);
    assert.equal(manager.getOperation('op-cn').phase, 'preflight_ready');
    assert.equal(manager.getOperation('op-cn').appliedSteps.length, 0);
    assert.equal(manager.getOperation('op-cn').sendTriggered, false);

    // New owners after failed replaces result and succeeds.
    manager.startCardNotes(
      'op-cn',
      [
        { tab: 'resident', directoryCode: '101' },
        { tab: 'vendor', directoryCode: '900' },
      ],
      4_000,
      nowMs + 4_000,
    );
    await manager.waitForIdle();
    assert.equal(manager.getCardNotes('op-cn').status, 'done');
    assert.equal(manager.getCardNotes('op-cn').completed, 2);

    // Moving to applied clears stale card-notes; startCardNotes works in applied and blocks transmit while running.
    manager.startApply('op-cn', CREDS, BINDING, NO_OWNERS, [], 'delta', 5_000, nowMs + 5_000);
    await manager.waitForIdle();
    assert.equal(manager.getOperation('op-cn').phase, 'applied');
    assert.throws(
      () => manager.getCardNotes('op-cn'),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'PROJECTION_NOT_READY',
    );
    blockNextRead = true;
    manager.startCardNotes(
      'op-cn',
      [{ tab: 'vendor', directoryCode: '900' }],
      6_000,
      nowMs + 6_000,
    );
    await readStarted.promise;
    assert.throws(
      () =>
        manager.startTransmit(
          'op-cn',
          CREDS,
          BINDING,
          'delta',
          nowMs + 7_000,
          nowMs + 8_000,
          nowMs + 8_000,
        ),
      DkCloudBusyError,
    );
    readGate.resolve();
    await manager.waitForIdle();
    assert.equal(manager.getCardNotes('op-cn').phase, 'applied');
    assert.equal(manager.getCardNotes('op-cn').status, 'done');

    // After grantUntil expires, startCardNotes rejects and does not call backend.
    const callsBeforeExpiry = backendCalls;
    nowMs += 10_000;
    assert.throws(
      () =>
        manager.startCardNotes(
          'op-cn',
          [{ tab: 'resident', directoryCode: '101' }],
          1_000,
          nowMs + 1_000,
        ),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'INVALID_PHASE',
    );
    assert.equal(backendCalls, callsBeforeExpiry);
    // Completed card-notes payload is dropped on terminal settlement.
    assert.throws(
      () => manager.getCardNotes('op-cn'),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'PROJECTION_NOT_READY',
    );
  });

  it('BB-1 & BB-2: only api grants time, renewLease is monotonic, grid reads have their own limit, and loops wait for renewal', async () => {
    let clock = 10_000;
    const seenGridDeadlines: number[] = [];
    const seenOwnerDeadlines: number[] = [];
    const seenStepDeadlines: number[] = [];
    const step2Entered = Promise.withResolvers<void>();

    const { manager } = createHarness({
      now: () => clock,
      backendOverrides: {
        async readCardNotes(_s, _id, owners, _index, opts) {
          seenGridDeadlines.push((await opts.onGridReadStart?.()) ?? 0);
          clock += 2_000;
          opts.onGridReadComplete?.();
          for (let i = 0; i < owners.length; i++) {
            const owner = owners[i];
            if (owner !== undefined && opts.onOwnerStart) {
              seenOwnerDeadlines.push(await opts.onOwnerStart(owner, i));
            }
            clock += 600;
            opts.onProgress(i + 1);
          }
          return owners.map((o) => ({ tab: o.tab, directoryCode: o.directoryCode, cards: [] }));
        },
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          seenGridDeadlines.push((await opts.onGridReadStart?.()) ?? 0);
          clock += 2_000;
          opts.onGridReadComplete?.();
          for (const step of steps) {
            if (step.stepId === 'step-2') {
              step2Entered.resolve();
            }
            const stepDeadline = (await opts.onStepStart?.(step)) ?? 0;
            seenStepDeadlines.push(stepDeadline);
            opts.onDispatch?.(step);
            clock += 600;
            opts.onStepComplete?.(step, 'applied');
          }
        },
      },
    });

    // Preflight sets explicit gridReadTimeoutMs = 5_000 and grantUntil = 15_000.
    await manager.startPreflight('op-bb1', CREDS, BINDING, 5_000, clock + 5_000);
    await manager.waitForIdle();
    assert.equal(manager.getOperation('op-bb1').grantUntil, 15_000);

    // Earlier grant is ignored and returns current grantUntil.
    assert.deepEqual(manager.renewLease('op-bb1', 12_000), {
      operationId: 'op-bb1',
      phase: 'preflight_ready',
      applyCompleted: false,
      appliedSteps: [],
      grantUntil: 15_000,
    });

    // Grid read gets its own 5_000 limit; each owner gets a fresh 1_000 limit; grantUntil never self-extends.
    manager.startCardNotes(
      'op-bb1',
      [
        { tab: 'resident', directoryCode: '101' },
        { tab: 'resident', directoryCode: '102' },
        { tab: 'vendor', directoryCode: '900' },
      ],
      1_000,
      20_000,
    );
    await manager.waitForIdle();
    assert.deepEqual(seenGridDeadlines, [15_000]);
    assert.deepEqual(seenOwnerDeadlines, [13_000, 13_600, 14_200]);
    assert.equal(manager.getCardNotes('op-bb1').grantUntil, 20_000);
    assert.equal(manager.getOperation('op-bb1').grantUntil, 20_000);

    // Apply: step 1 fits (15_800 + 1_000 <= 20_000); step 2 initially waits? Give grantUntil = 16_900?
    // Step grid read at 13_800 needs 5_000 -> grantUntil >= 18_800; use 19_000 -> grid ends 15_800;
    // step 1 at 15_800 fits (16_800 <= 19_000), ends 16_400; if we want step 2 to wait, start with 20_000:
    // grantUntil is already 20_000; step 1 (15_800..16_400), step 2 (16_400..17_000).
    // Now verify waiting for renewal using a fresh operation:
    const { manager: waitMgr } = createHarness({
      now: () => clock,
      backendOverrides: {
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          for (const step of steps) {
            if (step.stepId === 'step-2') {
              step2Entered.resolve();
            }
            const stepDeadline = (await opts.onStepStart?.(step)) ?? 0;
            seenStepDeadlines.push(stepDeadline);
            opts.onDispatch?.(step);
            clock += 600;
            opts.onStepComplete?.(step, 'applied');
          }
        },
      },
    });
    clock = 10_000;
    await waitMgr.startPreflight('op-bb1-wait', CREDS, BINDING, 1_000, 11_000);
    await waitMgr.waitForIdle();
    // Initial grant allows step 1 (10_000 + 1_000 <= 11_200) but not step 2 (10_600 + 1_000 > 11_200).
    waitMgr.startApply(
      'op-bb1-wait',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(2),
      'delta',
      1_000,
      11_200,
    );
    await step2Entered.promise;
    await delay(10);
    assert.equal(waitMgr.getOperation('op-bb1-wait').phase, 'applying');
    // Renewing the lease unblocks step 2 immediately.
    const renewed = waitMgr.renewLease('op-bb1-wait', 15_000);
    assert.equal(renewed.grantUntil, 15_000);
    await waitMgr.waitForIdle();
    assert.equal(waitMgr.getOperation('op-bb1-wait').phase, 'applied');
    assert.equal(waitMgr.getOperation('op-bb1-wait').grantUntil, 15_000);
    assert.deepEqual(seenStepDeadlines, [11_000, 11_600]);

    // Terminal renewal throws INVALID_PHASE; unknown throws OPERATION_NOT_FOUND.
    waitMgr.startTransmit('op-bb1-wait', CREDS, BINDING, 'delta', 14_000, 15_000, 15_000);
    await waitMgr.waitForIdle();
    assert.equal(waitMgr.getOperation('op-bb1-wait').grantUntil, null);
    assert.throws(
      () => waitMgr.renewLease('op-bb1-wait', 99_000),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'INVALID_PHASE',
    );
    assert.throws(
      () => waitMgr.renewLease('op-missing', 99_000),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'OPERATION_NOT_FOUND',
    );
  });

  it('BB-1: slow portal request is aborted at grantUntil with fake clock and timers', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    let clock = 1_000;
    let portalAbortedAt: number | null = null;
    const portalStarted = Promise.withResolvers<void>();
    const { manager, releaseCalls } = createHarness({
      now: () => clock,
      backendOverrides: {
        async readCardNotes(_s, _id, _owners, _index, opts) {
          portalStarted.resolve();
          return new Promise<never>((_resolve, reject) => {
            opts.signal.addEventListener(
              'abort',
              () => {
                portalAbortedAt = clock;
                reject(new DkCloudTimeoutError('Grant expired mid-request.'));
              },
              { once: true },
            );
          });
        },
      },
    });

    await manager.startPreflight('op-bb1-slow', CREDS, BINDING, 500, clock + 500);
    await manager.waitForIdle();
    manager.startCardNotes(
      'op-bb1-slow',
      [{ tab: 'resident', directoryCode: '101' }],
      500,
      clock + 500,
    );
    await portalStarted.promise;

    // Advance fake clock and timers directly to grantUntil (1_500).
    clock = 1_500;
    t.mock.timers.tick(500);
    await manager.waitForIdle();

    assert.equal(portalAbortedAt, 1_500);
    const op = manager.getOperation('op-bb1-slow');
    assert.equal(op.phase, 'failed');
    assert.equal(op.error?.code, 'TIMEOUT');
    assert.equal(op.grantUntil, null);
    assert.equal(releaseCalls.at(-1)?.disposition, 'discard');
  });

  it('AA-13: failed card-notes session is discarded on subsequent cancel', async () => {
    const { manager, releaseCalls } = createHarness({
      backendOverrides: {
        async readCardNotes() {
          throw new DkCloudTimeoutError('Portal hung reading card notes.');
        },
      },
    });

    await manager.startPreflight('op-aa13', CREDS, BINDING, 10_000, Date.now() + 30_000);
    await manager.waitForIdle();
    manager.startCardNotes(
      'op-aa13',
      [{ tab: 'resident', directoryCode: '101' }],
      10_000,
      Date.now() + 60_000,
    );
    await manager.waitForIdle();
    assert.equal(manager.getCardNotes('op-aa13').status, 'failed');

    await manager.cancelOperation('op-aa13');
    assert.deepEqual(releaseCalls, [{ id: 1, disposition: 'discard' }]);
  });

  it('Z-1: cancel after completed card-notes drops owners payload and rejects GET', async () => {
    const { manager } = createHarness();
    await manager.startPreflight('op-cn-cancel-done', CREDS, BINDING, 5_000, Date.now() + 30_000);
    await manager.waitForIdle();

    manager.startCardNotes(
      'op-cn-cancel-done',
      [{ tab: 'resident', directoryCode: '101' }],
      30_000,
      Date.now() + 60_000,
    );
    await manager.waitForIdle();
    assert.equal(manager.getCardNotes('op-cn-cancel-done').status, 'done');

    await manager.cancelOperation('op-cn-cancel-done');
    assert.throws(
      () => manager.getCardNotes('op-cn-cancel-done'),
      (err: unknown) => err instanceof DkCloudOperationError && err.code === 'PROJECTION_NOT_READY',
    );
  });

  it('Z-1: cancel and shutdown stop an in-flight async card-notes read and release the lease once', async () => {
    const readStarted = Promise.withResolvers<void>();
    const readRelease = Promise.withResolvers<void>();
    let observedAbort = false;
    const { manager, releaseCalls, activeLeases } = createHarness({
      backendOverrides: {
        async readCardNotes(_session, _id, owners, _index, opts) {
          readStarted.resolve();
          await readRelease.promise;
          observedAbort = opts.signal.aborted;
          if (opts.signal.aborted) {
            throw new DkCloudBusyError('Card notes read aborted.');
          }
          return owners.map((o) => ({ tab: o.tab, directoryCode: o.directoryCode, cards: [] }));
        },
      },
    });

    await manager.startPreflight('op-cn-shut', CREDS, BINDING, 5_000, Date.now() + 30_000);
    await manager.waitForIdle();

    manager.startCardNotes(
      'op-cn-shut',
      [{ tab: 'resident', directoryCode: '101' }],
      30_000,
      Date.now() + 60_000,
    );
    await readStarted.promise;

    const shutdownPromise = manager.shutdown();
    readRelease.resolve();
    await shutdownPromise;

    assert.equal(observedAbort, true);
    assert.equal(activeLeases.size, 0);
    assert.deepEqual(releaseCalls, [{ id: 1, disposition: 'reuse' }]);
    assert.equal(manager.getOperation('op-cn-shut').phase, 'failed');
    assert.equal(manager.getCardNotes('op-cn-shut').status, 'failed');
  });

  it('BB-1/BB-2 decision: default timings (180s/60s/30s) with 170s grid read and multi-grant preflight on fake clock', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const GRID_MS = 180_000;
    const STEP_MS = 60_000;
    const OWNER_MS = 30_000;
    const MARGIN_MS = 10_000;
    const LARGEST = Math.max(GRID_MS, STEP_MS, OWNER_MS);
    const GRANT_MS = 2 * LARGEST + MARGIN_MS; // 370_000
    const RENEW_BELOW_MS = LARGEST + MARGIN_MS; // 190_000
    let clock = 1_000_000;
    const events: string[] = [];

    const { manager } = createHarness({
      now: () => clock,
      backendOverrides: {
        async readProjection(_s, _b, _d, opts) {
          const items = ['residents', 'vendors', 'securityLevel:02:1'];
          for (let i = 0; i < items.length; i++) {
            const item = items[i] as string;
            await opts?.onItemStart?.(item);
            events.push(`proj:${item}`);
            clock += 170_000;
            opts?.onItemComplete?.(item, i + 1);
            const op = manager.getOperation('op-default-timings');
            if (op.grantUntil !== null && op.grantUntil - clock < RENEW_BELOW_MS) {
              manager.renewLease('op-default-timings', clock + GRANT_MS);
            }
          }
          return {
            projection: makeProjection('big'),
            activeSendSlots: [],
            directoryIndex: EMPTY_DIRECTORY_INDEX,
          };
        },
        async readCardNotes(_s, _id, owners, _index, opts) {
          await opts.onGridReadStart?.();
          events.push('cn:grid');
          clock += 170_000;
          opts.onGridReadComplete?.();
          for (let i = 0; i < owners.length; i++) {
            const owner = owners[i] as { tab: 'resident' | 'vendor'; directoryCode: string };
            await opts.onOwnerStart?.(owner, i);
            clock += 20_000;
            opts.onProgress(i + 1);
            const op = manager.getOperation('op-default-timings');
            if (op.grantUntil !== null && op.grantUntil - clock < RENEW_BELOW_MS) {
              manager.renewLease('op-default-timings', clock + GRANT_MS);
            }
          }
          return owners.map((o) => ({ tab: o.tab, directoryCode: o.directoryCode, cards: [] }));
        },
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          await opts.onGridReadStart?.();
          events.push('apply:grid');
          clock += 170_000;
          opts.onGridReadComplete?.();
          for (const step of steps) {
            await opts.onStepStart?.(step);
            opts.onDispatch?.(step);
            clock += 25_000;
            opts.onStepComplete?.(step, 'applied');
            const op = manager.getOperation('op-default-timings');
            if (op.grantUntil !== null && op.grantUntil - clock < RENEW_BELOW_MS) {
              manager.renewLease('op-default-timings', clock + GRANT_MS);
            }
          }
        },
      },
    });

    // Commands with less room than their largest single item fail immediately with 400 VALIDATION_ERROR.
    await assert.rejects(
      () => manager.startPreflight('op-too-short', CREDS, BINDING, GRID_MS, clock + GRID_MS - 1),
      (err: unknown) =>
        err instanceof DkCloudOperationError &&
        err.code === 'VALIDATION_ERROR' &&
        err.statusCode === 400,
    );

    // Preflight reads 3 items x 170s = 510s (> 370s single grant) via per-item renewal.
    await manager.startPreflight('op-default-timings', CREDS, BINDING, GRID_MS, clock + GRANT_MS);
    await manager.waitForIdle();
    assert.equal(manager.getOperation('op-default-timings').phase, 'preflight_ready');
    assert.deepEqual(events, ['proj:residents', 'proj:vendors', 'proj:securityLevel:02:1']);

    // Card-notes rejects grant smaller than max(180s, 30s) immediately, then succeeds with 170s grid read.
    assert.throws(
      () =>
        manager.startCardNotes(
          'op-default-timings',
          [{ tab: 'resident', directoryCode: '101' }],
          OWNER_MS,
          clock + GRID_MS - 1,
        ),
      (err: unknown) =>
        err instanceof DkCloudOperationError &&
        err.code === 'VALIDATION_ERROR' &&
        err.statusCode === 400,
    );
    manager.startCardNotes(
      'op-default-timings',
      [
        { tab: 'resident', directoryCode: '101' },
        { tab: 'vendor', directoryCode: '900' },
      ],
      OWNER_MS,
      clock + GRANT_MS,
    );
    await manager.waitForIdle();
    assert.equal(manager.getCardNotes('op-default-timings').status, 'done');

    // Apply rejects grant smaller than max(180s, 60s) immediately, then runs 170s grid + step + 3x170s post-apply.
    assert.throws(
      () =>
        manager.startApply(
          'op-default-timings',
          CREDS,
          BINDING,
          NO_OWNERS,
          makeSteps(1),
          'delta',
          STEP_MS,
          clock + GRID_MS - 1,
        ),
      (err: unknown) =>
        err instanceof DkCloudOperationError &&
        err.code === 'VALIDATION_ERROR' &&
        err.statusCode === 400,
    );
    manager.startApply(
      'op-default-timings',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(1),
      'delta',
      STEP_MS,
      clock + GRANT_MS,
    );
    await manager.waitForIdle();
    assert.equal(manager.getOperation('op-default-timings').phase, 'applied');
  });

  it('CC-1: aborts delayed login when grant expires without renewal and succeeds when renewed in time', async (t) => {
    const start = Date.parse('2026-12-30T00:00:00.000Z');
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });

    const runScenario = async (renewInTime: boolean) => {
      let abortedDuringOpen = false;
      let credentialsSubmitted = false;
      const loginGate = Promise.withResolvers<void>();
      const openStarted = Promise.withResolvers<void>();
      const session: ManagedSession = {
        async ensureAuthenticated() {},
        async logout() {},
        async close() {},
      };
      const leaseProvider: OperationLeaseProvider<ManagedSession> = {
        async admit() {
          return {
            async open(signal) {
              openStarted.resolve();
              if (signal?.aborted) {
                abortedDuringOpen = true;
                throw new DkCloudTimeoutError('Grant expired before login.');
              }
              const aborted = Promise.withResolvers<never>();
              const onAbort = (): void => {
                abortedDuringOpen = true;
                aborted.reject(new DkCloudTimeoutError('Grant expired during login.'));
              };
              signal?.addEventListener('abort', onAbort, { once: true });
              try {
                await Promise.race([loginGate.promise, aborted.promise]);
              } finally {
                signal?.removeEventListener('abort', onAbort);
              }
              if (signal?.aborted) {
                throw new DkCloudTimeoutError('Grant expired during login.');
              }
              credentialsSubmitted = true;
              return session;
            },
            current: () => (credentialsSubmitted ? session : null),
            release() {},
          };
        },
      };
      const backend: OperationBackend<ManagedSession> = {
        async verifyBinding() {
          return ENTRY_SYSTEM;
        },
        async checkActiveSendSlots() {
          return [];
        },
        async readProjection() {
          return {
            projection: makeProjection('login-fence'),
            activeSendSlots: [],
            directoryIndex: EMPTY_DIRECTORY_INDEX,
          };
        },
        async readCardNotes() {
          return [];
        },
        async runApplyPlan() {},
        async runTransmit() {},
      };
      const manager = new OperationManager<ManagedSession>({
        leaseProvider,
        backend,
        now: () => Date.now(),
      });

      await manager.startPreflight('op-login-fence', CREDS, BINDING, 5_000, Date.now() + 12_000);
      await openStarted.promise;

      if (renewInTime) {
        t.mock.timers.tick(8_000);
        manager.renewLease('op-login-fence', Date.now() + 30_000);
        t.mock.timers.tick(6_000);
        loginGate.resolve();
      } else {
        t.mock.timers.tick(13_000);
        loginGate.resolve();
      }
      await manager.waitForIdle();
      const state = manager.getOperation('op-login-fence');
      await manager.shutdown();
      return { state, abortedDuringOpen, credentialsSubmitted };
    };

    const expired = await runScenario(false);
    assert.equal(expired.abortedDuringOpen, true);
    assert.equal(expired.credentialsSubmitted, false);
    assert.equal(expired.state.phase, 'failed');
    assert.equal(expired.state.error?.code, 'TIMEOUT');

    const renewed = await runScenario(true);
    assert.equal(renewed.abortedDuringOpen, false);
    assert.equal(renewed.credentialsSubmitted, true);
    assert.equal(renewed.state.phase, 'preflight_ready');
  });

  it('EE-7: failedStepId names the waiting step when the grant expires between steps', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
    const session: ManagedSession = {
      async ensureAuthenticated() {},
      async logout() {},
      async close() {},
    };
    const leaseProvider: OperationLeaseProvider<ManagedSession> = {
      async admit() {
        return {
          async open() {
            return session;
          },
          current: () => session,
          release() {},
        };
      },
    };
    const waitingForStep2 = Promise.withResolvers<void>();
    const manager = new OperationManager<ManagedSession>({
      leaseProvider,
      backend: {
        async verifyBinding() {
          return ENTRY_SYSTEM;
        },
        async readProjection() {
          return {
            projection: makeProjection('ee7'),
            activeSendSlots: [],
            directoryIndex: EMPTY_DIRECTORY_INDEX,
          };
        },
        async readCardNotes() {
          return [];
        },
        async checkActiveSendSlots() {
          return [];
        },
        async runApplyPlan(_session, _id, _owners, steps, opts) {
          for (const step of steps) {
            if (step.stepId === 'step-2-waiting') {
              // Consume 3s so step-2-waiting (< 8s left of 10s grant) waits for renewal.
              t.mock.timers.tick(3_000);
              waitingForStep2.resolve();
            }
            await opts.onStepStart?.(step);
            opts.onDispatch?.(step);
            opts.onStepComplete?.(step, 'applied');
          }
        },
        async runTransmit() {},
      },
      now: () => Date.now(),
    });

    await manager.startPreflight('op-ee7', CREDS, BINDING, 5_000, Date.now() + 10_000);
    await manager.waitForIdle();
    manager.startApply(
      'op-ee7',
      CREDS,
      BINDING,
      [],
      [
        {
          stepId: 'step-1-ok',
          kind: 'add_resident',
          data: { name: 'One', directoryCode: '101', securityLevel: '02' },
        },
        {
          stepId: 'step-2-waiting',
          kind: 'add_resident',
          data: { name: 'Two', directoryCode: '102', securityLevel: '02' },
        },
      ],
      'delta',
      8_000,
      Date.now() + 10_000,
    );
    await waitingForStep2.promise;
    await Promise.resolve();
    t.mock.timers.tick(8_000);
    await manager.waitForIdle();
    const state = manager.getOperation('op-ee7');
    assert.equal(state.phase, 'failed');
    assert.equal(state.error?.code, 'CLOUD_PARTIAL_APPLY');
    assert.equal(state.error?.details?.failedStepId, 'step-2-waiting');
    await manager.shutdown();
  });

  it('FF-1: applyCompleted flips true only after runApplyPlan finishes every step and stays true through card-notes, transmit, cancel, and failure', async () => {
    const applyGate = Promise.withResolvers<void>();
    const applyStarted = Promise.withResolvers<void>();
    const postReadGate = Promise.withResolvers<void>();
    const postReadStarted = Promise.withResolvers<void>();
    let readCount = 0;
    const session: ManagedSession = {
      async ensureAuthenticated() {},
      async logout() {},
      async close() {},
    };
    const leaseProvider: OperationLeaseProvider<ManagedSession> = {
      async admit() {
        return {
          async open() {
            return session;
          },
          current: () => session,
          release() {},
        };
      },
    };
    const manager = new OperationManager<ManagedSession>({
      leaseProvider,
      backend: {
        async verifyBinding() {
          return ENTRY_SYSTEM;
        },
        async readProjection() {
          readCount += 1;
          if (readCount === 2) {
            postReadStarted.resolve();
            await postReadGate.promise;
          }
          return {
            projection: makeProjection(`ff1-${readCount}`),
            activeSendSlots: [],
            directoryIndex: EMPTY_DIRECTORY_INDEX,
          };
        },
        async readCardNotes(_s, _id, owners, _index, opts) {
          opts.onProgress(owners.length);
          return owners.map((o) => ({ tab: o.tab, directoryCode: o.directoryCode, cards: [] }));
        },
        async checkActiveSendSlots() {
          return [];
        },
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          applyStarted.resolve();
          await applyGate.promise;
          for (const step of steps) {
            opts.onDispatch?.(step);
            opts.onStepComplete?.(step, 'applied');
          }
        },
        async runTransmit(_s, _id, _mode, opts) {
          opts.onDispatch();
          throw new DkCloudTimeoutError('transmit timeout after send');
        },
      },
      now: () => Date.now(),
    });

    const grant = Date.now() + 30_000;
    const preflightAccepted = await manager.startPreflight('op-ff1', CREDS, BINDING, 5_000, grant);
    assert.equal(preflightAccepted.applyCompleted, false);
    await manager.waitForIdle();
    assert.equal(manager.getOperation('op-ff1').applyCompleted, false);

    const applyAccepted = manager.startApply(
      'op-ff1',
      CREDS,
      BINDING,
      [],
      [
        {
          stepId: 's1',
          kind: 'add_resident',
          data: { name: 'A', directoryCode: '101', securityLevel: '02' },
        },
      ],
      'delta',
      5_000,
      grant,
    );
    assert.equal(applyAccepted.applyCompleted, false);
    await applyStarted.promise;
    assert.equal(manager.getOperation('op-ff1').applyCompleted, false);
    applyGate.resolve();
    await postReadStarted.promise;
    // Flip occurs immediately after runApplyPlan finishes, even while post-apply read is still running.
    assert.equal(manager.getOperation('op-ff1').applyCompleted, true);
    postReadGate.resolve();
    await manager.waitForIdle();
    assert.equal(manager.getOperation('op-ff1').applyCompleted, true);

    const leaseRes = manager.renewLease('op-ff1', grant + 10_000);
    assert.equal(leaseRes.applyCompleted, true);
    const notesAccepted = manager.startCardNotes(
      'op-ff1',
      [{ tab: 'resident', directoryCode: '101' }],
      5_000,
      grant + 10_000,
    );
    assert.equal(notesAccepted.applyCompleted, true);
    await manager.waitForIdle();
    assert.equal(manager.getCardNotes('op-ff1').applyCompleted, true);

    const txAccepted = manager.startTransmit(
      'op-ff1',
      CREDS,
      BINDING,
      'delta',
      Date.now() + 5_000,
      Date.now() + 10_000,
      grant + 10_000,
    );
    assert.equal(txAccepted.applyCompleted, true);
    await manager.waitForIdle();
    assert.equal(manager.getOperation('op-ff1').phase, 'failed');
    assert.equal(manager.getOperation('op-ff1').applyCompleted, true);
    await manager.shutdown();
  });

  it('GG-3: renewLease returns final appliedSteps atomically when apply completes between GET and lease', async () => {
    const step1Dispatched = Promise.withResolvers<void>();
    const releaseApply = Promise.withResolvers<void>();
    const { manager } = createHarness({
      backendOverrides: {
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          const s1 = steps[0];
          const s2 = steps[1];
          if (s1 === undefined || s2 === undefined) {
            throw new Error('expected 2 steps');
          }
          await opts.onStepStart?.(s1);
          opts.onDispatch?.(s1);
          step1Dispatched.resolve();
          await releaseApply.promise;
          opts.onStepComplete?.(s1, 'applied');
          await opts.onStepStart?.(s2);
          opts.onDispatch?.(s2);
          opts.onStepComplete?.(s2, 'applied');
        },
      },
    });
    const grant = Date.now() + 30_000;
    await manager.startPreflight('op-gg3', CREDS, BINDING, 5_000, grant);
    await manager.waitForIdle();

    manager.startApply('op-gg3', CREDS, BINDING, NO_OWNERS, makeSteps(2), 'delta', 5_000, grant);
    await step1Dispatched.promise;

    // Snapshot during apply shows only step-1 indeterminate and applyCompleted=false.
    const midGet = manager.getOperation('op-gg3');
    assert.equal(midGet.applyCompleted, false);
    assert.deepEqual(
      midGet.appliedSteps.map((s) => ({ stepId: s.stepId, status: s.status })),
      [{ stepId: 'step-1', status: 'indeterminate' }],
    );

    releaseApply.resolve();
    await manager.waitForIdle();

    // Earlier GET snapshot must remain immutable (not mutated in place when step-1 finished).
    assert.deepEqual(
      midGet.appliedSteps.map((s) => ({ stepId: s.stepId, status: s.status })),
      [{ stepId: 'step-1', status: 'indeterminate' }],
    );

    // Lease renewal carries applyCompleted=true together with the full final appliedSteps snapshot.
    const leaseRes = manager.renewLease('op-gg3', grant + 10_000);
    assert.equal(leaseRes.applyCompleted, true);
    assert.deepEqual(
      leaseRes.appliedSteps.map((s) => ({ stepId: s.stepId, status: s.status })),
      [
        { stepId: 'step-1', status: 'applied' },
        { stepId: 'step-2', status: 'applied' },
      ],
    );

    // Repeated 202 apply also carries the full final snapshot.
    const repeatApply = manager.startApply(
      'op-gg3',
      CREDS,
      BINDING,
      NO_OWNERS,
      makeSteps(2),
      'delta',
      5_000,
      grant + 20_000,
    );
    assert.equal(repeatApply.applyCompleted, true);
    assert.deepEqual(
      repeatApply.appliedSteps.map((s) => ({ stepId: s.stepId, status: s.status })),
      [
        { stepId: 'step-1', status: 'applied' },
        { stepId: 'step-2', status: 'applied' },
      ],
    );
    await manager.shutdown();
  });

  it('JJ-3: card-notes grid reads publish currentStep without changing progress counts and clear it on complete', async () => {
    const observedSteps: Array<{
      step: string | undefined;
      completed: number;
      total: number;
    }> = [];
    let managerRef: OperationManager<FakeSession> | null = null;
    const { manager } = createHarness({
      backendOverrides: {
        async readCardNotes(_s, _id, owners, _index, opts) {
          for (const label of ['residents', 'vendors']) {
            await opts.onGridReadStart?.(label);
            const state = managerRef?.getOperation('op-jj3');
            observedSteps.push({
              step: state?.progress.currentStep,
              completed: state?.progress.completed ?? -1,
              total: state?.progress.total ?? -1,
            });
            opts.onGridReadComplete?.();
            const after = managerRef?.getOperation('op-jj3');
            observedSteps.push({
              step: after?.progress.currentStep,
              completed: after?.progress.completed ?? -1,
              total: after?.progress.total ?? -1,
            });
          }
          return owners.map((o) => ({ tab: o.tab, directoryCode: o.directoryCode, cards: [] }));
        },
      },
    });
    managerRef = manager;
    const grant = Date.now() + 30_000;
    await manager.startPreflight('op-jj3', CREDS, BINDING, 5_000, grant);
    await manager.waitForIdle();
    const before = manager.getOperation('op-jj3').progress;

    manager.startCardNotes('op-jj3', [{ tab: 'resident', directoryCode: '101' }], 5_000, grant);
    await manager.waitForIdle();

    assert.deepEqual(observedSteps, [
      { step: 'card_notes:residents', completed: before.completed, total: before.total },
      { step: undefined, completed: before.completed, total: before.total },
      { step: 'card_notes:vendors', completed: before.completed, total: before.total },
      { step: undefined, completed: before.completed, total: before.total },
    ]);
    await manager.shutdown();
  });

  it('MM-1: grant expiry converts DkCloudBusyError to TIMEOUT for operation and card-notes, while shutdown keeps SIDECAR_BUSY', async () => {
    // 1) Preflight ending with DkCloudBusyError on grant_expired settles as TIMEOUT.
    {
      const { manager } = createHarness({
        backendOverrides: {
          async readProjection(_s, _b, _d, opts) {
            return new Promise<never>((_resolve, reject) => {
              opts?.signal?.addEventListener(
                'abort',
                () => reject(new DkCloudBusyError('Preflight aborted.')),
                { once: true },
              );
            });
          },
        },
      });
      await manager.startPreflight('op-mm1-pre', CREDS, BINDING, 20, Date.now() + 40);
      await manager.waitForIdle();
      const op = manager.getOperation('op-mm1-pre');
      assert.equal(op.phase, 'failed');
      assert.equal(op.error?.code, 'TIMEOUT');
      assert.equal(op.error?.message, 'DK Cloud operation timed out.');
      await manager.shutdown();
    }

    // 2) Card-notes ending with DkCloudBusyError on grant_expired reports TIMEOUT on job and operation.
    {
      const { manager } = createHarness({
        backendOverrides: {
          async readCardNotes(_s, _id, _owners, _index, opts) {
            return new Promise<never>((_resolve, reject) => {
              opts.signal.addEventListener(
                'abort',
                () => reject(new DkCloudBusyError('Card notes aborted.')),
                { once: true },
              );
            });
          },
        },
      });
      await manager.startPreflight('op-mm1-cn', CREDS, BINDING, 20, Date.now() + 5_000);
      await manager.waitForIdle();
      manager.startCardNotes(
        'op-mm1-cn',
        [{ tab: 'resident', directoryCode: '101' }],
        20,
        Date.now() + 40,
      );
      await manager.waitForIdle();
      const op = manager.getOperation('op-mm1-cn');
      assert.equal(op.phase, 'failed');
      assert.equal(op.error?.code, 'TIMEOUT');
      const cn = manager.getCardNotes('op-mm1-cn');
      assert.equal(cn.status, 'failed');
      assert.equal(cn.error?.code, 'TIMEOUT');
      await manager.shutdown();
    }

    // 3) Shutdown ending with DkCloudBusyError stays SIDECAR_BUSY (not TIMEOUT).
    {
      const started = Promise.withResolvers<void>();
      const { manager } = createHarness({
        backendOverrides: {
          async readProjection(_s, _b, _d, opts) {
            started.resolve();
            return new Promise<never>((_resolve, reject) => {
              opts?.signal?.addEventListener(
                'abort',
                () => reject(new DkCloudBusyError('Shutting down.')),
                { once: true },
              );
            });
          },
        },
      });
      await manager.startPreflight('op-mm1-sd', CREDS, BINDING, 20, Date.now() + 5_000);
      await started.promise;
      await manager.shutdown();
      const op = manager.getOperation('op-mm1-sd');
      assert.equal(op.phase, 'failed');
      assert.equal(op.error?.code, 'SIDECAR_BUSY');
    }
  });

  it('preserves structured cancelled card-delete, mid-plan conflicts, and statistics counts through CLOUD_PARTIAL_APPLY', async () => {
    // 1) Cancelled unexpected card-delete panel preserves reason, target, stillPresent, and conflicts.
    {
      const { manager } = createHarness({
        backendOverrides: {
          async runApplyPlan(_s, _id, _o, _steps, opts) {
            opts.onDispatch?.({
              stepId: 'del-1',
              kind: 'delete_device',
              tab: 'resident',
              directoryCode: '101',
              device: '77666',
            });
            throw new DkCloudIncompleteReadError('Unexpected confirmation panel.', {
              reason: 'unexpected_device_delete_panel',
              tab: 'resident',
              directoryCode: '101',
              deviceNumber: '77666',
              stillPresent: true,
              conflicts: [{ kind: 'card', directoryCode: '101', fields: ['device'] }],
            });
          },
        },
      });
      await manager.startPreflight('op-panel', CREDS, BINDING, 20, Date.now() + 5_000);
      await manager.waitForIdle();
      manager.startApply(
        'op-panel',
        CREDS,
        BINDING,
        [],
        [
          {
            stepId: 'del-1',
            kind: 'delete_device',
            tab: 'resident',
            directoryCode: '101',
            device: '77666',
          },
        ],
        'full',
        20,
        Date.now() + 5_000,
      );
      await manager.waitForIdle();
      const op = manager.getOperation('op-panel');
      assert.equal(op.phase, 'failed');
      assert.equal(op.error?.code, 'CLOUD_PARTIAL_APPLY');
      assert.equal(op.error?.details?.reason, 'unexpected_device_delete_panel');
      assert.equal(op.error?.details?.tab, 'resident');
      assert.equal(op.error?.details?.directoryCode, '101');
      assert.equal(op.error?.details?.deviceNumber, '77666');
      assert.equal(op.error?.details?.stillPresent, true);
      assert.deepEqual(op.error?.details?.conflicts, [
        { kind: 'card', directoryCode: '101', fields: ['device'] },
      ]);
      await manager.shutdown();
    }

    // 2) Statistics mismatch preserves all 6 counts after apply.
    {
      let projectionReads = 0;
      const { manager } = createHarness({
        backendOverrides: {
          async runApplyPlan(_s, _id, _o, _steps, opts) {
            const step = {
              stepId: 'upd-1',
              kind: 'update_resident' as const,
              directoryCode: '101',
              data: { notes: 'x' },
            };
            opts.onDispatch?.(step);
            opts.onStepComplete?.(step, 'applied');
          },
          async readProjection() {
            projectionReads += 1;
            if (projectionReads === 1) {
              return {
                projection: makeProjection('preflight'),
                activeSendSlots: [],
                directoryIndex: EMPTY_DIRECTORY_INDEX,
              };
            }
            throw new DkCloudIncompleteReadError('Counts differ.', {
              reason: 'statistics_count_mismatch',
              actualResidents: 10,
              expectedResidents: 11,
              actualVendors: 2,
              expectedVendors: 2,
              actualDevices: 20,
              expectedDevices: 21,
            });
          },
        },
      });
      await manager.startPreflight('op-stats', CREDS, BINDING, 20, Date.now() + 5_000);
      await manager.waitForIdle();
      manager.startApply(
        'op-stats',
        CREDS,
        BINDING,
        [],
        [
          {
            stepId: 'upd-1',
            kind: 'update_resident',
            directoryCode: '101',
            data: { notes: 'x' },
          },
        ],
        'full',
        20,
        Date.now() + 5_000,
      );
      await manager.waitForIdle();
      const op = manager.getOperation('op-stats');
      assert.equal(op.phase, 'failed');
      assert.equal(op.error?.code, 'CLOUD_PARTIAL_APPLY');
      assert.equal(op.error?.details?.reason, 'statistics_count_mismatch');
      assert.equal(op.error?.details?.actualResidents, 10);
      assert.equal(op.error?.details?.expectedResidents, 11);
      assert.equal(op.error?.details?.actualVendors, 2);
      assert.equal(op.error?.details?.expectedVendors, 2);
      assert.equal(op.error?.details?.actualDevices, 20);
      assert.equal(op.error?.details?.expectedDevices, 21);
      await manager.shutdown();
    }
  });
});
