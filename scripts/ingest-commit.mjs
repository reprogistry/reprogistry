/**
 * Commit the results written by `scripts/ingest-worker.mjs` to the `data` branch, in one commit,
 * and list what to put back on the queue: the production dependencies they found that have no results yet,
 * and the batch's versions that were never attempted.
 *
 * Environment:
 * - `IN_DIR`: the workers' output, merged
 * - `TASKS_FILE`: the versions the batch took off the queue, as written by `queue.mjs take`
 * - `QUEUE_OUT`: file to write the versions to queue to, as queue entries
 *
 * Only the touched packages' directories are checked out, and a push that loses a race starts over from the branch's latest commit.
 *
 * @module ingest-commit
 */

import { appendFileSync, existsSync } from 'fs';
import {
	mkdir,
	readdir,
	readFile,
	rm,
	writeFile,
} from 'fs/promises';
import path from 'path';
import { pathToFileURL } from 'url';

import {
	git,
	shallowClone,
	tryPush,
	withRetries,
} from './git.mjs';
import mergeResults from './merge-results.mjs';
import { recordedVersions } from './queue.mjs';

/** @typedef {import('./merge-results.mjs').MergeableResult} MergeableResult */
/** @typedef {{ name: string, version: string }} DepInfo */
/** @typedef {import('./queue.mjs').QueueEntry} QueueEntry */
/** @typedef {import('./queue.mjs').Task} Task */

const MAX_LISTED = 100;

/**
 * List the files under a directory, relative to it.
 *
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function listFiles(dir) {
	if (!existsSync(dir)) {
		return [];
	}
	const entries = await readdir(dir, { recursive: true, withFileTypes: true });
	return entries
		.filter((entry) => entry.isFile())
		.map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
}

/**
 * Read the files a worker wrote under one of its directories: `<package>/v<version>.json`.
 *
 * @template T
 * @param {string} dir
 * @returns {Promise<{ name: string, version: string, contents: T }[]>}
 */
export async function readOutput(dir) {
	const files = await listFiles(dir);
	const read = await Promise.all(files.map(async (file) => {
		const match = file.match(/^(?<name>.+)\/v(?<version>[^/]+)\.json$/);
		if (!match?.groups) {
			return null;
		}
		const { name, version } = match.groups;
		try {
			return {
				contents: /** @type {T} */ (JSON.parse(await readFile(path.join(dir, file), 'utf8'))), name, version,
			};
		} catch (err) {
			console.warn(`skipping unreadable output ${path.join(dir, file)}: ${/** @type {Error} */ (err).message}`);
			return null;
		}
	}));
	return read.filter((output) => output !== null);
}

/**
 * Merge new results into a checkout of the `data` branch.
 *
 * @param {string} checkout
 * @param {{ name: string, version: string, contents: MergeableResult }[]} results
 */
export async function applyResults(checkout, results) {
	await Promise.all(results.map(async ({
		contents, name, version,
	}) => {
		const file = path.join(checkout, 'results', name, `v${version}`);
		await mkdir(path.dirname(file), { recursive: true });
		/** @type {MergeableResult[]} */
		const existing = existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) : [];
		await writeFile(file, `${JSON.stringify(mergeResults(existing, contents), null, '\t')}\n`);
	}));
}

/**
 * Group dependencies by package, leaving out versions that already have results.
 *
 * @param {DepInfo[]} deps
 * @param {Set<string>} recorded - `<package>@<version>` for each version with results
 * @returns {QueueEntry[]}
 */
export function unrecordedDeps(deps, recorded) {
	/** @type {Map<string, Set<string>>} */
	const byPackage = new Map();
	for (const { name, version } of deps) {
		if (!recorded.has(`${name}@${version}`)) {
			if (!byPackage.has(name)) {
				byPackage.set(name, new Set());
			}
			/** @type {Set<string>} */ (byPackage.get(name)).add(version);
		}
	}
	return [...byPackage].map(([name, versions]) => ({ package: name, versions: [...versions] }));
}

/**
 * @param {string} cwd
 * @returns {boolean}
 */
function hasStagedChanges(cwd) {
	try {
		git([
			'diff', '--cached', '--quiet',
		], { cwd });
		return false;
	} catch {
		return true;
	}
}

/**
 * @param {string[]} names
 * @param {number} count
 * @returns {string}
 */
function commitMessage(names, count) {
	const listed = names.slice(0, MAX_LISTED).map((name) => `- \`${name}\``);
	if (names.length > MAX_LISTED) {
		listed.push(`- and ${names.length - MAX_LISTED} more`);
	}
	return `results: ${count} versions of ${names.length} packages\n\n${listed.join('\n')}\n`;
}

/**
 * Commit a batch's results, and find what to put back on the queue:
 * its dependencies' versions that have no results, and the batch's versions that were never attempted (eg, not started before the deadline, or in a job that failed).
 *
 * @param {string} inDir - the workers' output, merged
 * @param {Task[]} [tasks] - the versions the batch took off the queue
 * @returns {Promise<{ entries: QueueEntry[], attempted: number }>} the versions to queue, and how many of the batch's versions were attempted
 */
export async function commitOutput(inDir, tasks = []) {
	/** @type {{ name: string, version: string, contents: MergeableResult }[]} */
	const results = await readOutput(path.join(inDir, 'results'));
	/** @type {{ name: string, version: string, contents: DepInfo[] }[]} */
	const depsFiles = await readOutput(path.join(inDir, 'deps'));
	const deps = depsFiles.flatMap(({ contents }) => contents);
	const names = [...new Set(results.map(({ name }) => name))].sort();
	const depNames = [...new Set(deps.map(({ name }) => name))];

	const recorded = await withRetries('commit results to `data`', async () => {
		const checkout = await shallowClone('data');
		try {
			if (results.length > 0) {
				git([
					'sparse-checkout', 'set', '--cone', '--sparse-index', '--stdin',
				], { cwd: checkout, input: names.map((name) => `results/${name}`).join('\n') });
				git([
					'checkout', '--quiet', 'data',
				], { cwd: checkout });
				await applyResults(checkout, results);
				// on stdin, since a batch can touch more directories than fit in a command line
				git([
					'add', '--sparse', '--pathspec-from-file=-', '--pathspec-file-nul',
				], { cwd: checkout, input: names.map((name) => `results/${name}`).join('\0') });
				if (hasStagedChanges(checkout)) {
					git([
						'commit', '--quiet', '-m', commitMessage(names, results.length),
					], { cwd: checkout });
					if (!tryPush(checkout, 'HEAD', 'data')) {
						return undefined;
					}
				}
			}
			return recordedVersions(checkout, depNames);
		} finally {
			await rm(checkout, { force: true, recursive: true });
		}
	});

	const entries = unrecordedDeps(deps, recorded);
	/** @type {{ name: string, version: string, contents: { outcome: string } }[]} */
	const outcomes = await readOutput(path.join(inDir, 'outcomes'));
	const unfinished = unrecordedDeps(
		tasks.map((task) => ({ name: task.package, version: task.version })),
		new Set([...outcomes, ...results].map(({ name, version }) => `${name}@${version}`)),
	);
	console.log(`committed ${results.length} results for ${names.length} packages; ${entries.length} dependency packages have versions without results; ${unfinished.length} packages have versions to put back on the queue`);
	return { attempted: outcomes.length, entries: [...unfinished, ...entries] };
}

async function main() {
	const {
		IN_DIR, QUEUE_OUT, TASKS_FILE,
	} = process.env;
	if (!IN_DIR || !QUEUE_OUT) {
		throw new Error('`IN_DIR` and `QUEUE_OUT` are required');
	}
	/** @type {Task[]} */
	const tasks = TASKS_FILE ? JSON.parse(await readFile(TASKS_FILE, 'utf8')) : [];
	const { attempted, entries } = await commitOutput(IN_DIR, tasks);
	await writeFile(QUEUE_OUT, JSON.stringify(entries));
	if (process.env.GITHUB_OUTPUT) {
		appendFileSync(process.env.GITHUB_OUTPUT, `attempted=${attempted}\n`);
	}
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
