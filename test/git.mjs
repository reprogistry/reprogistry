import { existsSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';

import test from 'tape';

import {
	git as runGit,
	shallowClone,
	tryPush,
	withRetries,
} from '../scripts/git.mjs';
import { git, setupRemote } from './helpers/remote.mjs';

test('withRetries', async (t) => {
	let calls = 0;
	t.equal(await withRetries('test', () => {
		calls += 1;
		if (calls === 1) {
			throw new Error('transient');
		}
		return calls === 2 ? undefined : 'done';
	}, { backoff: 1 }), 'done', 'retries thrown errors and lost races until it gets a result');
	t.equal(calls, 3, 'calls until success');

	await withRetries('test', () => {
		throw new Error('permanent');
	}, { attempts: 2, backoff: 1 }).then(
		() => t.fail('should reject'),
		(err) => t.equal(err.message, 'permanent', 'rethrows the last error after the last attempt'),
	);
	await withRetries('test', () => undefined, { attempts: 2, backoff: 1 }).then(
		() => t.fail('should reject'),
		(err) => t.match(err.message, /gave up after 2 attempts/, 'gives up after losing every race'),
	);
});

test('shallowClone and tryPush', async (t) => {
	const { remote, cleanup } = setupRemote({ data: { 'a.txt': 'a\n' } });
	t.teardown(cleanup);

	const before = readdirSync(tmpdir()).filter((name) => name.startsWith('reprogistry-nope-'));
	await shallowClone('nope').then(
		() => t.fail('should reject'),
		() => t.deepEqual(readdirSync(tmpdir()).filter((name) => name.startsWith('reprogistry-nope-')), before, 'a failed clone leaves no directory behind'),
	);

	const clone = await shallowClone('data');
	t.teardown(() => rmSync(clone, { force: true, recursive: true }));
	t.ok(existsSync(clone), 'clones');
	runGit([
		'commit', '--quiet', '--allow-empty', '-m', 'one',
	], { cwd: clone });
	t.equal(tryPush(clone, 'HEAD', 'data'), true, 'pushes');
	t.equal(git(remote, ['rev-parse', 'data']).trim(), runGit(['rev-parse', 'HEAD'], { cwd: clone }).trim(), 'the branch has the commit');

	const other = await shallowClone('data');
	t.teardown(() => rmSync(other, { force: true, recursive: true }));
	runGit([
		'commit', '--quiet', '--allow-empty', '-m', 'elsewhere',
	], { cwd: other });
	t.equal(tryPush(other, 'HEAD', 'data'), true, 'another clone pushes first');
	runGit([
		'commit', '--quiet', '--allow-empty', '-m', 'two',
	], { cwd: clone });
	t.equal(tryPush(clone, 'HEAD', 'data'), false, 'returns false when the branch has moved on');

	runGit([
		'push', '--quiet', 'origin', 'HEAD:refs/heads/other',
	], { cwd: clone });
	t.equal(tryPush(clone, 'HEAD', 'other'), true, 'a push of what the branch already has succeeds');

	t.throws(() => tryPush(clone, 'HEAD', 'bad..name'), 'other failures throw');
});
