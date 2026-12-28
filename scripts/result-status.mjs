/**
 * Decide whether a package version needs (re)processing.
 *
 * @module result-status
 */

import COMPARISON_HASH from './comparison-hash.mjs';
import REPRODUCE_VERSION from './reproduce-version.mjs';

/** @typedef {{ reproduceVersion: string, comparisonHash?: string, diff?: object, source?: { integrity?: string | null }, invalidated?: string }} RecordedResult */
/** @typedef {'no-source' | 'failed' | 'timed out' | 'comparison failed' | 'build failed' | 'unsupported'} SkipReason */
/** @typedef {{ reason: SkipReason, reproduceVersion: string, timestamp: string, comparisonHash?: string, attempts?: number }} SkipRecord */

/** How many times a version that failed, timed out, or whose comparison or build failed, is tried before it is left alone. */
export const MAX_ATTEMPTS = 3;

/**
 * Whether the results recorded for a version include a complete one from the current reproduce and comparison logic:
 * one with comparison data, from source that was built, since a build can fail for reasons (eg, a registry or GitHub outage) that may not happen again,
 * and that has not since been found to be built from the wrong source (its `invalidated` says why).
 *
 * @param {RecordedResult[]} results - the version's recorded results, sorted oldest-first
 * @returns {boolean}
 */
export function hasCurrentResult(results) {
	// sorted oldest-first, so the last match is the most recent
	const latest = results.findLast((r) => r.reproduceVersion === REPRODUCE_VERSION);
	return !!latest && !latest.invalidated && latest.comparisonHash === COMPARISON_HASH && !!latest.diff && latest.source?.integrity !== null;
}

/**
 * Whether a skip record's reason will not change on another attempt with the same reproduce logic:
 * there is no source to reproduce from (eg, the version is not published), or the source cannot be built, for a reason `reproduce` recorded
 * (eg, the npm the version was published with cannot install dependencies as of its publish time, the repository has no commit or tag for it, or a dependency had no matching version as of its publish time).
 *
 * @param {SkipRecord} skip
 * @returns {boolean}
 */
function isFinal(skip) {
	return skip.reason === 'no-source' || skip.reason === 'unsupported';
}

/**
 * Whether two skip records come from the same reproduce and comparison logic, so their attempts add up.
 * Final reasons (see `isFinal`) do not depend on the comparison logic, so those records only need the same reproduce version.
 *
 * @param {SkipRecord} skip
 * @param {Pick<SkipRecord, 'reproduceVersion' | 'comparisonHash'>} logic
 * @returns {boolean}
 */
export function isSameLogic(skip, logic) {
	return skip.reproduceVersion === logic.reproduceVersion && (isFinal(skip) || skip.comparisonHash === logic.comparisonHash);
}

/**
 * Whether a version needs no further processing: it has a complete current result,
 * or the current reproduce logic found it has no source or cannot be built, or the current reproduce and comparison logic has tried it `MAX_ATTEMPTS` times (see `skipped/` on the `data` branch).
 *
 * @param {RecordedResult[]} results - the version's recorded results, sorted oldest-first
 * @param {SkipRecord[]} skips - the version's skip records
 * @returns {boolean}
 */
export function isProcessed(results, skips) {
	if (hasCurrentResult(results)) {
		return true;
	}
	const skip = skips.findLast((s) => isSameLogic(s, { comparisonHash: COMPARISON_HASH, reproduceVersion: REPRODUCE_VERSION }));
	return !!skip && (isFinal(skip) || (skip.attempts ?? 1) >= MAX_ATTEMPTS);
}
