/**
 * @module sdk/canonical-json
 * Deterministic JSON serialization with sorted object keys for hashing and equality checks.
 */

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeValue(entry);
    }
  }
  return sorted;
}

/**
 * Serializes `value` to canonical JSON with lexicographically sorted object keys
 * and omitted `undefined` object properties (`undefined` array elements become `null`).
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}
