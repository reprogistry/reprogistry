/**
 * Helpers for working with this repository's branches without checking out all their files.
 *
 * @module git
 */

import { execFileSync, spawnSync } from 'child_process';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { setTimeout as delay } from 'timers/promises';

const MAX_BUFFER = 2 ** 31;

/**
 * The environment for git: with a token, configuration that authenticates requests to GitHub.
 * It is passed through the environment, not arguments, so it never appears in error messages or process listings.
 *
 * @returns {NodeJS.ProcessEnv}
 */
function gitEnv() {
	const { GITHUB_TOKEN, GITHUB_SERVER_URL = 'https://github.com' } = process.env;
	if (!GITHUB_TOKEN) {
		return process.env;
	}
	const basic = Buffer.from(`x-access-token:${GITHUB_TOKEN}`).toString('base64');
	return {
		...process.env,
		GIT_CONFIG_COUNT: '1',
		GIT_CONFIG_KEY_0: `http.${GITHUB_SERVER_URL}/.extraheader`,
		GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
	};
}

/**
 * The URL of this repository: `REPROGISTRY_REMOTE` if set (eg, a local path in tests), otherwise the GitHub repository the workflow runs in.
 *
 * @returns {string}
 */
export function remoteURL() {
	const {
		REPROGISTRY_REMOTE,
		GITHUB_REPOSITORY = 'reprogistry/reprogistry',
		GITHUB_SERVER_URL = 'https://github.com',
	} = process.env;
	return REPROGISTRY_REMOTE || `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}.git`;
}

/**
 * Run git, returning its stdout.
 *
 * @param {string[]} args - git arguments
 * @param {{ cwd?: string, input?: string | Buffer }} [options]
 * @returns {string}
 */
export function git(args, { cwd, input } = {}) {
	return execFileSync('git', args, {
		cwd,
		encoding: 'utf8',
		env: gitEnv(),
		input,
		maxBuffer: MAX_BUFFER,
		stdio: [
			'pipe', 'pipe', 'inherit',
		],
	});
}

/**
 * Clone only the latest commit of one branch, without file contents or a checkout.
 * Blobs are fetched later, only as they are needed.
 *
 * @param {string} branch - branch to clone
 * @param {{ blobs?: boolean }} [options] - `blobs: true` fetches all file contents up front
 * @returns {Promise<string>} the clone's directory
 */
export async function shallowClone(branch, { blobs = false } = {}) {
	const dir = await mkdtemp(path.join(tmpdir(), `reprogistry-${branch}-`));
	try {
		git([
			'clone',
			'--quiet',
			'--depth=1',
			'--single-branch',
			`--branch=${branch}`,
			'--no-checkout',
			...blobs ? [] : ['--filter=blob:none'],
			remoteURL(),
			dir,
		]);
		git([
			'config', 'user.name', process.env.GITHUB_ACTOR || 'reprogistry',
		], { cwd: dir });
		git([
			'config', 'user.email', `${process.env.GITHUB_ACTOR || 'reprogistry'}@users.noreply.github.com`,
		], { cwd: dir });
		return dir;
	} catch (err) {
		await rm(dir, { force: true, recursive: true });
		throw err;
	}
}

/**
 * Push a commit to a branch; returns `false`, instead of throwing, when the branch has moved on.
 * Any other failure throws, unless the branch turns out to hold the commit anyway (a push that succeeded, but whose response was lost).
 *
 * @param {string} cwd - the clone
 * @param {string} commit - the commit to push
 * @param {string} branch - the branch to update
 * @returns {boolean} whether the push succeeded
 */
export function tryPush(cwd, commit, branch) {
	const ref = `refs/heads/${branch}`;
	try {
		git([
			'push', '--porcelain', 'origin', `${commit}:${ref}`,
		], { cwd });
		return true;
	} catch (err) {
		const output = String(/** @type {{ stdout?: string }} */ (err).stdout ?? '');
		if ((/\[rejected\]|\[remote rejected\] .*(?:cannot lock ref|incorrect old value)/).test(output)) {
			return false;
		}
		const pushed = git(['rev-parse', commit], { cwd }).trim();
		const remote = git([
			'ls-remote', 'origin', ref,
		], { cwd }).split('\t')[0];
		if (remote === pushed) {
			return true;
		}
		throw err;
	}
}

/**
 * Call `attempt` until it returns something other than `undefined`, waiting longer, with jitter, between tries.
 * Each attempt should start from the branch's latest state: it returns `undefined` when its push lost a race.
 * An attempt that throws (eg, a network failure while cloning) is retried too, and the last error is rethrown.
 *
 * @template T
 * @param {string} description - what is being attempted, for logs
 * @param {() => T | undefined | Promise<T | undefined>} attempt
 * @param {{ attempts?: number, backoff?: number }} [options]
 * @returns {Promise<T>}
 */
export async function withRetries(description, attempt, { attempts = 10, backoff = 2e3 } = {}) {
	/** @type {unknown} */
	let lastError;
	for (let i = 1; i <= attempts; i += 1) {
		let why = 'lost a race';
		try {
			const result = await attempt(); // eslint-disable-line no-await-in-loop
			if (typeof result !== 'undefined') {
				return result;
			}
		} catch (err) {
			lastError = err;
			why = `failed (${/** @type {Error} */ (err).message})`;
		}
		if (i < attempts) {
			const ms = Math.round(backoff * (2 ** (i - 1)) * (0.5 + Math.random()));
			console.warn(`${description}: attempt ${i} ${why}; retrying in ${ms}ms`);
			await delay(ms); // eslint-disable-line no-await-in-loop
		}
	}
	throw lastError ?? new Error(`${description}: gave up after ${attempts} attempts`);
}

/**
 * Run git on local objects, with binary output.
 *
 * @param {string} cwd
 * @param {string[]} args
 * @param {string} [input]
 * @returns {Buffer}
 */
function gitBuffer(cwd, args, input) {
	const {
		error, status, stdout,
	} = spawnSync('git', args, {
		cwd,
		input,
		maxBuffer: 2 ** 32,
		stdio: [
			'pipe', 'pipe', 'inherit',
		],
	});
	if (error) {
		throw error;
	}
	if (status !== 0) {
		throw new Error(`git ${args[0]} exited with ${status}`);
	}
	return stdout;
}

/**
 * List the files in a commit.
 *
 * @param {string} cwd
 * @param {string} rev
 * @returns {Map<string, string>} path to blob id
 */
export function listFiles(cwd, rev) {
	const out = gitBuffer(cwd, [
		'ls-tree', '-r', '-z', '--full-tree', rev,
	]);
	/** @type {Map<string, string>} */
	const files = new Map();
	let start = 0;
	while (start < out.length) {
		const end = out.indexOf(0, start);
		const tab = out.indexOf(9, start);
		// "<mode> blob <oid>\t<path>"
		const meta = out.toString('utf8', start, tab).split(' ');
		files.set(out.toString('utf8', tab + 1, end), meta[2]);
		start = end + 1;
	}
	return files;
}

/**
 * Read the contents of blobs.
 *
 * @param {string} cwd
 * @param {string[]} oids
 * @returns {string[]} the contents, in the same order
 */
export function readBlobs(cwd, oids) {
	if (oids.length === 0) {
		return [];
	}
	const out = gitBuffer(cwd, ['cat-file', '--batch'], `${oids.join('\n')}\n`);
	/** @type {string[]} */
	const contents = [];
	let start = 0;
	while (start < out.length) {
		const headerEnd = out.indexOf(10, start);
		// "<oid> blob <size>\n<contents>\n"
		const size = Number(out.toString('utf8', start, headerEnd).split(' ')[2]);
		contents.push(out.toString('utf8', headerEnd + 1, headerEnd + 1 + size));
		start = headerEnd + 1 + size + 1;
	}
	return contents;
}
