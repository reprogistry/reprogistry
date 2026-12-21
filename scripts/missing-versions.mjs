/**
 * Find a package's published versions that still need processing.
 *
 * @module missing-versions
 */

import { readFile } from 'fs/promises';
import path from 'path';

import pacote from 'pacote';

import { isProcessed } from './result-status.mjs';

/** @typedef {{ missing: string[] } | { removed: string }} MissingVersions */

/**
 * Read a version's records from a checkout of the `data` branch.
 *
 * @template T
 * @param {string} file - the records' path, under the checkout
 * @returns {Promise<T[]>}
 */
async function readRecords(file) {
	return JSON.parse(await readFile(file, 'utf8').catch(() => '[]'));
}

/**
 * Whether the registry confirms that a package does not exist; pacote's 404s are occasionally wrong.
 *
 * @param {string} name
 * @returns {Promise<boolean>}
 */
async function confirmedMissing(name) {
	const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name).replace('%40', '@')}`);
	return response.status === 404;
}

/**
 * The versions of a package that have neither a current result nor a current skip record,
 * or why the package should be removed from the list.
 *
 * @param {string} name - package name
 * @param {string} dataDir - a checkout of the `data` branch, with at least this package's `results/` and `skipped/` directories
 * @returns {Promise<MissingVersions>}
 */
export default async function missingVersions(name, dataDir) {
	let packument;
	try {
		packument = await pacote.packument(name);
	} catch (err) {
		if (err && /** @type {{ code?: string }} */ (err).code === 'E404' && await confirmedMissing(name)) {
			return { removed: 'package no longer exists on npm' };
		}
		throw err;
	}

	const versions = Object.keys(packument?.versions ?? {});
	if (versions.length === 0) {
		return { removed: 'package has no published versions' };
	}

	const processed = await Promise.all(versions.map(async (version) => isProcessed(
		await readRecords(path.join(dataDir, 'results', name, `v${version}`)),
		await readRecords(path.join(dataDir, 'skipped', name, `v${version}`)),
	)));
	return { missing: versions.filter((_, i) => !processed[i]) };
}
