/**
 * @module server/index
 * Process entrypoint for the internal DK Cloud HTTP sidecar.
 */

import { discoverEntrySystems } from '../sdk/entry-systems.ts';
import { OperationManager, defaultOperationBackend } from '../sdk/operations.ts';
import type { DoorKingSession } from '../sdk/session.ts';
import { createSidecarApp } from './app.ts';
import { assertValidSidecarToken } from './auth.ts';
import { raceWithDeadline } from '../sdk/dom-helpers.ts';
import {
  DEFAULT_MAX_SESSIONS,
  DEFAULT_SESSION_IDLE_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  createDefaultSessionPool,
  validateCloudBaseUrl,
} from './session-pool.ts';

function parsePositiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

function parsePort(raw: string | undefined, fallback: number): number {
  const port = parsePositiveInt('PORT', raw, fallback);
  if (port > 65535) {
    throw new Error('PORT must be between 1 and 65535.');
  }
  return port;
}

async function main(): Promise<void> {
  const token = assertValidSidecarToken(process.env.CLOUD_SIDECAR_TOKEN);
  const host = process.env.HOST?.trim() || '0.0.0.0';
  const port = parsePort(process.env.PORT, 8090);
  const maxSessions = parsePositiveInt(
    'CLOUD_MAX_SESSIONS',
    process.env.CLOUD_MAX_SESSIONS,
    DEFAULT_MAX_SESSIONS,
  );
  const idleMs = parsePositiveInt(
    'CLOUD_SESSION_IDLE_MS',
    process.env.CLOUD_SESSION_IDLE_MS,
    DEFAULT_SESSION_IDLE_MS,
  );
  const baseUrl = validateCloudBaseUrl(process.env.CLOUD_BASE_URL);

  const sessionPool = createDefaultSessionPool({
    baseUrl,
    maxSessions,
    idleMs,
    shutdownTimeoutMs: DEFAULT_SHUTDOWN_TIMEOUT_MS,
    onDiagnostic: (event, errorName) => {
      console.warn(`session-pool ${event}: ${errorName}`);
    },
  });
  const operationManager = new OperationManager<DoorKingSession>({
    leaseProvider: sessionPool,
    backend: defaultOperationBackend,
    onDiagnostic: (message) => {
      console.info(message);
    },
  });
  const app = createSidecarApp({
    token,
    sessionPool,
    operationManager,
    discoverSystems: discoverEntrySystems,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.info(`Received ${signal}; draining sidecar.`);
    const shutdownDeadlineAt = Date.now() + DEFAULT_SHUTDOWN_TIMEOUT_MS;
    try {
      await raceWithDeadline(
        (async () => {
          await operationManager.shutdown();
          await app.close();
          await sessionPool.shutdown();
        })(),
        shutdownDeadlineAt,
        `Sidecar shutdown exceeded ${DEFAULT_SHUTDOWN_TIMEOUT_MS}ms outer deadline.`,
        { timeoutMs: DEFAULT_SHUTDOWN_TIMEOUT_MS },
      );
      process.exit(0);
    } catch (error) {
      await sessionPool.forceKillBrowsers();
      console.error(
        `Graceful shutdown exceeded outer deadline (${DEFAULT_SHUTDOWN_TIMEOUT_MS}ms) or failed; browser process killed:`,
        error instanceof Error ? error.message : typeof error,
      );
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });

  await app.listen({ host, port });
  console.info(`doorking-cloud sidecar listening on http://${host}:${port}`);
}

main().catch((error: unknown) => {
  console.error('Sidecar failed:', error instanceof Error ? error.name : typeof error);
  process.exit(1);
});
