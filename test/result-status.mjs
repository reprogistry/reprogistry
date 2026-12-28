import test from 'tape';

import pkg from '../package.json' with { type: 'json' };
import COMPARISON_HASH from '../scripts/comparison-hash.mjs';
import REPRODUCE_VERSION from '../scripts/reproduce-version.mjs';
import { hasCurrentResult, isProcessed, MAX_ATTEMPTS } from '../scripts/result-status.mjs';

const diff = { files: {}, summary: { score: 1 } };

test('REPRODUCE_VERSION', (t) => {
	t.equal(REPRODUCE_VERSION, `${pkg.version}-local`, 'is the root package version, marked as local');
	t.end();
});

test('hasCurrentResult', (t) => {
	t.equal(hasCurrentResult([]), false, 'no results');

	t.equal(
		hasCurrentResult([{ reproduceVersion: REPRODUCE_VERSION, comparisonHash: COMPARISON_HASH, diff }]),
		true,
		'a result from the current reproduce and comparison logic',
	);

	t.equal(
		hasCurrentResult([{ reproduceVersion: '1.1.4', comparisonHash: COMPARISON_HASH, diff }]),
		false,
		'a result from another reproduce version',
	);

	t.equal(
		hasCurrentResult([{ reproduceVersion: REPRODUCE_VERSION, comparisonHash: 'old', diff }]),
		false,
		'a result from older comparison logic',
	);

	t.equal(
		hasCurrentResult([{ reproduceVersion: REPRODUCE_VERSION, comparisonHash: COMPARISON_HASH }]),
		false,
		'a result whose comparison failed',
	);

	t.equal(
		hasCurrentResult([
			{
				reproduceVersion: REPRODUCE_VERSION, comparisonHash: COMPARISON_HASH, diff, source: { integrity: null },
			},
		]),
		false,
		'a result whose source could not be built',
	);

	t.equal(
		hasCurrentResult([
			{
				reproduceVersion: REPRODUCE_VERSION, comparisonHash: COMPARISON_HASH, diff, source: { integrity: 'sha512-x' },
			},
		]),
		true,
		'a result whose source was built',
	);

	t.equal(
		hasCurrentResult([
			{ reproduceVersion: REPRODUCE_VERSION, comparisonHash: COMPARISON_HASH, diff },
			{ reproduceVersion: REPRODUCE_VERSION, comparisonHash: 'old', diff },
		]),
		false,
		'only the most recent result from the current reproduce version counts',
	);

	t.equal(
		hasCurrentResult([
			{ reproduceVersion: REPRODUCE_VERSION, comparisonHash: COMPARISON_HASH, diff },
			{ reproduceVersion: '1.1.4', comparisonHash: 'old' },
		]),
		true,
		'results from other reproduce versions are ignored',
	);

	t.end();
});

test('isProcessed', (t) => {
	const timestamp = '2026-01-01T00:00:00.000Z';
	t.equal(isProcessed([], []), false, 'no results or skip records');
	t.equal(
		isProcessed([{ reproduceVersion: REPRODUCE_VERSION, comparisonHash: COMPARISON_HASH, diff }], []),
		true,
		'a current result',
	);
	t.equal(
		isProcessed([], [{ reason: 'no-source', reproduceVersion: REPRODUCE_VERSION, timestamp }]),
		true,
		'skipped by the current reproduce logic',
	);
	t.equal(
		isProcessed([], [{ reason: 'failed', reproduceVersion: '1.1.4', timestamp, attempts: MAX_ATTEMPTS }]),
		false,
		'skipped by older reproduce logic',
	);
	t.equal(
		isProcessed([], [{ reason: 'no-source', reproduceVersion: REPRODUCE_VERSION, comparisonHash: 'old', timestamp }]),
		true,
		'having no source does not depend on the comparison logic',
	);
	t.equal(
		isProcessed([], [{ reason: 'unsupported', reproduceVersion: REPRODUCE_VERSION, comparisonHash: 'old', timestamp }]),
		true,
		'a source that cannot be built is not tried again, whatever the comparison logic',
	);
	t.equal(
		isProcessed([], [{ reason: 'unsupported', reproduceVersion: 'old', comparisonHash: COMPARISON_HASH, timestamp }]),
		false,
		'until the reproduce logic changes',
	);
	for (const reason of /** @type {const} */ (['failed', 'timed out', 'comparison failed', 'build failed'])) {
		t.equal(
			isProcessed([], [{ reason, reproduceVersion: REPRODUCE_VERSION, comparisonHash: COMPARISON_HASH, timestamp, attempts: MAX_ATTEMPTS - 1 }]),
			false,
			`${reason}, with attempts left`,
		);
		t.equal(
			isProcessed([], [{ reason, reproduceVersion: REPRODUCE_VERSION, comparisonHash: COMPARISON_HASH, timestamp, attempts: MAX_ATTEMPTS }]),
			true,
			`${reason}, with no attempts left`,
		);
		t.equal(
			isProcessed([], [{ reason, reproduceVersion: REPRODUCE_VERSION, comparisonHash: 'old', timestamp, attempts: MAX_ATTEMPTS }]),
			false,
			`${reason}, with no attempts left by older comparison logic`,
		);
	}
	t.equal(
		isProcessed(
			[{ reproduceVersion: REPRODUCE_VERSION, comparisonHash: COMPARISON_HASH }],
			[{ reason: 'comparison failed', reproduceVersion: REPRODUCE_VERSION, comparisonHash: COMPARISON_HASH, timestamp, attempts: 1 }],
		),
		false,
		'a result whose comparison failed, with attempts left',
	);
	t.equal(
		isProcessed([{ reproduceVersion: REPRODUCE_VERSION, comparisonHash: 'old', diff }], [{ reason: 'timed out', reproduceVersion: '1.1.4', timestamp }]),
		false,
		'neither is current',
	);
	t.end();
});

test('invalidated results', (t) => {
	const invalidated = {
		comparisonHash: COMPARISON_HASH, diff, invalidated: 'built from HEAD', reproduceVersion: REPRODUCE_VERSION,
	};
	t.equal(hasCurrentResult([invalidated]), false, 'a result found to be built from the wrong source is not current');
	t.equal(isProcessed([invalidated], []), false, 'so its version needs processing again');
	t.end();
});
