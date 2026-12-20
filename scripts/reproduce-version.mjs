/**
 * The `reproduceVersion` that every result produced by `scripts/reproduce.mjs` is recorded with.
 *
 * @module reproduce-version
 */

import pkg from '../package.json' with { type: 'json' };

/** @type {string} */
export default `${pkg.version}-local`;
