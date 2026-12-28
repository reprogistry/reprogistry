/**
 * The order queued versions are taken in.
 *
 * Versions requested by hand come first. Then, so that every package gets a result before any gets many, versions are taken in tiers, each across all packages:
 * 1. each package's newest version (its newest stable one, if it has any)
 * 2. the newest version of each of its other major lines
 * 3. its other stable versions
 * 4. its prereleases
 * 5. its canaries: automated builds, eg, `0.0.0-…`, or prereleases named for a commit or a time, or `canary`, `nightly`, `insiders`, `experimental`, or `snapshot` builds
 * A package's tiers count its versions that already have a result as well as its queued ones, so that a version is not taken as a package's newest, say, only because its newest was taken before.
 * Within a tier, packages go in the order of the list of packages to process (`packages.txt` on the `data` branch), then by name; a package's versions go newest first.
 *
 * @module take-order
 */

import { rm } from 'fs/promises';

import semver from 'semver';

import { git, shallowClone } from './git.mjs';

/** @typedef {{ key: string, name: string, versions: Iterable<string>, priority?: boolean }} QueuedPackage */
/** @typedef {{ key: string, package: string, version: string }} OrderedTask */
/**
 * @typedef {object} OrderContext
 * @property {Map<string, number>} rank - each listed package's place in the list of packages to process
 * @property {Map<string, string[]>} recorded - each package's versions that already have a result
 */

const CANARY_TAG = /^(?:canary|nightly|insiders|experimental|snapshot)(?:$|[-.])/i;
/** a commit's abbreviated or full sha: hex digits, with at least one letter and one digit */
const COMMIT = /^(?=[\da-f]*[a-f])(?=[a-f]*\d)[\da-f]{7,40}$/i;
/** a date or a time, eg, `20251117` or `20251117060140`, maybe after a word, as in `next-20251117` */
const TIMESTAMP = /(?:^|\D)\d{8,}$/;

/**
 * Whether a version is an automated build, rather than a release or a prerelease someone chose to publish.
 *
 * @param {import('semver').SemVer} parsed
 * @returns {boolean}
 */
export function isCanary(parsed) {
	if (parsed.prerelease.length === 0) {
		return false;
	}
	if (parsed.major === 0 && parsed.minor === 0 && parsed.patch === 0) {
		return true;
	}
	return parsed.prerelease.some((id) => {
		const parts = String(id).split('-');
		return CANARY_TAG.test(String(id)) || parts.some((part) => COMMIT.test(part) || TIMESTAMP.test(part));
	});
}

/**
 * A package's queued versions, by tier (see the module's description), each tier newest first.
 * Versions that are not valid semver go last, in the canaries' tier.
 *
 * @param {Iterable<string>} queued
 * @param {Iterable<string>} [recorded] - the package's versions that already have a result: they are placed in tiers too, but not returned
 * @returns {string[][]} five tiers
 */
export function tiers(queued, recorded = []) {
	const isQueued = new Set(queued);
	const versions = new Set([...recorded, ...isQueued]);
	/** @type {string[][]} */
	const result = [
		[], [], [], [], [],
	];
	const parsed = [...versions].map((version) => ({ parsed: semver.parse(version), version }));
	const valid = /** @type {{ parsed: import('semver').SemVer, version: string }[]} */ (parsed.filter((v) => v.parsed))
		.sort((a, b) => semver.compareBuild(b.parsed, a.parsed));
	const stable = valid.filter((v) => v.parsed.prerelease.length === 0);
	const prereleases = valid.filter((v) => v.parsed.prerelease.length > 0 && !isCanary(v.parsed));
	const canaries = valid.filter((v) => v.parsed.prerelease.length > 0 && isCanary(v.parsed));
	const newest = stable[0] ?? prereleases[0] ?? canaries[0];
	const majors = new Set(newest ? [newest.parsed.major] : []);
	for (const v of stable) {
		if (v !== newest) {
			const isNewestOfMajor = !majors.has(v.parsed.major);
			majors.add(v.parsed.major);
			result[isNewestOfMajor ? 1 : 2].push(v.version);
		}
	}
	if (newest) {
		result[0].push(newest.version);
	}
	result[3].push(...prereleases.filter((v) => v !== newest).map((v) => v.version));
	result[4].push(
		...canaries.filter((v) => v !== newest).map((v) => v.version),
		...parsed.filter((v) => !v.parsed).map((v) => v.version),
	);
	return result.map((tier) => tier.filter((version) => isQueued.has(version)));
}

/**
 * The first `limit` queued versions to take, in order (see the module's description).
 *
 * @param {QueuedPackage[]} packages - each queued package's versions, by the key they are queued under (its file)
 * @param {OrderContext} context
 * @param {number} limit
 * @returns {OrderedTask[]}
 */
export function takeOrder(packages, { rank, recorded }, limit) {
	const byRank = [...packages].sort((a, b) => (rank.get(a.name) ?? Infinity) - (rank.get(b.name) ?? Infinity) || (a.name < b.name ? -1 : Number(a.name > b.name)));
	/** @type {OrderedTask[]} */
	const tasks = [];
	/** @type {(pkg: QueuedPackage, versions: string[]) => void} */
	const take = (pkg, versions) => {
		for (const version of versions.slice(0, Math.max(0, limit - tasks.length))) {
			tasks.push({
				key: pkg.key, package: pkg.name, version,
			});
		}
	};
	for (const pkg of byRank.filter((p) => p.priority)) {
		take(pkg, [...pkg.versions].sort(semver.compareBuild).reverse());
	}
	const pending = byRank.filter((p) => !p.priority).map((pkg) => ({ pkg, tiers: tiers(pkg.versions, recorded.get(pkg.name)) }));
	for (let tier = 0; tier < 5 && tasks.length < limit; tier += 1) {
		for (const { pkg, tiers: byTier } of pending) {
			take(pkg, byTier[tier]);
		}
	}
	return tasks;
}

/**
 * Each package's versions with a result, from the paths of the files under `results/`, `results/<package>/v<version>`.
 *
 * @param {string} paths - one per line
 * @returns {Map<string, string[]>}
 */
export function recordedVersions(paths) {
	/** @type {Map<string, string[]>} */
	const recorded = new Map();
	for (const file of paths.split('\n')) {
		const slash = file.lastIndexOf('/');
		if (file.startsWith('results/') && file[slash + 1] === 'v') {
			const name = file.slice('results/'.length, slash);
			const versions = recorded.get(name) ?? [];
			versions.push(file.slice(slash + 2));
			recorded.set(name, versions);
		}
	}
	return recorded;
}

/**
 * Each package's place in the list of packages to process, `packages.txt` on the `data` branch, and its versions that have a result there.
 * Without them (eg, if they cannot be read), packages are taken by name alone, and by their queued versions alone.
 *
 * @returns {Promise<OrderContext>}
 */
export async function seedOrder() {
	try {
		const clone = await shallowClone('data');
		try {
			const names = git(['show', 'HEAD:packages.txt'], { cwd: clone }).split('\n').filter(Boolean);
			return {
				rank: new Map(names.map((name, i) => [name, i])),
				recorded: recordedVersions(git([
					'ls-tree', '-r', '--name-only', 'HEAD', 'results/',
				], { cwd: clone })),
			};
		} finally {
			await rm(clone, { force: true, recursive: true });
		}
	} catch (err) {
		console.warn(`taking packages by name and queued versions alone: could not read the data branch: ${/** @type {Error} */ (err).message}`);
		return { rank: new Map(), recorded: new Map() };
	}
}
