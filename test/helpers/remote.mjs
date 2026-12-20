import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

/**
 * @param {string} cwd
 * @param {string[]} args
 * @param {string} [input]
 * @returns {string}
 */
export function git(cwd, args, input) {
	return execFileSync('git', args, { cwd, encoding: 'utf8', input });
}

/**
 * Commit files to a branch of a bare repository.
 *
 * @param {string} remote
 * @param {string} branch
 * @param {Record<string, string>} files
 */
export function commitBranch(remote, branch, files) {
	const commands = [
		`commit refs/heads/${branch}`,
		'committer test <test@example.com> 0 +0000',
		'data 4',
		'init',
	];
	for (const [file, contents] of Object.entries(files)) {
		commands.push(`M 100644 inline ${file}`, `data ${Buffer.byteLength(contents)}`, contents);
	}
	commands.push('');
	git(remote, ['fast-import', '--quiet'], commands.join('\n'));
}

/**
 * The files on a branch, and their contents.
 *
 * @param {string} remote
 * @param {string} branch
 * @returns {Record<string, string>}
 */
export function readBranch(remote, branch) {
	const files = git(remote, [
		'ls-tree', '-r', '--name-only', branch,
	]).split('\n').filter(Boolean);
	return Object.fromEntries(files.map((file) => [file, git(remote, ['show', `${branch}:${file}`])]));
}

/**
 * Create a bare repository with the given branches, and point `REPROGISTRY_REMOTE` at it.
 *
 * @param {Record<string, Record<string, string>>} branches - branch name to files
 * @returns {{ remote: string, cleanup: () => void }}
 */
export function setupRemote(branches) {
	const remote = mkdtempSync(path.join(tmpdir(), 'reprogistry-test-remote-'));
	git(remote, ['init', '--quiet', '--bare']);
	git(remote, [
		'config', 'uploadpack.allowFilter', 'true',
	]);
	for (const [branch, files] of Object.entries(branches)) {
		commitBranch(remote, branch, files);
	}
	const previous = process.env.REPROGISTRY_REMOTE;
	process.env.REPROGISTRY_REMOTE = pathToFileURL(remote).href;
	return {
		remote,
		cleanup() {
			if (typeof previous === 'undefined') {
				delete process.env.REPROGISTRY_REMOTE;
			} else {
				process.env.REPROGISTRY_REMOTE = previous;
			}
			rmSync(remote, { force: true, recursive: true });
		},
	};
}
