/**
 * The queue of package versions waiting to be reproduced, stored on the `queue` branch.
 *
 * Each package with queued versions has one file, `pending/<package>`, listing one version per line.
 * Versions requested by hand go in `priority/<package>` instead, and are taken first.
 * `stats.json` counts the packages and versions in each, and is updated with every change.
 * Files from older formats (`cache-queue.txt`, and an empty `queue/<package>/<version>` file per version)
 * are folded into `pending/` the first time the queue is changed.
 *
 * Every change is written directly as a commit, without checking out the branch's files.
 *
 * @module queue
 */

import { appendFileSync, readFileSync } from 'fs';
import { rm } from 'fs/promises';
import { pathToFileURL } from 'url';

import semver from 'semver';

import {
	batchSize,
	chunk,
	summarize,
	writeJSON,
} from './batch.mjs';
import { countStats, STATS_FILE, updateStats } from './queue-stats.mjs';
import {
	git,
	listFiles,
	readBlobs,
	shallowClone,
	tryPush,
	withRetries,
} from './git.mjs';

export const PENDING = 'pending/';
export const PRIORITY = 'priority/';
const LEGACY_DIR = 'queue/';
const LEGACY_FILE = 'cache-queue.txt';
const BRANCH = 'queue';
const READ_BATCH = 500;

export const README = `# Queue

Package versions waiting to be reproduced.

- \`pending/<package>\`: the package's queued versions, one per line
- \`priority/<package>\`: versions requested by hand; these are taken first
- \`stats.json\`: how many packages and versions each of those holds

\`scripts/queue.mjs\` reads and writes this branch.
`;

/** @typedef {{ package: string, versions: string[] }} QueueEntry */
/** @typedef {{ package: string, version: string }} Task */
/** @typedef {import('./queue-stats.mjs').QueueStats} QueueStats */

const PACKAGE_NAME = /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*$/i;

/**
 * Whether a package name and version can be stored in the queue.
 *
 * @param {string} name - package name
 * @param {string} version - package version
 * @returns {boolean}
 */
export function isQueueable(name, version) {
	const parsed = semver.parse(version);
	// `valid` and `version` drop build metadata, which npm keeps
	return PACKAGE_NAME.test(name)
		&& !!parsed
		&& version === (parsed.build.length > 0 ? `${parsed.version}+${parsed.build.join('.')}` : parsed.version);
}

/**
 * Parse a file of versions, one per line.
 *
 * @param {string} contents
 * @returns {Set<string>}
 */
function parseVersions(contents) {
	return new Set(contents.split('\n').filter(Boolean));
}

/**
 * Serialize a set of versions, lowest first.
 *
 * @param {Set<string>} versions
 * @returns {string}
 */
function serializeVersions(versions) {
	return `${[...versions].sort(semver.compareBuild).join('\n')}\n`;
}

/**
 * Collect the versions listed in the older formats.
 *
 * @param {string} cwd
 * @param {Map<string, string>} files - the queue's files
 * @returns {Map<string, Set<string>>} package to versions
 */
function readLegacy(cwd, files) {
	/** @type {Map<string, Set<string>>} */
	const legacy = new Map();
	/** @type {(name: string, version: string) => void} */
	const add = (name, version) => {
		if (isQueueable(name, version)) {
			if (!legacy.has(name)) {
				legacy.set(name, new Set());
			}
			/** @type {Set<string>} */ (legacy.get(name)).add(version);
		}
	};

	for (const file of files.keys()) {
		if (file.startsWith(LEGACY_DIR)) {
			const slash = file.lastIndexOf('/');
			add(file.slice(LEGACY_DIR.length, slash), file.slice(slash + 1));
		}
	}

	const textOid = files.get(LEGACY_FILE);
	if (textOid) {
		// one "<package>||<version>||<version>..." line per package; a package with no versions has nothing to do
		for (const line of readBlobs(cwd, [textOid])[0].split('\n')) {
			const [name, ...versions] = line.split('||');
			for (const version of versions) {
				add(name, version);
			}
		}
	}

	return legacy;
}

/**
 * The queue as of one commit, and changes to it that have not been written yet.
 */
export class Queue {
	/**
	 * @param {string} cwd - a clone of the queue branch
	 * @param {string} [rev] - the commit to start from
	 */
	constructor(cwd, rev = 'HEAD') {
		/** @type {string} */
		this.cwd = cwd;
		/** @type {string} */
		this.parent = git(['rev-parse', rev], { cwd }).trim();
		const files = listFiles(cwd, this.parent);
		/** @type {Map<string, string>} */
		this.oids = new Map([...files].filter(([file]) => file.startsWith(PENDING) || file.startsWith(PRIORITY)));
		/** @type {Map<string, Set<string>>} */
		this.versions = new Map();
		/** @type {Map<string, number>} how many versions each loaded file listed, as of the starting commit */
		this.sizes = new Map();
		/** @type {Set<string>} */
		this.changed = new Set();
		const statsOid = files.get(STATS_FILE);
		/** @type {QueueStats | null} */
		this.stats = statsOid ? JSON.parse(readBlobs(cwd, [statsOid])[0]) : null;
		/** @type {boolean} whether to rewrite every file, to drop the older formats */
		this.rewrite = files.has(LEGACY_FILE) || [...files.keys()].some((file) => file.startsWith(LEGACY_DIR)) || files.get('README.md') !== this.readmeOid();
		/** @type {Map<string, Set<string>>} */
		this.legacy = this.rewrite ? readLegacy(cwd, files) : new Map();
	}

	/** @returns {string} */
	readmeOid() {
		return git(['hash-object', '--stdin'], { cwd: this.cwd, input: README }).trim();
	}

	/**
	 * Fold the versions from the older formats into `pending/`, dropping those already recorded.
	 *
	 * @param {(name: string, versions: string[]) => string[]} [unrecorded] - filters a package's versions to those without results
	 */
	migrate(unrecorded = (_, versions) => versions) {
		this.load([...this.legacy.keys()].flatMap((name) => [PENDING + name, PRIORITY + name]));
		for (const [name, legacyVersions] of this.legacy) {
			const priority = this.get(PRIORITY + name);
			const versions = unrecorded(name, [...legacyVersions])
				.filter((version) => !priority.has(version));
			const pending = this.get(PENDING + name);
			const before = pending.size;
			for (const version of versions) {
				pending.add(version);
			}
			if (pending.size !== before) {
				this.changed.add(PENDING + name);
			}
		}
		this.legacy.clear();
	}

	/**
	 * Read files into memory, if they are not already.
	 *
	 * @param {string[]} files
	 */
	load(files) {
		const unread = [...new Set(files)].filter((file) => !this.versions.has(file));
		for (let i = 0; i < unread.length; i += READ_BATCH) {
			const batch = unread.slice(i, i + READ_BATCH);
			const present = batch.filter((file) => this.oids.has(file));
			const contents = readBlobs(this.cwd, present.map((file) => /** @type {string} */ (this.oids.get(file))));
			present.forEach((file, j) => this.versions.set(file, parseVersions(contents[j])));
			for (const file of batch) {
				if (!this.versions.has(file)) {
					this.versions.set(file, new Set());
				}
				this.sizes.set(file, this.get(file).size);
			}
		}
	}

	/**
	 * The versions in a file that has been loaded.
	 *
	 * @param {string} file
	 * @returns {Set<string>}
	 */
	get(file) {
		const versions = this.versions.get(file);
		if (!versions) {
			throw new Error(`${file} has not been loaded`);
		}
		return versions;
	}

	/**
	 * Queue versions.
	 *
	 * @param {QueueEntry[]} entries
	 * @param {{ priority?: boolean }} [options] - `priority: true` queues them ahead of everything in `pending/`
	 * @returns {number} how many versions were newly queued
	 */
	add(entries, { priority = false } = {}) {
		const valid = entries
			.map(({ package: name, versions }) => ({ name, versions: versions.filter((version) => isQueueable(name, version)) }))
			.filter(({ versions }) => versions.length > 0);
		this.load(valid.flatMap(({ name }) => [PENDING + name, PRIORITY + name]));

		let added = 0;
		for (const { name, versions } of valid) {
			const [into, other] = priority ? [PRIORITY + name, PENDING + name] : [PENDING + name, PRIORITY + name];
			const target = this.get(into);
			const elsewhere = this.get(other);
			for (const version of versions) {
				if (priority && elsewhere.delete(version)) {
					this.changed.add(other);
				}
				if (!target.has(version) && !elsewhere.has(version)) {
					target.add(version);
					this.changed.add(into);
					added += 1;
				}
			}
		}
		return added;
	}

	/**
	 * Take up to `limit` versions off the queue: priority ones first, then by package name, newest versions first.
	 *
	 * @param {number} limit
	 * @returns {Task[]}
	 */
	take(limit) {
		const files = [...new Set([...this.oids.keys(), ...this.versions.keys()])]
			.filter((file) => file.startsWith(PRIORITY) || file.startsWith(PENDING))
			.sort((a, b) => Number(b.startsWith(PRIORITY)) - Number(a.startsWith(PRIORITY)) || (a < b ? -1 : Number(a > b)));

		/** @type {Task[]} */
		const tasks = [];
		for (let i = 0; i < files.length && tasks.length < limit; i += READ_BATCH) {
			const batch = files.slice(i, i + READ_BATCH);
			this.load(batch);
			for (const file of batch) {
				const versions = this.get(file);
				const name = file.slice(file.startsWith(PRIORITY) ? PRIORITY.length : PENDING.length);
				const taken = [...versions].sort(semver.compareBuild).reverse().slice(0, Math.max(0, limit - tasks.length));
				for (const version of taken) {
					versions.delete(version);
					tasks.push({ package: name, version });
				}
				if (taken.length > 0) {
					this.changed.add(file);
				}
			}
		}
		return tasks;
	}

	/**
	 * Write the changes as a commit on top of the starting commit.
	 *
	 * @param {string} message
	 * @returns {string | null} the new commit, or `null` if nothing changed
	 */
	commit(message) {
		if (this.legacy.size > 0) {
			throw new Error('call `migrate` before committing a queue that has versions in older formats');
		}
		if (!this.rewrite && this.changed.size === 0) {
			return null;
		}

		const allFiles = [...new Set([...this.oids.keys(), ...this.versions.keys()])];
		const files = this.rewrite ? allFiles : [...this.changed];
		if (this.rewrite || !this.stats) {
			this.load(allFiles);
		}
		const stats = this.rewrite || !this.stats
			? countStats(allFiles.map((file) => [file, this.get(file).size]))
			: updateStats(this.stats, files.map((file) => [
				file, this.sizes.get(file) ?? 0, this.get(file).size,
			]));

		const { GITHUB_ACTOR = 'reprogistry' } = process.env;
		/** @type {(text: string) => string} */
		const data = (text) => `data ${Buffer.byteLength(text)}\n${text}`;
		const ref = `refs/reprogistry/queue-${process.pid}-${Date.now()}`;
		const commands = [
			`commit ${ref}`,
			`committer ${GITHUB_ACTOR} <${GITHUB_ACTOR}@users.noreply.github.com> ${Math.floor(Date.now() / 1e3)} +0000`,
			data(message),
			`from ${this.parent}`,
			...this.rewrite ? [
				'deleteall', 'M 100644 inline README.md', data(README),
			] : [],
			`M 100644 inline ${STATS_FILE}`,
			data(`${JSON.stringify(stats, null, '\t')}\n`),
		];
		for (const file of files.sort()) {
			const versions = this.get(file);
			if (versions.size > 0) {
				commands.push(`M 100644 inline ${file}`, data(serializeVersions(versions)));
			} else if (!this.rewrite && this.oids.has(file)) {
				commands.push(`D ${file}`);
			}
		}
		commands.push('');

		git(['fast-import', '--quiet'], { cwd: this.cwd, input: commands.join('\n') });
		const commit = git(['rev-parse', ref], { cwd: this.cwd }).trim();
		git([
			'update-ref', '-d', ref,
		], { cwd: this.cwd });
		return commit;
	}
}

/**
 * List which of some packages' versions already have recorded results, or skip records, on the `data` branch.
 *
 * @param {string} dataClone - a clone of the `data` branch (file contents are not needed)
 * @param {string[]} names - package names
 * @returns {Set<string>} `<package>@<version>` for each recorded version
 */
export function recordedVersions(dataClone, names) {
	/** @type {Set<string>} */
	const recorded = new Set();
	for (let i = 0; i < names.length; i += READ_BATCH) {
		const dirs = names.slice(i, i + READ_BATCH).flatMap((name) => [`results/${name}/`, `skipped/${name}/`]);
		const out = git([
			'ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', ...dirs,
		], { cwd: dataClone });
		for (const file of out.split('\0').filter(Boolean)) {
			const match = file.match(/^(?:results|skipped)\/(?<name>.+)\/v(?<version>[^/]+)$/);
			if (match?.groups) {
				recorded.add(`${match.groups.name}@${match.groups.version}`);
			}
		}
	}
	return recorded;
}

/**
 * Fold a queue's versions in older formats into `pending/`, dropping those the `data` branch already has results for.
 *
 * @param {Queue} queue
 */
async function migrateLegacy(queue) {
	const dataClone = await shallowClone('data');
	try {
		const recorded = recordedVersions(dataClone, [...queue.legacy.keys()]);
		const before = [...queue.legacy.values()].reduce((sum, versions) => sum + versions.size, 0);
		queue.migrate((name, versions) => versions.filter((version) => !recorded.has(`${name}@${version}`)));
		console.log(`folded ${before} versions from older queue formats into ${PENDING}, minus those already recorded`);
	} finally {
		await rm(dataClone, { force: true, recursive: true });
	}
}

/**
 * Apply a change to the latest queue and push it, starting over whenever another push wins the race.
 *
 * @template T
 * @param {string} description - what the change is, for logs
 * @param {(queue: Queue) => { message: string, result: T }} change - makes the change, returning the commit message and the caller's result
 * @returns {Promise<T>}
 */
export async function updateQueue(description, change) {
	return withRetries(description, async () => {
		const clone = await shallowClone(BRANCH, { blobs: true });
		try {
			const queue = new Queue(clone);
			if (queue.legacy.size > 0) {
				await migrateLegacy(queue);
			}
			const { message, result } = change(queue);
			const commit = queue.commit(message);
			return !commit || tryPush(clone, commit, BRANCH) ? result : undefined;
		} finally {
			await rm(clone, { force: true, recursive: true });
		}
	});
}

async function main() {
	const [
		command, file, flag,
	] = process.argv.slice(2);

	if (command === 'take') {
		const { jobs, perJob } = batchSize(process.env.JOBS, process.env.VERSIONS_PER_JOB);
		const tasks = await updateQueue('take versions off the queue', (queue) => {
			const taken = queue.take(jobs * perJob);
			return { message: `queue: take ${summarize(taken)}`, result: taken };
		});
		const chunks = chunk(tasks, perJob);
		console.log(`took ${summarize(tasks)}, in ${chunks.length} chunks`);
		writeJSON(process.env.TASKS_OUT, tasks);
		writeJSON(process.env.CHUNKS_OUT, chunks);
		if (process.env.GITHUB_OUTPUT) {
			// only the chunks' numbers: each job reads its versions from `CHUNKS_OUT`, so neither the job outputs' 1MB limit nor the environment variables' 128KiB limit applies
			appendFileSync(process.env.GITHUB_OUTPUT, `count=${tasks.length}\nchunks=${JSON.stringify(chunks.map((_, id) => id))}\n`);
		}
		return;
	}

	if (command === 'add' && file) {
		const priority = flag === '--priority';
		/** @type {QueueEntry[]} */
		const entries = JSON.parse(readFileSync(file, 'utf8'));
		const added = await updateQueue('add versions to the queue', (queue) => {
			const count = queue.add(entries, { priority });
			return { message: `queue: add ${count} ${priority ? 'priority ' : ''}versions of ${entries.length} packages`, result: count };
		});
		console.log(`queued ${added} new versions`);
		return;
	}

	console.error('usage: queue.mjs take | queue.mjs add <entries.json> [--priority]');
	process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
