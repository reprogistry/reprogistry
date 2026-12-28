import test from 'tape';

import {
	packedFilename,
	versionTag,
	versionTags,
} from '../scripts/reproduce.mjs';

test('packedFilename', (t) => {
	t.equal(packedFilename('s-a-1.0.0.tgz\n'), 's-a-1.0.0.tgz', 'only the file name (npm 5)');
	t.equal(
		packedFilename('\n> @s/a@1.0.0 prepack /dir\n> echo hi\n\nhi\ns-a-1.0.0.tgz\n'),
		's-a-1.0.0.tgz',
		'after what scripts printed, and the banners npm 6 prints for them',
	);
	t.throws(() => packedFilename('hi\n'), /printed no tarball name/, 'without a tarball name, it throws');
	t.end();
});

test('versionTags', (t) => {
	t.deepEqual(
		versionTags('@s/a', '1.0.0'),
		[
			'@s/a@1.0.0',
			'@s/a@v1.0.0',
			'1.0.0',
			'v1.0.0',
		],
		'tags naming the package, then plain and v-prefixed tags',
	);
	t.end();
});

test('versionTag', (t) => {
	const listing = [
		'aaa\trefs/tags/@s/a@v1.0.0',
		'bbb\trefs/tags/@s/a@1.0.0',
		'ccc\trefs/tags/@s/a@1.0.0^{}',
		'ddd\trefs/tags/other/1.0.0',
	].join('\n');
	t.equal(versionTag(listing, '@s/a', '1.0.0'), '@s/a@1.0.0', 'the most preferred tag listed');
	t.equal(versionTag(`${listing}\neee\trefs/tags/v1.0.0\n`, '@s/a', '1.0.0'), '@s/a@1.0.0', 'a tag naming the package is preferred over a plain one, which can be another package’s');
	t.equal(versionTag('eee\trefs/tags/v1.0.0\nfff\trefs/tags/1.0.0\n', '@s/a', '1.0.0'), '1.0.0', 'of plain tags, the one without a v');
	t.equal(versionTag('ddd\trefs/tags/other/1.0.0\n', '@s/a', '1.0.0'), null, 'a tag that only ends with the version does not count');
	t.equal(versionTag('', '@s/a', '1.0.0'), null, 'no tags');
	t.end();
});
