/**
 * Local reproduce module - inlined and modified from the `reproduce` package.
 * This allows for customization to support version-aware reproduction.
 *
 * Original: https://github.com/vltpkg/reproduce
 */

import { execSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { mkdir, readFile, writeFile } from 'fs/promises';
import {
	homedir,
	platform,
} from 'os';
import { join as pathJoin } from 'path';

import pacote from 'pacote';
const { manifest, packument } = pacote;
import {
	coerce,
	lt,
	gte,
} from 'semver';

import { cloneWithFallback } from './repo-fallback.mjs';
import REPRODUCE_VERSION from './reproduce-version.mjs';

// npm >= 5.0.0 supports --before flag for time-based dependency resolution
const NPM_BEFORE_VERSION = '5.0.0';

const depTypes = [
	'dependencies',
	'devDependencies',
	'peerDependencies',
	'optionalDependencies',
];

/**
 * Rewrite workspace: protocol dependencies to use * instead.
 * This allows npm to install monorepo packages that use yarn/pnpm workspaces.
 *
 * @param {string} packageDir - Directory containing package.json
 */
async function rewriteWorkspaceDeps(packageDir) {
	const pkgPath = pathJoin(packageDir, 'package.json');
	const pkgJson = JSON.parse(await readFile(pkgPath, 'utf8'));
	let modified = false;

	for (const depType of depTypes) {
		const deps = pkgJson[depType];
		if (deps) {
			for (const [name, version] of Object.entries(deps)) {
				if (typeof version === 'string' && version.startsWith('workspace:')) {
					deps[name] = '*';
					modified = true;
				}
			}
		}
	}

	if (modified) {
		await writeFile(pkgPath, JSON.stringify(pkgJson, null, 2));
	}
}

/**
 * Remove a dependency from package.json, of every type.
 *
 * @param {string} packageDir - Directory containing package.json
 * @param {string} depName - Name of the dependency to remove
 * @returns {Promise<boolean>} whether package.json declared it, and so was changed
 */
export async function removeDep(packageDir, depName) {
	const pkgPath = pathJoin(packageDir, 'package.json');
	const pkgJson = JSON.parse(await readFile(pkgPath, 'utf8'));

	let declared = false;
	for (const depType of depTypes) {
		if (pkgJson[depType] && Object.hasOwn(pkgJson[depType], depName)) {
			delete pkgJson[depType][depName];
			declared = true;
		}
	}

	if (declared) {
		await writeFile(pkgPath, JSON.stringify(pkgJson, null, 2));
	}
	return declared;
}

/**
 * npm's error for a dependency with no published version matching its range; captures the dependency's name, scoped or not.
 * Only an error line: npm also warns this way about a lockfile's dependencies (eg, "npm warn old lockfile Could not fetch metadata for …"), which is not why an install failed.
 */
const NO_MATCHING_VERSION = /^npm (?:ERR!|error) .*No matching version found for (?<depName>@?[^@\s]+)@/m;

/**
 * The dependency that made an install fail because no published version matches its range, if that is why.
 *
 * @param {string} output - the install's stderr and stdout
 * @returns {string | undefined}
 */
export function unmatchedDependency(output) {
	return output.match(NO_MATCHING_VERSION)?.groups?.depName;
}
/** How many such dependencies to remove before giving up on an install. */
const MAX_REMOVED_DEPS = 5;

// Minimum Node.js version that can be installed via nvm in GitHub Actions
const MIN_NODE_VERSION = '0.8.0';

// NVM_DIR for nvm integration
const NVM_DIR = process.env.NVM_DIR || pathJoin(homedir(), '.nvm');
const NVM_SCRIPT = pathJoin(NVM_DIR, 'nvm.sh');
const NVM_INSTALL_LOCK = pathJoin(NVM_DIR, '.install.lock');

const DEFAULT_CACHE_DIR = process.env.REPRODUCE_CACHE_DIR || (() => {
	switch (platform()) {
		case 'darwin':
			return pathJoin(homedir(), 'Library', 'Caches', 'reproduce');
		case 'win32':
			return pathJoin(homedir(), 'AppData', 'Local', 'reproduce', 'Cache');
		default:
			return pathJoin(process.env.XDG_CACHE_HOME || pathJoin(homedir(), '.cache'), 'reproduce');
	}
})();

const DEFAULT_CACHE_FILE = 'cache.json';

/** @type {import('child_process').ExecSyncOptions} */
const EXEC_OPTIONS = {
	stdio: ['pipe', 'pipe', 'pipe'],
	maxBuffer: 50 * 1024 * 1024, // 50MB to avoid ENOBUFS errors
};

/**
 * @param {string} command
 * @param {import('child_process').ExecSyncOptions} [options]
 * @returns {string}
 */
function exec(command, options) {
	return String(execSync(command, { ...EXEC_OPTIONS, ...options })).trim();
}

/** @returns {boolean} */
function isNvmAvailable() {
	return existsSync(NVM_SCRIPT);
}

/**
 * Execute a command with a specific Node version using nvm-exec.
 * `nvm exec` runs one program, not a shell command line, so `command` must be a single command: pass `cwd` in `options` rather than starting with `cd`.
 *
 * @param {string} nodeVersion
 * @param {string} command
 * @param {import('child_process').ExecSyncOptions} [options]
 * @returns {string}
 */
function execWithNodeVersion(nodeVersion, command, options) {
	const version = nodeVersion.replace(/^v/, '');
	// `--silent`, so the output is only the command's: otherwise nvm prints which node and npm it is running first
	const nvmCmd = `source "${NVM_SCRIPT}" && nvm exec --silent ${version} ${command}`;

	return String(execSync(nvmCmd, {
		...EXEC_OPTIONS,
		...options,
		shell: '/bin/bash',
	})).trim();
}

/**
 * Extract just the version number from nvm output.
 * nvm exec outputs things like "Running node v0.12.18 (npm v2.15.11)\nv0.12.18"
 *
 * @param {string} output
 * @returns {string}
 */
function extractNodeVersion(output) {
	// Look for a line that is just a version number (vX.Y.Z or X.Y.Z)
	const lines = output.split('\n').map((l) => l.trim());
	for (const line of lines) {
		// Match version patterns like "v0.12.18" or "0.12.18"
		if ((/^v?\d+\.\d+\.\d+/).test(line)) {
			return line.replace(/^v/, '');
		}
	}
	// Fallback: try to extract from "Running node vX.Y.Z" pattern
	const match = output.match(/node v?(?<ver>\d+\.\d+\.\d+)/i);
	if (match?.groups) {
		return match.groups.ver;
	}
	return output.trim().replace(/^v/, '');
}

/**
 * @param {string} version
 * @returns {string | null}
 */
function tryInstallNode(version) {
	try {
		// Try to install directly - nvm will use cached version if already installed
		console.log(`  -> Installing node ${version} via nvm...`);
		// several reproductions can run at once; take a lock where `flock` is available, so they don't install into the same directory concurrently
		execSync(
			`source "${NVM_SCRIPT}" && if command -v flock >/dev/null; then exec 9>"${NVM_INSTALL_LOCK}" && flock 9; fi && nvm install ${version} 2>/dev/null`,
			{ ...EXEC_OPTIONS, shell: '/bin/bash' },
		);

		// Verify it's actually usable - nvm exec outputs extra info, so extract just the version
		const rawOutput = execSync(
			`source "${NVM_SCRIPT}" && nvm exec ${version} node --version 2>/dev/null`,
			{ ...EXEC_OPTIONS, shell: '/bin/bash' },
		).toString();

		const installedVersion = extractNodeVersion(rawOutput);
		return installedVersion;
	} catch (err) {
		console.error(`  -> Failed to install node ${version}: ${/** @type {Error} */ (err).message}`);
		return null;
	}
}

/**
 * @param {string} nodeVersion
 * @returns {string | null}
 */
function ensureNodeVersion(nodeVersion) {
	if (!isNvmAvailable()) {
		return null;
	}

	const version = nodeVersion.replace(/^v/, '');
	const coerced = coerce(version);
	const major = coerced ? coerced.major : null;

	// Try exact version first
	let installed = tryInstallNode(version);
	if (installed) {
		return installed;
	}

	// If exact version failed, try major.x (latest in that major line)
	if (major !== null) {
		console.log(`  -> Exact version ${version} unavailable, trying node ${major} (latest)...`);
		installed = tryInstallNode(String(major));
		if (installed) {
			return installed;
		}

		// If that failed too, try next major version
		const nextMajor = major + 1;
		console.log(`  -> Node ${major} unavailable, trying node ${nextMajor}...`);
		installed = tryInstallNode(String(nextMajor));
		if (installed) {
			return installed;
		}
	}

	console.error(`  -> Could not install any compatible node version for ${version}`);
	return null;
}

/**
 * Extract npm version from output that may include nvm prefix.
 *
 * @param {string} output
 * @returns {string}
 */
function extractNpmVersion(output) {
	/*
	 * nvm exec outputs "Running node vX.X.X (npm vX.X.X)" before the actual output
	 * npm --version outputs just "X.X.X"
	 */
	const lines = output.split('\n').map((l) => l.trim()).filter(Boolean);
	// Find the last line that looks like a version (the actual npm --version output)
	for (let i = lines.length - 1; i >= 0; i--) {
		if ((/^\d+\.\d+\.\d+/).test(lines[i])) {
			return lines[i];
		}
	}
	// Fallback: return last non-empty line
	return lines[lines.length - 1] || output.trim();
}

/**
 * @param {string | null} [nodeVersion]
 * @returns {string}
 */
function getNpmVersion(nodeVersion) {
	if (nodeVersion && isNvmAvailable()) {
		try {
			const output = execWithNodeVersion(nodeVersion, 'npm --version');
			return extractNpmVersion(output);
		} catch {
			// Fall back to current npm
		}
	}
	return exec('npm --version');
}

/**
 * @param {string} dir
 * @param {{ before?: string, nodeVersion?: string | null, npmVersion?: string }} [options]
 */
async function npmInstall(dir, options = {}) {
	let cmd = 'npm install --ignore-scripts --no-audit --no-fund --legacy-peer-deps --force';

	if (!options.before) {
		throw new Error('npmInstall requires a --before timestamp for reproducible builds');
	}

	if (!options.npmVersion) {
		throw new Error('npmInstall requires npmVersion to verify --before support');
	}

	if (!gte(options.npmVersion, NPM_BEFORE_VERSION)) {
		throw new Error(`npm version ${options.npmVersion} does not support --before (requires >= ${NPM_BEFORE_VERSION})`);
	}

	cmd += ` --before="${options.before}"`;
	console.log(`  -> Using --before="${options.before}" with npm ${options.npmVersion}`);

	// Set NPM_CONFIG_BEFORE env var for transitive npm calls (e.g., prepack scripts)
	const envWithBefore = { ...process.env, NPM_CONFIG_BEFORE: options.before };

	const install = () => {
		if (options.nodeVersion && isNvmAvailable()) {
			try {
				execWithNodeVersion(options.nodeVersion, cmd, { cwd: dir, env: envWithBefore });
				return;
			} catch (e) {
				console.error(`  -> Failed with node ${options.nodeVersion}, falling back to current: ${/** @type {Error} */ (e).message}`);
			}
		}
		exec(cmd, { cwd: dir, env: envWithBefore });
	};

	for (let removed = 0; ; removed += 1) { // eslint-disable-line no-restricted-syntax
		try {
			install();
			return;
		} catch (e) {
			const { stderr, stdout } = /** @type {Error & { stderr?: Buffer, stdout?: Buffer }} */ (e);
			const depName = removed < MAX_REMOVED_DEPS ? unmatchedDependency(`${stderr ?? ''}\n${stdout ?? ''}`) : undefined;
			// a dependency package.json does not declare (eg, a transitive one, or one declared by a monorepo's root) cannot be removed, so another install would fail the same way
			if (!depName || !await removeDep(dir, depName)) { // eslint-disable-line no-await-in-loop
				throw e;
			}
			console.log(`  -> Removed dependency with no matching published version: ${depName}`);
		}
	}
}

/**
 * The tarball's file name, from `npm pack`'s output: its last line, after anything the package's `prepack` and `prepare` scripts (and, before npm 7, npm's banners for them) printed.
 * `--json` would be simpler, but npm 5 ignores it.
 *
 * @param {string} output
 * @returns {string}
 */
export function packedFilename(output) {
	const filename = output.trim().split('\n').pop()?.trim();
	if (!filename?.endsWith('.tgz')) {
		throw new Error(`\`npm pack\` printed no tarball name: ${output.slice(-200)}`);
	}
	return filename;
}

/**
 * Pack the package, writing its tarball into `dir`, and compute the tarball's integrity as npm does.
 *
 * @param {string} dir
 * @param {{ before?: string, nodeVersion?: string | null }} [options]
 * @returns {{ integrity: string, filename: string }}
 */
function npmPack(dir, options = {}) {
	const cmd = 'npm pack';

	// Set NPM_CONFIG_BEFORE env var for prepack scripts
	const packEnv = options.before
		? { ...process.env, NPM_CONFIG_BEFORE: options.before }
		: undefined;

	if (packEnv) {
		console.log(`  -> npm pack using NPM_CONFIG_BEFORE="${options.before}"`);
	}

	const execOpts = { cwd: dir, ...packEnv && { env: packEnv } };
	let output;

	if (options.nodeVersion && isNvmAvailable()) {
		try {
			output = execWithNodeVersion(options.nodeVersion, cmd, execOpts);
		} catch (e) {
			console.error(`  -> npm pack failed with node ${options.nodeVersion}, falling back to current: ${/** @type {Error} */ (e).message}`);
			output = exec(cmd, execOpts);
		}
	} else {
		output = exec(cmd, execOpts);
	}

	const filename = packedFilename(output);
	return {
		filename,
		integrity: `sha512-${createHash('sha512').update(readFileSync(pathJoin(dir, filename))).digest('base64')}`,
	};
}

/**
 * The tags a version's source may be tagged with: in monorepos (eg, with lerna or changesets), `name@1.2.3` and `name@v1.2.3`, and otherwise `1.2.3` and `v1.2.3`.
 * A tag naming the package comes first, since a repository's plain version tags can be another of its packages'.
 *
 * @param {string} name - package name
 * @param {string} version
 * @returns {string[]} most preferred first
 */
export function versionTags(name, version) {
	return [
		`${name}@${version}`,
		`${name}@v${version}`,
		version,
		`v${version}`,
	];
}

/**
 * The most preferred of a version's tags (see `versionTags`) that `git ls-remote --tags` listed.
 *
 * @param {string} lsRemoteOutput - `<sha>\t<ref>` lines
 * @param {string} name - package name
 * @param {string} version
 * @returns {string | null}
 */
export function versionTag(lsRemoteOutput, name, version) {
	const refs = new Set(lsRemoteOutput.split('\n').map((line) => line.split('\t')[1]?.trim()).filter(Boolean));
	return versionTags(name, version).find((tag) => refs.has(`refs/tags/${tag}`)) ?? null;
}

/** git's errors for a ref or commit the remote does not have: a branch or tag name, or a commit no longer reachable (eg, after a force push). */
const MISSING_REF = /couldn't find remote ref|not our ref/;

/**
 * Check out a commit or tag of a clone's `origin`, fetching only it.
 * The commit checked out is the one asked for, or there is none: a commit that cannot be fetched is never stood in for by another.
 *
 * @param {string} dir - the clone
 * @param {string} ref - a commit's full sha, or a tag
 * @returns {boolean} whether it was checked out; `false` when `origin` does not have it
 * @throws {Error} when it cannot be fetched for any other reason (eg, a network error), which may not happen again
 */
export function checkoutRef(dir, ref) {
	try {
		exec(`git fetch --quiet --depth 1 origin "${ref}"`, { cwd: dir });
	} catch (e) {
		if (MISSING_REF.test(String(/** @type {{ stderr?: Buffer }} */ (e).stderr ?? ''))) {
			return false;
		}
		throw e;
	}
	exec('git -c advice.detachedHead=false checkout --quiet --detach FETCH_HEAD', { cwd: dir });
	const head = exec('git rev-parse HEAD', { cwd: dir });
	const expected = (/^[\da-f]{40}$/i).test(ref) ? ref.toLowerCase() : exec('git rev-parse "FETCH_HEAD^{commit}"', { cwd: dir });
	if (head !== expected) {
		throw new Error(`checked out ${head}, not ${ref}`);
	}
	return true;
}

/** Errors that may not happen on another attempt: network failures, and the registry's or GitHub's server errors and rate limits. */
const TRANSIENT_FAILURE = /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ESOCKETTIMEDOUT|ERR_SOCKET_TIMEOUT|EAI_AGAIN|EAI_FAIL|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|EPIPE|ENOSPC|ENOMEM|EINTEGRITY|Z_BUF_ERROR|E429|E5\d\d|429 Too Many Requests|5\d\d (?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out))\b|Could not resolve host|returned error: (?:429|5\d\d)|RPC failed|early EOF|unexpected end of file|socket hang up|network timeout|rate limit/i;

/** npm's error lines, as opposed to its warnings (eg, "npm warn old lockfile Could not fetch metadata for …", which npm prints even when an install fails for another reason). */
const NPM_ERROR = '^npm (?:ERR!|error) ';

/** Build failures that the same reproduce logic will hit on every attempt, and why. */
const FINAL_FAILURES = /** @type {const} */ ([
	[new RegExp(`${NPM_ERROR}code EUNSUPPORTEDPROTOCOL`, 'm'), 'npm cannot install one of its dependencies’ specifiers (eg, `workspace:`)'],
	[new RegExp(`${NPM_ERROR}(?:code ETARGET|notarget)`, 'm'), 'one of its dependencies had no version matching its range as of its publish time'],
	[new RegExp(`${NPM_ERROR}(?:code ENOVERSIONS|No versions available for)`, 'm'), 'one of its dependencies had no versions as of its publish time'],
	[/^`npm pack` printed no tarball name/m, '`npm pack` did not make a tarball'],
]);

/**
 * Why a build failed, if the same reproduce logic would fail the same way on every attempt.
 * Anything that looks like a network or server error may not happen again, so it is never final.
 *
 * @param {string} output - the failure's message and output
 * @returns {string | null}
 */
export function finalFailure(output) {
	if (TRANSIENT_FAILURE.test(output)) {
		return null;
	}
	return FINAL_FAILURES.find(([pattern]) => pattern.test(output))?.[1] ?? null;
}

/** npm's error for a dependency the registry says does not exist; captures the dependency's name, as it appears in the URL. */
const NOT_FOUND = new RegExp(`${NPM_ERROR}404 Not Found - GET https://registry\\.npmjs\\.org/(?<name>[^\\s/]+)`, 'm');

/**
 * The dependency an install failed on because the registry said it does not exist, if that is why, and no network or server error also happened.
 * The registry's 404s are occasionally wrong, so this has to be confirmed (see `isMissingPackage`) before it counts as final.
 *
 * @param {string} output - the failure's message and output
 * @returns {string | null}
 */
export function notFoundDependency(output) {
	const name = TRANSIENT_FAILURE.test(output) ? null : output.match(NOT_FOUND)?.groups?.name;
	return name ? decodeURIComponent(name) : null;
}

/**
 * A package's abbreviated packument, from the registry.
 *
 * @param {string} name
 * @returns {Promise<Response>}
 */
function fetchPackument(name) {
	return fetch(`https://registry.npmjs.org/${encodeURIComponent(name).replace('%40', '@')}`, {
		headers: { accept: 'application/vnd.npm.install-v1+json' },
	});
}

/**
 * Whether the registry confirms that a package does not exist: it says so twice, since its 404s are occasionally wrong.
 *
 * @param {string} name
 * @returns {Promise<boolean>}
 */
async function isMissingPackage(name) {
	return (await fetchPackument(name)).status === 404 && (await fetchPackument(name)).status === 404;
}

/**
 * Whether the registry confirms that a version is not published: the package does not exist, or does not have the version.
 *
 * @param {string} spec - `<name>@<version>`
 * @returns {Promise<boolean>}
 */
async function isUnpublished(spec) {
	const at = spec.lastIndexOf('@');
	const name = spec.slice(0, at);
	const response = await fetchPackument(name);
	if (response.status === 404) {
		return isMissingPackage(name);
	}
	if (!response.ok) {
		return false;
	}
	const { versions } = /** @type {{ versions?: Record<string, unknown> }} */ (await response.json());
	return !!versions && !Object.hasOwn(versions, spec.slice(at + 1));
}

/** @typedef {{ dir: string, name?: unknown, version?: unknown }} PackageJSONLocation */

/**
 * Which of a repository's `package.json` files is the package's: the one with its name, or, if several have it (eg, fixtures), the one of those with its version too.
 *
 * @param {PackageJSONLocation[]} candidates - each `package.json`'s directory, relative to the repository's root (`''` for the root), and its name and version
 * @param {string} name
 * @param {string} version
 * @returns {string | { missing: string }} the directory, or why there is none
 */
export function selectPackageDir(candidates, name, version) {
	const named = candidates.filter((candidate) => candidate.name === name);
	const matches = named.length > 1 ? named.filter((candidate) => candidate.version === version) : named;
	if (matches.length === 1) {
		return matches[0].dir;
	}
	if (named.length === 0) {
		return { missing: `its repository has no package.json named ${name}` };
	}
	return { missing: `its repository has ${named.length} package.json files named ${name}, and ${matches.length} of them have version ${version}` };
}

/**
 * Find a package's directory in a checkout of its repository.
 * A monorepo's packages often do not say which directory they are in (`repository.directory`), and its root is then usually not the package at all:
 * packing it would compare a different package's files.
 *
 * @param {string} repoDir - the checkout
 * @param {{ name: string, version: string }} pkg - the package's name and version
 * @param {string | null | undefined} directory - the directory its manifest says it is in, if any
 * @returns {string | { missing: string }} the directory, relative to the checkout's root (`''` for the root), or why there is none
 */
export function findPackageDir(repoDir, { name, version }, directory) {
	if (directory) {
		return existsSync(pathJoin(repoDir, directory, 'package.json')) ? directory : { missing: `its repository has no package.json in ${directory}` };
	}
	/** @type {(dir: string) => PackageJSONLocation} */
	const read = (dir) => {
		try {
			const pkgJSON = JSON.parse(readFileSync(pathJoin(repoDir, dir, 'package.json'), 'utf8'));
			return {
				dir,
				name: pkgJSON?.name,
				version: pkgJSON?.version,
			};
		} catch {
			return { dir };
		}
	};
	const root = read('');
	if (root.name === name) {
		return '';
	}
	const dirs = exec('git ls-files -z', { cwd: repoDir })
		.split('\0')
		.filter((file) => file.endsWith('/package.json') && !file.split('/').includes('node_modules'))
		.map((file) => file.slice(0, -'/package.json'.length));
	return selectPackageDir(dirs.map(read), name, version);
}

/**
 * @typedef {Object} BuiltSource
 * @property {string} packageDir - the package's directory in the cloned source, with its dependencies installed as of its publish time
 * @property {string} tarball - the tarball packed from it
 */

/**
 * @typedef {Object} ReproduceOptions
 * @property {Record<string, unknown>} [cache]
 * @property {string} [cacheDir]
 * @property {string} [cacheFile]
 * @property {string} [strategy]
 * @property {boolean} [force]
 * @property {(built: BuiltSource) => void} [onBuilt] - called once the source is built, so the build can be compared without building it again; it is left in `cacheDir`
 */

/**
 * @typedef {Object} ReproduceResult
 * @property {string} reproduceVersion
 * @property {string} timestamp
 * @property {string} os
 * @property {string} arch
 * @property {string} strategy
 * @property {boolean} reproduced
 * @property {boolean} attested
 * @property {{ spec: string, name: string, version: string, location: string, integrity: string, publishedAt: string | null, publishedWith: { node: string | null, npm: string | null }, dependencies: Record<string, string> }} package
 * @property {{ integrity: string | null, location: string, spec: string }} source
 * @property {string} [unsupported] - why the source was not built, when that will not change on another attempt
 */

/**
 * @param {string} spec
 * @param {ReproduceOptions} [opts]
 * @returns {Promise<false | ReproduceResult>}
 */
export default async function reproduce(spec, opts) {
	const mergedOpts = {
		cache: /** @type {Record<string, unknown>} */ ({}),
		cacheDir: DEFAULT_CACHE_DIR,
		cacheFile: DEFAULT_CACHE_FILE,
		strategy: 'npm',
		...opts,
	};

	const cacheFilePath = pathJoin(mergedOpts.cacheDir, mergedOpts.cacheFile);

	if (!existsSync(cacheFilePath)) {
		await mkdir(mergedOpts.cacheDir, { recursive: true });
		await writeFile(cacheFilePath, JSON.stringify(mergedOpts.cache));
	}

	if (Object.keys(mergedOpts.cache).length === 0) {
		mergedOpts.cache = JSON.parse(await readFile(cacheFilePath, 'utf8'));
	}

	if (!mergedOpts.force && Object.hasOwn(mergedOpts.cache, spec)) {
		return /** @type {false | ReproduceResult} */ (mergedOpts.cache[spec]);
	}

	try {
		let mani;
		try {
			mani = await manifest(spec, { fullMetadata: true });
		} catch (e) {
			const { code } = /** @type {{ code?: string }} */ (e);
			// eg, a version since unpublished: there is nothing to reproduce. pacote's 404s are occasionally wrong, so the registry has to confirm it
			if ((code === 'E404' || code === 'ETARGET') && await isUnpublished(spec)) {
				console.log(`  -> ${spec} is not published`);
				return false;
			}
			throw e;
		}

		if (!mani || !mani.repository || !mani.repository.url) {
			return false;
		}

		const { repository: repo } = mani;
		const { url } = /** @type {{ url: string, directory?: string }} */ (repo);

		let parsed;
		try {
			const normalizedUrl = url
				.replace(/^git\+/, '')
				.replace(/^git:\/\//, 'https://')
				.replace(/^ssh:\/\/git@github\.com\//, 'https://github.com/')
				.replace(/^git@github\.com:/, 'https://github.com/');
			parsed = new URL(normalizedUrl);
		} catch {
			return false;
		}

		if (parsed.host !== 'github.com') {
			return false;
		}

		// Extract repo path and handle /tree/ and /blob/ URLs (monorepos)
		let pathname = parsed.pathname.replace('.git', '').replace(/^\//, '');
		let extractedSubdir = null;

		// Handle GitHub /tree/branch/path and /blob/branch/path URLs
		const treeMatch = pathname.match(/^(?<repo>[^/]+\/[^/]+)\/(?:tree|blob)\/[^/]+\/(?<subdir>.+)$/);
		if (treeMatch?.groups) {
			pathname = treeMatch.groups.repo;
			extractedSubdir = treeMatch.groups.subdir;
		} else {
			// Also strip just /tree/branch or /blob/branch without subdir
			const branchMatch = pathname.match(/^(?<repo>[^/]+\/[^/]+)\/(?:tree|blob)\/[^/]+$/);
			if (branchMatch?.groups) {
				pathname = branchMatch.groups.repo;
			}
		}

		const location = pathname;
		// Use repo.directory if provided, otherwise use extracted subdir from URL
		const effectiveDirectory = repo.directory || extractedSubdir;
		/** the package's directory in its repository, relative to the root; found after checking out, when its manifest does not say */
		let packageSubdir = effectiveDirectory || null;

		// the commit the version was published from: its gitHead, or else a tag for its version; never the repo's current HEAD, which is not that version's source
		let ref = mani.gitHead;
		if (!ref) {
			// a failure to list the tags (eg, a network error) throws, so the version is tried again, rather than recorded as having no tag
			ref = versionTag(exec(`git ls-remote --tags "https://github.com/${location}.git" ${versionTags(mani.name, mani.version).map((tag) => `"${tag}"`).join(' ')}`), mani.name, mani.version) ?? undefined;
			if (ref) {
				console.log(`  -> Using git tag: ${ref}`);
			}
		}

		/** @type {{ integrity?: string, filename?: string }} */
		let packed = {};
		const repoCacheDir = pathJoin(mergedOpts.cacheDir, mani.name.replace('/', '__'));

		let originalNodeVersion = /** @type {string | undefined} */ (mani._nodeVersion) || null;
		/** @type {string | null} */
		let installedNodeVersion = null;

		// Clamp node version to minimum installable version
		const coercedVersion = originalNodeVersion ? coerce(originalNodeVersion) : null;
		if (originalNodeVersion && coercedVersion && lt(coercedVersion, MIN_NODE_VERSION)) {
			console.log(`  -> Node ${originalNodeVersion} is below minimum, clamping to ${MIN_NODE_VERSION}`);
			originalNodeVersion = MIN_NODE_VERSION;
		}

		let unsupported = ref ? undefined : `it has no gitHead, and its repository has none of the tags ${versionTags(mani.name, mani.version).join(', ')}`;

		if (!unsupported && originalNodeVersion && isNvmAvailable()) {
			installedNodeVersion = ensureNodeVersion(originalNodeVersion);
			if (installedNodeVersion) {
				const versionNote = installedNodeVersion === originalNodeVersion ? '' : ` (requested ${originalNodeVersion})`;
				console.log(`  -> Using node version: ${installedNodeVersion}${versionNote}`);
			}
		}

		const npmVersion = getNpmVersion(installedNodeVersion);

		let publishTime = null;
		try {
			const thePackument = await packument(mani.name, { fullMetadata: true });
			if (thePackument.time && thePackument.time[mani.version]) {
				publishTime = thePackument.time[mani.version];
			}
		} catch (e) {
			console.error(`  -> Failed to fetch packument for publish time: ${/** @type {Error} */ (e).message}`);
		}

		if (!publishTime) {
			throw new Error(`Could not determine publish time for ${spec} - required for --before`);
		}

		unsupported ??= gte(npmVersion, NPM_BEFORE_VERSION) ? undefined : `npm ${npmVersion} cannot install dependencies as of the publish time (\`--before\` needs npm ${NPM_BEFORE_VERSION} or later)`;
		if (unsupported) {
			console.error(`  -> Not building: ${unsupported}`);
		} else {
			try {
				const repoURL = `https://github.com/${location}.git`;
				if (!existsSync(repoCacheDir)) {
					await cloneWithFallback(repoURL, repoCacheDir, mani.name);
				}
				// `cloneWithFallback` may have cloned another version's repository instead (eg, when this one could not be reached): what that one lacks says nothing about this version's
				const isOwnRepo = exec('git remote get-url origin', { cwd: repoCacheDir }) === repoURL;

				if (!checkoutRef(repoCacheDir, /** @type {string} */ (ref))) {
					const missing = `its repository does not have ${ref}`;
					if (isOwnRepo) {
						unsupported = missing;
					}
					throw new Error(missing);
				}

				const found = findPackageDir(repoCacheDir, mani, effectiveDirectory);
				if (typeof found !== 'string') {
					const missing = `${found.missing} at ${ref}`;
					if (isOwnRepo) {
						unsupported = missing;
					}
					throw new Error(missing);
				}
				packageSubdir = found || null;
				const packageDir = pathJoin(repoCacheDir, found);

				await rewriteWorkspaceDeps(packageDir);
				await npmInstall(packageDir, {
					before: publishTime,
					nodeVersion: installedNodeVersion,
					npmVersion,
				});

				packed = npmPack(packageDir, {
					nodeVersion: installedNodeVersion,
					before: publishTime,
				});
				if (packed?.integrity && packed.filename) {
					mergedOpts.onBuilt?.({ packageDir, tarball: pathJoin(packageDir, packed.filename) });
				}
			} catch (e) {
				// the result is still recorded, with no source integrity, so a build that never succeeds shows as not reproduced; `isProcessed` retries it until then, unless `unsupported` says why it never will
				const {
					message, stderr, stdout,
				} = /** @type {Error & { stderr?: Buffer, stdout?: Buffer }} */ (e);
				const output = `${message}\n${stderr ?? ''}\n${stdout ?? ''}`;
				unsupported ??= finalFailure(output) ?? undefined;
				const notFound = unsupported ? null : notFoundDependency(output);
				if (notFound && await isMissingPackage(notFound).catch(() => false)) {
					unsupported = `one of its dependencies, ${notFound}, is not published`;
				}
				console.error(`  -> Reproduce error: ${message}`);
			}
		}

		/** @type {ReproduceResult} */
		const result = {
			reproduceVersion: REPRODUCE_VERSION,
			timestamp: new Date().toISOString(),
			os: process.platform,
			arch: process.arch,
			strategy: `npm:${npmVersion}`,
			reproduced: packed?.integrity ? mani.dist.integrity === packed.integrity : false,
			attested: !!(/** @type {{ attestations?: { url?: string } }} */ (mani.dist).attestations?.url),
			package: {
				spec,
				name: mani.name,
				version: mani.version,
				location: mani.dist.tarball,
				integrity: /** @type {string} */ (mani.dist.integrity),
				publishedAt: /** @type {string} */ (publishTime),
				publishedWith: {
					node: /** @type {string | undefined} */ (mani._nodeVersion) || null,
					npm: /** @type {string | undefined} */ (mani._npmVersion) || null,
				},
				dependencies: /** @type {Record<string, string>} */ (mani.dependencies || {}),
			},
			source: {
				integrity: packed?.integrity ?? null,
				location: /** @type {string} */ (repo.url),
				spec: `github:${location}${ref ? `#${ref}` : ''}${packageSubdir ? `::path:${packageSubdir}` : ''}`,
			},
			...unsupported && { unsupported },
		};

		mergedOpts.cache[spec] = result;
		await writeFile(cacheFilePath, JSON.stringify(mergedOpts.cache, null, 2));

		return result;
	} catch (e) {
		// `false` means there is no source to reproduce from; any other failure (eg, a registry outage) may not happen next time
		console.error(`  -> Failed: ${/** @type {Error} */ (e).message}`);
		throw e;
	}
}
