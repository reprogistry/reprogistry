import test from 'tape';

import mergeResults from '../scripts/merge-results.mjs';

const diff = { summary: { score: 1 } };

test('mergeResults', (t) => {
	t.deepEqual(
		mergeResults([], { reproduceVersion: '0.0.0-local', timestamp: '2026-01-01T00:00:00Z' }),
		[{ reproduceVersion: '0.0.0-local', timestamp: '2026-01-01T00:00:00Z' }],
		'adds the first result',
	);

	t.deepEqual(
		mergeResults(
			[{ reproduceVersion: '0.0.0-local', timestamp: '2026-01-01T00:00:00Z', diff }],
			{ reproduceVersion: '0.0.0-local', timestamp: '2026-02-01T00:00:00Z', diff },
		),
		[{ reproduceVersion: '0.0.0-local', timestamp: '2026-02-01T00:00:00Z', diff }],
		'a newer result replaces an older one from the same reproduce version',
	);

	t.deepEqual(
		mergeResults(
			[{ reproduceVersion: '0.0.0-local', timestamp: '2026-01-01T00:00:00Z', diff }],
			{ reproduceVersion: '0.0.0-local', timestamp: '2026-02-01T00:00:00Z' },
		),
		[{ reproduceVersion: '0.0.0-local', timestamp: '2026-01-01T00:00:00Z', diff }],
		'a result with comparison data is kept over a newer one without',
	);

	t.deepEqual(
		mergeResults(
			[{ reproduceVersion: '0.0.0-local', timestamp: '2026-03-01T00:00:00Z' }],
			{ reproduceVersion: '0.0.0-local', timestamp: '2026-02-01T00:00:00Z', diff },
		),
		[{ reproduceVersion: '0.0.0-local', timestamp: '2026-02-01T00:00:00Z', diff }],
		'a result with comparison data replaces a newer one without',
	);

	t.deepEqual(
		mergeResults(
			[{ reproduceVersion: '0.0.0-local', timestamp: '2026-01-01T00:00:00Z', diff, source: { integrity: null } }],
			{ reproduceVersion: '0.0.0-local', timestamp: '2026-02-01T00:00:00Z', source: { integrity: 'sha512-x' } },
		),
		[{ reproduceVersion: '0.0.0-local', timestamp: '2026-02-01T00:00:00Z', source: { integrity: 'sha512-x' } }],
		'a result whose source was built replaces one whose source was not, even with comparison data',
	);

	t.deepEqual(
		mergeResults(
			[{ reproduceVersion: '0.0.0-local', timestamp: '2026-01-01T00:00:00Z', source: { integrity: 'sha512-x' } }],
			{ reproduceVersion: '0.0.0-local', timestamp: '2026-02-01T00:00:00Z', diff, source: { integrity: null } },
		),
		[{ reproduceVersion: '0.0.0-local', timestamp: '2026-01-01T00:00:00Z', source: { integrity: 'sha512-x' } }],
		'a result whose source was not built does not replace one whose source was',
	);

	t.deepEqual(
		mergeResults(
			[{ reproduceVersion: '0.0.0-local', timestamp: '2026-01-01T00:00:00Z', diff, source: { integrity: null } }],
			{ reproduceVersion: '0.0.0-local', timestamp: '2026-02-01T00:00:00Z', source: { integrity: null } },
		),
		[{ reproduceVersion: '0.0.0-local', timestamp: '2026-02-01T00:00:00Z', source: { integrity: null } }],
		'of two results whose source was not built, the latest is kept, even if only the other has comparison data',
	);

	t.deepEqual(
		mergeResults(
			[{ reproduceVersion: '1.1.4', timestamp: '2026-01-01T00:00:00Z' }],
			{ reproduceVersion: '0.0.0-local', timestamp: '2026-02-01T00:00:00Z' },
		).map((r) => r.reproduceVersion),
		['1.1.4', '0.0.0-local'],
		'keeps one result per reproduce version, oldest first',
	);

	t.deepEqual(
		mergeResults(
			[{ reproduceVersion: '1.1.4', timestamp: '2026-01-01T00:00:00Z' }],
			{ reproduceVersion: '0.0.0-local', timestamp: '2026-01-01T00:00:00Z' },
		).map((r) => r.reproduceVersion),
		['0.0.0-local', '1.1.4'],
		'ties are broken by reproduce version',
	);

	t.end();
});

test('mergeResults: invalidated results', (t) => {
	const invalidated = {
		diff, invalidated: 'built from HEAD', reproduceVersion: '0.0.0-local', timestamp: '2026-01-01T00:00:00Z',
	};
	const built = { diff, reproduceVersion: '0.0.0-local', timestamp: '2026-02-01T00:00:00Z' };
	const unbuilt = { reproduceVersion: '0.0.0-local', source: { integrity: null }, timestamp: '2026-02-01T00:00:00Z' };
	t.deepEqual(mergeResults([invalidated], built), [built], 'a new result replaces one found to be built from the wrong source');
	t.deepEqual(mergeResults([invalidated], unbuilt), [unbuilt], 'even one whose source was not built');
	t.deepEqual(mergeResults([built], invalidated), [built], 'and is kept over it');
	t.end();
});
