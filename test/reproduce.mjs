import test from 'tape';

import { packedFilename } from '../scripts/reproduce.mjs';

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
