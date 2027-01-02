/**
 * @module server/routes
 * Fastify 5 route registrations and Zod 4 strict schemas for the internal DK Cloud sidecar API.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { STAGED_FLOOR_REGEX } from '../sdk/limits.ts';
import type { OperationManager } from '../sdk/operations.ts';
import { normalizeDirectoryCodeKey } from '../sdk/transfer.ts';
import type {
  CloudStep,
  DiscoverEntrySystem,
  DiscoverResponse,
  PlannedOwnerBefore,
  SidecarHealthResponse,
} from '../sdk/types.ts';
import { verifyInternalToken } from './auth.ts';
import type { ManagedSession, SessionPool } from './session-pool.ts';

/**
 * Per-route JSON body ceiling for `POST /internal/v1/operations/:id/apply` (64 MiB).
 * Covers a worst-case 3,000-entry directory with 25 cards per owner, 80-char notes,
 * and full card rotation steps with headroom (verified in `test/server.test.ts`).
 */
export const MAX_APPLY_BODY_BYTES = 64 * 1024 * 1024;

/** Single `{ status, code }` HTTP error entry declared for a sidecar route. */
export interface RouteErrorEntry {
  status: number;
  code: string;
}

const INTERNAL_BASE_ERRORS: readonly RouteErrorEntry[] = [
  { status: 400, code: 'BAD_REQUEST' },
  { status: 400, code: 'VALIDATION_ERROR' },
  { status: 401, code: 'UNAUTHORIZED' },
  { status: 500, code: 'INTERNAL_ERROR' },
];

const INTERNAL_POST_BODY_ERRORS: readonly RouteErrorEntry[] = [
  ...INTERNAL_BASE_ERRORS,
  { status: 413, code: 'BAD_REQUEST' },
];

/**
 * Authoritative per-route HTTP error table keyed by `"<METHOD> <routeTemplate>"`.
 * Enforced at runtime on every error response when `NODE_ENV === 'test'` (or
 * `assertDeclaredErrors: true`) and exported as `routeErrors` in `test/fixtures/http-contract.json`.
 */
export const ROUTE_ERRORS: Readonly<Record<string, readonly RouteErrorEntry[]>> = {
  'GET /health': [{ status: 500, code: 'INTERNAL_ERROR' }],
  'POST /internal/v1/discover': [
    ...INTERNAL_POST_BODY_ERRORS,
    { status: 401, code: 'AUTH_FAILED' },
    { status: 401, code: 'SESSION_EXPIRED' },
    { status: 409, code: 'CLOUD_STATE_CONFLICT' },
    { status: 422, code: 'CLOUD_VALIDATION_ERROR' },
    { status: 502, code: 'CLOUD_INCOMPLETE_READ' },
    { status: 502, code: 'CLOUD_TRANSPORT_ERROR' },
    { status: 503, code: 'SIDECAR_BUSY' },
    { status: 504, code: 'TIMEOUT' },
  ],
  'POST /internal/v1/operations': [
    ...INTERNAL_POST_BODY_ERRORS,
    { status: 409, code: 'INVALID_PHASE' },
    { status: 409, code: 'OPERATION_PAYLOAD_MISMATCH' },
    { status: 503, code: 'SIDECAR_BUSY' },
  ],
  'POST /internal/v1/operations/:id/lease': [
    ...INTERNAL_POST_BODY_ERRORS,
    { status: 404, code: 'OPERATION_NOT_FOUND' },
    { status: 409, code: 'INVALID_PHASE' },
  ],
  'POST /internal/v1/operations/:id/apply': [
    ...INTERNAL_POST_BODY_ERRORS,
    { status: 404, code: 'OPERATION_NOT_FOUND' },
    { status: 409, code: 'BINDING_MISMATCH' },
    { status: 409, code: 'INVALID_PHASE' },
    { status: 409, code: 'OPERATION_PAYLOAD_MISMATCH' },
    { status: 503, code: 'SIDECAR_BUSY' },
  ],
  'POST /internal/v1/operations/:id/transmit': [
    ...INTERNAL_POST_BODY_ERRORS,
    { status: 404, code: 'OPERATION_NOT_FOUND' },
    { status: 409, code: 'BINDING_MISMATCH' },
    { status: 409, code: 'INVALID_PHASE' },
    { status: 409, code: 'OPERATION_PAYLOAD_MISMATCH' },
    { status: 503, code: 'SIDECAR_BUSY' },
  ],
  'GET /internal/v1/operations/:id': [
    ...INTERNAL_BASE_ERRORS,
    { status: 404, code: 'OPERATION_NOT_FOUND' },
  ],
  'GET /internal/v1/operations/:id/projection': [
    ...INTERNAL_BASE_ERRORS,
    { status: 404, code: 'OPERATION_NOT_FOUND' },
    { status: 409, code: 'PROJECTION_NOT_READY' },
  ],
  'POST /internal/v1/operations/:id/card-notes': [
    ...INTERNAL_POST_BODY_ERRORS,
    { status: 401, code: 'SESSION_EXPIRED' },
    { status: 404, code: 'OPERATION_NOT_FOUND' },
    { status: 409, code: 'INVALID_PHASE' },
    { status: 503, code: 'SIDECAR_BUSY' },
  ],
  'GET /internal/v1/operations/:id/card-notes': [
    ...INTERNAL_BASE_ERRORS,
    { status: 404, code: 'OPERATION_NOT_FOUND' },
    { status: 409, code: 'PROJECTION_NOT_READY' },
  ],
  'POST /internal/v1/operations/:id/cancel': [
    ...INTERNAL_BASE_ERRORS,
    { status: 404, code: 'OPERATION_NOT_FOUND' },
    { status: 409, code: 'CANNOT_CANCEL_AFTER_TRANSMIT' },
    { status: 409, code: 'INVALID_PHASE' },
  ],
};

/** Maximum per-item timeout accepted for `stepTimeoutMs` and `ownerTimeoutMs` (30 min, matching `api`). */
const MAX_ITEM_TIMEOUT_MS = 1_800_000;

/** Dependencies injected into {@link registerSidecarRoutes}. */
export interface SidecarRouteDeps<TSession extends ManagedSession> {
  token: string;
  startedAt: number;
  sessionPool: SessionPool<TSession>;
  operationManager: OperationManager<TSession>;
  discoverSystems: (session: TSession) => Promise<DiscoverEntrySystem[]>;
}

const operationIdSchema = z.string().min(1).max(128);

const credentialsSchema = z.strictObject({
  username: z.string().min(1).max(256),
  password: z.string().min(1).max(256),
});

const bindingSchema = z.strictObject({
  entrySystemId: z.string().regex(/^[0-9]{1,12}$/),
  wirePhone: z.string().min(1).max(64),
  masterCode: z.string().min(1).max(32),
});

const timestampSchema = z
  .union([z.number().int().positive(), z.iso.datetime()])
  .transform((value) => (typeof value === 'number' ? value : Date.parse(value)));

const daysOfWeekSchema = z.strictObject({
  sun: z.boolean(),
  mon: z.boolean(),
  tue: z.boolean(),
  wed: z.boolean(),
  thu: z.boolean(),
  fri: z.boolean(),
  sat: z.boolean(),
});

const boolByIndexSchema = z.record(z.string().regex(/^\d+$/), z.boolean());

const stagedFloorSchema = z.string().regex(STAGED_FLOOR_REGEX);

const stagedResidentInputSchema = z.strictObject({
  name: z.string().optional(),
  hide: z.boolean().optional(),
  areaCode: z.string().optional(),
  phone: z.string().optional(),
  directoryCode: z.string().optional(),
  entryCode: z.string().optional(),
  securityLevel: z.string().optional(),
  floor: stagedFloorSchema.optional(),
  elevatorRefno: z.union([z.string(), z.number()]).optional(),
  notes: z.string().optional(),
});

const stagedVendorInputSchema = z.strictObject({
  name: z.string().optional(),
  directoryCode: z.string().optional(),
  entryCode: z.string().optional(),
  securityLevel: z.string().optional(),
  floor: stagedFloorSchema.optional(),
  elevatorRefno: z.union([z.string(), z.number()]).optional(),
  notes: z.string().optional(),
});

const portalCardSchema = z.strictObject({
  device: z.string().min(1),
  notes: z.string().nullable(),
});

const residentBeforeSchema = z.strictObject({
  fields: z.strictObject({
    name: z.string(),
    hide: z.boolean(),
    areaCode: z.string(),
    phone: z.string(),
    directoryCode: z.string(),
    entryCode: z.string(),
    securityLevel: z.string(),
    floor: z.string(),
    elevatorRefno: z.union([z.string(), z.number()]),
    notes: z.string(),
  }),
  cards: z.array(portalCardSchema),
});

const vendorBeforeSchema = z.strictObject({
  fields: z.strictObject({
    name: z.string(),
    directoryCode: z.string(),
    entryCode: z.string(),
    securityLevel: z.string(),
    floor: z.string(),
    elevatorRefno: z.union([z.string(), z.number()]),
    notes: z.string(),
  }),
  cards: z.array(portalCardSchema),
});

const plannedOwnerBeforeSchema: z.ZodType<PlannedOwnerBefore> = z.discriminatedUnion('tab', [
  z.strictObject({
    tab: z.literal('resident'),
    directoryCode: z.string(),
    before: residentBeforeSchema,
  }),
  z.strictObject({
    tab: z.literal('vendor'),
    directoryCode: z.string(),
    before: vendorBeforeSchema,
  }),
]);

const deviceInputSchema = z.strictObject({
  device: z.string().min(1),
  notes: z.string().optional(),
});

const relayToneConfigSchema = z.strictObject({
  relayIndex: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  momentary: z.string(),
  hold: z.string(),
  release: z.string(),
  hold1Hr: z.string(),
  postal: z.boolean(),
  rotary: z.boolean(),
  entryCodeFrom: z.string(),
  entryCodeTo: z.string(),
});

const relayToneUpdateSchema = z.strictObject({
  relayIndex: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  momentary: z.string().optional(),
  hold: z.string().optional(),
  release: z.string().optional(),
  hold1Hr: z.string().optional(),
  postal: z.boolean().optional(),
  rotary: z.boolean().optional(),
  entryCodeFrom: z.string().optional(),
  entryCodeTo: z.string().optional(),
});

const systemInfoSchema = z.strictObject({
  memory: z.string(),
  talkTime: z.string(),
  digitsInDirCode: z.string(),
  antiPassBackEnabled: z.boolean(),
  serviceType: z.string(),
  modelNumber: z.string(),
  areaCodes: z.string(),
  areaCodesOptions: z.array(z.string()),
  dialFirst: z.string(),
  relays: z.array(relayToneConfigSchema),
  transactionsEnabled: z.boolean(),
  interfaceWith: z.boolean(),
  trackerEnabled: z.boolean(),
  multipleSystems: z.boolean(),
  baudRate: z.string(),
  timeZone: z.string(),
});

const systemInfoUpdateSchema = z.strictObject({
  talkTime: z.string().optional(),
  antiPassBackEnabled: z.boolean().optional(),
  serviceType: z.string().optional(),
  areaCodes: z.string().optional(),
  dialFirst: z.string().optional(),
  relays: z.array(relayToneUpdateSchema).optional(),
  transactionsEnabled: z.boolean().optional(),
  interfaceWith: z.boolean().optional(),
  trackerEnabled: z.boolean().optional(),
  multipleSystems: z.boolean().optional(),
  baudRate: z.string().optional(),
  timeZone: z.string().optional(),
});

const trackerRangesSchema = z.array(z.enum(['tracker1', 'tracker2']));

const relaysExpectedBeforeSchema = z.strictObject({
  relays: z.array(
    z.strictObject({
      index: z.number().int().min(0).max(18),
      header: z.string(),
      description: z.string(),
      time: z.string().optional(),
    }),
  ),
  tracker1Available: z.boolean().optional(),
  tracker1Enabled: z.boolean().optional(),
  tracker2Available: z.boolean().optional(),
  tracker2Enabled: z.boolean().optional(),
});

const holdOpenSlotSchema = z.strictObject({
  slot: z.union([
    z.literal(1),
    z.literal(2),
    z.literal(3),
    z.literal(4),
    z.literal(5),
    z.literal(6),
    z.literal(7),
    z.literal(999),
  ]),
  beginTime: z.string(),
  endTime: z.string(),
  days: daysOfWeekSchema,
  relays: boolByIndexSchema,
});

const securityLevelConfigSchema = z.strictObject({
  level: z.string(),
  timeZone: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  timeZoneLabel: z.string().optional(),
  isHolidayMode: z.boolean().optional(),
  description: z.string(),
  beginTime: z.string(),
  endTime: z.string(),
  days: daysOfWeekSchema,
  relays: boolByIndexSchema,
  floors: z.record(
    z.string().regex(/^\d+$/),
    z.strictObject({
      label: z.string(),
      enabled: z.boolean(),
    }),
  ),
});

const antiPassBackConfigSchema = z.strictObject({
  mode: z.string(),
  modeOptions: z.array(z.string()),
  recordFacilityCounterEvery: z.string(),
  recordFacilityCounterEveryOptions: z.array(z.string()),
  relaysIn: boolByIndexSchema,
  relaysOut: boolByIndexSchema,
  resyncAllDevices: z.boolean(),
  enableResyncList: z.boolean(),
  resyncList: z.tuple([z.string(), z.string(), z.string(), z.string(), z.string()]),
  resetFacilityCounter: z.boolean(),
  facilityCounter: z.string(),
  enableScheduledResyncAll: z.boolean(),
  scheduledResyncDays: daysOfWeekSchema,
  scheduledResyncTime: z.string(),
});

const antiPassBackUpdateSchema = antiPassBackConfigSchema.omit({
  modeOptions: true,
  recordFacilityCounterEveryOptions: true,
});

const facilityCodesConfigSchema = z.strictObject({
  enabled: z.boolean(),
  codes: z.array(z.strictObject({ index: z.number().int(), value: z.string() })),
});

const holidayScheduleConfigSchema = z.strictObject({
  holidaysForSecurityLevels: z.boolean(),
  holidays: z.array(
    z.strictObject({
      seq: z.number().int().min(1).max(32),
      name: z.string(),
      month: z.string(),
      day: z.string(),
    }),
  ),
});

const fourLineTupleSchema = z.tuple([z.string(), z.string(), z.string(), z.string()]);

const systemMessageConfigSchema = z.strictObject({
  mode: z.enum(['Single Line', '8 Line']),
  singleLineMessage: z.string(),
  singleLineInstructions: z.string(),
  eightLineMessages: fourLineTupleSchema,
  eightLineInstructions: fourLineTupleSchema,
});

const systemMessageUpdateSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('Single Line'),
    singleLineMessage: z.string().optional(),
    singleLineInstructions: z.string().optional(),
  }),
  z.strictObject({
    mode: z.literal('8 Line'),
    eightLineMessages: fourLineTupleSchema.optional(),
    eightLineInstructions: fourLineTupleSchema.optional(),
  }),
]);

const relayElevatorMatrixSchema = z.strictObject({
  matrix: z.record(z.string().regex(/^\d+$/), boolByIndexSchema),
});

const elevatorReferenceEntrySchema = z.strictObject({
  index: z.number().int(),
  text: z.string(),
  elevators: boolByIndexSchema,
});

const stepBaseShape = {
  stepId: z.string().min(1).max(128),
};

const cloudStepSchema: z.ZodType<CloudStep> = z
  .discriminatedUnion('kind', [
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('delete_resident'),
      directoryCode: z.string(),
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('delete_vendor'),
      directoryCode: z.string(),
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('add_resident'),
      data: stagedResidentInputSchema,
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('add_vendor'),
      data: stagedVendorInputSchema,
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('update_resident'),
      directoryCode: z.string(),
      data: stagedResidentInputSchema,
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('update_vendor'),
      directoryCode: z.string(),
      data: stagedVendorInputSchema,
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('delete_device'),
      tab: z.enum(['resident', 'vendor']),
      directoryCode: z.string(),
      device: z.string(),
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('add_device'),
      tab: z.enum(['resident', 'vendor']),
      directoryCode: z.string(),
      data: deviceInputSchema,
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('update_system_info'),
      data: systemInfoUpdateSchema,
      expectedBefore: systemInfoSchema,
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('update_relays'),
      relays: z.array(
        z.strictObject({
          index: z.number().int().min(0).max(18),
          time: z.string().optional(),
          holdOpen: z.boolean().optional(),
          description: z.string().optional(),
        }),
      ),
      options: z
        .strictObject({
          tracker1Enabled: z.boolean().optional(),
          tracker2Enabled: z.boolean().optional(),
        })
        .optional(),
      expectedBefore: relaysExpectedBeforeSchema,
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('update_hold_open'),
      slot: holdOpenSlotSchema,
      expectedBefore: z.array(holdOpenSlotSchema),
      toggledTrackerRanges: trackerRangesSchema.optional(),
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('update_security_level'),
      config: securityLevelConfigSchema,
      expectedBefore: securityLevelConfigSchema,
      toggledTrackerRanges: trackerRangesSchema.optional(),
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('update_anti_pass_back'),
      config: antiPassBackUpdateSchema,
      expectedBefore: antiPassBackConfigSchema,
      toggledTrackerRanges: trackerRangesSchema.optional(),
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('update_facility_codes'),
      config: facilityCodesConfigSchema,
      expectedBefore: facilityCodesConfigSchema,
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('update_holidays'),
      config: holidayScheduleConfigSchema,
      expectedBefore: holidayScheduleConfigSchema,
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('update_system_message'),
      config: systemMessageUpdateSchema,
      expectedBefore: systemMessageConfigSchema,
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('update_relay_elevator'),
      config: relayElevatorMatrixSchema,
      expectedBefore: relayElevatorMatrixSchema,
      toggledTrackerRanges: trackerRangesSchema.optional(),
    }),
    z.strictObject({
      ...stepBaseShape,
      kind: z.literal('update_elevator_references'),
      references: z.array(elevatorReferenceEntrySchema),
      expectedBefore: z.array(elevatorReferenceEntrySchema),
    }),
  ])
  .superRefine((step, ctx) => {
    if (
      (step.kind === 'update_resident' || step.kind === 'update_vendor') &&
      step.data.directoryCode !== undefined &&
      normalizeDirectoryCodeKey(step.data.directoryCode) !==
        normalizeDirectoryCodeKey(step.directoryCode)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['data', 'directoryCode'],
        message: `${step.kind} cannot change directoryCode from "${step.directoryCode}" to "${step.data.directoryCode}".`,
      });
    }
    if (
      step.kind === 'update_system_info' &&
      step.data.trackerEnabled !== undefined &&
      Object.entries(step.data).some(
        ([key, value]) => key !== 'trackerEnabled' && value !== undefined,
      )
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['data', 'trackerEnabled'],
        message:
          'Cannot combine trackerEnabled with other SysInfo fields in one update_system_info step.',
      });
    }
  });

const discoverBodySchema = z.strictObject({
  credentials: credentialsSchema,
});

const itemTimeoutMsSchema = z.number().int().positive().max(MAX_ITEM_TIMEOUT_MS);

const preflightBodySchema = z.strictObject({
  operationId: operationIdSchema,
  credentials: credentialsSchema,
  binding: bindingSchema,
  gridReadTimeoutMs: itemTimeoutMsSchema,
  grantUntil: timestampSchema,
});

const leaseBodySchema = z.strictObject({
  grantUntil: timestampSchema,
});

function hasUniqueNormalizedOwners(
  owners: readonly { tab: 'resident' | 'vendor'; directoryCode: string }[],
): boolean {
  const seen = new Set<string>();
  for (const owner of owners) {
    const key = `${owner.tab}:${normalizeDirectoryCodeKey(owner.directoryCode)}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
  }
  return true;
}

const applyBodySchema = z
  .strictObject({
    credentials: credentialsSchema,
    binding: bindingSchema,
    owners: z.array(plannedOwnerBeforeSchema),
    steps: z.array(cloudStepSchema),
    transferMode: z.enum(['delta', 'full']),
    stepTimeoutMs: itemTimeoutMsSchema,
    grantUntil: timestampSchema,
  })
  .refine((data) => hasUniqueNormalizedOwners(data.owners), {
    message: 'Duplicate owners are not allowed.',
    path: ['owners'],
  });

const transmitBodySchema = z
  .strictObject({
    credentials: credentialsSchema,
    binding: bindingSchema,
    transferMode: z.enum(['delta', 'full']),
    deadlineAt: timestampSchema,
    settleDeadlineAt: timestampSchema,
    grantUntil: timestampSchema,
  })
  .refine((data) => data.settleDeadlineAt >= data.deadlineAt, {
    message: 'settleDeadlineAt must be greater than or equal to deadlineAt.',
    path: ['settleDeadlineAt'],
  })
  .refine((data) => data.grantUntil >= data.settleDeadlineAt, {
    message: 'grantUntil must be greater than or equal to settleDeadlineAt.',
    path: ['grantUntil'],
  });

const operationParamsSchema = z.strictObject({
  id: operationIdSchema,
});

const projectionQuerySchema = z.strictObject({
  phase: z.enum(['preflight', 'applied']),
});

const cardNotesOwnerSchema = z.strictObject({
  tab: z.enum(['resident', 'vendor']),
  directoryCode: z.string(),
});

const cardNotesBodySchema = z
  .strictObject({
    owners: z.array(cardNotesOwnerSchema).min(1),
    ownerTimeoutMs: itemTimeoutMsSchema,
    grantUntil: timestampSchema,
  })
  .refine((data) => hasUniqueNormalizedOwners(data.owners), {
    message: 'Duplicate owners are not allowed.',
    path: ['owners'],
  });

function parseOrReply<T>(schema: z.ZodType<T>, input: unknown, reply: FastifyReply): T | null {
  const parsed = schema.safeParse(input);
  if (parsed.success) {
    return parsed.data;
  }
  const issues = parsed.error.issues.map((issue) => ({
    path: issue.path.join('.'),
    code: issue.code,
  }));
  void reply.code(400).send({
    code: 'VALIDATION_ERROR',
    message: 'Invalid request payload.',
    details: { issues },
  });
  return null;
}

/**
 * Registers unauthenticated `GET /health` and token-authenticated `/internal/v1/*` routes.
 */
export function registerSidecarRoutes<TSession extends ManagedSession>(
  app: FastifyInstance,
  deps: SidecarRouteDeps<TSession>,
): void {
  const { token, startedAt, sessionPool, operationManager, discoverSystems } = deps;

  app.get('/health', (): SidecarHealthResponse => {
    const stats = sessionPool.getStats();
    return {
      ok: true,
      uptimeMs: Math.max(0, Date.now() - startedAt),
      activeSessions: stats.activeSessions,
      maxSessions: stats.maxSessions,
      browserConnected: stats.browserConnected,
    };
  });

  app.register(
    (internalApp, _opts, done) => {
      internalApp.addHook('onRequest', async (request, reply) => {
        if (!verifyInternalToken(request.headers['x-internal-token'], token)) {
          await reply.code(401).send({
            code: 'UNAUTHORIZED',
            message: 'Missing or invalid internal token.',
          });
        }
      });

      internalApp.post('/discover', async (request, reply): Promise<DiscoverResponse | void> => {
        const body = parseOrReply(discoverBodySchema, request.body, reply);
        if (body === null) {
          return;
        }
        const systems = await sessionPool.withSession(body.credentials, discoverSystems, {
          allowRelogin: true,
        });
        return { systems };
      });

      internalApp.post('/operations', async (request, reply) => {
        const body = parseOrReply(preflightBodySchema, request.body, reply);
        if (body === null) {
          return;
        }
        const accepted = await operationManager.startPreflight(
          body.operationId,
          body.credentials,
          body.binding,
          body.gridReadTimeoutMs,
          body.grantUntil,
        );
        await reply.code(202).send(accepted);
      });

      internalApp.post('/operations/:id/lease', async (request, reply) => {
        const params = parseOrReply(operationParamsSchema, request.params, reply);
        if (params === null) {
          return;
        }
        const body = parseOrReply(leaseBodySchema, request.body, reply);
        if (body === null) {
          return;
        }
        return operationManager.renewLease(params.id, body.grantUntil);
      });

      internalApp.post(
        '/operations/:id/apply',
        { bodyLimit: MAX_APPLY_BODY_BYTES },
        async (request, reply) => {
          const params = parseOrReply(operationParamsSchema, request.params, reply);
          if (params === null) {
            return;
          }
          const body = parseOrReply(applyBodySchema, request.body, reply);
          if (body === null) {
            return;
          }
          const accepted = operationManager.startApply(
            params.id,
            body.credentials,
            body.binding,
            body.owners,
            body.steps,
            body.transferMode,
            body.stepTimeoutMs,
            body.grantUntil,
          );
          await reply.code(202).send(accepted);
        },
      );

      internalApp.post('/operations/:id/transmit', async (request, reply) => {
        const params = parseOrReply(operationParamsSchema, request.params, reply);
        if (params === null) {
          return;
        }
        const body = parseOrReply(transmitBodySchema, request.body, reply);
        if (body === null) {
          return;
        }
        const accepted = operationManager.startTransmit(
          params.id,
          body.credentials,
          body.binding,
          body.transferMode,
          body.deadlineAt,
          body.settleDeadlineAt,
          body.grantUntil,
        );
        await reply.code(202).send(accepted);
      });

      internalApp.get('/operations/:id', async (request, reply) => {
        const params = parseOrReply(operationParamsSchema, request.params, reply);
        if (params === null) {
          return;
        }
        return operationManager.getOperation(params.id);
      });

      internalApp.get('/operations/:id/projection', async (request, reply) => {
        const params = parseOrReply(operationParamsSchema, request.params, reply);
        if (params === null) {
          return;
        }
        const query = parseOrReply(projectionQuerySchema, request.query, reply);
        if (query === null) {
          return;
        }
        return operationManager.getProjection(params.id, query.phase);
      });

      internalApp.post('/operations/:id/card-notes', async (request, reply) => {
        const params = parseOrReply(operationParamsSchema, request.params, reply);
        if (params === null) {
          return;
        }
        const body = parseOrReply(cardNotesBodySchema, request.body, reply);
        if (body === null) {
          return;
        }
        const accepted = operationManager.startCardNotes(
          params.id,
          body.owners,
          body.ownerTimeoutMs,
          body.grantUntil,
        );
        await reply.code(202).send(accepted);
      });

      internalApp.get('/operations/:id/card-notes', async (request, reply) => {
        const params = parseOrReply(operationParamsSchema, request.params, reply);
        if (params === null) {
          return;
        }
        return operationManager.getCardNotes(params.id);
      });

      internalApp.post('/operations/:id/cancel', async (request, reply) => {
        const params = parseOrReply(operationParamsSchema, request.params, reply);
        if (params === null) {
          return;
        }
        return operationManager.cancelOperation(params.id);
      });

      done();
    },
    { prefix: '/internal/v1' },
  );
}
