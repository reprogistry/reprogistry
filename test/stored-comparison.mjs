import test from 'tape';

import { comparisonSummary, storedComparison } from '../scripts/stored-comparison.mjs';

const comparison = {
	files: {
		'z.js': {
			diff: '--- z.js\n+++ z.js\n-1\n+2', match: false, packageHash: 'p1', size: 1, sourceHash: 's1', status: /** @type {const} */ ('content'),
		},
		'a.js': {
			diff: '[binary files differ]', match: false, packageHash: 'p2', size: 2, sourceHash: 's2', status: /** @type {const} */ ('content'),
		},
		'same.js': {
			match: true, packageHash: 'p3', size: 3, sourceHash: 'p3', status: /** @type {const} */ ('match'),
		},
		'y.js': {
			match: false, packageHash: 'p4', size: 4, status: /** @type {const} */ ('missing-in-source'),
		},
		'b.js': {
			match: false, packageHash: 'p5', size: 5, status: /** @type {const} */ ('missing-in-source'),
		},
		'test/x.js': { match: false, status: /** @type {const} */ ('missing-in-package') },
	},
	summary: {
		differentFiles: 2, matchingFiles: 4, missingInPackage: 1, missingInSource: 2, score: 0.4444444444444444, totalFiles: 9,
	},
};

test('storedComparison', (t) => {
	const stored = storedComparison(comparison);
	t.deepEqual(
		stored,
		{
			differentFiles: { 'a.js': 's2', 'z.js': 's1' },
			matchingFiles: 4,
			missingInPackage: 1,
			missingInSource: ['b.js', 'y.js'],
		},
		'keeps the matching count, each differing file\'s rebuilt hash, the files missing from the rebuild, and the count of files only in it',
	);
	t.deepEqual(Object.keys(stored.differentFiles), ['a.js', 'z.js'], 'sorts the differing files');
	t.end();
});

test('comparisonSummary', (t) => {
	t.deepEqual(
		comparisonSummary(storedComparison(comparison)),
		comparison.summary,
		'derives the summary from a stored comparison',
	);

	t.equal(
		comparisonSummary(comparison),
		comparison.summary,
		'returns the summary a comparison stored before was stored with',
	);

	t.deepEqual(
		comparisonSummary({
			differentFiles: {}, matchingFiles: 0, missingInPackage: 0, missingInSource: [],
		}),
		{
			differentFiles: 0, matchingFiles: 0, missingInPackage: 0, missingInSource: 0, score: 1, totalFiles: 0,
		},
		'a comparison of no files scores 1',
	);
	t.end();
});
