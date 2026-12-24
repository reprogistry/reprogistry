/**
 * Convert the results in a checkout of the `data` branch to the stored comparison format (see `stored-comparison.mjs`), written without indentation.
 * Results of packages in a monorepo whose comparison was rebuilt from the repo root, not the package's directory, are removed, so the version is reproduced again.
 *
 * @module convert-results
 */

import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseSourceLocation } from './repo-fallback.mjs';
import { storedComparison } from './stored-comparison.mjs';

/** @typedef {import('./compare.mjs').ComparisonResult} ComparisonResult */
/** @typedef {{ timestamp: string, diff?: ComparisonResult | import('./stored-comparison.mjs').StoredComparison, source?: { spec?: string, location?: string } }} StoredResult */

/** When ingest started reusing `reproduce`'s build for comparisons; no result of a monorepo package recorded since was rebuilt from the repo root. */
const REUSED_BUILD_SINCE = '2026-12-24T01:14:05Z';

/**
 * Whether a result's comparison was rebuilt from the root of its package's monorepo:
 * until comparisons reused `reproduce`'s build, they were rebuilt in the directory named by the source's location, which for most monorepo packages names none,
 * even when the source's spec does (as `::path:<directory>`).
 *
 * @param {StoredResult} result
 * @returns {boolean}
 */
export function isRootRebuilt({
	diff, source, timestamp,
}) {
	return !!diff
		&& 'summary' in diff
		&& timestamp < REUSED_BUILD_SINCE
		&& !!source?.spec?.includes('::path:')
		&& !parseSourceLocation(/** @type {string} */ (source.location)).subdir;
}

/**
 * @param {StoredResult[]} results - a version's results
 * @returns {StoredResult[]} the results, with each comparison stored with a summary converted, and without those rebuilt from a monorepo's root
 */
export function convertResults(results) {
	return results
		.filter((result) => !isRootRebuilt(result))
		.map((result) => (result.diff && 'summary' in result.diff ? { ...result, diff: storedComparison(result.diff) } : result));
}

/**
 * Convert every result file under `resultsDir`, removing any left with no results.
 *
 * @param {string} resultsDir - the `results` directory of a checkout of the `data` branch
 * @returns {Promise<{ converted: number, removedResults: number, removedFiles: number }>}
 */
export default async function convertResultsDir(resultsDir) {
	const counts = {
		converted: 0, removedFiles: 0, removedResults: 0,
	};
	const entries = await readdir(resultsDir, { recursive: true, withFileTypes: true });
	for (const entry of entries.filter((e) => e.isFile())) {
		const file = path.join(entry.parentPath, entry.name);
		const contents = await readFile(file, 'utf8'); // eslint-disable-line no-await-in-loop
		/** @type {StoredResult[]} */
		const results = JSON.parse(contents);
		const converted = convertResults(results);
		counts.removedResults += results.length - converted.length;
		if (converted.length === 0) {
			await rm(file); // eslint-disable-line no-await-in-loop
			counts.removedFiles += 1;
		} else {
			const output = `${JSON.stringify(converted)}\n`;
			if (output !== contents) {
				await writeFile(file, output); // eslint-disable-line no-await-in-loop
				counts.converted += 1;
			}
		}
	}
	return counts;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [resultsDir] = process.argv.slice(2);
	if (resultsDir) {
		console.log(await convertResultsDir(resultsDir));
	} else {
		console.error('usage: convert-results.mjs <results directory>');
		process.exitCode = 1;
	}
}
