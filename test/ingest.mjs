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

import COMPARISON_HASH from '../scripts/comparison-hash.mjs';
import {
	commitOutput,
	describeBatch,
	mergeSkips,
	readOutput,
	unrecordedDeps,
} from '../scripts/ingest-commit.mjs';
import { recordSkip, runTasks } from '../scripts/ingest-worker.mjs';
import REPRODUCE_VERSION from '../scripts/reproduce-version.mjs';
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

test('recordSkip', async (t) => {
	const out = mkdtempSync(path.join(tmpdir(), 'reprogistry-test-out-'));
	t.teardown(() => rmSync(out, { force: true, recursive: true }));

	await recordSkip(out, { package: '@s/b', version: '1.0.0' }, 'timed out');
	const record = JSON.parse(readFileSync(path.join(out, 'skipped', '@s', 'b', 'v1.0.0.json'), 'utf8'));
	t.deepEqual(
		{ ...record, timestamp: typeof record.timestamp },
		{
			attempts: 1, comparisonHash: COMPARISON_HASH, reason: 'timed out', reproduceVersion: REPRODUCE_VERSION, timestamp: 'string',
		},
		'writes a skip record for the current reproduce and comparison logic',
	);
});

test('mergeSkips', (t) => {
	const old = { reason: /** @type {const} */ ('failed'), reproduceVersion: '1.1.4', timestamp: '1' };
	const first = {
		attempts: 1, comparisonHash: COMPARISON_HASH, reason: /** @type {const} */ ('timed out'), reproduceVersion: REPRODUCE_VERSION, timestamp: '2',
	};
	const oldHash = { ...first, attempts: 2, comparisonHash: 'old' };
	const second = { ...first, reason: /** @type {const} */ ('failed'), timestamp: '3' };
	t.deepEqual(mergeSkips([old], first), [old, first], 'keeps records from other reproduce versions');
	t.deepEqual(mergeSkips([oldHash], first), [oldHash, first], 'and from other comparison logic');
	t.deepEqual(mergeSkips([old, first], second), [old, { ...second, attempts: 2 }], 'replaces the current one, counting attempts');
	t.deepEqual(mergeSkips([old, first], first), [old, first], 'a record already merged is not counted again');
	t.end();
});

test('runTasks', async (t) => {
	const outDir = mkdtempSync(path.join(tmpdir(), 'reprogistry-test-out-'));
	t.teardown(() => rmSync(outDir, { force: true, recursive: true }));
	const tasks = [
		{ package: 'ok', version: '1.0.0' },
		{ package: 'nosrc', version: '1.0.0' },
		{ package: 'fail', version: '1.0.0' },
		{ package: 'nobuild', version: '1.0.0' },
		{ package: 'oldnpm', version: '1.0.0' },
		{ package: 'slow', version: '1.0.0' },
		{ package: 'orphan', version: '1.0.0' },
		{ package: 'ok', version: '2.0.0' },
	];
	const outcomes = await runTasks(tasks, {
		concurrency: 2, outDir, script: FAKE_PROCESS_VERSION, timeout: 2e3,
	});
	t.deepEqual(Object.fromEntries(outcomes), {
		'fail@1.0.0': 'failed',
		'nobuild@1.0.0': 'build failed',
		'nosrc@1.0.0': 'no-source',
		'ok@1.0.0': 'reproduced',
		'oldnpm@1.0.0': 'unsupported',
		'ok@2.0.0': 'reproduced',
		'orphan@1.0.0': 'reproduced',
		'slow@1.0.0': 'timed out',
	}, 'each exit code, and a timeout, becomes an outcome; a descendant left running does not count against its version');
	t.deepEqual(JSON.parse(readFileSync(path.join(outDir, 'outcomes/slow/v1.0.0.json'), 'utf8')), { outcome: 'timed out' }, 'outcomes are written for the commit step');
	t.equal(JSON.parse(readFileSync(path.join(outDir, 'skipped/fail/v1.0.0.json'), 'utf8')).reason, 'failed', 'versions not reproduced get skip records');
	t.notOk(['v1.0.0.json', 'v2.0.0.json'].some((file) => existsSync(path.join(outDir, 'skipped/ok', file))), 'reproduced versions do not');

	/** @type {{ cache: string, npmCache: string, outcome: string, tmp: string }[]} */
	const dirs = ['ok@1.0.0', 'ok@2.0.0'].map((spec) => JSON.parse(readFileSync(path.join(outDir, `${spec}.env`), 'utf8')));
	t.equal(dirs[0].outcome, 'timed out', 'a running version is recorded as timed out, in case its job dies');
	t.deepEqual(JSON.parse(readFileSync(path.join(outDir, 'outcomes/ok/v1.0.0.json'), 'utf8')), { outcome: 'reproduced' }, 'until it finishes');
	t.notEqual(dirs[0].cache, dirs[1].cache, 'each version gets its own cache directory, even within a package');
	t.notEqual(dirs[0].tmp, tmpdir(), 'each version gets its own temporary directory');
	t.equal(path.dirname(dirs[0].npmCache), dirs[0].tmp, 'and its own npm cache, in it');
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
			'skipped/c/v1.0.0': `${JSON.stringify([{ reason: 'failed', reproduceVersion: '1.1.4', timestamp: '2026-01-01T00:00:00.000Z' }])}\n`,
			'skipped/f/v1.0.0': `${JSON.stringify([
				{
					attempts: 2, comparisonHash: COMPARISON_HASH, reason: 'failed', reproduceVersion: REPRODUCE_VERSION, timestamp: '2026-01-01T00:00:00.000Z',
				},
			])}\n`,
			'skipped/i/v1.0.0': `${JSON.stringify([
				{
					attempts: 2, comparisonHash: COMPARISON_HASH, reason: 'build failed', reproduceVersion: REPRODUCE_VERSION, timestamp: '2026-01-01T00:00:00.000Z',
				},
			])}\n`,
		},
	});
	t.teardown(cleanup);
	const start = git(remote, ['rev-parse', 'data']).trim();

	const diff = { files: {}, summary: { score: 1 } };
	const a = {
		comparisonHash: COMPARISON_HASH, diff, reproduceVersion: REPRODUCE_VERSION, timestamp: '2026-02-01T00:00:00.000Z',
	};
	const b = { ...a, timestamp: '2026-02-02T00:00:00.000Z' };
	const e = { comparisonHash: COMPARISON_HASH, reproduceVersion: REPRODUCE_VERSION, timestamp: '2026-02-04T00:00:00.000Z' };
	const unbuilt = { ...a, source: { integrity: null }, timestamp: '2026-02-07T00:00:00.000Z' };
	/** @type {(reason: string, timestamp: string) => object} */
	const skip = (reason, timestamp) => ({
		attempts: 1, comparisonHash: COMPARISON_HASH, reason, reproduceVersion: REPRODUCE_VERSION, timestamp,
	});
	const out = writeOutput({
		'deps/a/v1.0.0.json': [
			{ name: 'other', version: '1.0.0' },
			{ name: 'dep', version: '3.0.0' },
			{ name: 'c', version: '1.0.0' },
		],
		'outcomes/@s/b/v2.0.0+build.json': { outcome: 'reproduced' },
		'outcomes/a/v1.0.0.json': { outcome: 'reproduced' },
		'outcomes/c/v1.0.0.json': { outcome: 'no-source' },
		'outcomes/e/v1.0.0.json': { outcome: 'comparison failed' },
		'outcomes/f/v1.0.0.json': { outcome: 'failed' },
		'outcomes/g/v1.0.0.json': { outcome: 'timed out' },
		'outcomes/h/v1.0.0.json': { outcome: 'build failed' },
		'outcomes/i/v1.0.0.json': { outcome: 'build failed' },
		'results/@s/b/v2.0.0+build.json': b,
		'results/a/v1.0.0.json': a,
		'results/e/v1.0.0.json': e,
		'results/h/v1.0.0.json': unbuilt,
		'results/i/v1.0.0.json': unbuilt,
		'skipped/c/v1.0.0.json': skip('no-source', '2026-02-03T00:00:00.000Z'),
		'skipped/e/v1.0.0.json': skip('comparison failed', '2026-02-04T00:00:00.000Z'),
		'skipped/f/v1.0.0.json': skip('failed', '2026-02-05T00:00:00.000Z'),
		'skipped/g/v1.0.0.json': skip('timed out', '2026-02-06T00:00:00.000Z'),
		'skipped/h/v1.0.0.json': skip('build failed', '2026-02-07T00:00:00.000Z'),
		'skipped/i/v1.0.0.json': skip('build failed', '2026-02-07T00:00:00.000Z'),
	});
	t.teardown(() => rmSync(out, { force: true, recursive: true }));

	const tasks = [
		'a@1.0.0',
		'@s/b@2.0.0+build',
		'c@1.0.0',
		'c@2.0.0',
		'd@1.0.0',
		'e@1.0.0',
		'f@1.0.0',
		'g@1.0.0',
		'h@1.0.0',
		'i@1.0.0',
	].map((spec) => ({ package: spec.slice(0, spec.lastIndexOf('@')), version: spec.slice(spec.lastIndexOf('@') + 1) }));
	const { attempted, entries } = await commitOutput(out, tasks);
	t.deepEqual(entries, [
		{ package: 'c', versions: ['2.0.0'] },
		{ package: 'd', versions: ['1.0.0'] },
		{ package: 'e', versions: ['1.0.0'] },
		{ package: 'g', versions: ['1.0.0'] },
		{ package: 'h', versions: ['1.0.0'] },
		{ package: 'dep', versions: ['3.0.0'] },
	], 'returns the taken versions never attempted or with attempts left (including a first build failure), and the dependencies without results or skip records');
	t.equal(attempted, 8, 'counts the attempted versions');
	t.equal(git(remote, ['rev-parse', 'data~1']).trim(), start, 'one commit on top of the previous tip');
	t.equal(git(remote, ['log', '-1', '--format=%s', 'data']).trim(), 'results: 5 results and 6 skip records for 8 packages', 'commit message');

	const files = readBranch(remote, 'data');
	t.deepEqual(Object.keys(files).sort(), [
		'packages.txt',
		'results/@s/b/v2.0.0+build',
		'results/a/v1.0.0',
		'results/e/v1.0.0',
		'results/h/v1.0.0',
		'results/i/v1.0.0',
		'results/other/v1.0.0',
		'skipped/c/v1.0.0',
		'skipped/e/v1.0.0',
		'skipped/f/v1.0.0',
		'skipped/g/v1.0.0',
		'skipped/h/v1.0.0',
		'skipped/i/v1.0.0',
	], 'only the new results are added; other files are untouched');
	t.equal(JSON.parse(files['skipped/i/v1.0.0'])[0].attempts, 3, 'a build that keeps failing runs out of attempts');
	t.deepEqual(JSON.parse(files['results/i/v1.0.0']), [unbuilt], 'and its last result is kept, showing it as not reproduced');
	t.deepEqual(JSON.parse(files['skipped/c/v1.0.0']).map((/** @type {{ reason: string }} */ r) => r.reason), ['failed', 'no-source'], 'skip records are kept per reproduce version');
	t.equal(JSON.parse(files['skipped/f/v1.0.0'])[0].attempts, 3, 'attempts are counted');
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

test('describeBatch', (t) => {
	/** @type {(outcome: string) => { contents: { outcome: string } }} */
	const outcome = (o) => ({ contents: { outcome: o } });
	/** @type {(reproduced: boolean) => { contents: { reproduceVersion: string, timestamp: string, reproduced: boolean } }} */
	const result = (reproduced) => ({ contents: { reproduceVersion: REPRODUCE_VERSION, reproduced, timestamp: '1' } });
	t.equal(
		describeBatch({
			entries: [{ package: 'dep', versions: ['1.0.0', '2.0.0'] }],
			outcomes: [
				outcome('reproduced'),
				outcome('reproduced'),
				outcome('build failed'),
				outcome('no-source'),
			],
			results: [
				result(true),
				result(false),
				result(false),
			],
			unfinished: [{ package: 'a', versions: ['1.0.0'] }, { package: 'b', versions: ['1.0.0', '2.0.0'] }],
		}),
		'attempted 4 versions (1 build failed, 2 compared, 1 no-source; 1 reproduced exactly); putting 3 unfinished versions back on the queue; 2 dependency versions of 1 packages have no records',
		'counts each version once, by outcome, and the versions to put back and to add separately',
	);
	t.equal(
		describeBatch({
			entries: [], outcomes: [], results: [], unfinished: [],
		}),
		'attempted 0 versions (none; 0 reproduced exactly); putting 0 unfinished versions back on the queue; 0 dependency versions of 0 packages have no records',
		'an empty batch',
	);
	t.end();
});
