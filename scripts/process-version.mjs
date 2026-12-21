import { execSync } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import {
	mkdir,
	mkdtemp,
	readFile,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

import { compareDirectories, filterNonMatching } from './compare.mjs';
import COMPARISON_HASH from './comparison-hash.mjs';
import reproduce from './reproduce.mjs';

/**
 * @typedef {{ name: string, version: string }} DepInfo
 */

/**
 * Parse production deps from lockfile v2/v3 packages object.
 *
 * @param {Record<string, unknown>} packages - The packages object from lockfile
 * @returns {DepInfo[]} Array of production dependencies
 */
function parseLockV2Deps(packages) {
	/** @type {DepInfo[]} */
	const deps = [];
	for (const [pkgPath, pkgInfo] of Object.entries(packages)) {
		if (!pkgPath) {
			continue; // eslint-disable-line no-continue, no-restricted-syntax
		}
		if (/** @type {{ dev?: boolean }} */ (pkgInfo).dev) {
			continue; // eslint-disable-line no-continue, no-restricted-syntax
		}
		const match = pkgPath.match(/node_modules\/(?<pkgName>(?:@[^/]+\/)?[^/]+)$/);
		const { pkgName } = match?.groups || {};
		const ver = /** @type {{ version?: string }} */ (pkgInfo).version;
		if (pkgName && ver) {
			deps.push({ name: pkgName, version: ver });
		}
	}
	return deps;
}

/**
 * Parse production deps from lockfile v1 dependencies object.
 *
 * @param {Record<string, { version?: string, dev?: boolean, dependencies?: Record<string, unknown> }>} deps
 * @param {DepInfo[]} result - Accumulator array
 */
function parseLockV1Deps(deps, result) {
	for (const [name, info] of Object.entries(deps)) {
		if (!info.dev && info.version) {
			result.push({ name, version: info.version });
		}
		if (info.dependencies) {
			parseLockV1Deps(/** @type {Record<string, { version?: string, dev?: boolean, dependencies?: Record<string, unknown> }>} */ (info.dependencies), result);
		}
	}
}

/**
 * Extract production dependencies from package-lock.json.
 *
 * @param {string} dir - Directory containing package-lock.json
 * @returns {Promise<DepInfo[]>} Array of production dependencies
 */
async function getProdDeps(dir) {
	const lockPath = path.join(dir, 'package-lock.json');
	if (!existsSync(lockPath)) {
		console.log('  -> No package-lock.json found, skipping dependency extraction');
		return [];
	}

	try {
		const lockfile = JSON.parse(await readFile(lockPath, 'utf8'));
		/** @type {DepInfo[]} */
		let prodDeps = [];

		if (lockfile.packages && typeof lockfile.packages === 'object') {
			prodDeps = parseLockV2Deps(lockfile.packages);
		} else if (lockfile.dependencies && typeof lockfile.dependencies === 'object') {
			parseLockV1Deps(lockfile.dependencies, prodDeps);
		}

		// Dedupe by name+version
		const seen = new Set();
		const uniqueDeps = prodDeps.filter((dep) => {
			const key = `${dep.name}@${dep.version}`;
			if (seen.has(key)) {
				return false;
			}
			seen.add(key);
			return true;
		});

		console.log(`  -> Extracted ${uniqueDeps.length} production dependencies`);
		return uniqueDeps;
	} catch (err) {
		console.error(`  -> Failed to extract deps: ${/** @type {Error} */ (err).message}`);
		return [];
	}
}

/**
 * Write JSON to a file through a temporary file, so a process killed partway never leaves a truncated file behind.
 *
 * @param {string} file
 * @param {unknown} value
 */
export async function writeJSONAtomically(file, value) {
	await mkdir(path.dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	await writeFile(temp, JSON.stringify(value));
	await rename(temp, file);
}

/**
 * Save production dependencies to file for queueing.
 *
 * @param {DepInfo[]} deps - Dependencies to save
 * @param {string} depsPath - file to save them to
 */
async function saveDeps(deps, depsPath) {
	if (deps.length === 0) {
		return;
	}
	await writeJSONAtomically(depsPath, deps);
	console.log(`  -> Wrote ${deps.length} deps to ${depsPath}`);
}

/** @typedef {`${number}.${number}.${number}${'' | '-${string}'}`} Version */
/** @typedef {{ spec: string, name: string, version: string, location: string, integrity: string, publishedAt?: string | null, publishedWith?: { node?: string | null, npm?: string | null }, dependencies?: Record<string, string> }} PackageInfo */
/** @typedef {{ spec: string, location: string, integrity?: string | null }} SourceInfo */
/** @typedef {{ reproduceVersion: string, timestamp: string, os: string, arch: string, strategy: string, reproduced: boolean, attested: boolean, package: PackageInfo, source: SourceInfo }} ReproduceResult */
/** @typedef {import('./compare.mjs').ComparisonResult} ComparisonResult */

/**
 * @typedef {ReproduceResult & { comparisonHash?: string, diff?: { files: Record<string, import('./compare.mjs').FileComparison>, summary: import('./compare.mjs').ComparisonSummary }, prodDependencies?: DepInfo[] }} EnhancedResult
 */

/**
 * @typedef {{ comparison: ComparisonResult, prodDependencies: DepInfo[] }} ComparisonWithDeps
 */

/** @typedef {import('./reproduce.mjs').BuiltSource} BuiltSource */

/**
 * A comparison as it is stored: each differing file's status, hashes, and size, without the text of its diff,
 * which was most of each result's size, and with millions of results would not fit in the `data` branch.
 *
 * @param {ComparisonResult} comparison
 * @returns {ComparisonResult}
 */
export function withoutDiffText({ files, summary }) {
	return {
		files: Object.fromEntries(Object.entries(files).map(([file, fileComparison]) => {
			const stored = { ...fileComparison };
			delete stored.diff;
			return [file, stored];
		})),
		summary,
	};
}

/**
 * Download a file from a URL to a local path.
 *
 * @param {string} url - URL to download
 * @param {string} destPath - Destination file path
 */
async function downloadFile(url, destPath) {
	const response = await fetch(url);
	if (!response.ok || !response.body) {
		throw new Error(`Failed to download ${url}: ${response.status}`);
	}
	const fileStream = createWriteStream(destPath);
	// @ts-ignore - response.body is a ReadableStream
	await pipeline(response.body, fileStream);
}

/**
 * Extract a tarball to a directory.
 * Uses --no-same-permissions to avoid EACCES errors on old packages with restrictive permissions.
 *
 * @param {string} tarballPath - Path to tarball
 * @param {string} destDir - Destination directory
 */
async function extractTarball(tarballPath, destDir) {
	await mkdir(destDir, { recursive: true });
	execSync(`tar -xzf "${tarballPath}" -C "${destDir}" --strip-components=1 --no-same-permissions`, { stdio: 'pipe' });
}

/**
 * Compare the published package's files with those of the tarball `reproduce` built, file by file,
 * and list the production dependencies its install resolved, as of the version's publish time.
 *
 * @param {ReproduceResult} result - Reproduce result
 * @param {BuiltSource} built - the source `reproduce` built
 * @param {string} depsPath - file to save the production dependencies to, as soon as they are known
 * @returns {Promise<ComparisonWithDeps>} Comparison result with dependencies
 * @throws {Error} If comparison fails
 */
async function performComparison(result, built, depsPath) {
	const tempDir = await mkdtemp(path.join(tmpdir(), 'reproduce-compare-'));
	const publishedDir = path.join(tempDir, 'published');
	const rebuiltDir = path.join(tempDir, 'rebuilt');
	const publishedTarball = path.join(tempDir, 'published.tgz');

	try {
		const prodDependencies = await getProdDeps(built.packageDir);

		// Save deps immediately so they're captured even if comparison fails later
		await saveDeps(prodDependencies, depsPath);

		await downloadFile(result.package.location, publishedTarball);

		await extractTarball(publishedTarball, publishedDir);
		await extractTarball(built.tarball, rebuiltDir);

		// Compare directories
		const comparison = await compareDirectories(publishedDir, rebuiltDir);

		// Only store non-matching files to save space
		return {
			comparison: filterNonMatching(comparison),
			prodDependencies,
		};
	} finally {
		// Cleanup temp directory
		await rm(tempDir, { force: true, recursive: true }).catch(() => {});
	}
}

/** @typedef {'reproduced' | 'no-source' | 'comparison failed' | 'build failed' | 'unsupported'} Outcome */

/** The exit code of this script, run directly, for a version with no source to reproduce from; above the codes Node uses for its own failures. */
export const NO_SOURCE_EXIT_CODE = 64;
/** The exit code of this script, run directly, for a version whose result was saved without comparison data. */
export const NO_DIFF_EXIT_CODE = 65;
/** The exit code of this script, run directly, for a version whose result was saved, but whose source could not be built. */
export const NO_BUILD_EXIT_CODE = 66;
/** The exit code of this script, run directly, for a version whose result was saved, but whose source cannot be built, on any attempt. */
export const NO_NPM_EXIT_CODE = 67;

/**
 * Reproduce one package version, writing what it finds under `outDir`:
 * the new result to `results/<package>/v<version>.json`, and its production dependencies to `deps/<package>/v<version>.json`.
 *
 * @param {string} name - package name
 * @param {string} version - package version
 * @param {string} outDir - directory to write to
 * @returns {Promise<Outcome>}
 */
export default async function processVersion(name, version, outDir) {
	console.log(`Reproducing ${name}@${version}...`);
	/** @type {BuiltSource | undefined} */
	let built;
	const result = await reproduce(`${name}@${version}`, {
		force: true,
		onBuilt(b) {
			built = b;
		},
	});
	if (!result) {
		console.log('  -> No source tracking available');
		return 'no-source';
	}

	/** @type {ComparisonWithDeps | null} */
	let comparisonWithDeps = null;
	try {
		if (!built) {
			throw new Error(result.unsupported ?? 'the source was not built');
		}
		console.log(`Comparing ${name}@${version}...`);
		comparisonWithDeps = await performComparison(result, built, path.join(outDir, 'deps', name, `v${version}.json`));
		console.log(`  -> Score: ${Math.round((comparisonWithDeps.comparison.summary?.score ?? 0) * 100)}%`);
		if (comparisonWithDeps.prodDependencies.length > 0) {
			console.log(`  -> Found ${comparisonWithDeps.prodDependencies.length} production dependencies`);
		}
	} catch (err) {
		// Comparison failed (e.g., repo unreachable) - save result without diff data
		console.error(`  -> Comparison failed: ${/** @type {Error} */ (err).message}`);
		console.log('  -> Saving result without diff data');
	}

	/** @type {EnhancedResult} */
	const enhancedResult = {
		...result,
		comparisonHash: COMPARISON_HASH,
		...comparisonWithDeps && {
			diff: withoutDiffText(comparisonWithDeps.comparison),
			prodDependencies: comparisonWithDeps.prodDependencies,
		},
	};

	const resultPath = path.join(outDir, 'results', name, `v${version}.json`);
	await writeJSONAtomically(resultPath, enhancedResult);
	console.log(`  -> Saved to ${resultPath}`);
	if (result.unsupported) {
		return 'unsupported';
	}
	if (!result.source.integrity) {
		return 'build failed';
	}
	return comparisonWithDeps ? 'reproduced' : 'comparison failed';
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [
		name, version, outDir,
	] = process.argv.slice(2);
	if (!name || !version || !outDir) {
		console.error('usage: process-version.mjs <package> <version> <output directory>');
		process.exitCode = 1;
	} else {
		process.exitCode = {
			'build failed': NO_BUILD_EXIT_CODE,
			'comparison failed': NO_DIFF_EXIT_CODE,
			'no-source': NO_SOURCE_EXIT_CODE,
			reproduced: 0,
			unsupported: NO_NPM_EXIT_CODE,
		}[await processVersion(name, version, outDir)];
	}
}

