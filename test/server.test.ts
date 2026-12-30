import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { DkCloudAuthError, DkCloudBusyError, DkCloudTimeoutError } from '../src/sdk/errors.ts';
import { OperationManager, type OperationBackend } from '../src/sdk/operations.ts';
import type { EntrySystem, GateBinding } from '../src/sdk/types.ts';
import { createSidecarApp, createSidecarLoggerOptions } from '../src/server/app.ts';
import { assertValidSidecarToken } from '../src/server/auth.ts';
import { SessionPool, type ManagedSession, type PoolBrowser } from '../src/server/session-pool.ts';
import { makeProjection } from './fixtures/projection.ts';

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
  permission: 'Admin',
  status: 'Active',
  ownerName: 'Hidden Org',
};

function createFakeTestServer(
  options: {
    token?: string;
    backendOverrides?: Partial<OperationBackend<ManagedSession>>;
    discoverSystems?: (session: ManagedSession) => Promise<EntrySystem[]>;
    captureLogs?: string[];
    maxSessions?: number;
    acquireTimeoutMs?: number;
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
      return { projection: makeProjection(label), activeSendSlots: [] };
    },
    async runApplyStep(_s, _id, _step, opts) {
      opts.onDispatch();
      return 'applied';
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
    discoverSystems: options.discoverSystems ?? (async () => [SYSTEM]),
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
    const deadlineAt = new Date(Date.now() + 30_000).toISOString();
    const settleDeadlineAt = new Date(Date.now() + 900_000).toISOString();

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
          },
        ],
      });

      const preflight = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: { operationId: 'http-op-1', credentials: CREDS, binding: BINDING, deadlineAt },
      });
      assert.equal(preflight.statusCode, 202);
      assert.deepEqual(preflight.json(), { operationId: 'http-op-1', phase: 'preflight' });
      await operationManager.waitForIdle();

      const statusAfterPreflight = await app.inject({
        method: 'GET',
        url: '/internal/v1/operations/http-op-1',
        headers,
      });
      assert.equal(statusAfterPreflight.statusCode, 200);
      assert.equal(statusAfterPreflight.json<{ phase: string }>().phase, 'preflight_ready');

      // W-3: different binding on apply returns 409 BINDING_MISMATCH before any phase change.
      const wrongBindingApply = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/http-op-1/apply',
        headers,
        payload: {
          credentials: CREDS,
          binding: SECOND_BINDING,
          steps: [
            {
              stepId: 's1',
              kind: 'add_resident',
              data: { name: 'Alice', directoryCode: '101' },
              expectedBefore: null,
            },
          ],
          deadlineAt,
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

      // W-18: 8-Line update_system_message passes strict discriminated schema.
      const apply = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/http-op-1/apply',
        headers,
        payload: {
          credentials: CREDS,
          binding: BINDING,
          steps: [
            {
              stepId: 's1',
              kind: 'add_resident',
              data: { name: 'Alice', directoryCode: '101' },
              expectedBefore: null,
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
          ],
          deadlineAt,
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
        payload: { operationId: 'http-op-1', credentials: CREDS, binding: BINDING, deadlineAt },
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
          deadlineAt,
        },
      });
      assert.equal(mismatch.statusCode, 409);
      assert.equal(mismatch.json<{ code: string }>().code, 'OPERATION_PAYLOAD_MISMATCH');

      // W-8: transmit rejects settleDeadlineAt < deadlineAt.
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
        },
      });
      assert.equal(badSettle.statusCode, 400);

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
        },
      });
      assert.equal(tx.statusCode, 202);
      await operationManager.waitForIdle();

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
        payload: { operationId: 'http-op-2', credentials: CREDS, binding: BINDING, deadlineAt },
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
    const deadlineAt = new Date(Date.now() + 30_000).toISOString();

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
        payload: { operationId: 'op-schema', credentials: CREDS, binding: BINDING, deadlineAt },
      });
      await operationManager.waitForIdle();

      const badSteps: unknown[] = [
        // Staged floor rejected on resident and vendor.
        {
          stepId: 's-floor-res',
          kind: 'add_resident',
          data: { name: 'Alice', directoryCode: '101', floor: '2' },
          expectedBefore: null,
        },
        {
          stepId: 's-floor-ven',
          kind: 'add_vendor',
          data: { name: 'Plumber', directoryCode: '901', floor: '3' },
          expectedBefore: null,
        },
        // Portal IDs rejected.
        {
          stepId: 's-id',
          kind: 'delete_resident',
          directoryCode: '101',
          residentId: '999',
          expectedBefore: {
            fields: {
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
            },
            cards: [],
          },
        },
        // Missing expectedBefore rejected.
        {
          stepId: 's-no-before',
          kind: 'add_resident',
          data: { name: 'Alice', directoryCode: '101' },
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
      ];

      for (const badStep of badSteps) {
        const res = await app.inject({
          method: 'POST',
          url: '/internal/v1/operations/op-schema/apply',
          headers,
          payload: { credentials: CREDS, binding: BINDING, steps: [badStep], deadlineAt },
        });
        assert.equal(res.statusCode, 400, `Expected 400 for ${JSON.stringify(badStep)}`);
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
    const deadlineAt = new Date(Date.now() + 30_000).toISOString();

    try {
      const first = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: { operationId: 'op-hold-1', credentials: CREDS, binding: BINDING, deadlineAt },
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
          deadlineAt,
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
    const deadlineAt = new Date(Date.now() + 30_000).toISOString();

    try {
      await app.inject({
        method: 'POST',
        url: '/internal/v1/operations',
        headers,
        payload: { operationId: 'op-secret-err', credentials: CREDS, binding: BINDING, deadlineAt },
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
});
