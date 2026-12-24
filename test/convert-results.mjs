import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import test from 'tape';

import convertResultsDir, { convertResults, isRootRebuilt } from '../scripts/convert-results.mjs';

const oldDiff = {
	files: {
		'a.js': {
			diff: '-1\n+2', match: false, packageHash: 'p', size: 1, sourceHash: 's', status: 'content',
		},
		'b.js': {
			match: false, packageHash: 'p', size: 2, status: 'missing-in-source',
		},
	},
	summary: {
		differentFiles: 1, matchingFiles: 3, missingInPackage: 0, missingInSource: 1, score: 0.6, totalFiles: 5,
	},
};
const newDiff = {
	differentFiles: { 'a.js': 's' }, matchingFiles: 3, missingInPackage: 0, missingInSource: ['b.js'],
};
const repo = { location: 'git+https://github.com/o/r.git', spec: 'github:o/r#abc' };
const monorepo = { location: 'git+https://github.com/o/r.git', spec: 'github:o/r#abc::path:packages/p' };
const monorepoTree = { location: 'https://github.com/o/r/tree/main/packages/p', spec: 'github:o/r#abc::path:packages/p' };
const timestamp = '2026-12-01T00:00:00.000Z';

test('isRootRebuilt', (t) => {
	t.ok(isRootRebuilt({ diff: oldDiff, source: monorepo, timestamp }), 'a monorepo package whose location names no directory');
	t.notOk(isRootRebuilt({ diff: oldDiff, source: monorepoTree, timestamp }), 'not a monorepo package whose location names its directory');
	t.notOk(isRootRebuilt({ diff: oldDiff, source: monorepo, timestamp: '2026-12-24T01:14:05Z' }), 'not a result recorded once comparisons reused `reproduce`\'s build');
	t.notOk(isRootRebuilt({ diff: oldDiff, source: repo, timestamp }), 'not a package at the root of its repo');
	t.notOk(isRootRebuilt({ diff: newDiff, source: monorepo, timestamp }), 'not a comparison stored in the current format');
	t.notOk(isRootRebuilt({ source: monorepo, timestamp }), 'not a result without a comparison');
	t.notOk(isRootRebuilt({ diff: oldDiff, timestamp }), 'not a result without a source');
	t.end();
});

test('convertResults', (t) => {
	t.deepEqual(
		convertResults([
			{ diff: oldDiff, source: repo, timestamp },
			{ diff: newDiff, source: repo, timestamp },
			{ source: monorepo, timestamp },
			{ diff: oldDiff, source: monorepo, timestamp },
		]),
		[
			{ diff: newDiff, source: repo, timestamp },
			{ diff: newDiff, source: repo, timestamp },
			{ source: monorepo, timestamp },
		],
		'converts comparisons stored with a summary, keeps the rest, and drops those rebuilt from a monorepo\'s root',
	);
	t.end();
});

test('convertResultsDir', async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), 'convert-results-'));
	t.teardown(() => rmSync(dir, { force: true, recursive: true }));
	/** @type {(file: string, contents: string) => void} */
	const write = (file, contents) => {
		mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		writeFileSync(path.join(dir, file), contents);
	};
	/** @type {(file: string) => string} */
	const read = (file) => readFileSync(path.join(dir, file), 'utf8');

	const current = `${JSON.stringify([{ diff: newDiff, source: repo, timestamp }])}\n`;
	write('a/v1.0.0', `${JSON.stringify([{ diff: oldDiff, source: repo, timestamp }], null, '\t')}\n`);
	write('@s/b/v1.0.0', `${JSON.stringify([{ diff: oldDiff, source: monorepo, timestamp }], null, '\t')}\n`);
	write('@s/b/v2.0.0', `${JSON.stringify([{ diff: oldDiff, source: monorepo, timestamp }, { source: monorepo, timestamp }], null, '\t')}\n`);
	write('c/v1.0.0', current);

	t.deepEqual(
		await convertResultsDir(dir),
		{ converted: 2, removedFiles: 1, removedResults: 2 },
		'counts the files converted and removed, and the results removed',
	);
	t.equal(read('a/v1.0.0'), current, 'converts a comparison stored with a summary, without indentation');
	t.notOk(existsSync(path.join(dir, '@s/b/v1.0.0')), 'removes a file left with no results');
	t.equal(read('@s/b/v2.0.0'), `${JSON.stringify([{ source: monorepo, timestamp }])}\n`, 'keeps the results that are not removed');
	t.equal(read('c/v1.0.0'), current, 'leaves a file that is already converted');
	t.end();
});
