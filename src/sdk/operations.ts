/**
 * @module sdk/operations
 * In-memory async `202` staged operation manager (`preflight -> apply -> transmit`).
 *
 * PostgreSQL in `api/` is the durable system of record; this manager tracks only
 * live in-flight state, canonical idempotency hashes per `(operationId, command)`,
 * immutable preflight gate bindings, single-owner session leases, bounded expiry
 * timers, terminal retention, abort coordination, and prefetched projections in
 * process memory.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from './canonical-json.ts';
import { getActiveSendSlots, getScheduledTransfers } from './configuration.ts';
import { getEntrySystems, verifyGateBinding } from './entry-systems.ts';
import {
  DkCloudBusyError,
  DkCloudConflictError,
  DkCloudError,
  DkCloudOperationError,
  DkCloudSessionExpiredError,
  DkCloudTimeoutError,
} from './errors.ts';
import type { DoorKingSession } from './session.ts';
import { executeCloudStep, readFullProjection, transmitAndSettle } from './transfer.ts';
import type {
  AppliedStepRecord,
  CancelOperationResponse,
  CloudStep,
  DkCloudCredentials,
  EntrySystem,
  GateBinding,
  OperationAcceptedResponse,
  OperationCommand,
  OperationPhase,
  OperationProjectionResponse,
  PortalProjection,
  SidecarOperationError,
  SidecarOperationState,
  TransmitExecutionOptions,
} from './types.ts';

/** Default retention window for terminal operation records (1 hour). */
const DEFAULT_OPERATION_RETENTION_MS = 3_600_000;

/** Largest delay accepted by Node.js `setTimeout` without 32-bit signed overflow (~24.8 days). */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Disposition passed when releasing a leased session. */
export type LeaseDisposition = 'reuse' | 'discard';

/** Options accepted by {@link OperationLeaseProvider.admit}. */
export interface AdmitLeaseOptions {
  deadlineAt?: number;
  signal?: AbortSignal;
}

/** Single-owner lease handle for one account lock and session slot. */
export interface SessionLease<TSession = DoorKingSession> {
  open(): Promise<TSession>;
  current(): TSession | null;
  release(disposition: LeaseDisposition): void;
}

/** Lease lifecycle hook implemented by the sidecar's session pool. */
export interface OperationLeaseProvider<TSession = DoorKingSession> {
  admit(
    credentials: DkCloudCredentials,
    options?: AdmitLeaseOptions,
  ): Promise<SessionLease<TSession>>;
}

/** Dispatch and deadline options passed to {@link OperationBackend.runApplyStep}. */
export interface ApplyStepExecutionOptions {
  deadlineAt: number;
  onDispatch: () => void;
}

/** Injectable portal execution backend enabling deterministic unit tests. */
export interface OperationBackend<TSession = DoorKingSession> {
  verifyBinding(session: TSession, binding: GateBinding, deadlineAt?: number): Promise<EntrySystem>;
  checkActiveSendSlots(
    session: TSession,
    entrySystemId: string,
    deadlineAt?: number,
  ): Promise<string[]>;
  readProjection(
    session: TSession,
    binding: GateBinding,
    deadlineAt: number,
  ): Promise<{ projection: PortalProjection; activeSendSlots: string[] }>;
  runApplyStep(
    session: TSession,
    entrySystemId: string,
    step: CloudStep,
    options: ApplyStepExecutionOptions,
  ): Promise<'applied' | 'skipped_idempotent'>;
  runTransmit(
    session: TSession,
    entrySystemId: string,
    transferMode: 'delta' | 'full',
    options: TransmitExecutionOptions,
  ): Promise<void>;
}

/** Configuration accepted by {@link OperationManager}. */
export interface OperationManagerOptions<TSession = DoorKingSession> {
  leaseProvider: OperationLeaseProvider<TSession>;
  backend: OperationBackend<TSession>;
  now?: () => number;
  /** How long terminal operation records remain queryable before eviction (default: 1 hour). */
  retentionMs?: number;
}

/** Default production backend wired directly to `src/sdk/{entry-systems,configuration,transfer}.ts`. */
export const defaultOperationBackend: OperationBackend<DoorKingSession> = {
  async verifyBinding(session, binding, deadlineAt) {
    const systems = await getEntrySystems(
      session,
      deadlineAt !== undefined ? { deadlineAt } : undefined,
    );
    return verifyGateBinding(systems, binding, session.contract);
  },

  async checkActiveSendSlots(session, entrySystemId, deadlineAt) {
    const sched = await getScheduledTransfers(
      session,
      deadlineAt !== undefined ? { deadlineAt } : undefined,
    );
    return getActiveSendSlots(sched, entrySystemId);
  },

  readProjection(session, binding, deadlineAt) {
    return readFullProjection(session, binding, { deadlineAt });
  },

  runApplyStep(session, entrySystemId, step, options) {
    return executeCloudStep(session, entrySystemId, step, options);
  },

  runTransmit(session, entrySystemId, transferMode, options) {
    return transmitAndSettle(session, entrySystemId, transferMode, options);
  },
};

type StopReason = 'cancel' | 'shutdown';

type OperationOutcome =
  { kind: 'completed' } | { kind: 'cancelled' } | { kind: 'failed'; error: unknown };

interface StoredProjection {
  fetchedAt: string;
  projection: PortalProjection;
}

interface OperationRecord<TSession> {
  operationId: string;
  binding: GateBinding;
  phase: OperationPhase;
  progress: {
    completed: number;
    total: number;
    skipped: number;
    currentStep?: string;
  };
  appliedSteps: AppliedStepRecord[];
  dataCommSessionId: string | null;
  sendTriggered: boolean;
  activeSendSlots: string[];
  terminalStatus: 'completed' | 'failed' | 'cancelled' | null;
  error: SidecarOperationError | null;
  preflightProjection: StoredProjection | null;
  appliedProjection: StoredProjection | null;
  commands: Partial<Record<OperationCommand, string>>;
  phaseDeadlineAt: number;
  waitingTimer: NodeJS.Timeout | null;
  evictionTimer: NodeJS.Timeout | null;
  terminalAt: number | null;
  lease: SessionLease<TSession> | null;
  admitted: PromiseWithResolvers<void>;
  admittedSettled: boolean;
  stopController: AbortController;
  stopReason: StopReason | null;
  work: Promise<void> | null;
}

function normalizeBinding(binding: GateBinding): GateBinding {
  return {
    entrySystemId: binding.entrySystemId.trim(),
    wirePhone: binding.wirePhone.replace(/\D/g, ''),
    masterCode: binding.masterCode.trim(),
  };
}

function bindingsEqual(a: GateBinding, b: GateBinding): boolean {
  return (
    a.entrySystemId === b.entrySystemId &&
    a.wirePhone === b.wirePhone &&
    a.masterCode === b.masterCode
  );
}

function hashCommandPayload(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

const SAFE_ERROR_MESSAGES: Record<string, string> = {
  AUTH_FAILED: 'DK Cloud authentication failed.',
  SESSION_EXPIRED: 'DK Cloud session expired.',
  CLOUD_VALIDATION_ERROR: 'DK Cloud input validation failed.',
  CLOUD_STATE_CONFLICT: 'Portal state conflicted with the requested change.',
  TIMEOUT: 'DK Cloud operation timed out.',
  CLOUD_TRANSPORT_ERROR: 'Failed to communicate with DK Cloud.',
  CLOUD_INCOMPLETE_READ: 'DK Cloud returned an incomplete response.',
  SIDECAR_BUSY: 'Sidecar session pool is busy.',
  OPERATION_NOT_FOUND: 'Operation not found.',
  OPERATION_PAYLOAD_MISMATCH: 'Operation payload does not match the initial request.',
  INVALID_PHASE: 'Operation is not in a valid phase for this command.',
  CANNOT_CANCEL_AFTER_TRANSMIT: 'Operation cannot be cancelled after transmit has started.',
  PROJECTION_NOT_READY: 'Requested projection is not ready yet.',
  BINDING_MISMATCH: 'Entry system binding does not match the target gate.',
  CLOUD_PARTIAL_APPLY: 'Operation partially applied changes before failing.',
};

const ALLOWED_ERROR_DETAIL_KEYS: Record<string, true> = {
  activeSendSlots: true,
  conflicts: true,
  appliedStepCount: true,
  failedStepId: true,
  entrySystemId: true,
  reason: true,
  status: true,
  permission: true,
  fieldName: true,
  length: true,
  max: true,
  min: true,
  phase: true,
  command: true,
};

/**
 * Maps an error to a secret-safe {@link SidecarOperationError} using static
 * code-based messages and an explicit allowlist of non-secret detail keys.
 */
export function toSafeOperationError(error: unknown): SidecarOperationError {
  if (!(error instanceof DkCloudError)) {
    return {
      code: 'INTERNAL_ERROR',
      message: 'Internal sidecar error.',
    };
  }
  const safeDetails: Record<string, unknown> = {};
  if (error.details !== undefined) {
    for (const [key, value] of Object.entries(error.details)) {
      if (ALLOWED_ERROR_DETAIL_KEYS[key]) {
        safeDetails[key] = value;
      }
    }
  }
  return {
    code: error.code,
    message: SAFE_ERROR_MESSAGES[error.code] ?? 'DK Cloud operation failed.',
    ...(Object.keys(safeDetails).length > 0 ? { details: safeDetails } : {}),
  };
}

/**
 * Coordinates in-memory async `202` staged operations with single-owner leases,
 * one work promise and stop signal per operation, one `settle()` exit, strict
 * idempotency, immutable gate binding, write-intent tracking, bounded expiry
 * timers, terminal retention, and deadlock-free shutdown.
 */
export class OperationManager<TSession = DoorKingSession> {
  private readonly leaseProvider: OperationLeaseProvider<TSession>;
  private readonly backend: OperationBackend<TSession>;
  private readonly now: () => number;
  private readonly retentionMs: number;
  private readonly operations = new Map<string, OperationRecord<TSession>>();
  private shuttingDown = false;

  constructor(options: OperationManagerOptions<TSession>) {
    this.leaseProvider = options.leaseProvider;
    this.backend = options.backend;
    this.now = options.now ?? (() => Date.now());
    this.retentionMs = options.retentionMs ?? DEFAULT_OPERATION_RETENTION_MS;
  }

  /**
   * Reserves lock and slot capacity before returning `202`, then runs `preflight`.
   * On busy admission, removes the record so the operation ID may be retried cleanly.
   * On cancel during admission, settles `cancelled`, keeps the record, and returns `202` with `phase: 'cancelled'`.
   */
  async startPreflight(
    operationId: string,
    credentials: DkCloudCredentials,
    binding: GateBinding,
    deadlineAt: number,
  ): Promise<OperationAcceptedResponse> {
    this.assertNotShuttingDown();
    const normalizedBinding = normalizeBinding(binding);
    const hash = hashCommandPayload({
      command: 'preflight',
      operationId,
      binding: normalizedBinding,
    });

    const existing = this.operations.get(operationId);
    if (existing !== undefined) {
      this.settleIfExpired(existing);
      this.evictIfRetentionElapsed(existing);
      const current = this.operations.get(operationId);
      if (current !== undefined) {
        if (!current.admittedSettled) {
          this.checkHash(current, 'preflight', hash);
          await current.admitted.promise;
          this.assertNotShuttingDown();
          return { operationId, phase: current.phase };
        }
        const repeat = this.checkCommandIdempotency(current, 'preflight', hash);
        if (repeat !== null) {
          return repeat;
        }
        throw new DkCloudOperationError(
          'INVALID_PHASE',
          `Operation ${operationId} is already in phase ${current.phase}.`,
        );
      }
    }

    const op: OperationRecord<TSession> = {
      operationId,
      binding: normalizedBinding,
      phase: 'preflight',
      progress: { completed: 0, total: 1, skipped: 0 },
      appliedSteps: [],
      dataCommSessionId: null,
      sendTriggered: false,
      activeSendSlots: [],
      terminalStatus: null,
      error: null,
      preflightProjection: null,
      appliedProjection: null,
      commands: { preflight: hash },
      phaseDeadlineAt: deadlineAt,
      waitingTimer: null,
      evictionTimer: null,
      terminalAt: null,
      lease: null,
      admitted: Promise.withResolvers<void>(),
      admittedSettled: false,
      stopController: new AbortController(),
      stopReason: null,
      work: null,
    };
    this.operations.set(operationId, op);

    this.launchWork(op, () =>
      this.executePreflight(op, credentials, normalizedBinding, deadlineAt),
    );
    await op.admitted.promise;
    this.assertNotShuttingDown();
    return { operationId, phase: op.phase };
  }

  /**
   * Starts (or idempotently repeats) the `apply` stage for `operationId`.
   * Rejects a different binding with `409 BINDING_MISMATCH` before any phase change.
   */
  startApply(
    operationId: string,
    _credentials: DkCloudCredentials,
    binding: GateBinding,
    steps: CloudStep[],
    deadlineAt: number,
  ): OperationAcceptedResponse {
    this.assertNotShuttingDown();
    const op = this.requireOperation(operationId);
    const normalizedBinding = normalizeBinding(binding);
    this.assertMatchingBinding(op, normalizedBinding);

    const hash = hashCommandPayload({
      command: 'apply',
      operationId,
      binding: normalizedBinding,
      steps,
    });
    const repeat = this.checkCommandIdempotency(op, 'apply', hash);
    if (repeat !== null) {
      return repeat;
    }
    if (op.phase !== 'preflight_ready') {
      throw new DkCloudOperationError(
        'INVALID_PHASE',
        `Cannot apply operation ${operationId} from phase ${op.phase}.`,
      );
    }

    this.clearWaitingTimer(op);
    op.commands.apply = hash;
    op.phaseDeadlineAt = deadlineAt;
    op.phase = 'applying';
    op.progress = { completed: 0, total: steps.length, skipped: 0 };
    op.error = null;
    this.launchWork(op, () => this.executeApply(op, normalizedBinding, steps, deadlineAt));
    return { operationId, phase: op.phase };
  }

  /**
   * Starts (or idempotently repeats) the `transmit` stage for `operationId`.
   * `deadlineAt` gates the `#btnOK` click; `settleDeadlineAt` caps completion polling
   * and is excluded from the idempotency hash.
   */
  startTransmit(
    operationId: string,
    _credentials: DkCloudCredentials,
    binding: GateBinding,
    transferMode: 'delta' | 'full',
    deadlineAt: number,
    settleDeadlineAt: number,
  ): OperationAcceptedResponse {
    this.assertNotShuttingDown();
    const op = this.requireOperation(operationId);
    const normalizedBinding = normalizeBinding(binding);
    this.assertMatchingBinding(op, normalizedBinding);

    const hash = hashCommandPayload({
      command: 'transmit',
      operationId,
      binding: normalizedBinding,
      transferMode,
    });
    const repeat = this.checkCommandIdempotency(op, 'transmit', hash);
    if (repeat !== null) {
      return repeat;
    }
    if (op.phase !== 'applied') {
      throw new DkCloudOperationError(
        'INVALID_PHASE',
        `Cannot transmit operation ${operationId} from phase ${op.phase}.`,
      );
    }

    this.clearWaitingTimer(op);
    op.commands.transmit = hash;
    op.phaseDeadlineAt = deadlineAt;
    op.phase = 'transmitting';
    op.progress = { completed: 0, total: 1, skipped: 0 };
    op.error = null;
    this.launchWork(op, () =>
      this.executeTransmit(op, normalizedBinding, transferMode, deadlineAt, settleDeadlineAt),
    );
    return { operationId, phase: op.phase };
  }

  /**
   * Synchronously cancels an operation prior to transmit, aborting admission or waiting
   * for any active step executor to settle before releasing the session lease.
   * Returns `409 INVALID_PHASE` when already `failed`, keeping the error unchanged.
   */
  async cancelOperation(operationId: string): Promise<CancelOperationResponse> {
    const op = this.requireOperation(operationId);
    if (op.phase === 'cancelled') {
      return {
        operationId,
        phase: 'cancelled',
        appliedSteps: [...op.appliedSteps],
      };
    }
    if (op.sendTriggered || op.phase === 'transmitting' || op.phase === 'transmit_complete') {
      throw new DkCloudOperationError(
        'CANNOT_CANCEL_AFTER_TRANSMIT',
        `Operation ${operationId} cannot be cancelled after transmit has started.`,
      );
    }
    if (op.terminalStatus !== null) {
      throw new DkCloudOperationError(
        'INVALID_PHASE',
        `Operation ${operationId} is already in phase ${op.phase}.`,
      );
    }

    this.requestStop(op, 'cancel');
    this.clearWaitingTimer(op);
    if (op.work !== null) {
      await op.work;
    }
    if (op.sendTriggered) {
      throw new DkCloudOperationError(
        'CANNOT_CANCEL_AFTER_TRANSMIT',
        `Operation ${operationId} cannot be cancelled after transmit has started.`,
      );
    }
    if (op.terminalStatus === null) {
      this.settle(op, { kind: 'cancelled' }, 'reuse');
    } else if (op.phase === 'failed') {
      throw new DkCloudOperationError(
        'INVALID_PHASE',
        `Operation ${operationId} is already in phase ${op.phase}.`,
      );
    }
    return {
      operationId,
      phase: 'cancelled',
      appliedSteps: [...op.appliedSteps],
    };
  }

  /** Returns the current operation status snapshot. */
  getOperation(operationId: string): SidecarOperationState {
    const op = this.requireOperation(operationId);
    return {
      operationId: op.operationId,
      phase: op.phase,
      progress: {
        completed: op.progress.completed,
        total: op.progress.total,
        ...(op.progress.skipped > 0 ? { skipped: op.progress.skipped } : {}),
        ...(op.progress.currentStep !== undefined ? { currentStep: op.progress.currentStep } : {}),
      },
      appliedSteps: [...op.appliedSteps],
      dataCommSessionId: op.dataCommSessionId,
      sendTriggered: op.sendTriggered,
      activeSendSlots: [...op.activeSendSlots],
      terminalStatus: op.terminalStatus,
      error: op.error !== null ? { ...op.error } : null,
    };
  }

  /** Returns the stored `preflight` or `applied` full portal projection. */
  getProjection(operationId: string, phase: 'preflight' | 'applied'): OperationProjectionResponse {
    const op = this.requireOperation(operationId);
    const stored = phase === 'preflight' ? op.preflightProjection : op.appliedProjection;
    if (stored === null) {
      throw new DkCloudOperationError(
        'PROJECTION_NOT_READY',
        `Projection for phase ${phase} is not available yet for operation ${operationId}.`,
      );
    }
    return {
      operationId,
      phase,
      fetchedAt: stored.fetchedAt,
      projection: stored.projection,
    };
  }

  /** Waits for all currently active background work promises to settle. */
  async waitForIdle(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const op of this.operations.values()) {
      if (op.work !== null) {
        pending.push(op.work);
      }
    }
    await Promise.allSettled(pending);
  }

  /**
   * Refuses new commands with `SIDECAR_BUSY`, signals stop to all operations, settles idle
   * waiting operations immediately so queued admissions unblock without waiting on leases,
   * then awaits running work.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const ops = [...this.operations.values()];
    for (const op of ops) {
      this.clearWaitingTimer(op);
      this.clearEvictionTimer(op);
      this.requestStop(op, 'shutdown');
    }

    const shutdownError = new DkCloudBusyError('Sidecar is shutting down.');
    for (const op of ops) {
      if (op.work === null && op.terminalStatus === null) {
        this.settle(op, { kind: 'failed', error: shutdownError }, 'reuse');
      }
    }

    await this.waitForIdle();
  }

  private assertNotShuttingDown(): void {
    if (this.shuttingDown) {
      throw new DkCloudBusyError('Sidecar is shutting down.');
    }
  }

  private assertMatchingBinding(op: OperationRecord<TSession>, binding: GateBinding): void {
    if (!bindingsEqual(op.binding, binding)) {
      throw new DkCloudOperationError(
        'BINDING_MISMATCH',
        `Operation ${op.operationId} binding does not match the preflight gate.`,
      );
    }
  }

  private requireOperation(operationId: string): OperationRecord<TSession> {
    const existing = this.operations.get(operationId);
    if (existing !== undefined) {
      this.settleIfExpired(existing);
      this.evictIfRetentionElapsed(existing);
    }
    const op = this.operations.get(operationId);
    if (op === undefined) {
      throw new DkCloudOperationError('OPERATION_NOT_FOUND', `Operation ${operationId} not found.`);
    }
    return op;
  }

  private requestStop(op: OperationRecord<TSession>, reason: StopReason): void {
    if (op.stopReason === null) {
      op.stopReason = reason;
      op.stopController.abort(reason);
    }
  }

  private isCancelRequested(op: OperationRecord<TSession>): boolean {
    return op.stopReason === 'cancel';
  }

  private resolveAdmitted(op: OperationRecord<TSession>): void {
    if (op.admittedSettled) {
      return;
    }
    op.admittedSettled = true;
    op.admitted.resolve();
  }

  private rejectAdmitted(op: OperationRecord<TSession>, error: unknown): void {
    if (op.admittedSettled) {
      return;
    }
    op.admittedSettled = true;
    op.admitted.reject(error);
  }

  private checkHash(op: OperationRecord<TSession>, command: OperationCommand, hash: string): void {
    const recorded = op.commands[command];
    if (recorded === undefined) {
      return;
    }
    const expectedBuf = Buffer.from(recorded, 'utf8');
    const actualBuf = Buffer.from(hash, 'utf8');
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      throw new DkCloudOperationError(
        'OPERATION_PAYLOAD_MISMATCH',
        `Payload for (${op.operationId}, ${command}) does not match the initial request.`,
      );
    }
  }

  private checkCommandIdempotency(
    op: OperationRecord<TSession>,
    command: OperationCommand,
    hash: string,
  ): OperationAcceptedResponse | null {
    const recorded = op.commands[command];
    if (recorded === undefined) {
      return null;
    }
    this.checkHash(op, command, hash);
    return { operationId: op.operationId, phase: op.phase };
  }

  private launchWork(op: OperationRecord<TSession>, run: () => Promise<void>): void {
    const work = run().finally(() => {
      if (op.work !== work) {
        return;
      }
      op.work = null;
      if (
        !this.shuttingDown &&
        !this.isCancelRequested(op) &&
        op.terminalStatus === null &&
        (op.phase === 'preflight_ready' || op.phase === 'applied')
      ) {
        this.armWaitingTimer(op);
      }
    });
    op.work = work;
  }

  private assertBeforeDeadline(deadlineAt: number, message: string): void {
    if (this.now() >= deadlineAt) {
      throw new DkCloudTimeoutError(message);
    }
  }

  private dropProjections(op: OperationRecord<TSession>): void {
    op.preflightProjection = null;
    op.appliedProjection = null;
  }

  private clearWaitingTimer(op: OperationRecord<TSession>): void {
    if (op.waitingTimer !== null) {
      clearTimeout(op.waitingTimer);
      op.waitingTimer = null;
    }
  }

  private clearEvictionTimer(op: OperationRecord<TSession>): void {
    if (op.evictionTimer !== null) {
      clearTimeout(op.evictionTimer);
      op.evictionTimer = null;
    }
  }

  private armWaitingTimer(op: OperationRecord<TSession>): void {
    this.clearWaitingTimer(op);
    if (this.shuttingDown || op.terminalStatus !== null) {
      return;
    }
    const remainingMs = op.phaseDeadlineAt - this.now();
    if (remainingMs <= 0) {
      this.settleIfExpired(op);
      return;
    }
    const delayMs = Math.min(remainingMs, MAX_TIMER_DELAY_MS);
    op.waitingTimer = setTimeout(() => {
      op.waitingTimer = null;
      if (!this.settleIfExpired(op)) {
        this.armWaitingTimer(op);
      }
    }, delayMs);
    op.waitingTimer.unref();
  }

  private armEvictionTimer(op: OperationRecord<TSession>): void {
    this.clearEvictionTimer(op);
    if (this.shuttingDown || op.terminalAt === null || this.retentionMs < 0) {
      return;
    }
    const remainingMs = Math.max(0, op.terminalAt + this.retentionMs - this.now());
    const delayMs = Math.min(remainingMs, MAX_TIMER_DELAY_MS);
    op.evictionTimer = setTimeout(() => {
      op.evictionTimer = null;
      this.evictIfRetentionElapsed(op);
      if (this.operations.has(op.operationId)) {
        this.armEvictionTimer(op);
      }
    }, delayMs);
    op.evictionTimer.unref();
  }

  private settle(
    op: OperationRecord<TSession>,
    outcome: OperationOutcome,
    disposition: LeaseDisposition,
  ): void {
    if (op.terminalStatus !== null) {
      return;
    }
    this.clearWaitingTimer(op);
    if (outcome.kind === 'completed') {
      op.phase = 'transmit_complete';
      op.terminalStatus = 'completed';
      op.error = null;
    } else if (outcome.kind === 'cancelled') {
      op.phase = 'cancelled';
      op.terminalStatus = 'cancelled';
      op.error = null;
    } else {
      op.phase = 'failed';
      op.terminalStatus = 'failed';
      op.error = toSafeOperationError(outcome.error);
    }
    delete op.progress.currentStep;
    this.dropProjections(op);
    op.terminalAt = this.now();

    const lease = op.lease;
    op.lease = null;
    lease?.release(disposition);

    this.armEvictionTimer(op);
  }

  private settleIfExpired(op: OperationRecord<TSession>): boolean {
    if (
      op.terminalStatus !== null ||
      op.work !== null ||
      (op.phase !== 'preflight_ready' && op.phase !== 'applied')
    ) {
      return false;
    }
    if (this.now() < op.phaseDeadlineAt) {
      return false;
    }
    const error =
      op.appliedSteps.length > 0
        ? new DkCloudOperationError(
            'CLOUD_PARTIAL_APPLY',
            'Operation expired with partial portal writes.',
            { appliedStepCount: op.appliedSteps.length },
          )
        : new DkCloudTimeoutError('Waiting operation lease expired.');
    this.settle(op, { kind: 'failed', error }, 'reuse');
    return true;
  }

  private evictIfRetentionElapsed(op: OperationRecord<TSession>): void {
    if (op.terminalAt !== null && this.now() - op.terminalAt >= this.retentionMs) {
      this.clearEvictionTimer(op);
      this.operations.delete(op.operationId);
    }
  }

  private settleIfStopped(op: OperationRecord<TSession>): boolean {
    if (this.isCancelRequested(op)) {
      this.settle(op, { kind: 'cancelled' }, 'reuse');
      return true;
    }
    if (this.shuttingDown) {
      this.settle(
        op,
        { kind: 'failed', error: new DkCloudBusyError('Sidecar is shutting down.') },
        'reuse',
      );
      return true;
    }
    return false;
  }

  private settleFailure(
    op: OperationRecord<TSession>,
    error: unknown,
    disposition: LeaseDisposition,
  ): void {
    if (this.isCancelRequested(op) && !op.sendTriggered) {
      this.settle(op, { kind: 'cancelled' }, disposition);
      return;
    }
    this.settle(op, { kind: 'failed', error }, disposition);
  }

  private requireLeaseSession(op: OperationRecord<TSession>): TSession {
    const session = op.lease?.current() ?? null;
    if (session === null) {
      throw new DkCloudSessionExpiredError(
        `Operation ${op.operationId} session is no longer active.`,
      );
    }
    return session;
  }

  private async executePreflight(
    op: OperationRecord<TSession>,
    credentials: DkCloudCredentials,
    binding: GateBinding,
    deadlineAt: number,
  ): Promise<void> {
    let lease: SessionLease<TSession>;
    try {
      lease = await this.leaseProvider.admit(credentials, {
        deadlineAt,
        signal: op.stopController.signal,
      });
    } catch (error) {
      if (this.isCancelRequested(op)) {
        this.settle(op, { kind: 'cancelled' }, 'reuse');
        this.resolveAdmitted(op);
        return;
      }
      this.operations.delete(op.operationId);
      this.rejectAdmitted(op, error);
      return;
    }

    op.lease = lease;
    if (this.shuttingDown) {
      this.operations.delete(op.operationId);
      const shutdownError = new DkCloudBusyError('Sidecar is shutting down.');
      this.settle(op, { kind: 'failed', error: shutdownError }, 'reuse');
      this.rejectAdmitted(op, shutdownError);
      return;
    }
    if (this.isCancelRequested(op)) {
      this.settle(op, { kind: 'cancelled' }, 'reuse');
      this.resolveAdmitted(op);
      return;
    }
    this.resolveAdmitted(op);

    try {
      this.assertBeforeDeadline(deadlineAt, 'Preflight deadline expired before opening session.');
      const session = await lease.open();
      if (this.settleIfStopped(op)) {
        return;
      }
      this.assertBeforeDeadline(deadlineAt, 'Preflight deadline expired before portal read.');
      const result = await this.backend.readProjection(session, binding, deadlineAt);
      if (this.settleIfStopped(op)) {
        return;
      }
      op.preflightProjection = {
        fetchedAt: result.projection.fetchedAt,
        projection: result.projection,
      };
      op.activeSendSlots = [...result.activeSendSlots];
      op.progress.completed = 1;
      op.phase = 'preflight_ready';
    } catch (error) {
      this.settleFailure(op, error, 'discard');
    }
  }

  private async runPreWriteChecks(
    op: OperationRecord<TSession>,
    session: TSession,
    binding: GateBinding,
    deadlineAt: number,
  ): Promise<void> {
    this.assertBeforeDeadline(deadlineAt, 'Deadline expired before binding recheck.');
    await this.backend.verifyBinding(session, binding, deadlineAt);
    if (this.isCancelRequested(op)) {
      return;
    }
    this.assertBeforeDeadline(deadlineAt, 'Deadline expired before schedule check.');
    const activeSlots = await this.backend.checkActiveSendSlots(
      session,
      binding.entrySystemId,
      deadlineAt,
    );
    op.activeSendSlots = [...activeSlots];
    if (activeSlots.length > 0) {
      throw new DkCloudConflictError(
        `Entry system has active scheduled send slot(s): ${activeSlots.join(', ')}.`,
        { activeSendSlots: activeSlots },
      );
    }
  }

  private async executeApply(
    op: OperationRecord<TSession>,
    binding: GateBinding,
    steps: CloudStep[],
    deadlineAt: number,
  ): Promise<void> {
    try {
      const session = this.requireLeaseSession(op);
      await this.runPreWriteChecks(op, session, binding, deadlineAt);
      if (this.settleIfStopped(op)) {
        return;
      }

      for (const step of steps) {
        if (this.settleIfStopped(op)) {
          return;
        }
        this.assertBeforeDeadline(deadlineAt, `Apply deadline expired before step ${step.stepId}.`);
        op.progress.currentStep = step.stepId;

        const tracker: { record: AppliedStepRecord | null } = { record: null };

        const status = await this.backend.runApplyStep(session, binding.entrySystemId, step, {
          deadlineAt,
          onDispatch: () => {
            if (tracker.record === null) {
              tracker.record = {
                stepId: step.stepId,
                kind: step.kind,
                status: 'indeterminate',
                at: new Date(this.now()).toISOString(),
              };
              op.appliedSteps.push(tracker.record);
            }
          },
        });

        if (status === 'skipped_idempotent') {
          op.progress.skipped += 1;
        } else if (tracker.record !== null) {
          tracker.record.status = 'applied';
          tracker.record.at = new Date(this.now()).toISOString();
        } else {
          op.appliedSteps.push({
            stepId: step.stepId,
            kind: step.kind,
            status: 'applied',
            at: new Date(this.now()).toISOString(),
          });
        }
        op.progress.completed += 1;
      }

      delete op.progress.currentStep;
      if (this.settleIfStopped(op)) {
        return;
      }
      this.assertBeforeDeadline(deadlineAt, 'Apply deadline expired before post-apply read.');
      const postRead = await this.backend.readProjection(session, binding, deadlineAt);
      if (this.settleIfStopped(op)) {
        return;
      }
      op.appliedProjection = {
        fetchedAt: postRead.projection.fetchedAt,
        projection: postRead.projection,
      };
      op.activeSendSlots = [...postRead.activeSendSlots];
      op.phase = 'applied';
    } catch (error) {
      if (op.appliedSteps.length > 0 && !this.isCancelRequested(op)) {
        const message = error instanceof Error ? error.message : 'Partial apply failure.';
        const reason = error instanceof DkCloudError ? error.code : undefined;
        this.settleFailure(
          op,
          new DkCloudOperationError(
            'CLOUD_PARTIAL_APPLY',
            message,
            {
              appliedStepCount: op.appliedSteps.length,
              ...(op.progress.currentStep !== undefined
                ? { failedStepId: op.progress.currentStep }
                : {}),
              ...(reason !== undefined ? { reason } : {}),
            },
            error,
          ),
          'discard',
        );
        return;
      }
      this.settleFailure(op, error, 'discard');
    }
  }

  private async executeTransmit(
    op: OperationRecord<TSession>,
    binding: GateBinding,
    transferMode: 'delta' | 'full',
    deadlineAt: number,
    settleDeadlineAt: number,
  ): Promise<void> {
    try {
      const session = this.requireLeaseSession(op);
      await this.runPreWriteChecks(op, session, binding, deadlineAt);
      this.assertBeforeDeadline(deadlineAt, 'Transmit deadline expired before triggering send.');

      await this.backend.runTransmit(session, binding.entrySystemId, transferMode, {
        deadlineAt,
        settleDeadlineAt,
        signal: op.stopController.signal,
        onDispatch: () => {
          op.sendTriggered = true;
        },
        onSessionId: (dataCommSessionId) => {
          op.dataCommSessionId = dataCommSessionId;
        },
      });

      op.progress.completed = 1;
      this.settle(op, { kind: 'completed' }, 'reuse');
    } catch (error) {
      this.settleFailure(op, error, 'discard');
    }
  }
}
