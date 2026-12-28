/**
 * Find the recorded results built from the wrong source, mark them as invalidated, and queue their versions again.
 * Earlier reproduce logic built a version with no gitHead and no version tag from its repository's HEAD,
 * and a monorepo package whose manifest names no directory from its repository's root, which is usually a different package; both still count as complete.
 *
 * - `invalidate-results.mjs find <out.json>`: read every result on the `data` branch, and write those to invalidate
 * - `invalidate-results.mjs apply <list.json>`: mark them as invalidated on the `data` branch, and queue their versions
 *
 * Environment, for `find`: `CONCURRENCY`, how many repositories' root `package.json` files to look at at once (default 8).
 *
 * @module invalidate-results
 */

import {
	mkdir,
	readFile,
	rm,
	writeFile,
} from 'fs/promises';
import path from 'path';
import { pathToFileURL } from 'url';

import {
	git,
	listFiles,
	readBlobs,
	shallowClone,
	tryPush,
	withRetries,
} from './git.mjs';
import { updateQueue } from './queue.mjs';
import REPRODUCE_VERSION from './reproduce-version.mjs';

/** @typedef {import('./result-status.mjs').RecordedResult & { timestamp: string, source?: { spec?: string, integrity?: string | null } }} Result */
/** @typedef {{ package: string, version: string, timestamp: string, reason: string }} Invalidation */
/** @typedef {{ package: string, version: string, timestamp: string, repo: string, ref: string }} RootBuild */

const READ_BATCH = 500;
const SOURCE_SPEC = /^github:(?<repo>[^/#]+\/[^/#]+)#(?<ref>.+?)(?:::path:(?<dir>.+))?$/;

/**
 * Whether a version's latest result was built from the wrong source, or might have been: from its repository's HEAD, which is wrong,
 * or from its repository's root, which is wrong only when the root's `package.json` is not the package's.
 *
 * @param {string} name
 * @param {string} version
 * @param {Result[]} results - the version's results, oldest first
 * @returns {Invalidation | RootBuild | null}
 */
export function suspect(name, version, results) {
	// whether its comparison is current does not matter: a result built from the wrong source is kept over a new attempt that cannot build at all
	const latest = results.findLast((r) => r.reproduceVersion === REPRODUCE_VERSION);
	if (!latest || latest.invalidated || !latest.source?.integrity) {
		return null;
	}
	const match = latest.source?.spec?.match(SOURCE_SPEC)?.groups;
	if (!match) {
		return null;
	}
	if (match.ref === 'HEAD') {
		return {
			package: name, reason: 'built from its repository’s HEAD, which is not its source', timestamp: latest.timestamp, version,
		};
	}
	return match.dir ? null : {
		package: name, ref: match.ref, repo: match.repo, timestamp: latest.timestamp, version,
	};
}

/**
 * The name in a repository's root `package.json` at a commit or tag, `null` if it has none, or `undefined` if that cannot be found out (eg, the repository is gone).
 *
 * @param {string} repo - `owner/name`
 * @param {string} ref
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<string | null | undefined>}
 */
export async function rootName(repo, ref, fetchImpl = fetch) {
	for (let attempt = 0; attempt < 3; attempt += 1) { // eslint-disable-line no-restricted-syntax
		const response = await fetchImpl(`https://raw.githubusercontent.com/${repo}/${encodeURIComponent(ref)}/package.json`); // eslint-disable-line no-await-in-loop
		if (response.ok) {
			try {
				const { name } = JSON.parse(await response.text()); // eslint-disable-line no-await-in-loop
				return typeof name === 'string' ? name : null;
			} catch {
				return null;
			}
		}
		if (response.status !== 429 && response.status < 500) {
			return undefined;
		}
		await new Promise((resolve) => { // eslint-disable-line no-await-in-loop
			setTimeout(resolve, (2 ** attempt) * 1e3);
		});
	}
	return undefined;
}

/**
 * Read every result on the `data` branch, and sort out those built from HEAD from those built from a repository's root.
 *
 * @returns {Promise<{ invalidations: Invalidation[], rootBuilds: RootBuild[] }>}
 */
async function readSuspects() {
	return withRetries('read the results', async () => {
		/** @type {Invalidation[]} */
		const invalidations = [];
		/** @type {RootBuild[]} */
		const rootBuilds = [];
		const clone = await shallowClone('data', { blobs: true });
		try {
			const files = [...listFiles(clone, 'HEAD')].filter(([file]) => file.startsWith('results/'));
			for (let i = 0; i < files.length; i += READ_BATCH) {
				const batch = files.slice(i, i + READ_BATCH);
				readBlobs(clone, batch.map(([, oid]) => oid)).forEach((contents, j) => {
					const match = batch[j][0].match(/^results\/(?<name>.+)\/v(?<version>[^/]+)$/)?.groups;
					try {
						const found = match && suspect(match.name, match.version, JSON.parse(contents));
						if (found && 'reason' in found) {
							invalidations.push(found);
						} else if (found) {
							rootBuilds.push(found);
						}
					} catch {
						// an unreadable file has no current result to invalidate
					}
				});
			}
			return { invalidations, rootBuilds };
		} finally {
			await rm(clone, { force: true, recursive: true });
		}
	});
}

/**
 * Read every result on the `data` branch, and find those built from the wrong source.
 *
 * @param {{ concurrency: number, fetchImpl?: typeof fetch }} options
 * @returns {Promise<{ invalidations: Invalidation[], unknown: number }>} the results to invalidate, and how many root builds could not be checked
 */
export async function find({ concurrency, fetchImpl = fetch }) {
	const { invalidations, rootBuilds } = await readSuspects();
	let unknown = 0;
	/** @type {Map<string, Promise<string | null | undefined>>} */
	const names = new Map();
	const pending = [...rootBuilds];
	await Promise.all(Array.from({ length: Math.max(1, concurrency) }, async () => {
		for (let build = pending.shift(); build; build = pending.shift()) {
			const key = `${build.repo}#${build.ref}`;
			if (!names.has(key)) {
				names.set(key, rootName(build.repo, build.ref, fetchImpl).catch(() => undefined));
			}
			const name = await names.get(key); // eslint-disable-line no-await-in-loop
			if (name === undefined) {
				unknown += 1;
			} else if (name !== build.package) {
				invalidations.push({
					package: build.package,
					reason: `built from the root of its repository, whose package.json is ${name === null ? 'unnamed' : `named ${name}`}, not from its own directory`,
					timestamp: build.timestamp,
					version: build.version,
				});
			}
		}
	}));
	return { invalidations, unknown };
}

/**
 * Mark results as invalidated on the `data` branch, in one commit, starting over whenever another push wins the race.
 * A result that has since been replaced (eg, by a new attempt) is left alone.
 *
 * @param {Invalidation[]} invalidations
 * @returns {Promise<Invalidation[]>} those marked
 */
export async function apply(invalidations) {
	if (invalidations.length === 0) {
		return [];
	}
	const dirs = [...new Set(invalidations.map((inv) => `results/${inv.package}`))];
	return /** @type {Promise<Invalidation[]>} */ (withRetries('mark results as invalidated on `data`', async () => {
		const checkout = await shallowClone('data');
		try {
			git([
				'sparse-checkout', 'set', '--cone', '--sparse-index', '--stdin',
			], { cwd: checkout, input: dirs.join('\n') });
			git([
				'checkout', '--quiet', 'data',
			], { cwd: checkout });
			/** @type {Invalidation[]} */
			const marked = [];
			for (const inv of invalidations) {
				const file = path.join(checkout, 'results', inv.package, `v${inv.version}`);
				/** @type {Result[]} */
				const results = JSON.parse(await readFile(file, 'utf8').catch(() => '[]')); // eslint-disable-line no-await-in-loop
				const result = results.find((r) => r.reproduceVersion === REPRODUCE_VERSION && r.timestamp === inv.timestamp && !r.invalidated);
				if (result) {
					result.invalidated = inv.reason;
					await writeFile(file, `${JSON.stringify(results)}\n`); // eslint-disable-line no-await-in-loop
					marked.push(inv);
				}
			}
			if (marked.length === 0) {
				return marked;
			}
			git([
				'add', '--sparse', '--pathspec-from-file=-', '--pathspec-file-nul',
			], { cwd: checkout, input: dirs.join('\0') });
			git([
				'commit', '--quiet', '-m', `results: invalidate ${marked.length} results built from the wrong source`,
			], { cwd: checkout });
			return tryPush(checkout, 'HEAD', 'data') ? marked : undefined;
		} finally {
			await rm(checkout, { force: true, recursive: true });
		}
	}));
}

/**
 * Queue the versions of invalidated results.
 *
 * @param {Invalidation[]} invalidations
 * @returns {Promise<number>} how many versions were newly queued
 */
export async function requeue(invalidations) {
	/** @type {Map<string, string[]>} */
	const byPackage = new Map();
	for (const inv of invalidations) {
		byPackage.set(inv.package, [...byPackage.get(inv.package) ?? [], inv.version]);
	}
	const entries = [...byPackage].map(([name, versions]) => ({ package: name, versions }));
	return updateQueue('queue invalidated results’ versions', (queue) => {
		const count = queue.add(entries);
		return { message: `queue: add ${count} versions of ${entries.length} packages whose results were invalidated`, result: count };
	});
}

async function main() {
	const [command, file] = process.argv.slice(2);
	if (command === 'find' && file) {
		const { invalidations, unknown } = await find({ concurrency: Number(process.env.CONCURRENCY || '8') });
		await mkdir(path.dirname(file), { recursive: true });
		await writeFile(file, JSON.stringify(invalidations));
		console.log(`found ${invalidations.length} results built from the wrong source; ${unknown} built from a repository’s root could not be checked`);
		return;
	}
	if (command === 'apply' && file) {
		/** @type {Invalidation[]} */
		const invalidations = JSON.parse(await readFile(file, 'utf8'));
		// queued first, so that a failure in between cannot leave a version invalidated but not queued, which running this again would not find
		const queued = await requeue(invalidations);
		const marked = await apply(invalidations);
		console.log(`queued ${queued} versions, and invalidated ${marked.length} results (${invalidations.length - marked.length} had since been replaced)`);
		return;
	}
	console.error('usage: invalidate-results.mjs find <out.json> | invalidate-results.mjs apply <list.json>');
	process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
