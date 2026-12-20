/**
 * Queue the versions of `PACKAGE` that satisfy `VERSIONS` (a semver range), ahead of everything else.
 *
 * @module enqueue
 */

import pacote from 'pacote';
import semver from 'semver';

import { updateQueue } from './queue.mjs';

const { PACKAGE: name, VERSIONS: range = '*' } = process.env;
if (!name) {
	throw new Error('`PACKAGE` is required');
}

const { versions } = await pacote.packument(name);
const matching = Object.keys(versions).filter((version) => semver.satisfies(version, range));
if (matching.length === 0) {
	throw new Error(`no versions of ${name} satisfy \`${range}\``);
}

const added = await updateQueue(`queue ${name}@${range}`, (queue) => {
	const count = queue.add([{ package: name, versions: matching }], { priority: true });
	return { message: `queue: prioritize ${count} versions of \`${name}\``, result: count };
});
console.log(`${matching.length} versions of ${name} satisfy \`${range}\`; ${added} were newly queued, ahead of everything else`);
