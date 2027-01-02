/**
 * @module test/http-contract
 * Drives the real Fastify `/internal/v1/*` routes and `OperationManager` with a
 * deterministic fake backend and fixed clock to record and verify
 * `test/fixtures/http-contract.json` (excluding token and credentials).
 * Run with `UPDATE_HTTP_CONTRACT=1` to regenerate the fixture in place.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import {
  DkCloudAuthError,
  DkCloudConflictError,
  DkCloudIncompleteReadError,
  DkCloudSessionExpiredError,
  DkCloudTimeoutError,
  DkCloudTransportError,
  DkCloudValidationError,
} from '../src/sdk/errors.ts';
import { OperationManager, type OperationBackend } from '../src/sdk/operations.ts';
import type { ProjectionDirectoryIndex } from '../src/sdk/transfer.ts';
import type { EntrySystem, GateBinding, PortalProjection } from '../src/sdk/types.ts';
import { evaluateEntrySystemAccess } from '../src/sdk/entry-systems.ts';
import { PRODUCTION_PORTAL_CONTRACT } from '../src/sdk/portal-contract.ts';
import type { DiscoverEntrySystem } from '../src/sdk/types.ts';
import { createSidecarApp } from '../src/server/app.ts';
import { ROUTE_ERRORS, type RouteErrorEntry } from '../src/server/routes.ts';
import { SessionPool, type ManagedSession, type PoolBrowser } from '../src/server/session-pool.ts';

import { makeProjection } from './fixtures/projection.ts';

const EMPTY_DIRECTORY_INDEX: ProjectionDirectoryIndex = {
  resident: { byCode: new Map(), pageSize: 1 },
  vendor: { byCode: new Map(), pageSize: 1 },
};

const VALID_TOKEN = 'c'.repeat(64);
const SYNTH_PASSWORD = 'synth-contract-password';
const FIXED_ISO = '2026-12-30T00:00:00.000Z';
const FIXED_NOW = Date.parse(FIXED_ISO);
const FIXTURE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'http-contract.json',
);

const CREDS = { username: 'synth-contract-user', password: SYNTH_PASSWORD };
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
const SYSTEM: EntrySystem = {
  id: BINDING.entrySystemId,
  entrySystemName: 'Synthetic Contract Gate',
  contactName: 'Synthetic Owner',
  contactPhone: '5550100',
  systemPhone: BINDING.wirePhone,
  masterCode: BINDING.masterCode,
  permission: 'use',
  status: '',
  ownerName: 'Synthetic Org',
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

const GRID_MS = 180_000;
const STEP_MS = 60_000;
const OWNER_MS = 30_000;
const GRANT_MS = 370_000;
const T0_GRANT = FIXED_NOW + GRANT_MS;
const T1_GRANT = FIXED_NOW + GRANT_MS + 60_000;
const TX_DEADLINE = FIXED_NOW + 60_000;
const TX_SETTLE = FIXED_NOW + 300_000;
const TX_GRANT = FIXED_NOW + 370_000;

interface ContractEntry {
  name: string;
  method: 'GET' | 'POST';
  path: string;
  requestBody: Record<string, unknown> | null;
  status: number;
  responseBody: unknown;
}

interface ContractFile {
  routeErrors: Record<string, readonly RouteErrorEntry[]>;
  entries: ContractEntry[];
}

function stableProjection(label: string): PortalProjection {
  return { ...makeProjection(label), fetchedAt: FIXED_ISO };
}

function stripCredentials(body: Record<string, unknown> | null): Record<string, unknown> | null {
  if (body === null) {
    return null;
  }
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key !== 'credentials') {
      copy[key] = value;
    }
  }
  return copy;
}

function createContractServer(
  options: {
    maxSessions?: number;
    backendOverrides?: Partial<OperationBackend<ManagedSession>>;
    discoverSystems?: () => Promise<DiscoverEntrySystem[]>;
  } = {},
) {
  const browser: PoolBrowser<ManagedSession> = {
    isConnected: () => true,
    onDisconnected() {},
    async close() {},
    async login() {
      return {
        async ensureAuthenticated() {},
        async logout() {},
        async close() {},
      };
    },
  };
  const sessionPool = new SessionPool<ManagedSession>({
    maxSessions: options.maxSessions ?? 2,
    acquireTimeoutMs: 50,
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
    async readProjection(_s, _b, _d, opts) {
      readCount += 1;
      const label = readCount % 2 === 1 ? 'preflight' : 'applied';
      await opts?.onItemStart?.('residents');
      opts?.onItemComplete?.('residents', 1);
      return {
        projection: stableProjection(label),
        activeSendSlots: [],
        directoryIndex: EMPTY_DIRECTORY_INDEX,
      };
    },
    async readCardNotes(_s, _id, owners, _index, opts) {
      await opts.onGridReadStart?.();
      opts.onGridReadComplete?.();
      const results = [];
      for (let i = 0; i < owners.length; i++) {
        const o = owners[i];
        if (o === undefined) {
          continue;
        }
        await opts.onOwnerStart?.(o, i);
        results.push({
          tab: o.tab,
          directoryCode: o.directoryCode,
          cards: [{ device: '12345', notes: 'Gate card' }],
        });
        opts.onProgress(results.length);
      }
      return results;
    },
    async runApplyPlan(_s, _id, _owners, steps, opts) {
      await opts.onGridReadStart?.();
      opts.onGridReadComplete?.();
      for (const step of steps) {
        await opts.onStepStart?.(step);
        opts.onDispatch?.(step);
        opts.onStepComplete?.(step, 'applied');
      }
    },
    async runTransmit(_s, _id, _mode, opts) {
      opts.onDispatch();
      opts.onSendAccepted?.('7000100');
      opts.onSessionId('900000100');
      opts.onSessionLog?.('Sending All Data: 1-2-3\nSession Complete: Success');
    },
    ...options.backendOverrides,
  };
  const operationManager = new OperationManager<ManagedSession>({
    leaseProvider: sessionPool,
    backend,
    now: () => FIXED_NOW,
  });
  const app = createSidecarApp({
    token: VALID_TOKEN,
    startedAt: FIXED_NOW,
    logger: false,
    assertDeclaredErrors: true,
    sessionPool,
    operationManager,
    discoverSystems: options.discoverSystems ?? (async () => [DISCOVER_SYSTEM]),
  });
  return { app, sessionPool, operationManager };
}

describe('HTTP contract fixture (/internal/v1/*)', () => {
  it('matches recorded test/fixtures/http-contract.json across all routes, phases, and error codes', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: FIXED_NOW });
    const entries: ContractEntry[] = [];

    const record = async (
      app: FastifyInstance,
      name: string,
      method: 'GET' | 'POST',
      url: string,
      payload: Record<string, unknown> | null,
      useAuth = true,
    ) => {
      const headers: Record<string, string> = useAuth ? { 'x-internal-token': VALID_TOKEN } : {};
      const res = await app.inject({
        method,
        url,
        headers,
        ...(payload !== null ? { payload } : {}),
      });
      const responseBody = res.json<unknown>();
      const rawJson = JSON.stringify(responseBody);
      assert.equal(rawJson.includes(VALID_TOKEN), false, `token leaked in ${name}`);
      assert.equal(rawJson.includes(SYNTH_PASSWORD), false, `password leaked in ${name}`);
      entries.push({
        name,
        method,
        path: url,
        requestBody: stripCredentials(payload),
        status: res.statusCode,
        responseBody,
      });
      return res;
    };

    const noteGate = Promise.withResolvers<void>();
    const noteStarted = Promise.withResolvers<void>();
    let blockNotes = false;
    let failNotes = false;
    let failPreflightAuth = false;
    const applyGate = Promise.withResolvers<void>();
    const applyStarted = Promise.withResolvers<void>();
    let blockApply = false;
    let failApplyAfterDispatch = false;
    let nextDiscoverError: Error | null = null;

    const main = createContractServer({
      maxSessions: 1,
      discoverSystems: async () => {
        if (nextDiscoverError !== null) {
          throw nextDiscoverError;
        }
        return [DISCOVER_SYSTEM];
      },
      backendOverrides: {
        async readProjection(_s, _b, _d, opts) {
          if (failPreflightAuth) {
            failPreflightAuth = false;
            throw new DkCloudAuthError(`Rejected ${SYNTH_PASSWORD}`, {
              entrySystemId: BINDING.entrySystemId,
            });
          }
          await opts?.onItemStart?.('residents');
          opts?.onItemComplete?.('residents', 1);
          const phase = mainReadCount % 2 === 0 ? 'preflight' : 'applied';
          mainReadCount += 1;
          return {
            projection: stableProjection(phase),
            activeSendSlots: [],
            directoryIndex: EMPTY_DIRECTORY_INDEX,
          };
        },
        async readCardNotes(_s, _id, owners, _index, opts) {
          if (blockNotes) {
            blockNotes = false;
            noteStarted.resolve();
            await noteGate.promise;
          }
          if (failNotes) {
            failNotes = false;
            throw new DkCloudIncompleteReadError('Missing Notes column.');
          }
          const out = owners.map((o) => ({
            tab: o.tab,
            directoryCode: o.directoryCode,
            cards: [{ device: '12345', notes: 'Gate card' }],
          }));
          opts.onProgress(out.length);
          return out;
        },
        async runApplyPlan(_s, _id, _owners, steps, opts) {
          for (const step of steps) {
            await opts.onStepStart?.(step);
            opts.onDispatch?.(step);
            if (failApplyAfterDispatch) {
              failApplyAfterDispatch = false;
              throw new DkCloudTransportError('Portal connection dropped during save.');
            }
            if (blockApply) {
              blockApply = false;
              applyStarted.resolve();
              await applyGate.promise;
            }
            opts.onStepComplete?.(step, 'applied');
          }
        },
      },
    });
    let mainReadCount = 0;

    try {
      const { app, operationManager } = main;

      // Health + auth + validation + not-found baseline.
      await record(app, 'health-ok-200', 'GET', '/health', null, false);
      await record(
        app,
        'discover-unauthorized-401',
        'POST',
        '/internal/v1/discover',
        {
          credentials: CREDS,
        },
        false,
      );
      {
        const badRes = await app.inject({
          method: 'POST',
          url: '/internal/v1/discover',
          headers: {
            'x-internal-token': VALID_TOKEN,
            'content-type': 'application/json',
          },
          payload: '{',
        });
        const badBody = badRes.json<unknown>();
        entries.push({
          name: 'bad-request-400',
          method: 'POST',
          path: '/internal/v1/discover',
          requestBody: null,
          status: badRes.statusCode,
          responseBody: badBody,
        });
      }
      await record(app, 'route-not-found-404', 'GET', '/internal/v1/does-not-exist', null);
      await record(app, 'discover-validation-400', 'POST', '/internal/v1/discover', {
        credentials: CREDS,
        extra: true,
      });
      await record(app, 'discover-ok-200', 'POST', '/internal/v1/discover', {
        credentials: CREDS,
      });
      await record(
        app,
        'operation-not-found-404',
        'GET',
        '/internal/v1/operations/op-missing',
        null,
      );
      await record(app, 'lease-not-found-404', 'POST', '/internal/v1/operations/op-missing/lease', {
        grantUntil: T0_GRANT,
      });

      // Preflight too-small grant 400 + accepted 202 + idempotent repeat + payload mismatch 409 + busy 503.
      await record(app, 'preflight-grant-too-small-400', 'POST', '/internal/v1/operations', {
        operationId: 'op-short',
        credentials: CREDS,
        binding: BINDING,
        gridReadTimeoutMs: GRID_MS,
        grantUntil: FIXED_NOW + GRID_MS - 1,
      });
      await record(app, 'preflight-accepted-202', 'POST', '/internal/v1/operations', {
        operationId: 'op-main',
        credentials: CREDS,
        binding: BINDING,
        gridReadTimeoutMs: GRID_MS,
        grantUntil: T0_GRANT,
      });
      await operationManager.waitForIdle();

      await record(app, 'preflight-busy-503', 'POST', '/internal/v1/operations', {
        operationId: 'op-busy',
        credentials: { username: 'other-user', password: SYNTH_PASSWORD },
        binding: SECOND_BINDING,
        gridReadTimeoutMs: GRID_MS,
        grantUntil: T0_GRANT,
      });
      await record(app, 'preflight-repeat-202', 'POST', '/internal/v1/operations', {
        operationId: 'op-main',
        credentials: CREDS,
        binding: BINDING,
        gridReadTimeoutMs: GRID_MS,
        grantUntil: T0_GRANT,
      });
      await record(app, 'preflight-mismatch-409', 'POST', '/internal/v1/operations', {
        operationId: 'op-main',
        credentials: CREDS,
        binding: SECOND_BINDING,
        gridReadTimeoutMs: GRID_MS,
        grantUntil: T0_GRANT,
      });
      await record(
        app,
        'status-preflight-ready-200',
        'GET',
        '/internal/v1/operations/op-main',
        null,
      );
      await record(
        app,
        'projection-preflight-200',
        'GET',
        '/internal/v1/operations/op-main/projection?phase=preflight',
        null,
      );
      await record(
        app,
        'projection-applied-not-ready-409',
        'GET',
        '/internal/v1/operations/op-main/projection?phase=applied',
        null,
      );

      // Lease renew (later) and unchanged (earlier).
      await record(app, 'lease-renewed-200', 'POST', '/internal/v1/operations/op-main/lease', {
        grantUntil: T1_GRANT,
      });
      await record(app, 'lease-unchanged-200', 'POST', '/internal/v1/operations/op-main/lease', {
        grantUntil: T0_GRANT,
      });

      // Card notes: not ready 409, grant too small 400, running, repeat 202, busy 503, done, failed.
      await record(
        app,
        'card-notes-not-ready-409',
        'GET',
        '/internal/v1/operations/op-main/card-notes',
        null,
      );
      await record(
        app,
        'card-notes-grant-too-small-400',
        'POST',
        '/internal/v1/operations/op-main/card-notes',
        {
          owners: [{ tab: 'resident', directoryCode: '101' }],
          ownerTimeoutMs: OWNER_MS,
          grantUntil: FIXED_NOW + GRID_MS - 1,
        },
      );
      blockNotes = true;
      await record(
        app,
        'card-notes-start-202',
        'POST',
        '/internal/v1/operations/op-main/card-notes',
        {
          owners: [{ tab: 'resident', directoryCode: '101' }],
          ownerTimeoutMs: OWNER_MS,
          grantUntil: T1_GRANT,
        },
      );
      await noteStarted.promise;
      await record(
        app,
        'card-notes-running-200',
        'GET',
        '/internal/v1/operations/op-main/card-notes',
        null,
      );
      await record(
        app,
        'card-notes-repeat-202',
        'POST',
        '/internal/v1/operations/op-main/card-notes',
        {
          owners: [{ tab: 'resident', directoryCode: '101' }],
          ownerTimeoutMs: OWNER_MS,
          grantUntil: T1_GRANT,
        },
      );
      await record(
        app,
        'card-notes-busy-503',
        'POST',
        '/internal/v1/operations/op-main/card-notes',
        {
          owners: [{ tab: 'vendor', directoryCode: '900' }],
          ownerTimeoutMs: OWNER_MS,
          grantUntil: T1_GRANT,
        },
      );
      noteGate.resolve();
      await operationManager.waitForIdle();
      await record(
        app,
        'card-notes-done-200',
        'GET',
        '/internal/v1/operations/op-main/card-notes',
        null,
      );
      failNotes = true;
      await record(
        app,
        'card-notes-fail-start-202',
        'POST',
        '/internal/v1/operations/op-main/card-notes',
        {
          owners: [{ tab: 'vendor', directoryCode: '900' }],
          ownerTimeoutMs: OWNER_MS,
          grantUntil: T1_GRANT,
        },
      );
      await operationManager.waitForIdle();
      await record(
        app,
        'card-notes-failed-200',
        'GET',
        '/internal/v1/operations/op-main/card-notes',
        null,
      );

      // Apply: real non-empty owners + steps covering add, update, and card add/delete (CC-8).
      const applyOwners = [
        {
          tab: 'resident',
          directoryCode: '101',
          before: {
            fields: {
              name: 'Alice',
              hide: false,
              areaCode: '555',
              phone: '555-0101',
              directoryCode: '101',
              entryCode: '1111',
              securityLevel: '02',
              floor: '',
              elevatorRefno: '',
              notes: 'Front gate',
            },
            cards: [{ device: '12345', notes: 'Gate card' }],
          },
        },
      ];
      const applySteps = [
        {
          stepId: 's1-del-dev',
          kind: 'delete_device',
          tab: 'resident',
          directoryCode: '101',
          device: '12345',
        },
        {
          stepId: 's2-add-res',
          kind: 'add_resident',
          data: { name: 'Bob', directoryCode: '102', securityLevel: '02', floor: '5' },
        },
        {
          stepId: 's3-upd-res',
          kind: 'update_resident',
          directoryCode: '101',
          data: { name: 'Alice Updated', securityLevel: '02', floor: '2' },
        },
        {
          stepId: 's4-add-dev',
          kind: 'add_device',
          tab: 'resident',
          directoryCode: '102',
          data: { device: '67890', notes: 'New card' },
        },
      ];
      await record(
        app,
        'apply-binding-mismatch-409',
        'POST',
        '/internal/v1/operations/op-main/apply',
        {
          credentials: CREDS,
          binding: SECOND_BINDING,
          owners: applyOwners,
          steps: applySteps,
          transferMode: 'delta',
          stepTimeoutMs: STEP_MS,
          grantUntil: T1_GRANT,
        },
      );
      await record(
        app,
        'apply-grant-too-small-400',
        'POST',
        '/internal/v1/operations/op-main/apply',
        {
          credentials: CREDS,
          binding: BINDING,
          owners: applyOwners,
          steps: applySteps,
          transferMode: 'delta',
          stepTimeoutMs: STEP_MS,
          grantUntil: FIXED_NOW + GRID_MS - 1,
        },
      );
      blockApply = true;
      await record(app, 'apply-accepted-202', 'POST', '/internal/v1/operations/op-main/apply', {
        credentials: CREDS,
        binding: BINDING,
        owners: applyOwners,
        steps: applySteps,
        transferMode: 'delta',
        stepTimeoutMs: STEP_MS,
        grantUntil: T1_GRANT,
      });
      await applyStarted.promise;
      await record(app, 'status-applying-200', 'GET', '/internal/v1/operations/op-main', null);
      applyGate.resolve();
      await operationManager.waitForIdle();
      await record(app, 'status-applied-200', 'GET', '/internal/v1/operations/op-main', null);
      await record(
        app,
        'projection-applied-200',
        'GET',
        '/internal/v1/operations/op-main/projection?phase=applied',
        null,
      );

      // Transmit: grant too small 400, binding mismatch 409, accepted 202, complete 200, lease 409, cancel 409.
      await record(
        app,
        'transmit-grant-too-small-400',
        'POST',
        '/internal/v1/operations/op-main/transmit',
        {
          credentials: CREDS,
          binding: BINDING,
          transferMode: 'delta',
          deadlineAt: TX_DEADLINE,
          settleDeadlineAt: TX_SETTLE,
          grantUntil: TX_DEADLINE,
        },
      );
      await record(
        app,
        'transmit-binding-mismatch-409',
        'POST',
        '/internal/v1/operations/op-main/transmit',
        {
          credentials: CREDS,
          binding: SECOND_BINDING,
          transferMode: 'delta',
          deadlineAt: TX_DEADLINE,
          settleDeadlineAt: TX_SETTLE,
          grantUntil: TX_GRANT,
        },
      );
      await record(
        app,
        'transmit-accepted-202',
        'POST',
        '/internal/v1/operations/op-main/transmit',
        {
          credentials: CREDS,
          binding: BINDING,
          transferMode: 'delta',
          deadlineAt: TX_DEADLINE,
          settleDeadlineAt: TX_SETTLE,
          grantUntil: TX_GRANT,
        },
      );
      await operationManager.waitForIdle();
      await record(
        app,
        'status-transmit-complete-200',
        'GET',
        '/internal/v1/operations/op-main',
        null,
      );
      await record(app, 'lease-terminal-409', 'POST', '/internal/v1/operations/op-main/lease', {
        grantUntil: T1_GRANT,
      });
      await record(
        app,
        'cancel-after-transmit-409',
        'POST',
        '/internal/v1/operations/op-main/cancel',
        null,
      );

      // Cancelled operation.
      await record(app, 'preflight-for-cancel-202', 'POST', '/internal/v1/operations', {
        operationId: 'op-cancel',
        credentials: CREDS,
        binding: BINDING,
        gridReadTimeoutMs: GRID_MS,
        grantUntil: T0_GRANT,
      });
      await operationManager.waitForIdle();
      await record(app, 'cancel-ok-200', 'POST', '/internal/v1/operations/op-cancel/cancel', null);
      await record(app, 'status-cancelled-200', 'GET', '/internal/v1/operations/op-cancel', null);
      await record(
        app,
        'card-notes-invalid-phase-409',
        'POST',
        '/internal/v1/operations/op-cancel/card-notes',
        {
          owners: [{ tab: 'resident', directoryCode: '101' }],
          ownerTimeoutMs: OWNER_MS,
          grantUntil: T0_GRANT,
        },
      );

      // Failed operation (AUTH_FAILED) + cancel INVALID_PHASE 409.
      failPreflightAuth = true;
      await record(app, 'preflight-for-fail-202', 'POST', '/internal/v1/operations', {
        operationId: 'op-fail',
        credentials: CREDS,
        binding: BINDING,
        gridReadTimeoutMs: GRID_MS,
        grantUntil: T0_GRANT,
      });
      await operationManager.waitForIdle();
      await record(app, 'status-failed-200', 'GET', '/internal/v1/operations/op-fail', null);
      await record(
        app,
        'cancel-failed-invalid-phase-409',
        'POST',
        '/internal/v1/operations/op-fail/cancel',
        null,
      );

      // Remaining error codes from src/sdk/errors.ts and src/server/app.ts.
      const recordDiscoverError = async (name: string, error: Error) => {
        nextDiscoverError = error;
        try {
          await record(app, name, 'POST', '/internal/v1/discover', { credentials: CREDS });
        } finally {
          nextDiscoverError = null;
        }
      };
      await recordDiscoverError(
        'discover-conflict-409',
        new DkCloudConflictError('Portal schedule is active.', { activeSendSlots: ['A'] }),
      );
      await recordDiscoverError(
        'discover-validation-422',
        new DkCloudValidationError('Invalid field value.', { field: 'name' }),
      );
      await recordDiscoverError(
        'discover-session-expired-401',
        new DkCloudSessionExpiredError('Portal session expired.'),
      );
      await recordDiscoverError(
        'discover-transport-error-502',
        new DkCloudTransportError('Portal request failed.'),
      );
      await recordDiscoverError(
        'discover-timeout-504',
        new DkCloudTimeoutError('Portal request timed out.'),
      );
      await recordDiscoverError(
        'discover-internal-error-500',
        new Error('synthetic internal failure'),
      );

      // Partial apply failure (CLOUD_PARTIAL_APPLY, 502).
      await record(app, 'preflight-for-partial-202', 'POST', '/internal/v1/operations', {
        operationId: 'op-partial',
        credentials: CREDS,
        binding: BINDING,
        gridReadTimeoutMs: GRID_MS,
        grantUntil: T0_GRANT,
      });
      await operationManager.waitForIdle();
      failApplyAfterDispatch = true;
      await record(
        app,
        'apply-for-partial-202',
        'POST',
        '/internal/v1/operations/op-partial/apply',
        {
          credentials: CREDS,
          binding: BINDING,
          owners: applyOwners,
          steps: applySteps,
          transferMode: 'delta',
          stepTimeoutMs: STEP_MS,
          grantUntil: T0_GRANT,
        },
      );
      await operationManager.waitForIdle();
      await record(
        app,
        'status-partial-apply-200',
        'GET',
        '/internal/v1/operations/op-partial',
        null,
      );
    } finally {
      await main.operationManager.shutdown();
      await main.app.close();
      await main.sessionPool.shutdown();
    }

    const contractFile: ContractFile = { routeErrors: ROUTE_ERRORS, entries };
    if (process.env.UPDATE_HTTP_CONTRACT === '1') {
      fs.writeFileSync(FIXTURE_PATH, `${JSON.stringify(contractFile, null, 2)}\n`, 'utf8');
      return;
    }
    const expected = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as ContractFile;
    assert.deepEqual(expected.routeErrors, ROUTE_ERRORS);
    assert.deepEqual(entries, expected.entries);
  });

  it('FF-6: rejects undeclared route errors when assertDeclaredErrors is enabled', async () => {
    const { app, sessionPool, operationManager } = createContractServer();
    try {
      // Override lease to throw SIDECAR_BUSY (explicitly undeclared on /lease).
      const origRenew = operationManager.renewLease.bind(operationManager);
      operationManager.renewLease = () => {
        throw new DkCloudAuthError('Undeclared auth failure on lease');
      };
      const res = await app.inject({
        method: 'POST',
        url: '/internal/v1/operations/op-x/lease',
        headers: { 'x-internal-token': VALID_TOKEN },
        payload: { grantUntil: T0_GRANT },
      });
      operationManager.renewLease = origRenew;
      assert.equal(res.statusCode, 500);
      assert.equal(res.json<{ code: string }>().code, 'UNDECLARED_ROUTE_ERROR');
      assert.equal(
        ROUTE_ERRORS['POST /internal/v1/operations/:id/lease']?.some(
          (e) => e.code === 'SIDECAR_BUSY',
        ),
        false,
      );
    } finally {
      await operationManager.shutdown();
      await app.close();
      await sessionPool.shutdown();
    }
  });
});
