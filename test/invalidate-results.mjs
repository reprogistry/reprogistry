import test from 'tape';

import COMPARISON_HASH from '../scripts/comparison-hash.mjs';
import {
	apply,
	find,
	requeue,
	rootName,
	suspect,
} from '../scripts/invalidate-results.mjs';
import { README } from '../scripts/queue.mjs';
import REPRODUCE_VERSION from '../scripts/reproduce-version.mjs';
import { readBranch, setupRemote } from './helpers/remote.mjs';

/**
 * A complete current result, built from a source spec.
 *
 * @param {string} spec
 * @param {string} [timestamp]
 * @returns {{ comparisonHash: string, diff: object, reproduceVersion: string, source: { integrity: string, spec: string }, timestamp: string }}
 */
function result(spec, timestamp = '2026-12-01T00:00:00.000Z') {
	return {
		comparisonHash: COMPARISON_HASH,
		diff: { matchingFiles: 1 },
		reproduceVersion: REPRODUCE_VERSION,
		source: { integrity: 'sha512-x', spec },
		timestamp,
	};
}

/**
 * A stand-in for `fetch` that answers each URL with a status and, for a 200, a body.
 *
 * @param {Record<string, (number | string)[]>} answers - URL to its answers, in order; a number is a status, a string is a 200 with that body
 * @returns {typeof fetch}
 */
function fakeFetch(answers) {
	const remaining = Object.fromEntries(Object.entries(answers).map(([url, list]) => [url, [...list]]));
	/** @type {(url: string | URL | Request) => Promise<Response>} */
	const fake = async (url) => {
		const answer = remaining[String(url)]?.shift() ?? 404;
		return typeof answer === 'number' ? new Response('', { status: answer }) : new Response(answer, { status: 200 });
	};
	return /** @type {typeof fetch} */ (fake);
}

test('suspect', (t) => {
	t.deepEqual(
		suspect('a', '1.0.0', [result('github:o/r#HEAD')]),
		{
			package: 'a', reason: 'built from its repository’s HEAD, which is not its source', timestamp: '2026-12-01T00:00:00.000Z', version: '1.0.0',
		},
		'a result built from HEAD is wrong',
	);
	t.deepEqual(
		suspect('a', '1.0.0', [result('github:o/r#abc123')]),
		{
			package: 'a', ref: 'abc123', repo: 'o/r', timestamp: '2026-12-01T00:00:00.000Z', version: '1.0.0',
		},
		'one built from a repository’s root might be',
	);
	t.equal(suspect('a', '1.0.0', [result('github:o/r#abc123::path:packages/a')]), null, 'one built from a directory is not');
	t.equal(suspect('a', '1.0.0', [{ ...result('github:o/r#HEAD'), invalidated: 'already' }]), null, 'nor one already invalidated');
	t.equal(suspect('a', '1.0.0', [{ ...result('github:o/r#HEAD'), source: { integrity: null, spec: 'github:o/r#HEAD' } }]), null, 'nor one whose source was not built');
	t.deepEqual(
		suspect('a', '1.0.0', [{ ...result('github:o/r#HEAD'), comparisonHash: 'older' }]),
		{
			package: 'a', reason: 'built from its repository’s HEAD, which is not its source', timestamp: '2026-12-01T00:00:00.000Z', version: '1.0.0',
		},
		'one compared by older logic is wrong too',
	);
	t.deepEqual(
		suspect('a', '1.0.0', [{ ...result('github:o/r#abc123'), diff: undefined }]),
		{
			package: 'a', ref: 'abc123', repo: 'o/r', timestamp: '2026-12-01T00:00:00.000Z', version: '1.0.0',
		},
		'as is one with no comparison',
	);
	t.equal(suspect('a', '1.0.0', []), null, 'nor a version with no results');
	t.equal(suspect('a', '1.0.0', [{ ...result('github:o/r#HEAD'), reproduceVersion: '1.1.4' }]), null, 'nor one from other reproduce logic');
	t.equal(suspect('a', '1.0.0', [result('https://example.com/a.git')]), null, 'nor one with a source spec in another format');
	t.end();
});

test('rootName', async (t) => {
	const url = 'https://raw.githubusercontent.com/o/r/v1.0.0/package.json';
	t.equal(await rootName('o/r', 'v1.0.0', fakeFetch({ [url]: ['{"name":"root"}'] })), 'root', 'the root package.json’s name');
	t.equal(await rootName('o/r', 'v1.0.0', fakeFetch({ [url]: ['{"private":true}'] })), null, 'none, when it has no name');
	t.equal(await rootName('o/r', 'v1.0.0', fakeFetch({ [url]: ['{ nope'] })), null, 'none, when it is not JSON');
	t.equal(await rootName('o/r', 'v1.0.0', fakeFetch({ [url]: [404] })), undefined, 'unknown, when it cannot be found');
	t.equal(await rootName('o/r', 'v1.0.0', fakeFetch({ [url]: [503, '{"name":"root"}'] })), 'root', 'a server error is tried again');
	t.equal(
		await rootName('o/r', '@s/a@1.0.0', fakeFetch({ 'https://raw.githubusercontent.com/o/r/%40s%2Fa%401.0.0/package.json': ['{"name":"root"}'] })),
		'root',
		'a monorepo tag is encoded',
	);
});

test('find and apply', async (t) => {
	const { remote, cleanup } = setupRemote({
		data: {
			'packages.txt': 'a\n',
			'results/head/v1.0.0': `${JSON.stringify([result('github:o/head#HEAD')])}\n`,
			'results/mono-pkg/v1.0.0': `${JSON.stringify([result('github:o/mono#v1.0.0')])}\n`,
			'results/mono-pkg/v2.0.0': `${JSON.stringify([result('github:o/mono#v2.0.0::path:packages/pkg')])}\n`,
			'results/root/v1.0.0': `${JSON.stringify([result('github:o/root#abc')])}\n`,
			'results/gone/v1.0.0': `${JSON.stringify([result('github:o/gone#abc')])}\n`,
		},
		queue: { 'README.md': README },
	});
	t.teardown(cleanup);

	const { invalidations, unknown } = await find({
		concurrency: 2,
		fetchImpl: fakeFetch({
			'https://raw.githubusercontent.com/o/mono/v1.0.0/package.json': ['{"name":"monorepo","private":true}'],
			'https://raw.githubusercontent.com/o/root/abc/package.json': ['{"name":"root"}'],
		}),
	});
	const sorted = [...invalidations].sort((a, b) => (a.package < b.package ? -1 : 1));
	t.deepEqual(sorted.map((inv) => `${inv.package}@${inv.version}: ${inv.reason}`), [
		'head@1.0.0: built from its repository’s HEAD, which is not its source',
		'mono-pkg@1.0.0: built from the root of its repository, whose package.json is named monorepo, not from its own directory',
	], 'finds results built from HEAD, and from a root that is another package, but not from a root that is the package');
	t.equal(unknown, 1, 'and counts the root builds it could not check');

	const marked = await apply([...sorted, { ...sorted[0], timestamp: 'replaced since' }]);
	t.equal(marked.length, 2, 'marks the results, but not one that has since been replaced');
	const files = readBranch(remote, 'data');
	t.equal(JSON.parse(files['results/head/v1.0.0'])[0].invalidated, sorted[0].reason, 'with why');
	t.equal(JSON.parse(files['results/mono-pkg/v2.0.0'])[0].invalidated, undefined, 'leaving others alone');
	t.deepEqual(await apply([]), [], 'nothing to mark');

	t.equal(await requeue(marked), 2, 'queues the marked results’ versions');
	t.equal(readBranch(remote, 'queue')['pending/head'], '1.0.0\n', 'in pending/');
});
