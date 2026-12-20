/**
 * Decide whether a package version's recorded results are current.
 *
 * @module result-status
 */

import COMPARISON_HASH from './comparison-hash.mjs';
import REPRODUCE_VERSION from './reproduce-version.mjs';

/** @typedef {{ reproduceVersion: string, comparisonHash?: string, diff?: object }} RecordedResult */

/**
 * Whether the results recorded for a version include one from the current reproduce and comparison logic.
 *
 * @param {RecordedResult[]} results - the version's recorded results, sorted oldest-first
 * @returns {boolean} whether the version needs no further processing
 */
export function hasCurrentResult(results) {
	// sorted oldest-first, so the last match is the most recent
	const latest = results.findLast((r) => r.reproduceVersion === REPRODUCE_VERSION);
	return !!latest && !!latest.diff && latest.comparisonHash === COMPARISON_HASH;
}
