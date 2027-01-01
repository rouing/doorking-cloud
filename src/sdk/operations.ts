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
import {
  executeApplyPlan,
  readCardNotes,
  readFullProjection,
  transmitAndSettle,
  type ExecuteApplyPlanOptions,
  type ProjectionDirectoryIndex,
} from './transfer.ts';
import type {
  AppliedStepRecord,
  CancelOperationResponse,
  CardNotesOwnerRequest,
  CardNotesOwnerResult,
  CloudStep,
  DkCloudCredentials,
  EntrySystem,
  GateBinding,
  LeaseRenewalResponse,
  OperationAcceptedResponse,
  OperationCardNotesResponse,
  OperationCommand,
  OperationPhase,
  OperationProjectionResponse,
  PlannedOwnerBefore,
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
  open(signal?: AbortSignal): Promise<TSession>;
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
    options?: {
      signal?: AbortSignal;
      onItemStart?: (itemName: string) => Promise<number> | number;
      onItemComplete?: (itemName: string, completed: number) => void;
    },
  ): Promise<{
    projection: PortalProjection;
    activeSendSlots: string[];
    directoryIndex: ProjectionDirectoryIndex;
  }>;
  readCardNotes(
    session: TSession,
    entrySystemId: string,
    owners: CardNotesOwnerRequest[],
    directoryIndex: ProjectionDirectoryIndex,
    options: {
      deadlineAt: number;
      signal: AbortSignal;
      onGridReadStart?: (label?: string) => Promise<number> | number;
      onGridReadComplete?: () => void;
      onOwnerStart?: (owner: CardNotesOwnerRequest, index: number) => Promise<number> | number;
      onProgress: (completed: number) => void;
    },
  ): Promise<CardNotesOwnerResult[]>;
  runApplyPlan(
    session: TSession,
    entrySystemId: string,
    owners: PlannedOwnerBefore[],
    steps: CloudStep[],
    options: ExecuteApplyPlanOptions,
  ): Promise<void>;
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
  /** Optional non-secret diagnostic logger (numbers and classified status only). */
  onDiagnostic?: (message: string) => void;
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
      entrySystemId,
      deadlineAt !== undefined ? { deadlineAt } : undefined,
    );
    return getActiveSendSlots(sched, entrySystemId);
  },

  readProjection(session, binding, deadlineAt, options) {
    return readFullProjection(session, binding, { deadlineAt, ...options });
  },

  readCardNotes(session, entrySystemId, owners, directoryIndex, options) {
    return readCardNotes(session, entrySystemId, owners, directoryIndex, options);
  },

  runApplyPlan(session, entrySystemId, owners, steps, options) {
    return executeApplyPlan(session, entrySystemId, owners, steps, options);
  },

  runTransmit(session, entrySystemId, transferMode, options) {
    return transmitAndSettle(session, entrySystemId, transferMode, options);
  },
};

type StopReason = 'cancel' | 'shutdown' | 'grant_expired';

type OperationOutcome =
  { kind: 'completed' } | { kind: 'cancelled' } | { kind: 'failed'; error: unknown };

interface StoredProjection {
  fetchedAt: string;
  projection: PortalProjection;
  directoryIndex: ProjectionDirectoryIndex;
}

interface CardNotesJobState {
  hash: string;
  status: 'running' | 'done' | 'failed';
  completed: number;
  total: number;
  owners: CardNotesOwnerResult[] | null;
  error: SidecarOperationError | null;
}

interface OperationRecord<TSession> {
  operationId: string;
  binding: GateBinding;
  transferMode: 'delta' | 'full' | null;
  phase: OperationPhase;
  applyCompleted: boolean;
  progress: {
    completed: number;
    total: number;
    skipped: number;
    currentStep?: string;
  };
  appliedSteps: AppliedStepRecord[];
  dataCommSessionId: string | null;
  sendReceiptId: string | null;
  sessionLog: string | null;
  sendTriggered: boolean;
  activeSendSlots: string[];
  terminalStatus: 'completed' | 'failed' | 'cancelled' | null;
  error: SidecarOperationError | null;
  preflightProjection: StoredProjection | null;
  appliedProjection: StoredProjection | null;
  cardNotes: CardNotesJobState | null;
  commands: Partial<Record<OperationCommand, string>>;
  grantUntil: number;
  /** Handoff-sized limit reserved for directory grid reads (never extends `grantUntil`). */
  gridReadTimeoutMs: number;
  sessionFailed: boolean;
  grantTimer: NodeJS.Timeout | null;
  grantWaiter: PromiseWithResolvers<void> | null;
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

function hashesEqual(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(actual, 'utf8');
  return expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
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
  VALIDATION_ERROR: 'Invalid request payload.',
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
  missing: true,
  phase: true,
  command: true,
  tab: true,
  directoryCode: true,
  deviceNumber: true,
  stillPresent: true,
  actualResidents: true,
  expectedResidents: true,
  actualVendors: true,
  expectedVendors: true,
  actualDevices: true,
  expectedDevices: true,
  sessionLogId: true,
  sessionLogLastLine: true,
  sessionLogMatched: true,
};

const PARTIAL_APPLY_PRESERVED_KEYS = [
  'conflicts',
  'tab',
  'directoryCode',
  'deviceNumber',
  'stillPresent',
  'actualResidents',
  'expectedResidents',
  'actualVendors',
  'expectedVendors',
  'actualDevices',
  'expectedDevices',
] as const;

function collectPreservedPartialDetails(
  rawDetails: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const preserved: Record<string, unknown> = {};
  if (rawDetails === undefined) {
    return preserved;
  }
  for (const key of PARTIAL_APPLY_PRESERVED_KEYS) {
    if (rawDetails[key] !== undefined) {
      preserved[key] = rawDetails[key];
    }
  }
  return preserved;
}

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
  private readonly onDiagnostic: ((message: string) => void) | undefined;
  private readonly operations = new Map<string, OperationRecord<TSession>>();
  private shuttingDown = false;

  constructor(options: OperationManagerOptions<TSession>) {
    this.leaseProvider = options.leaseProvider;
    this.backend = options.backend;
    this.now = options.now ?? (() => Date.now());
    this.retentionMs = options.retentionMs ?? DEFAULT_OPERATION_RETENTION_MS;
    this.onDiagnostic = options.onDiagnostic;
  }

  /**
   * Reserves lock and slot capacity before returning `202`, then runs `preflight`.
   * Requires `gridReadTimeoutMs` explicitly and refuses immediately if `grantUntil`
   * leaves less room than one grid read needs.
   * On busy admission, removes the record so the operation ID may be retried cleanly.
   * On cancel during admission, settles `cancelled`, keeps the record, and returns `202` with `phase: 'cancelled'`.
   */
  async startPreflight(
    operationId: string,
    credentials: DkCloudCredentials,
    binding: GateBinding,
    gridReadTimeoutMs: number,
    grantUntil: number,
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
          return {
            operationId,
            phase: current.phase,
            applyCompleted: current.applyCompleted,
            appliedSteps: [...current.appliedSteps],
          };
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

    if (grantUntil - this.now() < gridReadTimeoutMs) {
      throw new DkCloudOperationError(
        'VALIDATION_ERROR',
        `grantUntil must leave at least gridReadTimeoutMs (${gridReadTimeoutMs}ms).`,
        { command: 'preflight', min: gridReadTimeoutMs },
      );
    }

    const op: OperationRecord<TSession> = {
      operationId,
      binding: normalizedBinding,
      transferMode: null,
      phase: 'preflight',
      applyCompleted: false,
      progress: { completed: 0, total: 1, skipped: 0 },
      appliedSteps: [],
      dataCommSessionId: null,
      sendReceiptId: null,
      sessionLog: null,
      sendTriggered: false,
      activeSendSlots: [],
      terminalStatus: null,
      error: null,
      preflightProjection: null,
      appliedProjection: null,
      cardNotes: null,
      commands: { preflight: hash },
      grantUntil,
      gridReadTimeoutMs,
      sessionFailed: false,
      grantTimer: null,
      grantWaiter: null,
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
    this.armGrantTimer(op);

    this.launchWork(op, () => this.executePreflight(op, credentials, normalizedBinding));
    await op.admitted.promise;
    this.assertNotShuttingDown();
    return {
      operationId,
      phase: op.phase,
      applyCompleted: op.applyCompleted,
      appliedSteps: [...op.appliedSteps],
    };
  }

  /**
   * Monotonically advances `grantUntil` for a non-terminal operation.
   * An earlier or equal value changes nothing and returns the current grant.
   */
  renewLease(operationId: string, grantUntil: number): LeaseRenewalResponse {
    const op = this.requireOperation(operationId);
    if (op.terminalStatus !== null) {
      throw new DkCloudOperationError(
        'INVALID_PHASE',
        `Cannot renew lease for terminal operation ${operationId} in phase ${op.phase}.`,
      );
    }
    this.grantLease(op, grantUntil);
    return {
      operationId: op.operationId,
      phase: op.phase,
      applyCompleted: op.applyCompleted,
      appliedSteps: [...op.appliedSteps],
      grantUntil: op.grantUntil,
    };
  }

  /**
   * Starts (or idempotently repeats) the `apply` stage for `operationId`.
   * Rejects a different binding with `409 BINDING_MISMATCH` before any phase change.
   * `grantUntil` is granted by `api` and never extended by the sidecar itself.
   */
  startApply(
    operationId: string,
    _credentials: DkCloudCredentials,
    binding: GateBinding,
    owners: PlannedOwnerBefore[],
    steps: CloudStep[],
    transferMode: 'delta' | 'full',
    stepTimeoutMs: number,
    grantUntil: number,
  ): OperationAcceptedResponse {
    this.assertNotShuttingDown();
    const op = this.requireOperation(operationId);
    const normalizedBinding = normalizeBinding(binding);
    this.assertMatchingBinding(op, normalizedBinding);

    const hash = hashCommandPayload({
      command: 'apply',
      operationId,
      binding: normalizedBinding,
      transferMode,
      owners,
      steps,
    });
    const repeat = this.checkCommandIdempotency(op, 'apply', hash);
    if (repeat !== null) {
      return repeat;
    }
    if (op.work !== null) {
      throw new DkCloudBusyError(`Operation ${operationId} is busy running another command.`);
    }
    if (op.phase !== 'preflight_ready') {
      throw new DkCloudOperationError(
        'INVALID_PHASE',
        `Cannot apply operation ${operationId} from phase ${op.phase}.`,
      );
    }
    const requiredMs = Math.max(op.gridReadTimeoutMs, stepTimeoutMs);
    if (grantUntil - this.now() < requiredMs) {
      throw new DkCloudOperationError(
        'VALIDATION_ERROR',
        `grantUntil must leave at least max(gridReadTimeoutMs, stepTimeoutMs) (${requiredMs}ms).`,
        { command: 'apply', min: requiredMs },
      );
    }

    op.cardNotes = null;
    op.transferMode = transferMode;
    op.commands.apply = hash;
    this.grantLease(op, grantUntil);
    op.phase = 'applying';
    op.progress = { completed: 0, total: steps.length, skipped: 0 };
    op.error = null;
    this.launchWork(op, () =>
      this.executeApply(op, normalizedBinding, owners, steps, transferMode, stepTimeoutMs),
    );
    return {
      operationId,
      phase: op.phase,
      applyCompleted: op.applyCompleted,
      appliedSteps: [...op.appliedSteps],
    };
  }

  /**
   * Starts (or idempotently repeats) the `transmit` stage for `operationId`.
   * `deadlineAt` gates the `#btnOK` click; `settleDeadlineAt` caps completion polling;
   * `grantUntil` must be `>= settleDeadlineAt`. All three are excluded from idempotency.
   */
  startTransmit(
    operationId: string,
    _credentials: DkCloudCredentials,
    binding: GateBinding,
    transferMode: 'delta' | 'full',
    deadlineAt: number,
    settleDeadlineAt: number,
    grantUntil: number,
  ): OperationAcceptedResponse {
    this.assertNotShuttingDown();
    if (settleDeadlineAt < deadlineAt) {
      throw new DkCloudOperationError(
        'VALIDATION_ERROR',
        'settleDeadlineAt must be >= deadlineAt.',
        { command: 'transmit' },
      );
    }
    if (grantUntil < settleDeadlineAt) {
      throw new DkCloudOperationError(
        'VALIDATION_ERROR',
        'grantUntil must be >= settleDeadlineAt.',
        { command: 'transmit' },
      );
    }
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
    if (op.transferMode !== null && op.transferMode !== transferMode) {
      throw new DkCloudOperationError(
        'OPERATION_PAYLOAD_MISMATCH',
        `Transmit transferMode "${transferMode}" does not match apply transferMode "${op.transferMode}".`,
        { command: 'transmit' },
      );
    }
    if (op.work !== null) {
      throw new DkCloudBusyError(`Operation ${operationId} is busy running another command.`);
    }
    if (op.phase !== 'applied') {
      throw new DkCloudOperationError(
        'INVALID_PHASE',
        `Cannot transmit operation ${operationId} from phase ${op.phase}.`,
      );
    }

    op.cardNotes = null;
    op.commands.transmit = hash;
    this.grantLease(op, grantUntil);
    op.phase = 'transmitting';
    op.progress = { completed: 0, total: 1, skipped: 0 };
    op.error = null;
    this.launchWork(op, () =>
      this.executeTransmit(op, normalizedBinding, transferMode, deadlineAt, settleDeadlineAt),
    );
    return {
      operationId,
      phase: op.phase,
      applyCompleted: op.applyCompleted,
      appliedSteps: [...op.appliedSteps],
    };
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
        applyCompleted: op.applyCompleted,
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
    this.clearGrantTimer(op);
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
      applyCompleted: op.applyCompleted,
      appliedSteps: [...op.appliedSteps],
    };
  }

  /** Returns the current operation status snapshot. */
  getOperation(operationId: string): SidecarOperationState {
    const op = this.requireOperation(operationId);
    return {
      operationId: op.operationId,
      phase: op.phase,
      applyCompleted: op.applyCompleted,
      progress: {
        completed: op.progress.completed,
        total: op.progress.total,
        ...(op.progress.skipped > 0 ? { skipped: op.progress.skipped } : {}),
        ...(op.progress.currentStep !== undefined ? { currentStep: op.progress.currentStep } : {}),
      },
      appliedSteps: [...op.appliedSteps],
      dataCommSessionId: op.dataCommSessionId,
      sendReceiptId: op.sendReceiptId,
      sessionLog: op.sessionLog,
      sendTriggered: op.sendTriggered,
      activeSendSlots: [...op.activeSendSlots],
      terminalStatus: op.terminalStatus,
      grantUntil: op.terminalStatus === null ? op.grantUntil : null,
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

  /**
   * Starts (or idempotently repeats) an async card-notes read under the operation's
   * active lease. `grantUntil` is granted by `api` and never extended by the sidecar itself.
   * Never changes `phase`, `appliedSteps`, or dispatch evidence.
   */
  startCardNotes(
    operationId: string,
    owners: CardNotesOwnerRequest[],
    ownerTimeoutMs: number,
    grantUntil: number,
  ): OperationAcceptedResponse {
    this.assertNotShuttingDown();
    const op = this.requireOperation(operationId);
    if (op.phase !== 'preflight_ready' && op.phase !== 'applied') {
      throw new DkCloudOperationError(
        'INVALID_PHASE',
        `Cannot read card notes for operation ${operationId} from phase ${op.phase}.`,
      );
    }
    const hash = hashCommandPayload({
      command: 'card-notes',
      operationId,
      phase: op.phase,
      owners,
    });
    const sameRequest = op.cardNotes !== null && hashesEqual(op.cardNotes.hash, hash);
    if (sameRequest) {
      return {
        operationId,
        phase: op.phase,
        applyCompleted: op.applyCompleted,
        appliedSteps: [...op.appliedSteps],
      };
    }
    if (op.work !== null) {
      throw new DkCloudBusyError(`Operation ${operationId} is busy running another command.`);
    }
    const requiredMs = Math.max(op.gridReadTimeoutMs, ownerTimeoutMs);
    if (grantUntil - this.now() < requiredMs) {
      throw new DkCloudOperationError(
        'VALIDATION_ERROR',
        `grantUntil must leave at least max(gridReadTimeoutMs, ownerTimeoutMs) (${requiredMs}ms).`,
        { command: 'card-notes', min: requiredMs },
      );
    }
    const session = this.requireLeaseSession(op);

    this.grantLease(op, grantUntil);
    const job: CardNotesJobState = {
      hash,
      status: 'running',
      completed: 0,
      total: owners.length,
      owners: null,
      error: null,
    };
    op.cardNotes = job;
    this.launchWork(op, () => this.executeCardNotes(op, job, session, owners, ownerTimeoutMs));
    return {
      operationId,
      phase: op.phase,
      applyCompleted: op.applyCompleted,
      appliedSteps: [...op.appliedSteps],
    };
  }

  /** Returns the current async card-notes job status and owners (only when `done`). */
  getCardNotes(operationId: string): OperationCardNotesResponse {
    const op = this.requireOperation(operationId);
    const job = op.cardNotes;
    if (job === null || (op.terminalStatus !== null && job.status === 'done')) {
      throw new DkCloudOperationError(
        'PROJECTION_NOT_READY',
        `Card notes are not available for operation ${operationId}.`,
      );
    }
    return {
      operationId: op.operationId,
      phase: op.phase,
      applyCompleted: op.applyCompleted,
      appliedSteps: [...op.appliedSteps],
      status: job.status,
      completed: job.completed,
      total: job.total,
      grantUntil: op.terminalStatus === null ? op.grantUntil : null,
      ...(job.status === 'done' && job.owners !== null ? { owners: job.owners } : {}),
      ...(job.status === 'failed' && job.error !== null ? { error: job.error } : {}),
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
      this.clearGrantTimer(op);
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
    const waiter = op.grantWaiter;
    if (waiter !== null) {
      op.grantWaiter = null;
      waiter.resolve();
    }
  }

  private throwIfStopped(op: OperationRecord<TSession>): void {
    if (op.stopReason === 'cancel') {
      throw new DkCloudBusyError('Operation cancelled.');
    }
    if (op.stopReason === 'shutdown') {
      throw new DkCloudBusyError('Sidecar is shutting down.');
    }
    if (op.stopReason === 'grant_expired') {
      throw new DkCloudTimeoutError('Operation grant expired.');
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

  private grantLease(op: OperationRecord<TSession>, targetGrantUntil: number): void {
    if (targetGrantUntil > op.grantUntil) {
      op.grantUntil = targetGrantUntil;
      const waiter = op.grantWaiter;
      if (waiter !== null) {
        op.grantWaiter = null;
        waiter.resolve();
      }
      if (op.terminalStatus === null) {
        this.armGrantTimer(op);
      }
    }
  }

  private async waitForGrantFit(
    op: OperationRecord<TSession>,
    limitMs: number,
    label: string,
  ): Promise<number> {
    while (true) {
      this.throwIfStopped(op);
      const now = this.now();
      if (now >= op.grantUntil) {
        this.requestStop(op, 'grant_expired');
        throw new DkCloudTimeoutError(`Grant expired before ${label}.`);
      }
      const candidate = now + limitMs;
      if (candidate <= op.grantUntil) {
        return candidate;
      }
      const waiter = Promise.withResolvers<void>();
      op.grantWaiter = waiter;
      const onAbort = (): void => {
        if (op.grantWaiter === waiter) {
          op.grantWaiter = null;
        }
        waiter.resolve();
      };
      op.stopController.signal.addEventListener('abort', onAbort, { once: true });
      try {
        await waiter.promise;
      } finally {
        op.stopController.signal.removeEventListener('abort', onAbort);
        if (op.grantWaiter === waiter) {
          op.grantWaiter = null;
        }
      }
    }
  }

  private checkHash(op: OperationRecord<TSession>, command: OperationCommand, hash: string): void {
    const recorded = op.commands[command];
    if (recorded === undefined) {
      return;
    }
    if (!hashesEqual(recorded, hash)) {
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
    return {
      operationId: op.operationId,
      phase: op.phase,
      applyCompleted: op.applyCompleted,
      appliedSteps: [...op.appliedSteps],
    };
  }

  private launchWork(op: OperationRecord<TSession>, run: () => Promise<void>): void {
    const work = run().finally(() => {
      if (op.work !== work) {
        return;
      }
      op.work = null;
      if (!this.settleIfStopped(op) && op.terminalStatus === null) {
        this.armGrantTimer(op);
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
    if (op.cardNotes !== null) {
      op.cardNotes.owners = null;
    }
  }

  private clearGrantTimer(op: OperationRecord<TSession>): void {
    if (op.grantTimer !== null) {
      clearTimeout(op.grantTimer);
      op.grantTimer = null;
    }
  }

  private clearEvictionTimer(op: OperationRecord<TSession>): void {
    if (op.evictionTimer !== null) {
      clearTimeout(op.evictionTimer);
      op.evictionTimer = null;
    }
  }

  private armGrantTimer(op: OperationRecord<TSession>): void {
    this.clearGrantTimer(op);
    if (this.shuttingDown || op.terminalStatus !== null) {
      return;
    }
    const remainingMs = op.grantUntil - this.now();
    if (remainingMs <= 0) {
      if (op.work === null) {
        this.settleIfExpired(op);
      } else {
        this.requestStop(op, 'grant_expired');
      }
      return;
    }
    const delayMs = Math.min(remainingMs, MAX_TIMER_DELAY_MS);
    op.grantTimer = setTimeout(() => {
      op.grantTimer = null;
      if (op.terminalStatus !== null) {
        return;
      }
      if (this.now() < op.grantUntil) {
        this.armGrantTimer(op);
        return;
      }
      if (op.work === null) {
        this.settleIfExpired(op);
      } else {
        this.requestStop(op, 'grant_expired');
      }
    }, delayMs);
    op.grantTimer.unref();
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
    this.clearGrantTimer(op);
    const waiter = op.grantWaiter;
    if (waiter !== null) {
      op.grantWaiter = null;
      waiter.resolve();
    }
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
    lease?.release(op.sessionFailed ? 'discard' : disposition);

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
    if (this.now() < op.grantUntil) {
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
    if (op.stopReason === 'grant_expired') {
      const error =
        op.appliedSteps.length > 0
          ? new DkCloudOperationError(
              'CLOUD_PARTIAL_APPLY',
              'Operation grant expired with partial portal writes.',
              { appliedStepCount: op.appliedSteps.length },
            )
          : new DkCloudTimeoutError('Operation grant expired.');
      this.settle(op, { kind: 'failed', error }, 'discard');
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
    const settledError =
      op.stopReason === 'grant_expired' && error instanceof DkCloudBusyError
        ? new DkCloudTimeoutError('Operation grant expired.')
        : error;
    this.settle(op, { kind: 'failed', error: settledError }, disposition);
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

  private async executeCardNotes(
    op: OperationRecord<TSession>,
    job: CardNotesJobState,
    session: TSession,
    owners: CardNotesOwnerRequest[],
    ownerTimeoutMs: number,
  ): Promise<void> {
    try {
      const stored = op.phase === 'applied' ? op.appliedProjection : op.preflightProjection;
      if (stored === null) {
        throw new DkCloudOperationError(
          'PROJECTION_NOT_READY',
          `Projection for phase ${op.phase} is not available yet for operation ${op.operationId}.`,
        );
      }
      const result = await this.backend.readCardNotes(
        session,
        op.binding.entrySystemId,
        owners,
        stored.directoryIndex,
        {
          deadlineAt: op.grantUntil,
          signal: op.stopController.signal,
          onGridReadStart: async (label?: string) => {
            const stage = label ?? 'directory';
            const deadlineAt = await this.waitForGrantFit(
              op,
              op.gridReadTimeoutMs,
              `card-notes ${stage} grid read`,
            );
            op.progress.currentStep = `card_notes:${stage}`;
            return deadlineAt;
          },
          onGridReadComplete: () => {
            delete op.progress.currentStep;
          },
          onOwnerStart: (owner) =>
            this.waitForGrantFit(op, ownerTimeoutMs, `card-notes owner ${owner.directoryCode}`),
          onProgress: (completed) => {
            job.completed = completed;
          },
        },
      );
      if (this.settleIfStopped(op)) {
        job.status = 'failed';
        job.owners = null;
        job.error = toSafeOperationError(
          op.stopReason === 'grant_expired'
            ? new DkCloudTimeoutError('Operation grant expired.')
            : new DkCloudBusyError('Card notes read stopped.'),
        );
        return;
      }
      job.status = 'done';
      job.completed = result.length;
      job.owners = result;
      job.error = null;
    } catch (error) {
      if (!this.isCancelRequested(op) && !this.shuttingDown) {
        op.sessionFailed = true;
      }
      const reportedError =
        op.stopReason === 'grant_expired' && error instanceof DkCloudBusyError
          ? new DkCloudTimeoutError('Operation grant expired.')
          : error;
      this.settleIfStopped(op);
      job.status = 'failed';
      job.owners = null;
      job.error = toSafeOperationError(reportedError);
    }
  }

  private async executePreflight(
    op: OperationRecord<TSession>,
    credentials: DkCloudCredentials,
    binding: GateBinding,
  ): Promise<void> {
    let lease: SessionLease<TSession>;
    try {
      lease = await this.leaseProvider.admit(credentials, {
        deadlineAt: op.grantUntil,
        signal: op.stopController.signal,
      });
    } catch (error) {
      this.clearGrantTimer(op);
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
      this.clearGrantTimer(op);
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
      this.assertBeforeDeadline(op.grantUntil, 'Preflight grant expired before opening session.');
      const session = await lease.open(op.stopController.signal);
      if (this.settleIfStopped(op)) {
        return;
      }
      const firstDeadlineAt = await this.waitForGrantFit(
        op,
        op.gridReadTimeoutMs,
        'preflight read',
      );
      const result = await this.backend.readProjection(session, binding, firstDeadlineAt, {
        signal: op.stopController.signal,
        onItemStart: async (itemName) => {
          const itemDeadlineAt = await this.waitForGrantFit(
            op,
            op.gridReadTimeoutMs,
            `preflight ${itemName}`,
          );
          op.progress.currentStep = itemName;
          return itemDeadlineAt;
        },
        onItemComplete: (_itemName, completed) => {
          op.progress.completed = completed;
          if (completed > op.progress.total) {
            op.progress.total = completed;
          }
        },
      });
      if (this.settleIfStopped(op)) {
        return;
      }
      delete op.progress.currentStep;
      op.preflightProjection = {
        fetchedAt: result.projection.fetchedAt,
        projection: result.projection,
        directoryIndex: result.directoryIndex,
      };
      op.activeSendSlots = [...result.activeSendSlots];
      if (op.progress.completed < 1) {
        op.progress.completed = 1;
      }
      op.progress.total = op.progress.completed;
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
    owners: PlannedOwnerBefore[],
    steps: CloudStep[],
    transferMode: 'delta' | 'full',
    stepTimeoutMs: number,
  ): Promise<void> {
    try {
      const session = this.requireLeaseSession(op);
      const checkDeadlineAt = await this.waitForGrantFit(
        op,
        stepTimeoutMs,
        'apply pre-write checks',
      );
      await this.runPreWriteChecks(op, session, binding, checkDeadlineAt);
      if (this.settleIfStopped(op)) {
        return;
      }

      if (op.preflightProjection === null) {
        throw new DkCloudOperationError(
          'PROJECTION_NOT_READY',
          `Preflight projection is not available yet for operation ${op.operationId}.`,
        );
      }
      const activeStepIndices = new Map<string, number>();
      await this.backend.runApplyPlan(session, binding.entrySystemId, owners, steps, {
        transferMode,
        deadlineAt: op.grantUntil,
        stepTimeoutMs,
        expectedDirectory: op.preflightProjection.directoryIndex,
        signal: op.stopController.signal,
        onGridReadStart: async (label?: string) => {
          const stage = label ?? 'read_directory';
          const gridDeadlineAt = await this.waitForGrantFit(
            op,
            op.gridReadTimeoutMs,
            `apply ${stage}`,
          );
          op.progress.currentStep = stage;
          return gridDeadlineAt;
        },
        onGridReadComplete: () => {
          delete op.progress.currentStep;
        },
        onStepStart: async (step) => {
          op.progress.currentStep = step.stepId;
          return this.waitForGrantFit(op, stepTimeoutMs, `step ${step.stepId}`);
        },
        onDispatch: (step) => {
          if (!activeStepIndices.has(step.stepId)) {
            const record: AppliedStepRecord = {
              stepId: step.stepId,
              kind: step.kind,
              status: 'indeterminate',
              at: new Date(this.now()).toISOString(),
            };
            activeStepIndices.set(step.stepId, op.appliedSteps.length);
            op.appliedSteps.push(record);
          }
        },
        onStepComplete: (step, status) => {
          const idx = activeStepIndices.get(step.stepId);
          const existing = idx !== undefined ? op.appliedSteps[idx] : undefined;
          if (status === 'skipped_idempotent') {
            op.progress.skipped += 1;
          } else if (idx !== undefined && existing !== undefined) {
            op.appliedSteps[idx] = {
              stepId: existing.stepId,
              kind: existing.kind,
              status: 'applied',
              at: new Date(this.now()).toISOString(),
            };
          } else {
            op.appliedSteps.push({
              stepId: step.stepId,
              kind: step.kind,
              status: 'applied',
              at: new Date(this.now()).toISOString(),
            });
          }
          op.progress.completed += 1;
        },
      });

      op.applyCompleted = true;
      delete op.progress.currentStep;
      if (this.settleIfStopped(op)) {
        return;
      }
      const postReadDeadlineAt = await this.waitForGrantFit(
        op,
        op.gridReadTimeoutMs,
        'post-apply read',
      );
      const postRead = await this.backend.readProjection(session, binding, postReadDeadlineAt, {
        signal: op.stopController.signal,
        onItemStart: async (itemName) => {
          const itemDeadlineAt = await this.waitForGrantFit(
            op,
            op.gridReadTimeoutMs,
            `post-apply ${itemName}`,
          );
          op.progress.currentStep = `post_apply:${itemName}`;
          return itemDeadlineAt;
        },
      });
      if (this.settleIfStopped(op)) {
        return;
      }
      delete op.progress.currentStep;
      op.appliedProjection = {
        fetchedAt: postRead.projection.fetchedAt,
        projection: postRead.projection,
        directoryIndex: postRead.directoryIndex,
      };
      op.activeSendSlots = [...postRead.activeSendSlots];
      op.phase = 'applied';
    } catch (error) {
      if (op.appliedSteps.length > 0 && !this.isCancelRequested(op)) {
        const message = error instanceof Error ? error.message : 'Partial apply failure.';
        const rawDetails = error instanceof DkCloudError ? error.details : undefined;
        const preservedDetails = collectPreservedPartialDetails(rawDetails);
        const rawReason = rawDetails?.reason;
        const reason =
          typeof rawReason === 'string' && rawReason.trim() !== ''
            ? rawReason
            : error instanceof DkCloudError
              ? error.code
              : undefined;
        this.settleFailure(
          op,
          new DkCloudOperationError(
            'CLOUD_PARTIAL_APPLY',
            message,
            {
              ...preservedDetails,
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
        onSendAccepted: (receiptId) => {
          op.sendReceiptId = receiptId !== '' ? receiptId : null;
        },
        onSessionId: (sessionLogId) => {
          op.dataCommSessionId = sessionLogId;
        },
        onSessionLog: (logText) => {
          op.sessionLog = logText;
        },
        onSessionLogStatus: (event, info) => {
          const rawId = info.sessionLogId;
          const safeSessionLogId =
            rawId.length <= 18 &&
            /^[\d-]+$/.test(rawId) &&
            !rawId.startsWith('-') &&
            !rawId.endsWith('-') &&
            !rawId.includes('--')
              ? rawId
              : 'non-numeric';
          this.onDiagnostic?.(
            `dk-cloud sessionLog event=${event} sessionLogId=${safeSessionLogId} status=${info.status} rows=${info.rows} elapsedS=${info.elapsedS}`,
          );
        },
      });

      op.progress.completed = 1;
      this.settle(op, { kind: 'completed' }, 'reuse');
    } catch (error) {
      this.settleFailure(op, error, 'discard');
    }
  }
}
