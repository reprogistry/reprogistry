import test from 'tape';

import { withoutDiffText } from '../scripts/process-version.mjs';

test('withoutDiffText', (t) => {
	const summary = {
		differentFiles: 1, matchingFiles: 0, missingInPackage: 0, missingInSource: 1, score: 0, totalFiles: 2,
	};
	t.deepEqual(
		withoutDiffText({
			files: {
				'a.js': {
					diff: '--- a.js\n+++ a.js\n-1\n+2', match: false, packageHash: 'p', size: 1, sourceHash: 's', status: 'content',
				},
				'b.js': { match: false, packageHash: 'p', size: 3, status: 'missing-in-source' },
			},
			summary,
		}),
		{
			files: {
				'a.js': {
					match: false, packageHash: 'p', size: 1, sourceHash: 's', status: 'content',
				},
				'b.js': { match: false, packageHash: 'p', size: 3, status: 'missing-in-source' },
			},
			summary,
		},
		'keeps each file\'s status, hashes, and size, and the summary, but not the diff text',
	);
	t.end();
});
