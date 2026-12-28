/**
 * Commit the results and skip records written by `scripts/ingest-worker.mjs` to the `data` branch, in one commit,
 * and list what to put back on the queue: the production dependencies they found that have neither yet,
 * and the batch's versions that were never attempted or have attempts left.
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
import { isProcessed } from './result-status.mjs';

/** @typedef {import('./merge-results.mjs').MergeableResult} MergeableResult */
/** @typedef {{ name: string, version: string }} DepInfo */
/** @typedef {import('./queue.mjs').QueueEntry} QueueEntry */
/** @typedef {import('./queue.mjs').Task} Task */
/** @typedef {import('./result-status.mjs').SkipRecord} SkipRecord */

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
 * Merge new records into a checkout of the `data` branch, at `<dir>/<package>/v<version>`.
 *
 * @template T
 * @param {string} checkout
 * @param {{ dir: string, records: { name: string, version: string, contents: T }[], merge: (existing: T[], incoming: T) => T[] }} options - `dir` is `results` or `skipped`
 * @returns {Promise<Map<string, T[]>>} each `<package>@<version>`'s records, after merging
 */
async function applyRecords(checkout, {
	dir, records, merge,
}) {
	return new Map(await Promise.all(records.map(async ({
		contents, name, version,
	}) => {
		const file = path.join(checkout, dir, name, `v${version}`);
		await mkdir(path.dirname(file), { recursive: true });
		/** @type {T[]} */
		const existing = existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) : [];
		const merged = merge(existing, contents);
		await writeFile(file, `${JSON.stringify(merged)}\n`);
		return /** @type {const} */ ([`${name}@${version}`, merged]);
	})));
}

/**
 * Keep one skip record per reproduce version and comparison hash: the newest, counting the attempts made with that logic.
 * A record that is already there (eg, from a commit step that ran twice) is not counted again.
 *
 * @param {SkipRecord[]} existing
 * @param {SkipRecord} incoming
 * @returns {SkipRecord[]}
 */
export function mergeSkips(existing, incoming) {
	/** @type {(skip: SkipRecord) => boolean} */
	const sameLogic = (skip) => skip.reproduceVersion === incoming.reproduceVersion && skip.comparisonHash === incoming.comparisonHash;
	const previous = existing.findLast(sameLogic);
	if (previous?.timestamp === incoming.timestamp) {
		return existing;
	}
	return [
		...existing.filter((skip) => !sameLogic(skip)),
		{ ...incoming, attempts: (previous?.attempts ?? 0) + (incoming.attempts ?? 1) },
	];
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
 * Check out the batch's packages' directories of a `data` clone, merge the batch's records into them, and stage the changes.
 *
 * @param {string} checkout - a clone of the `data` branch, without a checkout
 * @param {{ dirs: string[], results: { name: string, version: string, contents: MergeableResult }[], skips: { name: string, version: string, contents: SkipRecord }[] }} batch
 * @returns {Promise<{ results: Map<string, MergeableResult[]>, skips: Map<string, SkipRecord[]> }>} the records, after merging
 */
async function stageRecords(checkout, {
	dirs, results, skips,
}) {
	git([
		'sparse-checkout', 'set', '--cone', '--sparse-index', '--stdin',
	], { cwd: checkout, input: dirs.join('\n') });
	git([
		'checkout', '--quiet', 'data',
	], { cwd: checkout });
	const merged = {
		results: await applyRecords(checkout, {
			dir: 'results', merge: mergeResults, records: results,
		}),
		skips: await applyRecords(checkout, {
			dir: 'skipped', merge: mergeSkips, records: skips,
		}),
	};
	// on stdin, since a batch can touch more directories than fit in a command line
	git([
		'add', '--sparse', '--pathspec-from-file=-', '--pathspec-file-nul',
	], { cwd: checkout, input: dirs.join('\0') });
	return merged;
}

/**
 * The batch's versions to put back on the queue: those never attempted, and those attempted but not yet processed.
 *
 * @param {{ name: string, version: string }[]} outcomes - the versions that were attempted
 * @param {Task[]} tasks - the versions the batch took off the queue
 * @param {{ results: Map<string, MergeableResult[]>, skips: Map<string, SkipRecord[]> }} merged - the attempted versions' records, after merging
 * @returns {QueueEntry[]}
 */
function unfinishedTasks(outcomes, tasks, merged) {
	const finished = new Set(outcomes
		.map(({ name, version }) => `${name}@${version}`)
		.filter((key) => isProcessed(merged.results.get(key) ?? [], merged.skips.get(key) ?? [])));
	return unrecordedDeps(tasks.map((task) => ({ name: task.package, version: task.version })), finished);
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
 * @param {number} results - how many results, including those whose comparison or build failed
 * @param {number} skips - how many skip records
 * @returns {string}
 */
function commitMessage(names, results, skips) {
	const listed = names.slice(0, MAX_LISTED).map((name) => `- \`${name}\``);
	if (names.length > MAX_LISTED) {
		listed.push(`- and ${names.length - MAX_LISTED} more`);
	}
	return `results: ${results} results and ${skips} skip records for ${names.length} packages\n\n${listed.join('\n')}\n`;
}

/**
 * Count queue entries' versions.
 *
 * @param {QueueEntry[]} entries
 * @returns {number}
 */
function countVersions(entries) {
	return entries.reduce((sum, entry) => sum + entry.versions.length, 0);
}

/**
 * Describe what a batch did, counting each version once: a version whose build failed has both a result and a skip record.
 * "Compared" versions have comparison data, which may still show differences; "reproduced" ones packed to exactly the published tarball.
 *
 * @param {{ entries: QueueEntry[], outcomes: { contents: { outcome: string } }[], results: { contents: MergeableResult & { reproduced?: boolean } }[], unfinished: QueueEntry[] }} batch
 * @returns {string}
 */
export function describeBatch({
	entries, outcomes, results, unfinished,
}) {
	/** @type {Map<string, number>} */
	const byOutcome = new Map();
	for (const { contents: { outcome } } of outcomes) {
		const label = outcome === 'reproduced' ? 'compared' : outcome;
		byOutcome.set(label, (byOutcome.get(label) ?? 0) + 1);
	}
	const counts = [...byOutcome].sort(([a], [b]) => (a < b ? -1 : Number(a > b))).map(([label, count]) => `${count} ${label}`);
	const reproduced = results.filter(({ contents }) => contents.reproduced).length;
	return `attempted ${outcomes.length} versions (${counts.join(', ') || 'none'}; ${reproduced} reproduced exactly); putting ${countVersions(unfinished)} unfinished versions back on the queue; ${countVersions(entries)} dependency versions of ${entries.length} packages have no records`;
}

/**
 * Commit a batch's results and skip records, and find what to put back on the queue:
 * its dependencies' versions that have neither, and the batch's versions that were never attempted (eg, not started before the deadline, or in a job that failed),
 * or that are not yet processed (see `isProcessed`) but have attempts left.
 *
 * @param {string} inDir - the workers' output, merged
 * @param {Task[]} [tasks] - the versions the batch took off the queue
 * @returns {Promise<{ entries: QueueEntry[], attempted: number }>} the versions to queue, and how many of the batch's versions were attempted
 */
export async function commitOutput(inDir, tasks = []) {
	/** @type {{ name: string, version: string, contents: MergeableResult }[]} */
	const results = await readOutput(path.join(inDir, 'results'));
	/** @type {{ name: string, version: string, contents: SkipRecord }[]} */
	const skips = await readOutput(path.join(inDir, 'skipped'));
	/** @type {{ name: string, version: string, contents: DepInfo[] }[]} */
	const depsFiles = await readOutput(path.join(inDir, 'deps'));
	const deps = depsFiles.flatMap(({ contents }) => contents);
	const names = [...new Set([...results, ...skips].map(({ name }) => name))].sort();
	const dirs = [
		...new Set([
			...results.map(({ name }) => `results/${name}`),
			...skips.map(({ name }) => `skipped/${name}`),
		]),
	];
	const depNames = [...new Set(deps.map(({ name }) => name))];

	/** @type {{ results: Map<string, MergeableResult[]>, skips: Map<string, SkipRecord[]> }} */
	let merged = { results: new Map(), skips: new Map() };
	const recorded = await withRetries('commit results to `data`', async () => {
		const checkout = await shallowClone('data');
		try {
			if (dirs.length > 0) {
				merged = await stageRecords(checkout, {
					dirs, results, skips,
				});
				if (hasStagedChanges(checkout)) {
					git([
						'commit', '--quiet', '-m', commitMessage(names, results.length, skips.length),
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
	const unfinished = unfinishedTasks(outcomes, tasks, merged);
	console.log(describeBatch({
		entries, outcomes, results, unfinished,
	}));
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
