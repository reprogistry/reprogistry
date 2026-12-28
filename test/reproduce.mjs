import { execFileSync } from 'child_process';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

import test from 'tape';

import {
	checkoutRef,
	finalFailure,
	findPackageDir,
	notFoundDependency,
	packedFilename,
	removeDep,
	selectPackageDir,
	unmatchedDependency,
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

test('selectPackageDir', (t) => {
	const candidates = [
		{ dir: '', name: 'root' },
		{ dir: 'packages/a', name: 'a', version: '1.0.0' },
		{ dir: 'packages/b', name: 'b', version: '2.0.0' },
		{ dir: 'test/fixtures/b', name: 'b', version: '0.0.0' },
		{ dir: 'broken' },
	];
	t.equal(selectPackageDir(candidates, 'a', '1.0.0'), 'packages/a', 'the one with the package’s name');
	t.equal(selectPackageDir(candidates, 'a', '9.9.9'), 'packages/a', 'whatever its version, when it is the only one');
	t.equal(selectPackageDir(candidates, 'b', '2.0.0'), 'packages/b', 'of several with the name, the one with the version');
	t.deepEqual(
		selectPackageDir(candidates, 'b', '3.0.0'),
		{ missing: 'its repository has 2 package.json files named b, and 0 of them have version 3.0.0' },
		'several with the name, and none with the version',
	);
	t.deepEqual(selectPackageDir(candidates, 'c', '1.0.0'), { missing: 'its repository has no package.json named c' }, 'none with the name');
	t.end();
});

test('findPackageDir', (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), 'reprogistry-test-package-dir-'));
	t.teardown(() => rmSync(dir, { force: true, recursive: true }));
	/** @type {(file: string, contents: string) => void} */
	const write = (file, contents) => {
		mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		writeFileSync(path.join(dir, file), contents);
	};
	write('package.json', JSON.stringify({ name: 'monorepo', private: true }));
	write('packages/a/package.json', JSON.stringify({ name: '@s/a', version: '1.0.0' }));
	write('packages/b/package.json', '{ not json');
	write('node_modules/@s/c/package.json', JSON.stringify({ name: '@s/c', version: '1.0.0' }));
	write('packages/untracked/package.json', JSON.stringify({ name: '@s/d', version: '1.0.0' }));
	execFileSync('git', ['init', '--quiet'], { cwd: dir });
	execFileSync('git', [
		'add', 'package.json', 'packages/a', 'packages/b', '-f', 'node_modules',
	], { cwd: dir });

	t.equal(findPackageDir(dir, { name: '@s/a', version: '1.0.0' }), 'packages/a', 'finds a monorepo package’s directory by its name');
	t.equal(findPackageDir(dir, { name: 'monorepo', version: '1.0.0' }), '', 'the root, when it is the package');
	t.equal(findPackageDir(dir, { name: '@s/a', version: '1.0.0' }, 'packages/b'), 'packages/b', 'the directory the manifest says, if it has a package.json');
	t.deepEqual(
		findPackageDir(dir, { name: '@s/a', version: '1.0.0' }, 'packages/gone'),
		{ missing: 'its repository has no package.json in packages/gone' },
		'not a directory the manifest says, if it has none',
	);
	t.deepEqual(findPackageDir(dir, { name: '@s/c', version: '1.0.0' }), { missing: 'its repository has no package.json named @s/c' }, 'ignores installed dependencies');
	t.deepEqual(findPackageDir(dir, { name: '@s/d', version: '1.0.0' }), { missing: 'its repository has no package.json named @s/d' }, 'and files the repository does not have');
	t.end();
});

test('unmatchedDependency', (t) => {
	t.equal(unmatchedDependency('npm ERR! code ETARGET\nnpm ERR! notarget No matching version found for @s/a@^1.0.0.\n'), '@s/a', 'npm 6 and earlier');
	t.equal(unmatchedDependency('npm error code ETARGET\nnpm error notarget No matching version found for a@^1.0.0.\n'), 'a', 'npm 7 and later');
	t.equal(
		unmatchedDependency('npm warn old lockfile Could not fetch metadata for b@1.0.0 No matching version found for b@1.0.0.\nnpm error code ENOTFOUND\n'),
		undefined,
		'not a warning, when the install failed for another reason',
	);
	t.equal(unmatchedDependency(''), undefined, 'no output');
	t.end();
});

test('removeDep', async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), 'reprogistry-test-remove-dep-'));
	t.teardown(() => rmSync(dir, { force: true, recursive: true }));
	const file = path.join(dir, 'package.json');
	writeFileSync(file, JSON.stringify({ dependencies: { a: '^1', b: '^1' }, devDependencies: { a: '^1' } }));

	t.equal(await removeDep(dir, 'a'), true, 'a declared dependency');
	t.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { dependencies: { b: '^1' }, devDependencies: {} }, 'is removed, of every type');
	const before = readFileSync(file, 'utf8');
	t.equal(await removeDep(dir, 'a'), false, 'one already removed is not declared');
	t.equal(await removeDep(dir, 'c'), false, 'nor is one never declared');
	t.equal(readFileSync(file, 'utf8'), before, 'and package.json is unchanged');
});

test('finalFailure', (t) => {
	t.equal(
		finalFailure('Command failed: npm install\nnpm ERR! code EUNSUPPORTEDPROTOCOL\nnpm ERR! Unsupported URL Type "workspace:": workspace:*\n'),
		'npm cannot install one of its dependencies’ specifiers (eg, `workspace:`)',
		'an unsupported specifier',
	);
	t.equal(
		finalFailure('npm error code ETARGET\nnpm error notarget No matching version found for a@^2.0.0.\n'),
		'one of its dependencies had no version matching its range as of its publish time',
		'no matching version',
	);
	t.equal(
		finalFailure('npm ERR! code ENOVERSIONS\nnpm ERR! No versions available for cdk-build-tools\n'),
		'one of its dependencies had no versions as of its publish time',
		'no versions',
	);
	t.equal(finalFailure('`npm pack` printed no tarball name: hi'), '`npm pack` did not make a tarball', 'no tarball');
	t.equal(
		finalFailure('npm ERR! code E404\nnpm ERR! 404 Not Found - GET https://registry.npmjs.org/pkglint - Not found\n'),
		null,
		'a dependency that is not found has to be confirmed first',
	);
	t.equal(
		finalFailure('npm warn old lockfile Could not fetch metadata for b@1.0.0 notarget No matching version found for b@1.0.0\nnpm error code ELIFECYCLE\n'),
		null,
		'a warning is not why an install failed',
	);
	t.equal(finalFailure('npm ERR! code ECONNRESET\nnpm ERR! network aborted\n'), null, 'a network error may not happen again');
	t.equal(finalFailure('npm ERR! code E503\nnpm ERR! 503 Service Unavailable - GET https://registry.npmjs.org/a\n'), null, 'nor may a server error');
	t.equal(finalFailure('npm ERR! code ETARGET\nnpm ERR! code ETIMEDOUT\n'), null, 'nor anything with a network error in it');
	t.equal(
		finalFailure('npm error code ETARGET\nfatal: unable to access \'https://github.com/a/b.git/\': Could not resolve host: github.com\n'),
		null,
		'including git’s',
	);
	t.equal(finalFailure('npm ERR! code ETARGET\nnpm ERR! 429 Too Many Requests\n'), null, 'or a rate limit');
	t.equal(finalFailure('npm ERR! code ELIFECYCLE\n'), null, 'other failures are tried again');
	t.end();
});

test('notFoundDependency', (t) => {
	t.equal(notFoundDependency('npm ERR! code E404\nnpm ERR! 404 Not Found - GET https://registry.npmjs.org/pkglint - Not found\n'), 'pkglint', 'npm 6');
	t.equal(notFoundDependency('npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@s%2fa - Not found\n'), '@s/a', 'a scoped one, with npm 7 and later');
	t.equal(notFoundDependency('npm error 404 Not Found - GET https://registry.npmjs.org/a/-/a-1.0.0.tgz - Not found\n'), 'a', 'a version’s tarball, which is confirmed by looking up its package');
	t.equal(notFoundDependency('npm warn old lockfile Could not fetch metadata for a@1.0.0 HttpErrorGeneral: 404 Not Found - GET https://registry.npmjs.org/a\nnpm error code ELIFECYCLE\n'), null, 'not from a warning');
	t.equal(notFoundDependency('npm error 404 Not Found - GET https://registry.npmjs.org/a - Not found\nnpm error code ECONNRESET\n'), null, 'nor alongside a network error');
	t.equal(notFoundDependency(''), null, 'no output');
	t.end();
});
