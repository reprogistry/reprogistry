import test from 'tape';

import { README, updateQueue } from '../scripts/queue.mjs';
import {
	reconcile,
	removeVersions,
	unpublishedVersions,
} from '../scripts/reconcile-queue.mjs';
import { readBranch, setupRemote } from './helpers/remote.mjs';

/**
 * A stand-in for `fetch` that answers each package's URL with a status and, for a 200, its published versions.
 *
 * @param {Record<string, (number | string[])[]>} answers - package name to its answers, in order; a number is a status, an array is a 200 with those versions
 * @returns {{ fetch: typeof fetch, requests: string[] }}
 */
function fakeRegistry(answers) {
	/** @type {string[]} */
	const requests = [];
	const remaining = Object.fromEntries(Object.entries(answers).map(([name, list]) => [name, [...list]]));
	/** @type {(url: string | URL | Request) => Promise<Response>} */
	const fakeFetch = async (url) => {
		const name = decodeURIComponent(String(url).slice('https://registry.npmjs.org/'.length));
		requests.push(name);
		const answer = remaining[name]?.shift() ?? 500;
		return typeof answer === 'number'
			? new Response('', { status: answer })
			: new Response(JSON.stringify({ versions: Object.fromEntries(answer.map((version) => [version, {}])) }), { status: 200 });
	};
	return { fetch: /** @type {typeof fetch} */ (fakeFetch), requests };
}

test('unpublishedVersions', async (t) => {
	const versions = ['1.0.0', '2.0.0'];
	t.deepEqual(await unpublishedVersions('gone', versions, fakeRegistry({ gone: [404, 404] }).fetch), versions, 'every version of a package the registry twice says does not exist');
	t.deepEqual(await unpublishedVersions('flaky', versions, fakeRegistry({ flaky: [404, ['1.0.0']] }).fetch), ['2.0.0'], 'a 404 that does not happen again is not believed');
	t.deepEqual(await unpublishedVersions('@s/a', versions, fakeRegistry({ '@s/a': [['1.0.0', '2.0.0', '3.0.0']] }).fetch), [], 'none, when all are published');
	t.deepEqual(await unpublishedVersions('a', versions, fakeRegistry({ a: [['2.0.0']] }).fetch), ['1.0.0'], 'those the package does not have');
	t.equal(await unpublishedVersions('down', versions, fakeRegistry({ down: [503] }).fetch), null, 'nothing is known when the registry fails');
	t.equal(await unpublishedVersions('flaky', versions, fakeRegistry({ flaky: [404, 503] }).fetch), null, 'including on the second look');
	t.equal(
		await unpublishedVersions('odd', versions, /** @type {typeof fetch} */ (async () => new Response('{}', { status: 200 }))),
		null,
		'or answers without versions',
	);
});

test('removeVersions', async (t) => {
	const { remote, cleanup } = setupRemote({
		queue: {
			'README.md': README,
			'pending/a': '1.0.0\n2.0.0\n',
			'pending/b': '1.0.0\n',
			'priority/a': '3.0.0\n',
		},
	});
	t.teardown(cleanup);

	const removed = await updateQueue('test', (queue) => ({
		message: 'queue: remove',
		result: removeVersions(queue, [
			{ package: 'a', versions: ['1.0.0', '3.0.0', '9.0.0'] },
			{ package: 'b', versions: ['1.0.0'] },
			{ package: 'c', versions: ['1.0.0'] },
		]),
	}));
	t.equal(removed, 3, 'counts only the queued versions it removed');
	t.deepEqual(readBranch(remote, 'queue'), {
		'README.md': README,
		'pending/a': '2.0.0\n',
		'stats.json': `${JSON.stringify({ pending: { packages: 1, versions: 1 }, priority: { packages: 0, versions: 0 } }, null, '\t')}\n`,
	}, 'from both pending/ and priority/, deleting emptied files');
});

test('reconcile', async (t) => {
	const { cleanup } = setupRemote({
		queue: {
			'README.md': README,
			'pending/@s/gone': '1.0.0\n',
			'pending/a': '1.0.0\n2.0.0\n',
			'pending/down': '1.0.0\n',
			'priority/a': '3.0.0\n',
		},
	});
	t.teardown(cleanup);
	const registry = fakeRegistry({
		'@s/gone': [404, 404],
		a: [['2.0.0', '3.0.0']],
		down: [503],
	});
	const realFetch = globalThis.fetch;
	globalThis.fetch = registry.fetch;
	t.teardown(() => {
		globalThis.fetch = realFetch;
	});

	const all = await reconcile({
		concurrency: 2, shard: 0, shards: 1,
	});
	t.deepEqual(
		{ ...all, entries: [...all.entries].sort((x, y) => (x.package < y.package ? -1 : 1)) },
		{
			entries: [{ package: '@s/gone', versions: ['1.0.0'] }, { package: 'a', versions: ['1.0.0'] }],
			packages: 3,
			unknown: ['down'],
		},
		'finds the unpublished versions of every queued package, pending or priority, looking each package up once',
	);
	t.deepEqual([...registry.requests].sort(), ['@s/gone', '@s/gone', 'a', 'down'], 'each package is looked up once, and a 404 twice');

	const [first, second] = await Promise.all([0, 1].map((n) => reconcile({
		concurrency: 1, shard: n, shards: 2,
	})));
	t.deepEqual([first.packages, second.packages], [2, 1], 'a shard looks up only its share of the queue’s files');
});
