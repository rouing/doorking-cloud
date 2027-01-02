import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import {
  DkCloudAuthError,
  DkCloudBusyError,
  DkCloudTimeoutError,
  DkCloudValidationError,
} from '../src/sdk/errors.ts';
import { OperationManager, type OperationBackend } from '../src/sdk/operations.ts';
import type { DoorKingSession } from '../src/sdk/session.ts';
import { executeApplyPlan, type ProjectionDirectoryIndex } from '../src/sdk/transfer.ts';
import type { EntrySystem, GateBinding } from '../src/sdk/types.ts';
import { evaluateEntrySystemAccess } from '../src/sdk/entry-systems.ts';
import { PRODUCTION_PORTAL_CONTRACT } from '../src/sdk/portal-contract.ts';
import type { DiscoverEntrySystem } from '../src/sdk/types.ts';
import { createSidecarApp, createSidecarLoggerOptions } from '../src/server/app.ts';
import { assertValidSidecarToken } from '../src/server/auth.ts';
import { MAX_APPLY_BODY_BYTES } from '../src/server/routes.ts';
import { SessionPool, type ManagedSession, type PoolBrowser } from '../src/server/session-pool.ts';
import { makeProjection } from './fixtures/projection.ts';

const EMPTY_DIRECTORY_INDEX: ProjectionDirectoryIndex = {
  resident: { byCode: new Map(), pageSize: 1 },
  vendor: { byCode: new Map(), pageSize: 1 },
};

const VALID_TOKEN = 'a'.repeat(64);
const WRONG_TOKEN = 'b'.repeat(64);
const SYNTH_PASSWORD = 'super-secret-synth-password';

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

const CREDS = {
  username: 'synth-user',
  password: SYNTH_PASSWORD,
};

const SYSTEM: EntrySystem = {
  id: BINDING.entrySystemId,
  entrySystemName: 'Synthetic Gate',
  contactName: 'Hidden Contact',
  contactPhone: '5550109',
  systemPhone: BINDING.wirePhone,
  masterCode: BINDING.masterCode,
  permission: 'use',
  status: '',
  ownerName: 'Hidden Org',
};
const DISCOVER_SYSTEM: DiscoverEntrySystem = {
  id: SYSTEM.id,
  entrySystemName: SYSTEM.entrySystemName,
  systemPhone: SYSTEM.systemPhone,
  masterCode: SYSTEM.masterCode,
  permission: SYSTEM.permission,
  status: SYSTEM.status,
  ...evaluateEntrySystemAccess(SYSTEM, PRODUCTION_PORTAL_CONTRACT),
};

function createFakeTestServer(
  options: {
    token?: string;
    backendOverrides?: Partial<OperationBackend<ManagedSession>>;
    discoverSystems?: (session: ManagedSession) => Promise<DiscoverEntrySystem[]>;
    captureLogs?: string[];
    maxSessions?: number;
    acquireTimeoutMs?: number;
    now?: () => number;
  } = {},
) {
  const session: ManagedSession = {
    async ensureAuthenticated() {},
    async logout() {},
    async close() {},
  };

  const browser: PoolBrowser<ManagedSession> = {
    isConnected: () => true,
    onDisconnected() {},
    async close() {},
    async login() {
      return session;
    },
  };

  const sessionPool = new SessionPool<ManagedSession>({
    maxSessions: options.maxSessions,
    acquireTimeoutMs: options.acquireTimeoutMs,
    launchBrowser: async () => browser,
  });

  let readCount = 0;
  const backend: OperationBackend<ManagedSession> = {
    async verifyBinding() {
      return SYSTEM;
    },
    async checkActiveSendSlots() {
      return [];
    },
    async readProjection() {
      readCount += 1;
      const label = readCount % 2 === 1 ? 'preflight' : 'applied';
      return {
        projection: makeProjection(label),
        activeSendSlots: [],
        directoryIndex: EMPTY_DIRECTORY_INDEX,
      };
    },
    async readCardNotes(_s, _id, owners, _index, opts) {
      return owners.map((o, i) => {
        opts.onProgress(i + 1);
        return {
          tab: o.tab,
          directoryCode: o.directoryCode,
          cards: [{ device: '12345', notes: 'Gate card' }],
        };
      });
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
      opts.onSessionId('DC-99');
    },
    ...options.backendOverrides,
  };

  const operationManager = new OperationManager<ManagedSession>({
    leaseProvider: sessionPool,
    backend,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  const logger =
    options.captureLogs !== undefined
      ? createSidecarLoggerOptions(
          new Writable({
            write(chunk, _encoding, callback) {
              options.captureLogs?.push(String(chunk));
              callback();
            },
          }),
        )
      : false;

  const app = createSidecarApp<ManagedSession>({
    token: options.token ?? VALID_TOKEN,
    sessionPool,
    operationManager,
    discoverSystems: options.discoverSystems ?? (async () => [DISCOVER_SYSTEM]),
    logger,
  });

  return { app, sessionPool, operationManager };
}

describe('sidecar auth and HTTP server', () => {
  it('refuses startup when CLOUD_SIDECAR_TOKEN is not exact 64-char hex', () => {
    assert.throws(() => assertValidSidecarToken(undefined));
    assert.throws(() => assertValidSidecarToken('short'));
    assert.throws(() => assertValidSidecarToken('z'.repeat(64)));
    assert.throws(() => createFakeTestServer({ token: 'bad-token' }));
    assert.equal(assertValidSidecarToken(VALID_TOKEN), VALID_TOKEN);
  });

  it('serves GET /health unauthenticated and rejects bad X-Internal-Token on /internal/v1/*', async () => {
    const { app, sessionPool } = createFakeTestServer();
    try {
      const health = await app.inject({ method: 'GET', url: '/health' });
      assert.equal(health.statusCode, 200);
      assert.deepEqual(Object.keys(health.json<Record<string, unknown>>()).sort(), [
        'activeSessions',
        'browserConnected',
        'maxSessions',
        'ok',
        'uptimeMs',
      ]);

      for (const badHeaders of [
        {},
        { 'x-internal-token': WRONG_TOKEN },
        { 'x-internal-token': 'not-64-hex' },
      ]) {
        const res = await app.inject({
          method: 'POST',
          url: '/internal/v1/discover',
          headers: badHeaders,
          payload: { credentials: CREDS },
        });
        assert.equal(res.statusCode, 401);
        assert.equal(res.json<{ code: string }>().code, 'UNAUTHORIZED');
      }
    } finally {
      await app.close();
      await sessionPool.shutdown();
    }
  });

  it('runs discover and all 6 /operations* endpoints with idempotency, binding, and cancel checks', async () => {
    const { app, sessionPool, operationManager } = createFakeTestServer();
    const headers = { 'x-internal-token': VALID_TOKEN };
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    const settleDeadlineAt = new Date(Date.now() + 900_000).toISOString();
    const grantUntil = settleDeadlineAt;

    try {
      const discover = await app.inject({
        method: 'POST',
        url: '/internal/v1/discover',
        headers,
        payload: { credentials: CREDS },
      });
      assert.equal(discover.statusCode, 200);
      assert.deepEqual(discover.json(), {
        systems: [
          {
            id: SYSTEM.id,
            entrySystemName: SYSTEM.entrySystemName,
            systemPhone: SYSTEM.systemPhone,
            masterCode: SYSTEM.masterCode,
            permission: SYSTEM.permission,
            status: SYSTEM.status,
            usable: true,
            unusableReason: null,
          },
        ],
      });
      assert.deepEqual(
        evaluateEntrySystemAccess(
          { permission: 'use', status: 'Inactive' },
          PRODUCTION_PORTAL_CONTRACT,
        ),
        { usable: false, unusableReason: 'status' },
      );
      assert.deepEqual(
        evaluateEntrySystemAccess(
          { permission: 'readonly', status: '' },
          PRODUCTION_PORTAL_CONTRACT,
        ),
        { usable: false, unusableReason: 'permission' },
      );

      // BB-1: old deadlineAt field and missing gridReadTimeoutMs on POST /operations are rejected.
      const legacyPreflight = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: {
          operationId: 'http-op-legacy',
          credentials: CREDS,
          binding: BINDING,
          deadlineAt,
        },
      });
      assert.equal(legacyPreflight.statusCode, 400);

      const missingGridTimeout = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: {
          operationId: 'http-op-no-grid',
          credentials: CREDS,
          binding: BINDING,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(missingGridTimeout.statusCode, 400);

      // BB-1/BB-2: command whose grantUntil leaves less room than gridReadTimeoutMs returns 400 immediately.
      const shortPreflight = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: {
          operationId: 'http-op-short',
          credentials: CREDS,
          binding: BINDING,
          gridReadTimeoutMs: 90_000,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(shortPreflight.statusCode, 400);

      const preflight = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: {
          operationId: 'http-op-1',
          credentials: CREDS,
          binding: BINDING,
          gridReadTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(preflight.statusCode, 202);
      assert.deepEqual(preflight.json(), {
        operationId: 'http-op-1',
        phase: 'preflight',
        applyCompleted: false,
        appliedSteps: [],
      });
      await operationManager.waitForIdle();

      const statusAfterPreflight = await app.inject({
        method: 'GET',
        url: '/internal/v1/operations/http-op-1',
        headers,
      });
      assert.equal(statusAfterPreflight.statusCode, 200);
      const statusBody = statusAfterPreflight.json<{ phase: string; grantUntil: number | null }>();
      assert.equal(statusBody.phase, 'preflight_ready');
      assert.equal(statusBody.grantUntil, Date.parse(deadlineAt));

      // BB-1: POST /operations/:id/lease advances monotonically; earlier value returns current grantUntil.
      const leaseEarlier = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/http-op-1/lease',
        headers,
        payload: { grantUntil: Date.parse(deadlineAt) - 5_000 },
      });
      assert.equal(leaseEarlier.statusCode, 200);
      assert.deepEqual(leaseEarlier.json(), {
        operationId: 'http-op-1',
        phase: 'preflight_ready',
        applyCompleted: false,
        appliedSteps: [],
        grantUntil: Date.parse(deadlineAt),
      });

      const leaseExtended = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/http-op-1/lease',
        headers,
        payload: { grantUntil },
      });
      assert.equal(leaseExtended.statusCode, 200);
      assert.deepEqual(leaseExtended.json(), {
        operationId: 'http-op-1',
        phase: 'preflight_ready',
        applyCompleted: false,
        appliedSteps: [],
        grantUntil: Date.parse(grantUntil),
      });

      const leaseMissing = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/http-op-missing/lease',
        headers,
        payload: { grantUntil },
      });
      assert.equal(leaseMissing.statusCode, 404);

      // W-3: different binding on apply returns 409 BINDING_MISMATCH before any phase change.
      const wrongBindingApply = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/http-op-1/apply',
        headers,
        payload: {
          credentials: CREDS,
          binding: SECOND_BINDING,
          owners: [],
          steps: [
            {
              stepId: 's1',
              kind: 'add_resident',
              data: { name: 'Alice', directoryCode: '101' },
            },
          ],
          transferMode: 'delta',
          stepTimeoutMs: 30_000,
          grantUntil,
        },
      });
      assert.equal(wrongBindingApply.statusCode, 409);
      assert.equal(wrongBindingApply.json<{ code: string }>().code, 'BINDING_MISMATCH');

      const preflightProj = await app.inject({
        method: 'GET',
        url: '/internal/v1/operations/http-op-1/projection?phase=preflight',
        headers,
      });
      assert.equal(preflightProj.statusCode, 200);
      assert.equal(preflightProj.json<{ phase: string }>().phase, 'preflight');

      const missingAppliedProj = await app.inject({
        method: 'GET',
        url: '/internal/v1/operations/http-op-1/projection?phase=applied',
        headers,
      });
      assert.equal(missingAppliedProj.statusCode, 409);
      assert.equal(missingAppliedProj.json<{ code: string }>().code, 'PROJECTION_NOT_READY');

      // W-18, AA-4, AA-6, AA-10: owners carried once; directory/device steps drop expectedBefore; relays omit holdOpen.
      const apply = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/http-op-1/apply',
        headers,
        payload: {
          credentials: CREDS,
          binding: BINDING,
          owners: [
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
                  { device: '12345', notes: 'Gate key' },
                  { device: '23456', notes: null },
                ],
              },
            },
          ],
          steps: [
            {
              stepId: 's1',
              kind: 'add_resident',
              data: { name: 'Bob', directoryCode: '102' },
            },
            {
              stepId: 's2',
              kind: 'update_system_message',
              config: {
                mode: '8 Line',
                eightLineMessages: ['A', 'B', 'C', 'D'],
                eightLineInstructions: ['E', 'F', 'G', 'H'],
              },
              expectedBefore: {
                mode: '8 Line',
                singleLineMessage: 'WELCOME',
                singleLineInstructions: 'PRESS CALL',
                eightLineMessages: ['1', '2', '3', '4'],
                eightLineInstructions: ['5', '6', '7', '8'],
              },
            },
            {
              stepId: 's3',
              kind: 'delete_device',
              tab: 'resident',
              directoryCode: '101',
              device: '12345',
            },
            {
              stepId: 's4',
              kind: 'update_relays',
              relays: [{ index: 0, time: '07' }],
              expectedBefore: {
                tracker1Available: false,
                tracker1Enabled: false,
                tracker2Available: false,
                tracker2Enabled: false,
                relays: [{ index: 0, header: '0', description: 'Main Gate', time: '05' }],
              },
            },
            {
              stepId: 's5',
              kind: 'update_relay_elevator',
              config: { matrix: { 0: { 1: true } } },
              expectedBefore: { matrix: { 0: { 1: false } } },
            },
          ],
          transferMode: 'delta',
          stepTimeoutMs: 30_000,
          grantUntil,
        },
      });
      assert.equal(apply.statusCode, 202);
      await operationManager.waitForIdle();

      const appliedProj = await app.inject({
        method: 'GET',
        url: '/internal/v1/operations/http-op-1/projection?phase=applied',
        headers,
      });
      assert.equal(appliedProj.statusCode, 200);
      assert.equal(appliedProj.json<{ phase: string }>().phase, 'applied');

      const repeat = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: {
          operationId: 'http-op-1',
          credentials: CREDS,
          binding: BINDING,
          gridReadTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(repeat.statusCode, 202);
      assert.equal(repeat.json<{ phase: string }>().phase, 'applied');

      const mismatch = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: {
          operationId: 'http-op-1',
          credentials: CREDS,
          binding: SECOND_BINDING,
          gridReadTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(mismatch.statusCode, 409);
      assert.equal(mismatch.json<{ code: string }>().code, 'OPERATION_PAYLOAD_MISMATCH');

      // W-8: transmit rejects settleDeadlineAt < deadlineAt and BB-1 rejects grantUntil < settleDeadlineAt.
      const badSettle = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/http-op-1/transmit',
        headers,
        payload: {
          credentials: CREDS,
          binding: BINDING,
          transferMode: 'delta',
          deadlineAt: settleDeadlineAt,
          settleDeadlineAt: deadlineAt,
          grantUntil: settleDeadlineAt,
        },
      });
      assert.equal(badSettle.statusCode, 400);

      const badGrant = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/http-op-1/transmit',
        headers,
        payload: {
          credentials: CREDS,
          binding: BINDING,
          transferMode: 'delta',
          deadlineAt,
          settleDeadlineAt,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(badGrant.statusCode, 400);

      const tx = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/http-op-1/transmit',
        headers,
        payload: {
          credentials: CREDS,
          binding: BINDING,
          transferMode: 'delta',
          deadlineAt,
          settleDeadlineAt,
          grantUntil,
        },
      });
      assert.equal(tx.statusCode, 202);
      await operationManager.waitForIdle();

      const leaseTerminal = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/http-op-1/lease',
        headers,
        payload: { grantUntil },
      });
      assert.equal(leaseTerminal.statusCode, 409);
      assert.equal(leaseTerminal.json<{ code: string }>().code, 'INVALID_PHASE');

      const cancelAfterTx = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/http-op-1/cancel',
        headers,
      });
      assert.equal(cancelAfterTx.statusCode, 409);
      assert.equal(cancelAfterTx.json<{ code: string }>().code, 'CANNOT_CANCEL_AFTER_TRANSMIT');

      await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: {
          operationId: 'http-op-2',
          credentials: CREDS,
          binding: BINDING,
          gridReadTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      await operationManager.waitForIdle();
      const cancelOk = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/http-op-2/cancel',
        headers,
      });
      assert.equal(cancelOk.statusCode, 200);
      assert.deepEqual(cancelOk.json(), {
        operationId: 'http-op-2',
        phase: 'cancelled',
        applyCompleted: false,
        appliedSteps: [],
      });
    } finally {
      await app.close();
      await sessionPool.shutdown();
    }
  });

  it('W-2, W-6, W-18, W-20: rejects credentials.baseUrl, staged floor, portal IDs, missing expectedBefore, and mixed SysMsg mode', async () => {
    const { app, sessionPool, operationManager } = createFakeTestServer();
    const headers = { 'x-internal-token': VALID_TOKEN };
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();

    try {
      const withBaseUrl = await app.inject({
        method: 'POST',
        url: '/internal/v1/discover',
        headers,
        payload: { credentials: { ...CREDS, baseUrl: 'http://127.0.0.1:9999' } },
      });
      assert.equal(withBaseUrl.statusCode, 400);

      await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: {
          operationId: 'op-schema',
          credentials: CREDS,
          binding: BINDING,
          gridReadTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      await operationManager.waitForIdle();

      const badSteps: unknown[] = [
        // Invalid staged floor rejected on resident and vendor.
        {
          stepId: 's-floor-zero',
          kind: 'add_resident',
          data: { name: 'Alice', directoryCode: '101', floor: '0' },
        },
        {
          stepId: 's-floor-high',
          kind: 'add_vendor',
          data: { name: 'Plumber', directoryCode: '901', floor: '65' },
        },
        {
          stepId: 's-floor-leading-zero',
          kind: 'update_resident',
          directoryCode: '101',
          data: { floor: '05' },
        },
        {
          stepId: 's-floor-space',
          kind: 'update_vendor',
          directoryCode: '901',
          data: { floor: ' 5' },
        },
        // Portal IDs rejected.
        {
          stepId: 's-id',
          kind: 'delete_resident',
          directoryCode: '101',
          residentId: '999',
        },
        // Legacy expectedBefore rejected on directory/device steps (AA-4).
        {
          stepId: 's-add-with-before',
          kind: 'add_resident',
          data: { name: 'Alice', directoryCode: '101' },
          expectedBefore: null,
        },
        {
          stepId: 's-del-with-before',
          kind: 'delete_device',
          tab: 'resident',
          directoryCode: '101',
          device: '12345',
          expectedBefore: { cards: [{ device: '12345', notes: 'Gate card' }] },
        },
        // holdOpen rejected on RelaysExpectedBefore rows (AA-6).
        {
          stepId: 's-relay-holdopen',
          kind: 'update_relays',
          relays: [{ index: 0, time: '05' }],
          expectedBefore: {
            tracker1Available: false,
            tracker1Enabled: false,
            tracker2Available: false,
            tracker2Enabled: false,
            relays: [
              { index: 0, header: '0', holdOpen: true, description: 'Main Gate', time: '05' },
            ],
          },
        },
        // Mixed single-line field in 8-Line update_system_message rejected.
        {
          stepId: 's-mixed-msg',
          kind: 'update_system_message',
          config: { mode: '8 Line', singleLineMessage: '' },
          expectedBefore: {
            mode: '8 Line',
            singleLineMessage: 'WELCOME',
            singleLineInstructions: 'PRESS CALL',
            eightLineMessages: ['1', '2', '3', '4'],
            eightLineInstructions: ['5', '6', '7', '8'],
          },
        },
        // Missing inactive single-line fields in expectedBefore rejected.
        {
          stepId: 's-missing-inactive-single',
          kind: 'update_system_message',
          config: {
            mode: '8 Line',
            eightLineMessages: ['A', 'B', 'C', 'D'],
            eightLineInstructions: ['E', 'F', 'G', 'H'],
          },
          expectedBefore: {
            mode: '8 Line',
            eightLineMessages: ['1', '2', '3', '4'],
            eightLineInstructions: ['5', '6', '7', '8'],
          },
        },
        // Missing inactive 8-line fields in expectedBefore rejected.
        {
          stepId: 's-missing-inactive-eight',
          kind: 'update_system_message',
          config: {
            mode: 'Single Line',
            singleLineMessage: 'HI',
          },
          expectedBefore: {
            mode: 'Single Line',
            singleLineMessage: 'WELCOME',
            singleLineInstructions: 'PRESS CALL',
          },
        },
        // Mixing trackerEnabled with another defined SysInfo field is rejected.
        {
          stepId: 's-mixed-sysinfo-tracker',
          kind: 'update_system_info',
          data: {
            trackerEnabled: true,
            talkTime: '1:05',
          },
          expectedBefore: {
            memory: '1',
            talkTime: '1:00',
            digitsInDirCode: '4',
            antiPassBackEnabled: false,
            serviceType: '1',
            modelNumber: '1835',
            areaCodes: '10',
            areaCodesOptions: ['10'],
            dialFirst: '',
            relays: [],
            transactionsEnabled: true,
            interfaceWith: false,
            trackerEnabled: false,
            multipleSystems: false,
            baudRate: '9600',
            timeZone: '1',
          },
        },
      ];

      for (const badStep of badSteps) {
        const res = await app.inject({
          method: 'POST',
          url: '/internal/v1/operations/op-schema/apply',
          headers,
          payload: {
            credentials: CREDS,
            binding: BINDING,
            owners: [],
            steps: [badStep],
            transferMode: 'full',
            stepTimeoutMs: 30_000,
            grantUntil: deadlineAt,
          },
        });
        assert.equal(res.statusCode, 400, `Expected 400 for ${JSON.stringify(badStep)}`);
      }

      // Duplicate normalized owners and malformed owner cards rejected (AA-4, AA-5, Y-2).
      const validFields = {
        name: 'Alice',
        hide: false,
        areaCode: '',
        phone: '',
        directoryCode: '101',
        entryCode: '',
        securityLevel: '01',
        floor: '',
        elevatorRefno: '',
        notes: '',
      };
      const badOwnersPayloads: unknown[] = [
        [
          { tab: 'resident', directoryCode: '001', before: { fields: validFields, cards: [] } },
          { tab: 'resident', directoryCode: '1', before: { fields: validFields, cards: [] } },
        ],
        [
          {
            tab: 'resident',
            directoryCode: '101',
            before: { fields: validFields, cards: ['12345'] },
          },
        ],
        [
          {
            tab: 'resident',
            directoryCode: '101',
            before: { fields: validFields, cards: [{ device: '12345' }] },
          },
        ],
      ];
      for (const owners of badOwnersPayloads) {
        const res = await app.inject({
          method: 'POST',
          url: '/internal/v1/operations/op-schema/apply',
          headers,
          payload: {
            credentials: CREDS,
            binding: BINDING,
            owners,
            steps: [],
            transferMode: 'full',
            stepTimeoutMs: 30_000,
            grantUntil: deadlineAt,
          },
        });
        assert.equal(res.statusCode, 400);
      }
    } finally {
      await operationManager.shutdown();
      await app.close();
      await sessionPool.shutdown();
    }
  });

  it('W-19: POST /internal/v1/operations returns 503 SIDECAR_BUSY synchronously when pool is full', async () => {
    const { app, sessionPool, operationManager } = createFakeTestServer({
      maxSessions: 1,
      acquireTimeoutMs: 50,
    });
    const headers = { 'x-internal-token': VALID_TOKEN };
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();

    try {
      const first = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: {
          operationId: 'op-hold-1',
          credentials: CREDS,
          binding: BINDING,
          gridReadTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(first.statusCode, 202);
      await operationManager.waitForIdle();

      const busy = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: {
          operationId: 'op-busy-2',
          credentials: { username: 'second-user', password: SYNTH_PASSWORD },
          binding: SECOND_BINDING,
          gridReadTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(busy.statusCode, 503);
      assert.equal(busy.json<{ code: string }>().code, 'SIDECAR_BUSY');
    } finally {
      await operationManager.shutdown();
      await app.close();
      await sessionPool.shutdown();
    }
  });

  it('maps DkCloudError subclasses, uses production logger route templates, and never leaks secrets', async () => {
    const logs: string[] = [];
    let discoverError: Error = new DkCloudBusyError('Pool full.');
    const { app, sessionPool } = createFakeTestServer({
      captureLogs: logs,
      discoverSystems: async () => {
        throw discoverError;
      },
    });
    const headers = { 'x-internal-token': VALID_TOKEN };

    try {
      const busy = await app.inject({
        method: 'POST',
        url: '/internal/v1/discover',
        headers,
        payload: { credentials: CREDS },
      });
      assert.equal(busy.statusCode, 503);
      assert.equal(busy.json<{ code: string }>().code, 'SIDECAR_BUSY');

      discoverError = new DkCloudAuthError(`Rejected ${SYNTH_PASSWORD}`, {
        secretNote: SYNTH_PASSWORD,
        fieldName: 'password',
      });
      const authErr = await app.inject({
        method: 'POST',
        url: '/internal/v1/discover',
        headers,
        payload: { credentials: CREDS },
      });
      assert.equal(authErr.statusCode, 401);
      const authBody = authErr.json<{ code: string; details?: Record<string, unknown> }>();
      assert.equal(authBody.code, 'AUTH_FAILED');
      assert.equal(authErr.body.includes(SYNTH_PASSWORD), false);
      assert.deepEqual(authBody.details, { fieldName: 'password' });

      discoverError = new DkCloudTimeoutError('Timed out.');
      const timeoutErr = await app.inject({
        method: 'POST',
        url: '/internal/v1/discover',
        headers,
        payload: { credentials: CREDS },
      });
      assert.equal(timeoutErr.statusCode, 504);
      assert.equal(timeoutErr.json<{ code: string }>().code, 'TIMEOUT');

      discoverError = new TypeError(`Unhandled boom with ${SYNTH_PASSWORD}`);
      const internalErr = await app.inject({
        method: 'POST',
        url: '/internal/v1/discover',
        headers,
        payload: { credentials: CREDS },
      });
      assert.equal(internalErr.statusCode, 500);
      assert.equal(internalErr.json<{ code: string }>().code, 'INTERNAL_ERROR');
      assert.equal(internalErr.body.includes(SYNTH_PASSWORD), false);
      assert.equal(internalErr.body.includes('stack'), false);

      const extraField = await app.inject({
        method: 'POST',
        url: '/internal/v1/discover',
        headers,
        payload: { credentials: CREDS, unexpected: true },
      });
      assert.equal(extraField.statusCode, 400);
      assert.equal(extraField.json<{ code: string }>().code, 'VALIDATION_ERROR');
      assert.equal(extraField.body.includes(SYNTH_PASSWORD), false);

      const notFound = await app.inject({
        method: 'GET',
        url: `/internal/v1/operations/raw-op-id-secret?leak=${SYNTH_PASSWORD}`,
        headers,
      });
      assert.equal(notFound.statusCode, 404);
      assert.equal(notFound.json<{ code: string }>().code, 'OPERATION_NOT_FOUND');

      const unmatched = await app.inject({
        method: 'GET',
        url: `/missing-route-secret?leak=${SYNTH_PASSWORD}`,
        headers,
      });
      assert.equal(unmatched.statusCode, 404);

      const allLogs = logs.join('\n');
      assert.equal(allLogs.includes(VALID_TOKEN), false);
      assert.equal(allLogs.includes(SYNTH_PASSWORD), false);
      assert.equal(allLogs.includes('raw-op-id-secret'), false);
      assert.equal(allLogs.includes('missing-route-secret'), false);
      assert.equal(allLogs.includes('/internal/v1/operations/:id'), true);
      assert.equal(allLogs.includes('"route":"unmatched"'), true);
      assert.equal(allLogs.includes('"errorName":"TypeError"'), true);
    } finally {
      await app.close();
      await sessionPool.shutdown();
    }
  });

  it('redacts raw error messages and strips non-allowlisted details on GET /operations/:id', async () => {
    const { app, sessionPool, operationManager } = createFakeTestServer({
      backendOverrides: {
        async readProjection() {
          throw new DkCloudAuthError(`Login failed for ${SYNTH_PASSWORD}`, {
            secretNote: SYNTH_PASSWORD,
            entrySystemId: BINDING.entrySystemId,
          });
        },
      },
    });
    const headers = { 'x-internal-token': VALID_TOKEN };
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();

    try {
      await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: {
          operationId: 'op-secret-err',
          credentials: CREDS,
          binding: BINDING,
          gridReadTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      await operationManager.waitForIdle();

      const status = await app.inject({
        method: 'GET',
        url: '/internal/v1/operations/op-secret-err',
        headers,
      });
      assert.equal(status.statusCode, 200);
      assert.equal(status.body.includes(SYNTH_PASSWORD), false);
      const body = status.json<{
        error: { code: string; message: string; details?: Record<string, unknown> };
      }>();
      assert.equal(body.error.code, 'AUTH_FAILED');
      assert.equal(body.error.message, 'DK Cloud authentication failed.');
      assert.deepEqual(body.error.details, { entrySystemId: BINDING.entrySystemId });
    } finally {
      await app.close();
      await sessionPool.shutdown();
    }
  });

  it('Z-1: POST/GET /internal/v1/operations/:id/card-notes run async under auth, schema, phase, idempotency, and busy guards', async () => {
    const readStarted = Promise.withResolvers<void>();
    const readRelease = Promise.withResolvers<void>();
    let holdOnce = false;
    const { app, sessionPool, operationManager } = createFakeTestServer({
      backendOverrides: {
        async readCardNotes(_s, _id, owners, _index, opts) {
          if (holdOnce) {
            holdOnce = false;
            readStarted.resolve();
            await readRelease.promise;
          }
          return owners.map((o, i) => {
            opts.onProgress(i + 1);
            return {
              tab: o.tab,
              directoryCode: o.directoryCode,
              cards: [{ device: '12345', notes: 'Gate card' }],
            };
          });
        },
      },
    });
    const headers = { 'x-internal-token': VALID_TOKEN };
    const preflightGrant = new Date(Date.now() + 60_000).toISOString();
    const deadlineAt = new Date(Date.now() + 120_000).toISOString();

    try {
      const noAuth = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-http-cn/card-notes',
        payload: {
          owners: [{ tab: 'resident', directoryCode: '101' }],
          ownerTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(noAuth.statusCode, 401);

      await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: {
          operationId: 'op-http-cn',
          credentials: CREDS,
          binding: BINDING,
          gridReadTimeoutMs: 30_000,
          grantUntil: preflightGrant,
        },
      });
      await operationManager.waitForIdle();

      // BB-1/BB-2: card-notes and apply refuse grantUntil smaller than max(gridReadTimeoutMs, itemTimeoutMs) with 400.
      const shortCardNotes = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-http-cn/card-notes',
        headers,
        payload: {
          owners: [{ tab: 'resident', directoryCode: '101' }],
          ownerTimeoutMs: 1_000,
          grantUntil: new Date(Date.now() + 10_000).toISOString(),
        },
      });
      assert.equal(shortCardNotes.statusCode, 400);

      const shortApply = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-http-cn/apply',
        headers,
        payload: {
          credentials: CREDS,
          binding: BINDING,
          owners: [],
          steps: [],
          transferMode: 'full',
          stepTimeoutMs: 1_000,
          grantUntil: new Date(Date.now() + 10_000).toISOString(),
        },
      });
      assert.equal(shortApply.statusCode, 400);

      const empty = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-http-cn/card-notes',
        headers,
        payload: { owners: [], ownerTimeoutMs: 30_000, grantUntil: deadlineAt },
      });
      assert.equal(empty.statusCode, 400);

      const missingTimeout = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-http-cn/card-notes',
        headers,
        payload: { owners: [{ tab: 'resident', directoryCode: '101' }], grantUntil: deadlineAt },
      });
      assert.equal(missingTimeout.statusCode, 400);

      // Duplicate normalized codes rejected (AA-5).
      const dup = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-http-cn/card-notes',
        headers,
        payload: {
          owners: [
            { tab: 'resident', directoryCode: '0101' },
            { tab: 'resident', directoryCode: '101' },
          ],
          ownerTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(dup.statusCode, 400);

      // Same directoryCode across different tabs is allowed and returns 202 -> GET done.
      const startPre = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-http-cn/card-notes',
        headers,
        payload: {
          owners: [
            { tab: 'resident', directoryCode: '101' },
            { tab: 'vendor', directoryCode: '101' },
          ],
          ownerTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(startPre.statusCode, 202);
      assert.deepEqual(startPre.json(), {
        operationId: 'op-http-cn',
        phase: 'preflight_ready',
        applyCompleted: false,
        appliedSteps: [],
      });
      await operationManager.waitForIdle();

      const okPre = await app.inject({
        method: 'GET',
        url: '/internal/v1/operations/op-http-cn/card-notes',
        headers,
      });
      assert.equal(okPre.statusCode, 200);
      const okPreBody = okPre.json<{
        operationId: string;
        phase: string;
        status: string;
        completed: number;
        total: number;
        grantUntil: number | null;
        owners: unknown[];
      }>();
      assert.equal(typeof okPreBody.grantUntil, 'number');
      assert.deepEqual(
        {
          operationId: okPreBody.operationId,
          phase: okPreBody.phase,
          status: okPreBody.status,
          completed: okPreBody.completed,
          total: okPreBody.total,
          owners: okPreBody.owners,
        },
        {
          operationId: 'op-http-cn',
          phase: 'preflight_ready',
          status: 'done',
          completed: 2,
          total: 2,
          owners: [
            {
              tab: 'resident',
              directoryCode: '101',
              cards: [{ device: '12345', notes: 'Gate card' }],
            },
            {
              tab: 'vendor',
              directoryCode: '101',
              cards: [{ device: '12345', notes: 'Gate card' }],
            },
          ],
        },
      );

      // Concurrent different request receives 503 SIDECAR_BUSY; same request is idempotent 202.
      holdOnce = true;
      const firstReq = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-http-cn/card-notes',
        headers,
        payload: {
          owners: [{ tab: 'resident', directoryCode: '101' }],
          ownerTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(firstReq.statusCode, 202);
      await readStarted.promise;

      const sameReq = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-http-cn/card-notes',
        headers,
        payload: {
          owners: [{ tab: 'resident', directoryCode: '101' }],
          ownerTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(sameReq.statusCode, 202);

      const secondReq = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-http-cn/card-notes',
        headers,
        payload: {
          owners: [{ tab: 'vendor', directoryCode: '900' }],
          ownerTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(secondReq.statusCode, 503);
      assert.equal(secondReq.json<{ code: string }>().code, 'SIDECAR_BUSY');

      readRelease.resolve();
      await operationManager.waitForIdle();

      // Works in applied phase as well.
      await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-http-cn/apply',
        headers,
        payload: {
          credentials: CREDS,
          binding: BINDING,
          owners: [],
          steps: [],
          transferMode: 'full',
          stepTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      await operationManager.waitForIdle();
      const startApplied = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-http-cn/card-notes',
        headers,
        payload: {
          owners: [{ tab: 'vendor', directoryCode: '900' }],
          ownerTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(startApplied.statusCode, 202);
      await operationManager.waitForIdle();
      const okApplied = await app.inject({
        method: 'GET',
        url: '/internal/v1/operations/op-http-cn/card-notes',
        headers,
      });
      assert.equal(okApplied.statusCode, 200);
      assert.equal(okApplied.json<{ phase: string; status: string }>().phase, 'applied');
      assert.equal(okApplied.json<{ status: string }>().status, 'done');

      // Wrong phase after cancel returns 409 INVALID_PHASE.
      await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-http-cn/cancel',
        headers,
      });
      const wrongPhase = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-http-cn/card-notes',
        headers,
        payload: {
          owners: [{ tab: 'resident', directoryCode: '101' }],
          ownerTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      assert.equal(wrongPhase.statusCode, 409);
      assert.equal(wrongPhase.json<{ code: string }>().code, 'INVALID_PHASE');
    } finally {
      await operationManager.shutdown();
      await app.close();
      await sessionPool.shutdown();
    }
  });

  it('AA-4: apply bodyLimit covers a 3,000-entry x 25-card legal rotation while other routes keep 4 MiB', async () => {
    const { app, sessionPool, operationManager } = createFakeTestServer();
    const headers = { 'x-internal-token': VALID_TOKEN };
    const deadlineAt = new Date(Date.now() + 120_000).toISOString();

    const maxNote = 'N'.repeat(80);
    const maxName = 'A'.repeat(15);
    const owners = Array.from({ length: 3000 }, (_, i) => ({
      tab: 'resident' as const,
      directoryCode: String(i + 1).padStart(4, '0'),
      before: {
        fields: {
          name: maxName,
          hide: false,
          areaCode: '555#',
          phone: '555-0100',
          directoryCode: String(i + 1).padStart(4, '0'),
          entryCode: '9999',
          securityLevel: '30',
          floor: 'F'.repeat(50),
          elevatorRefno: '8',
          notes: maxNote,
        },
        cards: Array.from({ length: 25 }, (_, c) => ({
          device: String(c + 1).padStart(5, '0'),
          notes: maxNote,
        })),
      },
    }));
    const steps = owners.flatMap((owner, i) => [
      ...owner.before.cards.map((card, c) => ({
        stepId: `d-${i}-${c}`,
        kind: 'delete_device' as const,
        tab: 'resident' as const,
        directoryCode: owner.directoryCode,
        device: card.device,
      })),
      ...owner.before.cards.map((card, c) => ({
        stepId: `a-${i}-${c}`,
        kind: 'add_device' as const,
        tab: 'resident' as const,
        directoryCode: owner.directoryCode,
        data: { device: card.device, notes: maxNote },
      })),
      {
        stepId: `u-${i}`,
        kind: 'update_resident' as const,
        directoryCode: owner.directoryCode,
        data: { name: 'B'.repeat(15), notes: maxNote },
      },
    ]);
    const maxPayloadBytes = Buffer.byteLength(
      JSON.stringify({
        credentials: CREDS,
        binding: BINDING,
        owners,
        steps,
        stepTimeoutMs: 30_000,
        grantUntil: deadlineAt,
      }),
      'utf8',
    );
    console.log(
      `[AA-4] max legal 3,000x25 apply payload=${maxPayloadBytes} bytes (limit=${MAX_APPLY_BODY_BYTES})`,
    );
    assert.ok(
      maxPayloadBytes < MAX_APPLY_BODY_BYTES,
      `MAX_APPLY_BODY_BYTES=${MAX_APPLY_BODY_BYTES} must exceed max legal payload=${maxPayloadBytes}`,
    );

    try {
      // Other routes keep the 4 MiB default limit.
      const tooBigDiscover = await app.inject({
        method: 'POST',
        url: '/internal/v1/discover',
        headers: { ...headers, 'content-type': 'application/json' },
        payload: JSON.stringify({
          credentials: { username: 'u', password: 'p'.repeat(4 * 1024 * 1024 + 1024) },
        }),
      });
      assert.equal(tooBigDiscover.statusCode, 413);

      // /apply accepts a payload larger than 4 MiB.
      await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: {
          operationId: 'op-big-apply',
          credentials: CREDS,
          binding: BINDING,
          gridReadTimeoutMs: 30_000,
          grantUntil: deadlineAt,
        },
      });
      await operationManager.waitForIdle();

      const bigOwners = owners.slice(0, 1000);
      const bigSteps = bigOwners.flatMap((owner, i) =>
        owner.before.cards.map((card, c) => ({
          stepId: `d-${i}-${c}`,
          kind: 'delete_device' as const,
          tab: 'resident' as const,
          directoryCode: owner.directoryCode,
          device: card.device,
        })),
      );
      const bigJson = JSON.stringify({
        credentials: CREDS,
        binding: BINDING,
        owners: bigOwners,
        steps: bigSteps,
        transferMode: 'full',
        stepTimeoutMs: 30_000,
        grantUntil: deadlineAt,
      });
      assert.ok(Buffer.byteLength(bigJson, 'utf8') > 4 * 1024 * 1024);

      const bigApply = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-big-apply/apply',
        headers: { ...headers, 'content-type': 'application/json' },
        payload: bigJson,
      });
      assert.equal(bigApply.statusCode, 202);
      await operationManager.waitForIdle();
    } finally {
      await operationManager.shutdown();
      await app.close();
      await sessionPool.shutdown();
    }
  });

  it('replays accepted preflight, card-notes, and apply with 202 after grant room shrinks and /lease renews', async () => {
    let clock = Date.parse('2026-12-30T00:00:00.000Z');
    const gridMs = 180_000;
    const ownerMs = 30_000;
    const stepMs = 60_000;
    const initialGrant = clock + 200_000;
    const renewedGrant = clock + 600_000;
    const headers = { 'x-internal-token': VALID_TOKEN };
    const { app, sessionPool, operationManager } = createFakeTestServer({ now: () => clock });

    try {
      const preflightPayload = {
        operationId: 'op-delayed-replay',
        credentials: CREDS,
        binding: BINDING,
        gridReadTimeoutMs: gridMs,
        grantUntil: initialGrant,
      };
      const pre = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: preflightPayload,
      });
      assert.equal(pre.statusCode, 202);
      await operationManager.waitForIdle();

      const cardPayload = {
        owners: [{ tab: 'resident', directoryCode: '101' }],
        ownerTimeoutMs: ownerMs,
        grantUntil: initialGrant,
      };
      const cardStart = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-delayed-replay/card-notes',
        headers,
        payload: cardPayload,
      });
      assert.equal(cardStart.statusCode, 202);
      await operationManager.waitForIdle();

      // Advance clock so initialGrant has < gridMs remaining (50s left), and renew lease.
      clock += 150_000;
      const renew = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-delayed-replay/lease',
        headers,
        payload: { grantUntil: renewedGrant },
      });
      assert.equal(renew.statusCode, 200);

      // Replaying accepted preflight & card-notes with the original grantUntil still returns 202.
      const preReplay = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: preflightPayload,
      });
      assert.equal(preReplay.statusCode, 202);

      const cardReplay = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-delayed-replay/card-notes',
        headers,
        payload: cardPayload,
      });
      assert.equal(cardReplay.statusCode, 202);

      // A *new* card-notes payload with the shrunk initialGrant still returns 400 VALIDATION_ERROR.
      const cardNewShort = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-delayed-replay/card-notes',
        headers,
        payload: { ...cardPayload, owners: [{ tab: 'vendor', directoryCode: '900' }] },
      });
      assert.equal(cardNewShort.statusCode, 400);
      assert.equal(cardNewShort.json<{ code: string }>().code, 'VALIDATION_ERROR');

      // Accept apply with a fresh grant, then advance clock past its 1*gridMs room and renew.
      const applyGrant = clock + 200_000;
      const applyPayload = {
        credentials: CREDS,
        binding: BINDING,
        owners: [],
        steps: [
          {
            stepId: 's-replay',
            kind: 'add_resident',
            data: { name: 'Replay', directoryCode: '109', securityLevel: '02' },
          },
        ],
        transferMode: 'full',
        stepTimeoutMs: stepMs,
        grantUntil: applyGrant,
      };
      const applyStart = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-delayed-replay/apply',
        headers,
        payload: applyPayload,
      });
      assert.equal(applyStart.statusCode, 202);
      await operationManager.waitForIdle();

      clock += 150_000;
      const applyRenew = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-delayed-replay/lease',
        headers,
        payload: { grantUntil: clock + 600_000 },
      });
      assert.equal(applyRenew.statusCode, 200);

      const applyReplay = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-delayed-replay/apply',
        headers,
        payload: applyPayload,
      });
      assert.equal(applyReplay.statusCode, 202);
    } finally {
      await operationManager.shutdown();
      await app.close();
      await sessionPool.shutdown();
    }
  });

  it('II-3: rejects update_resident/update_vendor changing directoryCode with 400 VALIDATION_ERROR', async () => {
    const { app, operationManager, sessionPool } = createFakeTestServer();
    try {
      const headers = { 'x-internal-token': VALID_TOKEN };
      const now = Date.now();
      const grantUntil = new Date(now + 120_000).toISOString();
      const preflight = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: {
          operationId: 'op-ii3-dir-change',
          credentials: CREDS,
          binding: BINDING,
          gridReadTimeoutMs: 30_000,
          grantUntil,
        },
      });
      assert.equal(preflight.statusCode, 202);
      await operationManager.waitForIdle();

      for (const kind of ['update_resident', 'update_vendor'] as const) {
        const res = await app.inject({
          method: 'POST',
          url: '/internal/v1/operations/op-ii3-dir-change/apply',
          headers,
          payload: {
            credentials: CREDS,
            binding: BINDING,
            owners: [],
            steps: [
              {
                stepId: `bad-${kind}`,
                kind,
                directoryCode: '101',
                data: { name: 'Bad', directoryCode: '102' },
              },
            ],
            transferMode: 'full',
            stepTimeoutMs: 30_000,
            grantUntil,
          },
        });
        assert.equal(res.statusCode, 400);
        assert.equal(res.json<{ code: string }>().code, 'VALIDATION_ERROR');
      }
    } finally {
      await operationManager.shutdown();
      await app.close();
      await sessionPool.shutdown();
    }
  });

  it('refuses invalid staged floor in a later step before the first portal write', async () => {
    const dispatched: string[] = [];
    const fakeSession = {
      contract: PRODUCTION_PORTAL_CONTRACT,
      getPage: () => {
        throw new Error('portal must not be touched when pre-write validation fails');
      },
    } as unknown as DoorKingSession;
    await assert.rejects(
      () =>
        executeApplyPlan(
          fakeSession,
          BINDING.entrySystemId,
          [],
          [
            {
              stepId: 's-valid',
              kind: 'add_resident',
              data: { name: 'Alice', directoryCode: '101', floor: '5' },
            },
            {
              stepId: 's-bad-floor',
              kind: 'add_vendor',
              data: { name: 'Plumber', directoryCode: '901', floor: '65' },
            },
          ],
          {
            stepTimeoutMs: 30_000,
            expectedDirectory: EMPTY_DIRECTORY_INDEX,
            onDispatch: (step) => {
              dispatched.push(step.stepId);
            },
          },
        ),
      (err: unknown) =>
        err instanceof DkCloudValidationError && err.details?.['fieldName'] === 'floor',
    );
    assert.deepEqual(dispatched, []);
  });
});
