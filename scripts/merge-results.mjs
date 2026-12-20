/**
 * Merge a new result into a version's recorded results.
 *
 * @module merge-results
 */

import { compare as semverCompare } from 'semver';

/** @typedef {{ reproduceVersion: string, timestamp: string, diff?: { summary?: object } }} MergeableResult */

/**
 * Keep only the latest result per `reproduceVersion`, preferring results with comparison data, sorted oldest-first.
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
			const prevHasDiff = !!prev.diff?.summary;
			const currHasDiff = !!r.diff?.summary;
			if (
				(currHasDiff && !prevHasDiff)
				|| (currHasDiff === prevHasDiff && new Date(r.timestamp) > new Date(prev.timestamp))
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
