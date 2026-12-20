import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import test from 'tape';

import { commitOutput, readOutput, unrecordedDeps } from '../scripts/ingest-commit.mjs';
import { runTasks } from '../scripts/ingest-worker.mjs';
import { git, readBranch, setupRemote } from './helpers/remote.mjs';

const FAKE_PROCESS_VERSION = fileURLToPath(new URL('helpers/fake-process-version.mjs', import.meta.url));

/**
 * Write a worker's output files.
 *
 * @param {Record<string, unknown>} files - relative path to JSON contents
 * @returns {string} the output directory
 */
function writeOutput(files) {
	const dir = mkdtempSync(path.join(tmpdir(), 'reprogistry-test-out-'));
	for (const [file, contents] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		writeFileSync(path.join(dir, file), JSON.stringify(contents));
	}
	return dir;
}

test('runTasks', async (t) => {
	const outDir = mkdtempSync(path.join(tmpdir(), 'reprogistry-test-out-'));
	t.teardown(() => rmSync(outDir, { force: true, recursive: true }));
	const tasks = [
		{ package: 'ok', version: '1.0.0' },
		{ package: 'nosrc', version: '1.0.0' },
		{ package: 'fail', version: '1.0.0' },
		{ package: 'slow', version: '1.0.0' },
		{ package: 'orphan', version: '1.0.0' },
		{ package: 'ok', version: '2.0.0' },
	];
	const outcomes = await runTasks(tasks, {
		concurrency: 2, outDir, script: FAKE_PROCESS_VERSION, timeout: 2e3,
	});
	t.deepEqual(Object.fromEntries(outcomes), {
		'fail@1.0.0': 'failed',
		'nosrc@1.0.0': 'no-source',
		'ok@1.0.0': 'reproduced',
		'ok@2.0.0': 'reproduced',
		'orphan@1.0.0': 'reproduced',
		'slow@1.0.0': 'timed out',
	}, 'each exit code, and a timeout, becomes an outcome; a descendant left running does not count against its version');
	t.deepEqual(JSON.parse(readFileSync(path.join(outDir, 'outcomes/slow/v1.0.0.json'), 'utf8')), { outcome: 'timed out' }, 'outcomes are written for the commit step');

	/** @type {{ cache: string, outcome: string, tmp: string }[]} */
	const dirs = ['ok@1.0.0', 'ok@2.0.0'].map((spec) => JSON.parse(readFileSync(path.join(outDir, `${spec}.env`), 'utf8')));
	t.equal(dirs[0].outcome, 'timed out', 'a running version is recorded as timed out, in case its job dies');
	t.deepEqual(JSON.parse(readFileSync(path.join(outDir, 'outcomes/ok/v1.0.0.json'), 'utf8')), { outcome: 'reproduced' }, 'until it finishes');
	t.notEqual(dirs[0].cache, dirs[1].cache, 'each version gets its own cache directory, even within a package');
	t.notEqual(dirs[0].tmp, tmpdir(), 'each version gets its own temporary directory');
	t.notOk(dirs.some(({ cache, tmp }) => existsSync(path.dirname(cache)) || existsSync(tmp)), 'and both are removed afterwards');

	const late = await runTasks(tasks, {
		concurrency: 2, deadline: Date.now() - 1, outDir, script: FAKE_PROCESS_VERSION, timeout: 2e3,
	});
	t.equal(late.size, 0, 'nothing starts after the deadline');
});

test('unrecordedDeps', (t) => {
	t.deepEqual(
		unrecordedDeps(
			[
				{ name: 'a', version: '1.0.0' },
				{ name: 'a', version: '1.1.0' },
				{ name: 'a', version: '1.1.0' },
				{ name: 'b', version: '2.0.0' },
			],
			new Set(['a@1.0.0', 'b@2.0.0']),
		),
		[{ package: 'a', versions: ['1.1.0'] }],
		'groups by package, dropping duplicates and recorded versions',
	);
	t.end();
});

test('commitOutput', async (t) => {
	const { remote, cleanup } = setupRemote({
		data: {
			'packages.txt': 'a\n',
			'results/a/v1.0.0': `${JSON.stringify([{ reproduceVersion: '1.1.4', timestamp: '2026-01-01T00:00:00.000Z' }], null, '\t')}\n`,
			'results/other/v1.0.0': '[]\n',
		},
	});
	t.teardown(cleanup);
	const start = git(remote, ['rev-parse', 'data']).trim();

	const a = { reproduceVersion: '0.0.0-local', timestamp: '2026-02-01T00:00:00.000Z' };
	const b = { reproduceVersion: '0.0.0-local', timestamp: '2026-02-02T00:00:00.000Z' };
	const out = writeOutput({
		'deps/a/v1.0.0.json': [{ name: 'other', version: '1.0.0' }, { name: 'dep', version: '3.0.0' }],
		'outcomes/@s/b/v2.0.0+build.json': { outcome: 'reproduced' },
		'outcomes/a/v1.0.0.json': { outcome: 'reproduced' },
		'outcomes/c/v1.0.0.json': { outcome: 'failed' },
		'results/@s/b/v2.0.0+build.json': b,
		'results/a/v1.0.0.json': a,
	});
	t.teardown(() => rmSync(out, { force: true, recursive: true }));

	const tasks = [
		{ package: 'a', version: '1.0.0' },
		{ package: '@s/b', version: '2.0.0+build' },
		{ package: 'c', version: '1.0.0' },
		{ package: 'c', version: '2.0.0' },
		{ package: 'd', version: '1.0.0' },
	];
	const { attempted, entries } = await commitOutput(out, tasks);
	t.deepEqual(entries, [
		{ package: 'c', versions: ['2.0.0'] },
		{ package: 'd', versions: ['1.0.0'] },
		{ package: 'dep', versions: ['3.0.0'] },
	], 'returns the taken versions that were never attempted, and the dependencies without results');
	t.equal(attempted, 3, 'counts the attempted versions');
	t.equal(git(remote, ['rev-parse', 'data~1']).trim(), start, 'one commit on top of the previous tip');
	t.equal(git(remote, ['log', '-1', '--format=%s', 'data']).trim(), 'results: 2 versions of 2 packages', 'commit message');

	const files = readBranch(remote, 'data');
	t.deepEqual(Object.keys(files).sort(), [
		'packages.txt',
		'results/@s/b/v2.0.0+build',
		'results/a/v1.0.0',
		'results/other/v1.0.0',
	], 'only the new results are added; other files are untouched');
	t.deepEqual(JSON.parse(files['results/a/v1.0.0']).map((/** @type {{ reproduceVersion: string }} */ r) => r.reproduceVersion), ['1.1.4', '0.0.0-local'], 'merged into existing results');
	t.deepEqual(JSON.parse(files['results/@s/b/v2.0.0+build']), [b], 'a new package and version');
	t.equal(files['results/other/v1.0.0'], '[]\n', 'other packages are unchanged');

	const tip = git(remote, ['rev-parse', 'data']).trim();
	await commitOutput(out);
	t.equal(git(remote, ['rev-parse', 'data']).trim(), tip, 'no commit when the results are already recorded');
});

test('readOutput', async (t) => {
	const out = writeOutput({ 'a/v1.0.0.json': { ok: true } });
	t.teardown(() => rmSync(out, { force: true, recursive: true }));
	writeFileSync(path.join(out, 'a/v2.0.0.json'), '{"trunc');
	writeFileSync(path.join(out, 'a/v3.0.0.json.123.tmp'), '{}');
	t.deepEqual(await readOutput(out), [{ contents: { ok: true }, name: 'a', version: '1.0.0' }], 'skips unreadable files and leftover temporary files');
});
