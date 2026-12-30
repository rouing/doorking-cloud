/**
 * @module server/routes
 * Fastify 5 route registrations and Zod 4 strict schemas for the internal DK Cloud sidecar API.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { OperationManager } from '../sdk/operations.ts';
import type {
  CloudStep,
  DiscoverEntrySystem,
  DiscoverResponse,
  EntrySystem,
  SidecarHealthResponse,
} from '../sdk/types.ts';
import { verifyInternalToken } from './auth.ts';
import type { ManagedSession, SessionPool } from './session-pool.ts';

/** Dependencies injected into {@link registerSidecarRoutes}. */
export interface SidecarRouteDeps<TSession extends ManagedSession> {
  token: string;
  startedAt: number;
  sessionPool: SessionPool<TSession>;
  operationManager: OperationManager<TSession>;
  discoverSystems: (session: TSession) => Promise<EntrySystem[]>;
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

const deadlineAtSchema = z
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

const stagedResidentInputSchema = z.strictObject({
  name: z.string().optional(),
  hide: z.boolean().optional(),
  areaCode: z.string().optional(),
  phone: z.string().optional(),
  directoryCode: z.string().optional(),
  entryCode: z.string().optional(),
  securityLevel: z.string().optional(),
  elevatorRefno: z.union([z.string(), z.number()]).optional(),
  notes: z.string().optional(),
});

const stagedVendorInputSchema = z.strictObject({
  name: z.string().optional(),
  directoryCode: z.string().optional(),
  entryCode: z.string().optional(),
  securityLevel: z.string().optional(),
  elevatorRefno: z.union([z.string(), z.number()]).optional(),
  notes: z.string().optional(),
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
  cards: z.array(z.string()),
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
  cards: z.array(z.string()),
});

const ownerCardsBeforeSchema = z.strictObject({
  cards: z.array(z.string()),
});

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

const relaysExpectedBeforeSchema = z.strictObject({
  relays: z.array(
    z.strictObject({
      index: z.number().int().min(0).max(18),
      header: z.string(),
      holdOpen: z.boolean(),
      description: z.string(),
      time: z.string(),
    }),
  ),
  tracker1Available: z.boolean().optional(),
  tracker1Enabled: z.boolean(),
  tracker2Available: z.boolean().optional(),
  tracker2Enabled: z.boolean(),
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

const cloudStepSchema: z.ZodType<CloudStep> = z.discriminatedUnion('kind', [
  z.strictObject({
    ...stepBaseShape,
    kind: z.literal('delete_resident'),
    directoryCode: z.string(),
    expectedBefore: residentBeforeSchema,
  }),
  z.strictObject({
    ...stepBaseShape,
    kind: z.literal('delete_vendor'),
    directoryCode: z.string(),
    expectedBefore: vendorBeforeSchema,
  }),
  z.strictObject({
    ...stepBaseShape,
    kind: z.literal('add_resident'),
    data: stagedResidentInputSchema,
    expectedBefore: z.null(),
  }),
  z.strictObject({
    ...stepBaseShape,
    kind: z.literal('add_vendor'),
    data: stagedVendorInputSchema,
    expectedBefore: z.null(),
  }),
  z.strictObject({
    ...stepBaseShape,
    kind: z.literal('update_resident'),
    directoryCode: z.string(),
    data: stagedResidentInputSchema,
    expectedBefore: residentBeforeSchema,
  }),
  z.strictObject({
    ...stepBaseShape,
    kind: z.literal('update_vendor'),
    directoryCode: z.string(),
    data: stagedVendorInputSchema,
    expectedBefore: vendorBeforeSchema,
  }),
  z.strictObject({
    ...stepBaseShape,
    kind: z.literal('delete_device'),
    tab: z.enum(['resident', 'vendor']),
    directoryCode: z.string(),
    device: z.string(),
    expectedBefore: ownerCardsBeforeSchema,
  }),
  z.strictObject({
    ...stepBaseShape,
    kind: z.literal('add_device'),
    tab: z.enum(['resident', 'vendor']),
    directoryCode: z.string(),
    data: deviceInputSchema,
    expectedBefore: ownerCardsBeforeSchema,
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
  }),
  z.strictObject({
    ...stepBaseShape,
    kind: z.literal('update_security_level'),
    config: securityLevelConfigSchema,
    expectedBefore: securityLevelConfigSchema,
  }),
  z.strictObject({
    ...stepBaseShape,
    kind: z.literal('update_anti_pass_back'),
    config: antiPassBackUpdateSchema,
    expectedBefore: antiPassBackConfigSchema,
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
  }),
  z.strictObject({
    ...stepBaseShape,
    kind: z.literal('update_elevator_references'),
    references: z.array(elevatorReferenceEntrySchema),
    expectedBefore: z.array(elevatorReferenceEntrySchema),
  }),
]);

const discoverBodySchema = z.strictObject({
  credentials: credentialsSchema,
});

const preflightBodySchema = z.strictObject({
  operationId: operationIdSchema,
  credentials: credentialsSchema,
  binding: bindingSchema,
  deadlineAt: deadlineAtSchema,
});

const applyBodySchema = z.strictObject({
  credentials: credentialsSchema,
  binding: bindingSchema,
  steps: z.array(cloudStepSchema),
  deadlineAt: deadlineAtSchema,
});

const transmitBodySchema = z
  .strictObject({
    credentials: credentialsSchema,
    binding: bindingSchema,
    transferMode: z.enum(['delta', 'full']),
    deadlineAt: deadlineAtSchema,
    settleDeadlineAt: deadlineAtSchema,
  })
  .refine((data) => data.settleDeadlineAt >= data.deadlineAt, {
    message: 'settleDeadlineAt must be greater than or equal to deadlineAt.',
    path: ['settleDeadlineAt'],
  });

const operationParamsSchema = z.strictObject({
  id: operationIdSchema,
});

const projectionQuerySchema = z.strictObject({
  phase: z.enum(['preflight', 'applied']),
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

function toDiscoverSystem(system: EntrySystem): DiscoverEntrySystem {
  return {
    id: system.id,
    entrySystemName: system.entrySystemName,
    systemPhone: system.systemPhone,
    masterCode: system.masterCode,
    permission: system.permission,
    status: system.status,
  };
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
        return { systems: systems.map(toDiscoverSystem) };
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
          body.deadlineAt,
        );
        await reply.code(202).send(accepted);
      });

      internalApp.post('/operations/:id/apply', async (request, reply) => {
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
          body.steps,
          body.deadlineAt,
        );
        await reply.code(202).send(accepted);
      });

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
