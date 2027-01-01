/**
 * @module server/app
 * Fastify 5 application factory for the internal DK Cloud HTTP sidecar.
 */

import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import { DkCloudError } from '../sdk/errors.ts';
import { type OperationManager, toSafeOperationError } from '../sdk/operations.ts';
import type { DiscoverEntrySystem } from '../sdk/types.ts';
import { assertValidSidecarToken } from './auth.ts';
import { ROUTE_ERRORS, registerSidecarRoutes } from './routes.ts';
import type { ManagedSession, SessionPool } from './session-pool.ts';

/** Required collaborators and runtime options for {@link createSidecarApp}. */
export interface CreateSidecarAppOptions<TSession extends ManagedSession> {
  /** Shared 64-hex `CLOUD_SIDECAR_TOKEN`. Required; startup fails if invalid. */
  token: string;
  sessionPool: SessionPool<TSession>;
  operationManager: OperationManager<TSession>;
  discoverSystems: (session: TSession) => Promise<DiscoverEntrySystem[]>;
  logger?: FastifyServerOptions['logger'];
  startedAt?: number;
  /** Enforce {@link ROUTE_ERRORS} on every matched-route error response (defaults to `NODE_ENV === 'test'`). */
  assertDeclaredErrors?: boolean;
}

/** Creates the production Pino logger configuration logging route templates and error names only. */
export function createSidecarLoggerOptions(
  stream?: NodeJS.WritableStream,
): Exclude<FastifyServerOptions['logger'], boolean | undefined> {
  const options: Exclude<FastifyServerOptions['logger'], boolean | undefined> = {
    level: 'info',
    redact: {
      paths: [
        'req.headers["x-internal-token"]',
        'req.headers.authorization',
        '*.password',
        '*.credentials',
        '*.token',
        '*.guid',
        '*.mc',
        '*.pn',
        '*.username',
        '*.wirePhone',
        '*.masterCode',
        '*.systemPhone',
      ],
      censor: '[REDACTED]',
    },
    serializers: {
      req(request) {
        return {
          method: request.method,
          route: request.routeOptions?.url ?? 'unmatched',
        };
      },
      err(error) {
        return {
          type: error.name,
          message: '[REDACTED]',
          stack: '',
        };
      },
    },
  };
  if (stream !== undefined) {
    options.stream = stream;
  }
  return options;
}

function isFastifyClientError(error: unknown): error is FastifyError {
  return (
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    typeof error.statusCode === 'number' &&
    error.statusCode >= 400 &&
    error.statusCode < 500
  );
}

/**
 * Builds a Fastify 5 sidecar application with redacted Pino logging, strict token auth,
 * Zod 4 request validation, and centralized {@link DkCloudError} HTTP status mapping.
 */
export function createSidecarApp<TSession extends ManagedSession>(
  options: CreateSidecarAppOptions<TSession>,
): FastifyInstance {
  const token = assertValidSidecarToken(options.token);
  const startedAt = options.startedAt ?? Date.now();
  const { sessionPool, operationManager, discoverSystems } = options;
  const checkRouteErrors = options.assertDeclaredErrors ?? process.env.NODE_ENV === 'test';

  const app = Fastify({
    logger: options.logger ?? createSidecarLoggerOptions(),
    bodyLimit: 4 * 1024 * 1024,
  });

  if (checkRouteErrors) {
    app.addHook('onSend', async (request, reply, payload) => {
      if (reply.statusCode < 400) {
        return payload;
      }
      const routeUrl = request.routeOptions?.url;
      if (routeUrl === undefined) {
        return payload;
      }
      const routeKey = `${request.method.toUpperCase()} ${routeUrl}`;
      const declared = ROUTE_ERRORS[routeKey];
      let code: unknown;
      if (typeof payload === 'string') {
        try {
          const parsed: unknown = JSON.parse(payload);
          if (typeof parsed === 'object' && parsed !== null && 'code' in parsed) {
            code = parsed.code;
          }
        } catch {
          code = undefined;
        }
      }
      if (
        declared === undefined ||
        typeof code !== 'string' ||
        !declared.some((entry) => entry.status === reply.statusCode && entry.code === code)
      ) {
        const message = `Undeclared error response on ${routeKey}: status=${reply.statusCode} code=${String(code)}`;
        void reply.code(500);
        return JSON.stringify({ code: 'UNDECLARED_ROUTE_ERROR', message });
      }
      return payload;
    });
  }

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof DkCloudError) {
      const status = error.statusCode ?? 500;
      const safe = toSafeOperationError(error);
      const payload: { code: string; message: string; details?: unknown } = {
        code: safe.code,
        message: safe.message,
      };
      if (safe.details !== undefined) {
        payload.details = safe.details;
      }
      void reply.code(status).send(payload);
      return;
    }

    if (isFastifyClientError(error)) {
      void reply.code(error.statusCode ?? 400).send({
        code: 'BAD_REQUEST',
        message: 'Invalid request.',
      });
      return;
    }

    const errorName = error instanceof Error ? error.name : typeof error;
    app.log.error({ errorName }, 'Unhandled sidecar error');
    void reply.code(500).send({
      code: 'INTERNAL_ERROR',
      message: 'Internal sidecar error.',
    });
  });

  app.setNotFoundHandler((_request, reply) => {
    void reply.code(404).send({
      code: 'NOT_FOUND',
      message: 'Route not found.',
    });
  });

  registerSidecarRoutes(app, {
    token,
    startedAt,
    sessionPool,
    operationManager,
    discoverSystems,
  });

  return app;
}
