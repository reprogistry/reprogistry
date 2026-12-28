/**
 * The list of packages to process, `packages.txt` on the `data` branch, from the list it is made from.
 *
 * Usage: `node package-list.mjs <npm.json>`, which prints the list, one name per line.
 *
 * @module package-list
 */

import { readFile } from 'fs/promises';
import { pathToFileURL } from 'url';

/**
 * A package's name, with any URL-encoding undone: the list has some, eg, `%40nuxt/webpack` for `@nuxt/webpack`.
 *
 * @param {string} name
 * @returns {string}
 */
export function decodeName(name) {
	try {
		return decodeURIComponent(name);
	} catch {
		// not valid URL-encoding, so it is left for the scan to find it invalid
		return name;
	}
}

/**
 * The names of the listed packages, decoded, each once, in the order they are first listed.
 *
 * @param {{ Name: string }[]} packages
 * @returns {string[]}
 */
export function packageList(packages) {
	return [...new Set(packages.map((pkg) => decodeName(pkg.Name)))];
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [file] = process.argv.slice(2);
	if (!file) {
		console.error('usage: package-list.mjs <npm.json>');
		process.exit(1);
	}
	const names = packageList(JSON.parse(await readFile(file, 'utf8')));
	process.stdout.write(`${names.join('\n')}\n`);
}
