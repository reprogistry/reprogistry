import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

import test from 'tape';

import {
	checkoutRef,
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

test('checkoutRef', (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), 'reprogistry-test-checkout-'));
	t.teardown(() => rmSync(dir, { force: true, recursive: true }));
	/** @type {(cwd: string, args: string[], input?: string) => string} */
	const git = (cwd, args, input) => execFileSync('git', args, { cwd, encoding: 'utf8', input }).trim();
	const remote = path.join(dir, 'remote');
	git(dir, ['init', '--quiet', '--bare', remote]);
	/** @type {(mark: number, message: string, parent?: string) => string[]} */
	const commit = (mark, message, parent) => [
		'commit refs/heads/main',
		`mark :${mark}`,
		'committer test <test@example.com> 0 +0000',
		`data ${message.length}`,
		message,
		...parent ? [`from ${parent}`] : [],
		'',
	];
	git(remote, ['fast-import', '--quiet'], [
		...commit(1, 'first'),
		'reset refs/tags/v1.0.0',
		'from :1',
		'',
		...commit(2, 'second', ':1'),
	].join('\n'));
	const first = git(remote, ['rev-parse', 'v1.0.0']);
	const second = git(remote, ['rev-parse', 'main']);
	const clone = path.join(dir, 'clone');
	git(dir, [
		'clone', '--quiet', '--depth', '1', pathToFileURL(remote).href, clone,
	]);

	t.equal(checkoutRef(clone, first), true, 'a commit that is not the default branch’s tip');
	t.equal(git(clone, ['rev-parse', 'HEAD']), first, 'is checked out');
	t.equal(checkoutRef(clone, 'v1.0.0'), true, 'a tag');
	t.equal(git(clone, ['rev-parse', 'HEAD']), first, 'is checked out');
	t.equal(checkoutRef(clone, '0123456789abcdef0123456789abcdef01234567'), false, 'a commit the remote does not have is not checked out');
	t.equal(git(clone, ['rev-parse', 'HEAD']), first, 'and nothing else is either');
	t.equal(checkoutRef(clone, 'v9.9.9'), false, 'nor a tag it does not have');
	t.equal(checkoutRef(clone, second), true, 'the tip');

	git(clone, ['remote', 'set-url', 'origin', path.join(dir, 'nowhere')]);
	t.throws(() => checkoutRef(clone, first), 'when the remote cannot be reached, it throws, so the version is tried again');
	t.end();
});
