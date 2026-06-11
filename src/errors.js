/** Error whose message is intended to be read verbatim by the calling model. */
export class UserError extends Error {}

/**
 * Narrow away null/undefined or fail with an actionable message.
 * @template T
 * @param {T | null | undefined} v
 * @param {string} msg
 * @returns {T}
 */
export function must(v, msg) {
  if (v === null || v === undefined) throw new UserError(msg);
  return v;
}

/**
 * @param {boolean} cond
 * @param {string} msg
 * @returns {asserts cond}
 */
export function check(cond, msg) {
  if (!cond) throw new UserError(msg);
}
