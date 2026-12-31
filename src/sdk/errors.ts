/**
 * @module sdk/errors
 * Typed error hierarchy for the DoorKing DK Cloud SDK and internal HTTP sidecar.
 */

/** Options accepted when constructing a {@link DkCloudError}. */
export interface DkCloudErrorOptions {
  /** Machine-readable error code shared across SDK and sidecar boundaries. */
  code: string;
  /** HTTP status code mapped by the sidecar when surfacing this error. */
  statusCode?: number;
  /** Structured metadata attached to the error (must never include secrets). */
  details?: Record<string, unknown>;
  /** Optional underlying cause. */
  cause?: unknown;
}

/**
 * Base error class for all DK Cloud SDK and sidecar failures.
 */
export class DkCloudError extends Error {
  readonly code: string;
  readonly statusCode: number | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(message: string, options: DkCloudErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = options.code;
    this.statusCode = options.statusCode;
    this.details = options.details;
  }
}

/** Authentication against DK Cloud failed or credentials were rejected (401). */
export class DkCloudAuthError extends DkCloudError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super(message, { code: 'AUTH_FAILED', statusCode: 401, details, cause });
  }
}

/** Caller input failed DK Cloud field, format, or exclusivity validation (422). */
export class DkCloudValidationError extends DkCloudError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super(message, { code: 'CLOUD_VALIDATION_ERROR', statusCode: 422, details, cause });
  }
}

/** Sanitized conflict metadata attached to {@link DkCloudConflictError}. */
export interface DkCloudConflictOptions {
  /** Conflict descriptors (must never contain portal IDs, credentials, or raw notes). */
  conflicts?: Record<string, unknown>[];
  /** Active portal send-schedule slot names (e.g. `['A', 'B']`). */
  activeSendSlots?: string[];
  /** Extra non-secret details. */
  details?: Record<string, unknown>;
  /** Optional underlying cause. */
  cause?: unknown;
}

/** Live portal state conflicted with the expected precondition (409). */
export class DkCloudConflictError extends DkCloudError {
  readonly conflicts: Record<string, unknown>[] | undefined;
  readonly activeSendSlots: string[] | undefined;

  constructor(message: string, options: DkCloudConflictOptions = {}) {
    const details: Record<string, unknown> = { ...options.details };
    if (options.conflicts !== undefined) {
      details.conflicts = options.conflicts;
    }
    if (options.activeSendSlots !== undefined) {
      details.activeSendSlots = options.activeSendSlots;
    }
    super(message, {
      code: 'CLOUD_STATE_CONFLICT',
      statusCode: 409,
      details: Object.keys(details).length > 0 ? details : undefined,
      cause: options.cause,
    });
    this.conflicts = options.conflicts;
    this.activeSendSlots = options.activeSendSlots;
  }
}

/** A portal navigation, postback, or phase deadline timed out (504). */
export class DkCloudTimeoutError extends DkCloudError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super(message, { code: 'TIMEOUT', statusCode: 504, details, cause });
  }
}

/** The pooled portal session expired or redirected back to login (401). */
export class DkCloudSessionExpiredError extends DkCloudError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super(message, { code: 'SESSION_EXPIRED', statusCode: 401, details, cause });
  }
}

/** Transport, navigation, or HTTP-level failure communicating with DK Cloud (502). */
export class DkCloudTransportError extends DkCloudError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super(message, { code: 'CLOUD_TRANSPORT_ERROR', statusCode: 502, details, cause });
  }
}

/** A required portal screen, grid, or postback payload was missing or truncated (502). */
export class DkCloudIncompleteReadError extends DkCloudError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super(message, { code: 'CLOUD_INCOMPLETE_READ', statusCode: 502, details, cause });
  }
}

/** The sidecar session pool or per-account lock is saturated (503). */
export class DkCloudBusyError extends DkCloudError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super(message, { code: 'SIDECAR_BUSY', statusCode: 503, details, cause });
  }
}

/** Error codes emitted by staged sidecar operation state transitions. */
export type DkCloudOperationErrorCode =
  | 'VALIDATION_ERROR'
  | 'OPERATION_NOT_FOUND'
  | 'OPERATION_PAYLOAD_MISMATCH'
  | 'INVALID_PHASE'
  | 'CANNOT_CANCEL_AFTER_TRANSMIT'
  | 'PROJECTION_NOT_READY'
  | 'BINDING_MISMATCH'
  | 'CLOUD_PARTIAL_APPLY';

const OPERATION_ERROR_STATUS: Record<DkCloudOperationErrorCode, number> = {
  VALIDATION_ERROR: 400,
  OPERATION_NOT_FOUND: 404,
  OPERATION_PAYLOAD_MISMATCH: 409,
  INVALID_PHASE: 409,
  CANNOT_CANCEL_AFTER_TRANSMIT: 409,
  PROJECTION_NOT_READY: 409,
  BINDING_MISMATCH: 409,
  CLOUD_PARTIAL_APPLY: 502,
};

/** Staged operation lifecycle or state-machine error mapped to its canonical HTTP status. */
export class DkCloudOperationError extends DkCloudError {
  constructor(
    code: DkCloudOperationErrorCode,
    message: string,
    details?: Record<string, unknown>,
    cause?: unknown,
  ) {
    super(message, {
      code,
      statusCode: OPERATION_ERROR_STATUS[code],
      details,
      cause,
    });
  }
}
