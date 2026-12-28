/**
 * Remove the queued versions the registry confirms are not published: those of packages that do not exist, and those a package does not have (eg, since unpublished).
 * Nothing else removes them, and each would otherwise be taken, and attempted, again and again.
 *
 * - `reconcile-queue.mjs find <out.json>`: look up the queued packages, and write the versions to remove, as queue entries
 * - `reconcile-queue.mjs remove <entries.json>`: remove those versions from the queue
 *
 * Environment, for `find`:
 * - `SHARD` and `SHARDS`: look up only every `SHARDS`th queued package, starting from the `SHARD`th, counting from 0 (default: all of them)
 * - `CONCURRENCY`: how many packages to look up at once (default 8)
 *
 * @module reconcile-queue
 */

import {
	mkdir,
	readFile,
	rm,
	writeFile,
} from 'fs/promises';
import path from 'path';
import { pathToFileURL } from 'url';

import { shallowClone, withRetries } from './git.mjs';
import {
	PENDING,
	PRIORITY,
	Queue,
	updateQueue,
} from './queue.mjs';

/** @typedef {import('./queue.mjs').QueueEntry} QueueEntry */

/**
 * Which of a package's versions the registry confirms are not published.
 * A 404 for the whole package has to happen twice, since the registry's are occasionally wrong; any other failure confirms nothing.
 *
 * @param {string} name
 * @param {string[]} versions
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<string[] | null>} the versions to remove, or `null` if the registry could not say
 */
export async function unpublishedVersions(name, versions, fetchImpl = fetch) {
	const url = `https://registry.npmjs.org/${encodeURIComponent(name).replace('%40', '@')}`;
	const get = () => fetchImpl(url, { headers: { accept: 'application/vnd.npm.install-v1+json' } });
	let response = await get();
	if (response.status === 404) {
		response = await get();
		if (response.status === 404) {
			return versions;
		}
	}
	if (!response.ok) {
		return null;
	}
	const packument = /** @type {{ versions?: Record<string, unknown> }} */ (await response.json());
	if (!packument.versions) {
		return null;
	}
	const published = packument.versions;
	return versions.filter((version) => !Object.hasOwn(published, version));
}

/**
 * Remove versions from a queue, wherever they are queued.
 *
 * @param {Queue} queue
 * @param {QueueEntry[]} entries
 * @returns {number} how many versions were removed
 */
export function removeVersions(queue, entries) {
	const files = entries.flatMap(({ package: name }) => [PENDING + name, PRIORITY + name]);
	queue.load(files);
	let removed = 0;
	entries.forEach(({ package: name, versions }) => {
		for (const file of [PENDING + name, PRIORITY + name]) {
			const queued = queue.get(file);
			const before = queued.size;
			versions.forEach((version) => queued.delete(version));
			if (queued.size !== before) {
				queue.changed.add(file);
				removed += before - queued.size;
			}
		}
	});
	return removed;
}

/**
 * Look up a shard of the queue's packages.
 *
 * @param {{ shard: number, shards: number, concurrency: number }} options
 * @returns {Promise<{ entries: QueueEntry[], packages: number, unknown: string[] }>} the versions to remove, how many packages were looked up, and those the registry could not say about
 */
export async function reconcile({
	concurrency, shard, shards,
}) {
	/** @type {Map<string, Set<string>>} */
	const queued = new Map();
	await withRetries('read the queue', async () => {
		const clone = await shallowClone('queue', { blobs: true });
		try {
			const queue = new Queue(clone);
			const files = [...queue.oids.keys()].sort().filter((_, i) => i % shards === shard);
			queue.load(files);
			for (const file of files) {
				const name = file.slice(file.startsWith(PRIORITY) ? PRIORITY.length : PENDING.length);
				queued.set(name, new Set([...queued.get(name) ?? [], ...queue.get(file)]));
			}
			return true;
		} finally {
			await rm(clone, { force: true, recursive: true });
		}
	});

	/** @type {QueueEntry[]} */
	const entries = [];
	/** @type {string[]} */
	const unknown = [];
	const pending = [...queued];
	await Promise.all(Array.from({ length: Math.max(1, concurrency) }, async () => {
		for (let next = pending.shift(); next; next = pending.shift()) {
			const [name, versions] = next;
			try {
				const remove = await unpublishedVersions(name, [...versions]); // eslint-disable-line no-await-in-loop
				if (!remove) {
					unknown.push(name);
				} else if (remove.length > 0) {
					entries.push({ package: name, versions: remove });
				}
			} catch (err) {
				unknown.push(name);
				console.error(`${name}: ${/** @type {Error} */ (err).message}`);
			}
		}
	}));
	return {
		entries, packages: queued.size, unknown,
	};
}

async function main() {
	const [command, file] = process.argv.slice(2);
	if (command === 'find' && file) {
		const {
			CONCURRENCY = '8',
			SHARD = '0',
			SHARDS = '1',
		} = process.env;
		const {
			entries, packages, unknown,
		} = await reconcile({
			concurrency: Number(CONCURRENCY),
			shard: Number(SHARD),
			shards: Number(SHARDS),
		});
		await mkdir(path.dirname(file), { recursive: true });
		await writeFile(file, JSON.stringify(entries));
		const versions = entries.reduce((sum, entry) => sum + entry.versions.length, 0);
		const listed = unknown.length > 0 ? ` (${unknown.slice(0, 20).join(', ')}${unknown.length > 20 ? ', …' : ''})` : '';
		console.log(`looked up ${packages} packages: ${versions} versions of ${entries.length} packages are not published; the registry could not say for ${unknown.length} packages${listed}`);
		return;
	}
	if (command === 'remove' && file) {
		/** @type {QueueEntry[]} */
		const entries = JSON.parse(await readFile(file, 'utf8'));
		const removed = await updateQueue('remove unpublished versions from the queue', (queue) => {
			const count = removeVersions(queue, entries);
			return { message: `queue: remove ${count} versions of ${entries.length} packages that are not published`, result: count };
		});
		console.log(`removed ${removed} versions`);
		return;
	}
	console.error('usage: reconcile-queue.mjs find <out.json> | reconcile-queue.mjs remove <entries.json>');
	process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
