/**
 * @module server/auth
 * Internal shared-token authentication helpers for the DK Cloud sidecar.
 */

import { timingSafeEqual } from 'node:crypto';

const SIDECAR_TOKEN_PATTERN = /^[0-9a-fA-F]{64}$/;

/**
 * Validates `CLOUD_SIDECAR_TOKEN` at startup.
 * Fails closed unless the value is an exact 64-character hexadecimal string.
 */
export function assertValidSidecarToken(token: string | undefined): string {
  if (typeof token !== 'string' || !SIDECAR_TOKEN_PATTERN.test(token)) {
    throw new Error('CLOUD_SIDECAR_TOKEN must be a 64-character hexadecimal string.');
  }
  return token;
}

/**
 * Compares the `X-Internal-Token` header against the configured 64-hex token
 * in constant time using `crypto.timingSafeEqual`.
 */
export function verifyInternalToken(
  headerValue: string | string[] | undefined,
  expectedToken: string,
): boolean {
  if (typeof headerValue !== 'string' || !SIDECAR_TOKEN_PATTERN.test(headerValue)) {
    return false;
  }
  const actualBuf = Buffer.from(headerValue, 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}
