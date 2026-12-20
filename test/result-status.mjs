import test from 'tape';

import pkg from '../package.json' with { type: 'json' };
import COMPARISON_HASH from '../scripts/comparison-hash.mjs';
import REPRODUCE_VERSION from '../scripts/reproduce-version.mjs';
import { hasCurrentResult } from '../scripts/result-status.mjs';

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
		'a result without comparison data',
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
