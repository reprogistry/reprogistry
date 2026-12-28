/**
 * Merge a new result into a version's recorded results.
 *
 * @module merge-results
 */

import { compare as semverCompare } from 'semver';

/** @typedef {{ reproduceVersion: string, timestamp: string, diff?: object, source?: { integrity?: string | null }, invalidated?: string }} MergeableResult */

/**
 * How complete a result is: whether its source was built (no `source.integrity` of `null`), then whether it has comparison data of that build.
 * Older results could have comparison data from a separate build even when this one failed, so that only counts for a built source.
 * A result found to be built from the wrong source (its `invalidated` says why) counts as neither, so any new result replaces it.
 *
 * @param {MergeableResult} result
 * @returns {[boolean, boolean]}
 */
function completeness(result) {
	const built = !result.invalidated && result.source?.integrity !== null;
	return [built, built && !!result.diff];
}

/**
 * Keep only one result per `reproduceVersion`, sorted oldest-first: the most complete (see `completeness`), and of those, the latest.
 *
 * @template {MergeableResult} T
 * @param {T[]} existing - the version's recorded results
 * @param {T} incoming - the new result
 * @returns {T[]}
 */
export default function mergeResults(existing, incoming) {
	/** @type {Map<string, T>} */
	const byReproduceVersion = new Map();
	for (const r of [...existing, incoming]) {
		const prev = byReproduceVersion.get(r.reproduceVersion);
		if (prev) {
			const [prevBuilt, prevHasDiff] = completeness(prev);
			const [currBuilt, currHasDiff] = completeness(r);
			if (
				(currBuilt && !prevBuilt)
				|| (currBuilt === prevBuilt && currHasDiff && !prevHasDiff)
				|| (currBuilt === prevBuilt && currHasDiff === prevHasDiff && new Date(r.timestamp) > new Date(prev.timestamp))
			) {
				byReproduceVersion.set(r.reproduceVersion, r);
			}
		} else {
			byReproduceVersion.set(r.reproduceVersion, r);
		}
	}

	return [...byReproduceVersion.values()].sort((a, b) => {
		const dA = Number(new Date(a.timestamp));
		const dB = Number(new Date(b.timestamp));
		return dA - dB || semverCompare(a.reproduceVersion, b.reproduceVersion);
	});
}
