/**
 * How a comparison is stored in a result, and how to summarize one.
 *
 * @module stored-comparison
 */

/** @typedef {import('./compare.mjs').ComparisonResult} ComparisonResult */
/** @typedef {import('./compare.mjs').ComparisonSummary} ComparisonSummary */

/**
 * A comparison as it is stored: only what cannot be derived from it or from the published package.
 * The published package's file list, hashes, and sizes come from its tarball; totals and the score come from these counts.
 *
 * @typedef {object} StoredComparison
 * @property {number} matchingFiles - how many files are the same in both
 * @property {Record<string, string>} differentFiles - each file whose content differs, with the SHA-256 hash of its rebuilt content
 * @property {string[]} missingInSource - the published files that the rebuilt package lacks
 * @property {number} missingInPackage - how many files are only in the rebuilt package
 */

/**
 * @param {ComparisonResult} comparison
 * @returns {StoredComparison}
 */
export function storedComparison({ files, summary }) {
	/** @type {[string, string][]} */
	const different = [];
	/** @type {string[]} */
	const missingInSource = [];
	for (const [file, { sourceHash, status }] of Object.entries(files)) {
		if (status === 'content') {
			different.push([file, /** @type {string} */ (sourceHash)]);
		} else if (status === 'missing-in-source') {
			missingInSource.push(file);
		}
	}
	// sorted by code unit, not by locale, so the same comparison is always stored the same way, whatever order the filesystem listed its files in
	return {
		differentFiles: Object.fromEntries(different.sort(([a], [b]) => (a < b ? -1 : 1))),
		matchingFiles: summary.matchingFiles,
		missingInPackage: summary.missingInPackage,
		missingInSource: missingInSource.sort(),
	};
}

/**
 * Summarize a stored comparison, or one stored before only what cannot be derived was kept (which carries its own summary).
 *
 * @param {StoredComparison | { summary: ComparisonSummary }} diff
 * @returns {ComparisonSummary}
 */
export function comparisonSummary(diff) {
	if ('summary' in diff) {
		return diff.summary;
	}
	const differentFiles = Object.keys(diff.differentFiles).length;
	const missingInSource = diff.missingInSource.length;
	const totalFiles = diff.matchingFiles + differentFiles + missingInSource + diff.missingInPackage;
	return {
		differentFiles,
		matchingFiles: diff.matchingFiles,
		missingInPackage: diff.missingInPackage,
		missingInSource,
		score: totalFiles > 0 ? diff.matchingFiles / totalFiles : 1,
		totalFiles,
	};
}
