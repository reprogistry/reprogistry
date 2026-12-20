/**
 * Counts of what the queue holds, kept in `stats.json` on the `queue` branch so they can be read without listing every file.
 *
 * @module queue-stats
 */

/** @typedef {{ packages: number, versions: number }} Count */
/** @typedef {{ pending: Count, priority: Count }} QueueStats */

export const STATS_FILE = 'stats.json';

/**
 * Which count a queue file belongs to.
 *
 * @param {string} file - `pending/<package>` or `priority/<package>`
 * @returns {keyof QueueStats}
 */
function kind(file) {
	return file.startsWith('priority/') ? 'priority' : 'pending';
}

/**
 * Update counts with changed files.
 *
 * @param {QueueStats} stats
 * @param {Iterable<[string, number, number]>} changes - each changed file, and how many versions it listed before and after
 * @returns {QueueStats}
 */
export function updateStats(stats, changes) {
	const updated = { pending: { ...stats.pending }, priority: { ...stats.priority } };
	for (const [
		file, before, after,
	] of changes) {
		const count = updated[kind(file)];
		count.versions += after - before;
		count.packages += Number(after > 0) - Number(before > 0);
	}
	return updated;
}

/**
 * Count every file's versions.
 *
 * @param {Iterable<[string, number]>} sizes - each queue file, and how many versions it lists
 * @returns {QueueStats}
 */
export function countStats(sizes) {
	const empty = { pending: { packages: 0, versions: 0 }, priority: { packages: 0, versions: 0 } };
	return updateStats(empty, [...sizes].map(([file, size]) => /** @type {[string, number, number]} */ ([
		file, 0, size,
	])));
}
