import semver from 'semver';
import test from 'tape';

import {
	isCanary,
	recordedVersions,
	takeOrder,
	tiers,
} from '../scripts/take-order.mjs';

test('isCanary', (t) => {
	/** @type {(version: string) => boolean} */
	const canary = (version) => isCanary(/** @type {import('semver').SemVer} */ (semver.parse(version)));
	t.equal(canary('1.0.0'), false, 'a release');
	t.equal(canary('1.0.0-rc.1'), false, 'a prerelease');
	t.equal(canary('2.0.0-beta.3'), false, 'another');
	t.equal(canary('19.0.0-next.4'), false, 'a `next` prerelease');
	t.equal(canary('0.0.0-next-fb605b8-20220512202245'), true, '`0.0.0-…`');
	t.equal(canary('5.1.12-v5-custom-clients.b9b5c47.25'), true, 'named for a commit');
	t.equal(canary('2.11.4-preview-20251117060140'), true, 'named for a time');
	t.equal(canary('3.0.0-canary.12'), true, 'a canary');
	t.equal(canary('1.95.0-insiders'), true, 'an insiders build');
	t.equal(canary('4.0.0-nightly.20240101'), true, 'a nightly');
	t.equal(canary('1.0.0-alpha.1234567'), false, 'a number that is neither a sha nor a time');
	t.end();
});

test('tiers', (t) => {
	t.deepEqual(
		tiers([
			'1.0.0',
			'1.1.0',
			'2.0.0',
			'2.1.0',
			'3.0.0-rc.1',
			'0.0.0-canary-abc1234',
			'0.9.0',
			'not-semver',
		]),
		[
			['2.1.0'],
			['1.1.0', '0.9.0'],
			['2.0.0', '1.0.0'],
			['3.0.0-rc.1'],
			['0.0.0-canary-abc1234', 'not-semver'],
		],
		'the newest stable version, the newest of each other major, other stable versions, prereleases, then canaries and invalid versions',
	);
	t.deepEqual(tiers(['1.0.0-rc.2', '1.0.0-rc.1', '0.0.0-abc1234']), [
		['1.0.0-rc.2'],
		[],
		[],
		['1.0.0-rc.1'],
		['0.0.0-abc1234'],
	], 'without stable versions, the newest prerelease is first');
	t.deepEqual(tiers(['0.0.0-abc1234', '0.0.0-def5678']), [
		['0.0.0-def5678'],
		[],
		[],
		[],
		['0.0.0-abc1234'],
	], 'and without those, the newest canary');
	t.deepEqual(tiers([]), [
		[], [], [], [], [],
	], 'no versions');
	t.end();
});

test('takeOrder', (t) => {
	const packages = [
		{ key: 'pending/z', name: 'z', versions: ['1.0.0', '2.0.0'] },
		{ key: 'pending/a', name: 'a', versions: ['1.0.0', '1.1.0-rc.1', '0.0.0-abc1234'] },
		{ key: 'pending/seed', name: 'seed', versions: ['3.0.0', '3.1.0'] },
		{
			key: 'priority/p', name: 'p', priority: true, versions: ['1.0.0', '1.0.1'],
		},
	];
	/** @type {(tasks: { key: string, package: string, version: string }[]) => string[]} */
	const specs = (tasks) => tasks.map((task) => `${task.key}@${task.version}`);
	t.deepEqual(specs(takeOrder(packages, { rank: new Map([['seed', 0]]), recorded: new Map() }, 100)), [
		'priority/p@1.0.1',
		'priority/p@1.0.0',
		'pending/seed@3.1.0',
		'pending/a@1.0.0',
		'pending/z@2.0.0',
		'pending/z@1.0.0',
		'pending/seed@3.0.0',
		'pending/a@1.1.0-rc.1',
		'pending/a@0.0.0-abc1234',
	], 'priority versions, then tier by tier, listed packages first, then by name');
	t.deepEqual(specs(takeOrder(packages, { rank: new Map(), recorded: new Map() }, 4)), [
		'priority/p@1.0.1',
		'priority/p@1.0.0',
		'pending/a@1.0.0',
		'pending/seed@3.1.0',
	], 'only up to the limit; without a list, by name');
	t.deepEqual(takeOrder(packages, { rank: new Map(), recorded: new Map() }, 0), [], 'nothing, with no room');
	t.end();
});

test('tiers, with versions that already have a result', (t) => {
	t.deepEqual(tiers(['1.0.0', '2.0.0', '2.1.0-rc.1'], ['2.1.0', '0.0.0-abc1234']), [
		[],
		['1.0.0'],
		['2.0.0'],
		['2.1.0-rc.1'],
		[],
	], 'a version is not taken as the newest when a newer one has a result, and versions with a result are not returned');
	t.end();
});

test('takeOrder, run after run', (t) => {
	/** @type {Map<string, Set<string>>} */
	const queued = new Map([
		['a', new Set(['2.0.0', '1.0.0', '2.1.0-nightly.20240101', '0.0.0-abc1234'])],
		['b', new Set(['1.0.0'])],
	]);
	/** @type {Map<string, string[]>} */
	const recorded = new Map();
	const rank = new Map([['a', 0], ['b', 1]]);
	/** @type {string[]} */
	const taken = [];
	while ([...queued.values()].some((versions) => versions.size > 0)) {
		const packages = [...queued].map(([name, versions]) => ({ key: `pending/${name}`, name, versions }));
		const [task] = takeOrder(packages, { rank, recorded }, 1);
		queued.get(task.package)?.delete(task.version);
		recorded.set(task.package, [...recorded.get(task.package) ?? [], task.version]);
		taken.push(`${task.package}@${task.version}`);
	}
	t.deepEqual(taken, [
		'a@2.0.0',
		'b@1.0.0',
		'a@1.0.0',
		'a@2.1.0-nightly.20240101',
		'a@0.0.0-abc1234',
	], 'every package’s newest version comes before any package’s others, even when each run takes one');
	t.end();
});

test('recordedVersions', (t) => {
	t.deepEqual(recordedVersions([
		'results/qs/v6.14.0',
		'results/qs/v6.13.0',
		'results/@scope/name/v1.0.0-rc.1',
		'results/README.md',
		'',
	].join('\n')), new Map([
		['qs', ['6.14.0', '6.13.0']],
		['@scope/name', ['1.0.0-rc.1']],
	]), 'each package’s versions, from the paths of its result files');
	t.end();
});
