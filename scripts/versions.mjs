import { readFile } from 'fs/promises';
import path from 'path';

import pacote from 'pacote';
const { packument } = pacote;

import { setOutput } from '@actions/core';

import { isProcessed } from './result-status.mjs';

const { PACKAGE: pkg } = process.env;

const dataDir = path.join(process.cwd(), 'data');

/** @typedef {`${number}.${number}.${number}${'' | '-${string}'}`} Version */

let packumentResult;
try {
	packumentResult = await packument(`${pkg}@*`);
} catch (err) {
	if (err && /** @type {{ code?: string }} */ (err).code === 'E404') {
		// Verify the 404 by making a direct request to the npm registry
		const registryUrl = `https://registry.npmjs.org/${encodeURIComponent(/** @type {string} */ (pkg)).replace('%40', '@')}`;
		const verifyResponse = await fetch(registryUrl);
		if (verifyResponse.status === 404) {
			console.log(`Package ${pkg} confirmed not found on npm (verified via registry), marking for removal`);
			setOutput('missingRepros', '');
			setOutput('removed', 'true');
			setOutput('removedReason', 'package no longer exists on npm');
			process.exit(0);
		}
		// If verification didn't confirm 404, treat as transient error
		console.error(`Package ${pkg} got E404 from pacote but registry returned ${verifyResponse.status}, treating as error`);
		throw err;
	}
	throw err; // re-throw non-404 errors
}
// Handle packages that have been unpublished (no versions field or empty versions)
if (!packumentResult || !packumentResult.versions || Object.keys(packumentResult.versions).length === 0) {
	console.log(`Package ${pkg} has no published versions, marking for removal`);
	setOutput('missingRepros', '');
	setOutput('removed', 'true');
	setOutput('removedReason', 'package has no published versions');
	process.exit(0);
}

const versions = /** @type {Version[]} */ (Object.keys(packumentResult.versions));

/** @type {<T>(dir: string, v: string) => Promise<T[]>} */
const readRecords = async (dir, v) => JSON.parse(await readFile(path.join(dataDir, dir, /** @type {string} */ (pkg), v.replace(/^v?/, 'v')), 'utf8').catch(() => '[]'));

const processed = await Promise.all(versions.map(async (v) => isProcessed(
	await readRecords('results', v),
	await readRecords('skipped', v),
)));

const missingRepros = versions.filter((_, i) => !processed[i]);

setOutput('missingRepros', missingRepros.join('||'));
