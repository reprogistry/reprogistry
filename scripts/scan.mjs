/**
 * Find the versions of a batch of packages that still need processing.
 *
 * Environment:
 * - `PACKAGES`: JSON array of package names
 * - `OUT_DIR`: directory to write `entries.json` (queue entries for the missing versions) and `removals.txt` (`<package>||<reason>` lines) to
 * - `CONCURRENCY`: how many packages to look up at once (default 8)
 *
 * Only the batch's directories of the `data` branch are checked out.
 *
 * @module scan
 */

import { mkdir, rm, writeFile } from 'fs/promises';
import { createRequire } from 'module';
import path from 'path';

import { git, shallowClone, withRetries } from './git.mjs';
import missingVersions from './missing-versions.mjs';

// it has no types of its own
const validate = /** @type {(name: string) => { validForOldPackages: boolean }} */ (createRequire(import.meta.url)('validate-npm-package-name'));

/** @typedef {import('./queue.mjs').QueueEntry} QueueEntry */

const {
	CONCURRENCY = '8',
	OUT_DIR,
	PACKAGES,
} = process.env;
if (!OUT_DIR || !PACKAGES) {
	throw new Error('`OUT_DIR` and `PACKAGES` are required');
}

/** @type {string[]} */
const names = JSON.parse(PACKAGES);
/** @type {string[]} */
const removals = [];
const valid = names.filter((name) => {
	if (validate(name).validForOldPackages) {
		return true;
	}
	removals.push(`${name}||invalid package name`);
	return false;
});

const checkout = await withRetries('check out the batch’s records', async () => {
	const dir = await shallowClone('data');
	try {
		git([
			'sparse-checkout', 'set', '--cone', '--sparse-index', '--stdin',
		], { cwd: dir, input: valid.flatMap((name) => [`results/${name}`, `skipped/${name}`]).join('\n') });
		git([
			'checkout', '--quiet', 'data',
		], { cwd: dir });
		return dir;
	} catch (err) {
		await rm(dir, { force: true, recursive: true });
		throw err;
	}
}, { attempts: 5 });
/** @type {QueueEntry[]} */
const entries = [];
let failures = 0;
try {
	const pending = [...valid];
	await Promise.all(Array.from({ length: Number(CONCURRENCY) }, async () => {
		for (let name = pending.shift(); name; name = pending.shift()) {
			try {
				const found = await missingVersions(name, checkout); // eslint-disable-line no-await-in-loop
				if ('removed' in found) {
					removals.push(`${name}||${found.removed}`);
				} else if (found.missing.length > 0) {
					entries.push({ package: name, versions: found.missing });
				}
			} catch (err) {
				failures += 1;
				console.error(`${name}: ${/** @type {Error} */ (err).message}`);
			}
		}
	}));
} finally {
	await rm(checkout, { force: true, recursive: true });
}

await mkdir(OUT_DIR, { recursive: true });
await writeFile(path.join(OUT_DIR, 'entries.json'), JSON.stringify(entries));
await writeFile(path.join(OUT_DIR, 'removals.txt'), removals.map((line) => `${line}\n`).join(''));

const versions = entries.reduce((sum, entry) => sum + entry.versions.length, 0);
console.log(`${names.length} packages: ${versions} missing versions in ${entries.length} packages; ${removals.length} to remove; ${failures} failed to look up`);
