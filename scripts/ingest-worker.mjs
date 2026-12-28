/**
 * Reproduce a batch of package versions, several at a time, writing results to `OUT_DIR` for `scripts/ingest-commit.mjs`.
 *
 * Environment:
 * - `CHUNKS_FILE`: JSON array of chunks, each an array of `{ package, version }`, as `scripts/queue.mjs take` writes them
 * - `CHUNK`: which chunk to reproduce, counting from 0
 * - `OUT_DIR`: directory to write results to
 * - `CONCURRENCY`: how many versions to reproduce at once (default 3)
 * - `TIMEOUT_MINUTES`: how long one version may take before it is abandoned (default 10)
 * - `DEADLINE_MINUTES`: how long after starting to stop starting new versions (default 150)
 *
 * Each version runs in its own process, with its own empty cache, npm cache, and temporary directories, which are removed when it finishes.
 * Each version's outcome is written to `outcomes/<package>/v<version>.json`; versions not started before the deadline have none,
 * so `scripts/ingest-commit.mjs` puts them back on the queue. A version is recorded as timed out, with a skip record, when it starts,
 * so one that is still running when its job stops, or that makes its job die, counts as an attempt.
 *
 * @module ingest-worker
 */

import { spawn } from 'child_process';
import { appendFileSync, readFileSync } from 'fs';
import { mkdir, mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import COMPARISON_HASH from './comparison-hash.mjs';
import {
	NO_BUILD_EXIT_CODE,
	NO_DIFF_EXIT_CODE,
	NO_SOURCE_EXIT_CODE,
	NO_NPM_EXIT_CODE,
	writeJSONAtomically,
} from './process-version.mjs';
import REPRODUCE_VERSION from './reproduce-version.mjs';

/** @typedef {import('./queue.mjs').Task} Task */
/** @typedef {import('./result-status.mjs').SkipRecord} SkipRecord */
/** @typedef {'reproduced' | import('./result-status.mjs').SkipReason} Outcome */
/** @typedef {{ outDir: string, concurrency: number, timeout: number, deadline?: number, script?: string }} RunOptions */

const PROCESS_VERSION = fileURLToPath(new URL('process-version.mjs', import.meta.url));
const MINUTE = 6e4;
/** @type {Map<number | null, Outcome>} */
const EXIT_CODE_OUTCOMES = new Map([
	[0, 'reproduced'],
	[NO_SOURCE_EXIT_CODE, 'no-source'],
	[NO_DIFF_EXIT_CODE, 'comparison failed'],
	[NO_BUILD_EXIT_CODE, 'build failed'],
	[NO_NPM_EXIT_CODE, 'unsupported'],
]);

/** @type {Set<import('child_process').ChildProcess>} */
const running = new Set();

/**
 * Stop a child and everything it started.
 *
 * @param {import('child_process').ChildProcess} child
 */
function killGroup(child) {
	try {
		process.kill(-(/** @type {number} */ (child.pid)), 'SIGKILL');
	} catch {
		child.kill('SIGKILL');
	}
}

/**
 * Record a version's outcome, for `scripts/ingest-commit.mjs`.
 *
 * @param {string} outDir
 * @param {Task} task
 * @param {Outcome} outcome
 */
async function recordOutcome(outDir, { package: name, version }, outcome) {
	await writeJSONAtomically(path.join(outDir, 'outcomes', name, `v${version}.json`), { outcome });
}

/**
 * Reproduce one version in a child process.
 *
 * @param {Task} task
 * @param {{ outDir: string, cacheDir: string, tempDir: string, timeout: number, script: string }} options
 * @returns {Promise<Outcome>}
 */
function runVersion(task, {
	outDir, cacheDir, tempDir, timeout, script,
}) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [
			script,
			task.package,
			task.version,
			outDir,
		], {
			// its own process group, so a timeout can stop everything it started
			detached: true,
			env: {
				...process.env,
				// npm 5 fails ("cb() never called") on a cache newer npms have written to
				npm_config_cache: path.join(tempDir, 'npm-cache'), // eslint-disable-line camelcase
				REPRODUCE_CACHE_DIR: cacheDir,
				TEMP: tempDir,
				TMP: tempDir,
				TMPDIR: tempDir,
			},
			stdio: [
				'ignore', 'pipe', 'pipe',
			],
		});
		running.add(child);
		/** @type {(chunk: Buffer) => void} */
		const prefix = (chunk) => {
			for (const line of String(chunk).split('\n').filter(Boolean)) {
				console.log(`[${task.package}@${task.version}] ${line}`);
			}
		};
		child.stdout.on('data', prefix);
		child.stderr.on('data', prefix);

		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup(child);
		}, timeout);

		// on exit, not close: a leftover descendant holding its output open must not keep the lane waiting
		child.on('exit', (code) => {
			clearTimeout(timer);
			running.delete(child);
			killGroup(child);
			child.stdout.destroy();
			child.stderr.destroy();
			resolve(timedOut ? 'timed out' : EXIT_CODE_OUTCOMES.get(code) ?? 'failed');
		});
	});
}

/**
 * Where a version's skip record is written.
 *
 * @param {string} outDir
 * @param {Task} task
 * @returns {string}
 */
function skipFile(outDir, { package: name, version }) {
	return path.join(outDir, 'skipped', name, `v${version}.json`);
}

/**
 * Record that a version could not be fully reproduced, to `skipped/<package>/v<version>.json`.
 * `scripts/ingest-commit.mjs` counts its attempts; see `isProcessed` for when it stops being queued again.
 *
 * @param {string} outDir
 * @param {Task} task
 * @param {Exclude<Outcome, 'reproduced'>} reason
 */
export async function recordSkip(outDir, task, reason) {
	/** @type {SkipRecord} */
	const record = {
		attempts: 1,
		comparisonHash: COMPARISON_HASH,
		reason,
		reproduceVersion: REPRODUCE_VERSION,
		timestamp: new Date().toISOString(),
	};
	await writeJSONAtomically(skipFile(outDir, task), record);
}

/**
 * Reproduce one task in a fresh work directory, and record its outcome, and a skip record unless it was reproduced.
 *
 * @param {Task} task
 * @param {Required<Omit<RunOptions, 'concurrency' | 'deadline'>>} options
 * @returns {Promise<Outcome>}
 */
async function runTask(task, {
	outDir, script, timeout,
}) {
	await recordSkip(outDir, task, 'timed out');
	await recordOutcome(outDir, task, 'timed out');
	const workDir = await mkdtemp(path.join(tmpdir(), 'reprogistry-task-'));
	try {
		const tempDir = path.join(workDir, 'tmp');
		await mkdir(tempDir);
		const outcome = await runVersion(task, {
			cacheDir: path.join(workDir, 'cache'), outDir, script, tempDir, timeout,
		});
		await (outcome === 'reproduced' ? rm(skipFile(outDir, task), { force: true }) : recordSkip(outDir, task, outcome));
		await recordOutcome(outDir, task, outcome);
		return outcome;
	} finally {
		// clones and installed dependencies can be large
		await rm(workDir, { force: true, recursive: true }).catch(() => {});
	}
}

/**
 * Reproduce tasks, `concurrency` at a time, until they are done or the deadline passes.
 *
 * @param {Task[]} tasks
 * @param {RunOptions} options - `deadline` is a timestamp after which no new task starts; `script` replaces `scripts/process-version.mjs`, for tests
 * @returns {Promise<Map<string, Outcome>>} outcome for each `<package>@<version>` that was started
 */
export async function runTasks(tasks, {
	outDir, concurrency, timeout, deadline = Infinity, script = PROCESS_VERSION,
}) {
	/** @type {Map<string, Outcome>} */
	const outcomes = new Map();
	const pending = [...tasks];
	await Promise.all(Array.from({ length: Math.max(1, concurrency) }, async () => {
		for (let task = pending.shift(); task && Date.now() < deadline; task = pending.shift()) {
			const spec = `${task.package}@${task.version}`;
			try {
				// eslint-disable-next-line no-await-in-loop
				outcomes.set(spec, await runTask(task, {
					outDir, script, timeout,
				}));
			} catch (err) {
				// eg, a full disk: this version keeps whatever outcome was recorded, and the other versions still run
				console.error(`[${spec}] ${/** @type {Error} */ (err).message}`);
				outcomes.set(spec, 'failed');
			}
		}
	}));
	return outcomes;
}

async function main() {
	const {
		CHUNK,
		CHUNKS_FILE,
		CONCURRENCY = '3',
		DEADLINE_MINUTES = '150',
		GITHUB_STEP_SUMMARY,
		OUT_DIR,
		TIMEOUT_MINUTES = '10',
	} = process.env;
	if (!OUT_DIR || !CHUNKS_FILE || !CHUNK) {
		throw new Error('`OUT_DIR`, `CHUNKS_FILE`, and `CHUNK` are required');
	}
	/** @type {Task[][]} */
	const chunks = JSON.parse(readFileSync(CHUNKS_FILE, 'utf8'));
	const tasks = chunks[Number(CHUNK)];
	if (!tasks) {
		throw new Error(`there is no chunk ${CHUNK} in \`${CHUNKS_FILE}\``);
	}
	const outDir = path.resolve(OUT_DIR);
	await mkdir(outDir, { recursive: true });

	for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM'])) {
		process.on(signal, () => {
			running.forEach(killGroup);
			process.exit(1);
		});
	}

	const outcomes = await runTasks(tasks, {
		concurrency: Number(CONCURRENCY),
		deadline: Date.now() + (Number(DEADLINE_MINUTES) * MINUTE),
		outDir,
		timeout: Number(TIMEOUT_MINUTES) * MINUTE,
	});

	/** @type {Record<string, string[]>} */
	const byOutcome = {};
	for (const [spec, outcome] of outcomes) {
		(byOutcome[outcome] ??= []).push(spec);
	}
	const unstarted = tasks.length - outcomes.size;
	if (unstarted > 0) {
		byOutcome['not started before the deadline'] = tasks.slice(-unstarted).map((task) => `${task.package}@${task.version}`);
	}
	// a version that exited cleanly has comparison data, but that comparison can still show differences
	const summary = Object.entries(byOutcome).map(([outcome, specs]) => `- ${outcome === 'reproduced' ? 'compared' : outcome}: ${specs.length}${outcome === 'reproduced' ? '' : ` (${specs.join(', ')})`}`);
	console.log(summary.join('\n'));
	if (GITHUB_STEP_SUMMARY) {
		appendFileSync(GITHUB_STEP_SUMMARY, `### ${tasks.length} versions\n\n${summary.join('\n')}\n`);
	}
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
