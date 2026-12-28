import {
	mkdtempSync,
	readFileSync,
	rmSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import test from 'tape';

import { batchSize, chunk, writeJSON } from '../scripts/batch.mjs';
import {
	isQueueable,
	README,
	updateQueue,
} from '../scripts/queue.mjs';
import { git, readBranch, setupRemote } from './helpers/remote.mjs';

/**
 * The contents of `stats.json`.
 *
 * @param {[number, number]} pending - packages and versions in `pending/`
 * @param {[number, number]} [priority] - packages and versions in `priority/`
 * @returns {string}
 */
function stats([packages, versions], [priorityPackages, priorityVersions] = [0, 0]) {
	return `${JSON.stringify({ pending: { packages, versions }, priority: { packages: priorityPackages, versions: priorityVersions } }, null, '\t')}\n`;
}

/**
 * @param {Record<string, string>} queueFiles
 * @returns {{ remote: string, cleanup: () => void }}
 */
function setup(queueFiles) {
	return setupRemote({
		data: { 'results/a/v1.0.0': '[]\n', 'skipped/@s/b/v2.0.0': '[]\n' },
		queue: queueFiles,
	});
}

test('isQueueable', (t) => {
	t.equal(isQueueable('a', '1.0.0'), true, 'a plain package');
	t.equal(isQueueable('@scope/name', '1.0.0-rc.1+build.2'), true, 'a scoped package with a prerelease and build');
	t.equal(isQueueable('a', 'v1.0.0'), false, 'a non-canonical version');
	t.equal(isQueueable('a', '../1.0.0'), false, 'a path in the version');
	t.equal(isQueueable('../a', '1.0.0'), false, 'a path in the name');
	t.equal(isQueueable('@scope/name/extra', '1.0.0'), false, 'too many segments');
	t.equal(isQueueable('', '1.0.0'), false, 'no name');
	t.end();
});

test('batchSize', (t) => {
	t.deepEqual(batchSize(undefined, undefined), { jobs: 48, perJob: 400 }, 'defaults');
	t.deepEqual(batchSize('', 'x'), { jobs: 48, perJob: 400 }, 'empty or invalid values use the defaults');
	t.deepEqual(batchSize('300', '1'), { jobs: 256, perJob: 1 }, 'at most 256 jobs');
	t.deepEqual(batchSize('200', '1000'), { jobs: 50, perJob: 1000 }, 'at most 50000 versions in all');
	t.deepEqual(batchSize('1', '99999'), { jobs: 1, perJob: 50000 }, 'even in one job');
	t.deepEqual(batchSize('0', '-5'), { jobs: 1, perJob: 1 }, 'at least one of each');
	t.end();
});

test('chunk', (t) => {
	const tasks = [1, 2, 3, 4, 5].map((n) => ({ package: 'a', version: `${n}.0.0` }));
	t.deepEqual(chunk(tasks, 2).map((c) => c.length), [2, 2, 1], 'splits into chunks of at most the size');
	t.deepEqual(chunk([], 2), [], 'no tasks, no chunks');
	t.end();
});

test('writeJSON', (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), 'reprogistry-test-'));
	t.teardown(() => rmSync(dir, { force: true, recursive: true }));
	const file = path.join(dir, 'tasks', 'tasks.json');
	writeJSON(file, [{ package: 'a', version: '1.0.0' }]);
	t.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [{ package: 'a', version: '1.0.0' }], 'creates the directory the file goes in');
	t.doesNotThrow(() => writeJSON(undefined, []), 'without a file, does nothing');
	t.end();
});

test('updateQueue: folds older formats into pending/, dropping recorded versions', async (t) => {
	const { remote, cleanup } = setup({
		'README.md': '# Cache Queue\n',
		'cache-queue.txt': 'a||1.0.0||1.1.0\nempty||\n@s/b||2.0.0||2.1.0\n',
		'queue/a/1.2.0': '',
		'queue/@s/b/2.2.0': '',
		'queue/bad/not-a-version': '',
	});
	t.teardown(cleanup);

	const result = await updateQueue('test', () => ({ message: 'queue: migrate', result: 42 }));
	t.equal(result, 42, 'returns the change’s result');
	t.deepEqual(readBranch(remote, 'queue'), {
		'README.md': README,
		'pending/@s/b': '2.1.0\n2.2.0\n',
		'pending/a': '1.1.0\n1.2.0\n',
		'stats.json': stats([2, 4]),
	}, 'one file per package; recorded, empty, and invalid entries are dropped');
});

test('updateQueue: add and take', async (t) => {
	const { remote, cleanup } = setup({
		'README.md': README,
		'pending/a': '1.1.0\n1.2.0\n',
		'pending/c': '3.0.0\n',
	});
	t.teardown(cleanup);
	const start = git(remote, ['rev-parse', 'queue']).trim();

	const added = await updateQueue('test', (queue) => ({
		message: 'queue: add',
		result: queue.add([
			{ package: 'a', versions: ['1.2.0', '1.10.0'] },
			{ package: 'd', versions: ['4.0.0', 'nope'] },
		]),
	}));
	t.equal(added, 2, 'counts only new, valid versions');
	t.equal(git(remote, ['rev-parse', 'queue~1']).trim(), start, 'commits on top of the previous queue');
	t.deepEqual(readBranch(remote, 'queue'), {
		'README.md': README,
		'pending/a': '1.1.0\n1.2.0\n1.10.0\n',
		'pending/c': '3.0.0\n',
		'pending/d': '4.0.0\n',
		'stats.json': stats([3, 5]),
	}, 'versions are sorted by semver; without stats, every file is counted');

	await updateQueue('test', (queue) => ({
		message: 'queue: prioritize',
		result: queue.add([{ package: 'c', versions: ['3.0.0', '3.1.0'] }], { priority: true }),
	}));
	t.deepEqual(readBranch(remote, 'queue'), {
		'README.md': README,
		'pending/a': '1.1.0\n1.2.0\n1.10.0\n',
		'pending/d': '4.0.0\n',
		'priority/c': '3.0.0\n3.1.0\n',
		'stats.json': stats([2, 4], [1, 2]),
	}, 'priority versions move out of pending/; stats are updated');

	const taken = await updateQueue('test', (queue) => ({ message: 'queue: take', result: queue.take(4) }));
	t.deepEqual(taken, [
		{ package: 'c', version: '3.1.0' },
		{ package: 'c', version: '3.0.0' },
		{ package: 'a', version: '1.10.0' },
		{ package: 'a', version: '1.2.0' },
	], 'takes priority versions first, then by package, newest first');
	t.deepEqual(readBranch(remote, 'queue'), {
		'README.md': README,
		'pending/a': '1.1.0\n',
		'pending/d': '4.0.0\n',
		'stats.json': stats([2, 2]),
	}, 'taken versions are removed, and emptied files deleted');

	const before = git(remote, ['rev-parse', 'queue']).trim();
	const none = await updateQueue('test', (queue) => ({ message: 'queue: add nothing', result: queue.add([{ package: 'a', versions: ['1.1.0'] }]) }));
	t.equal(none, 0, 'nothing new');
	t.equal(git(remote, ['rev-parse', 'queue']).trim(), before, 'no commit when nothing changes');

	const rest = await updateQueue('test', (queue) => ({ message: 'queue: take', result: queue.take(10) }));
	t.deepEqual(rest.map((task) => `${task.package}@${task.version}`), ['a@1.1.0', 'd@4.0.0'], 'takes what is left');
	t.deepEqual(readBranch(remote, 'queue'), { 'README.md': README, 'stats.json': stats([0, 0]) }, 'the queue is empty');
});

test('chunk deals tasks out in turn', (t) => {
	const tasks = [
		'a@3', 'a@2', 'a@1', 'b@1', 'c@1',
	].map((spec) => ({ package: spec.split('@')[0], version: spec.split('@')[1] }));
	t.deepEqual(
		chunk(tasks, 2).map((c) => c.map((task) => `${task.package}@${task.version}`)),
		[
			['a@3', 'b@1'],
			['a@2', 'c@1'],
			['a@1'],
		],
		'so a package’s versions are spread across the chunks, in order',
	);
	t.end();
});
