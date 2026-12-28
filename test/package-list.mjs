import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import test from 'tape';

import { decodeName, packageList } from '../scripts/package-list.mjs';

test('decodeName', (t) => {
	t.equal(decodeName('%40nuxt/webpack'), '@nuxt/webpack', 'an encoded `@` is decoded');
	t.equal(decodeName('@nuxt/webpack'), '@nuxt/webpack', 'a name that is not encoded is left alone');
	t.equal(decodeName('react'), 'react', 'as is an unscoped one');
	t.equal(decodeName('100%-done'), '100%-done', 'and one that is not valid URL-encoding');
	t.end();
});

test('packageList', (t) => {
	t.deepEqual(
		packageList([
			{ Name: 'react' },
			{ Name: '%40angular-devkit/architect' },
			{ Name: 'lodash' },
			{ Name: '@angular-devkit/architect' },
			{ Name: 'react' },
			{ Name: '%40nuxt/webpack' },
		]),
		[
			'react',
			'@angular-devkit/architect',
			'lodash',
			'@nuxt/webpack',
		],
		'names are decoded, and each is listed once, where it is first listed',
	);
	t.deepEqual(packageList([]), [], 'an empty list');
	t.end();
});

test('package-list.mjs', (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), 'package-list-'));
	t.teardown(() => rmSync(dir, { force: true, recursive: true }));
	const file = path.join(dir, 'npm.json');
	writeFileSync(file, JSON.stringify([{ Name: 'a' }, { Name: '%40s/b' }, { Name: 'a' }]));
	const script = path.join(import.meta.dirname, '../scripts/package-list.mjs');
	t.equal(execFileSync(process.execPath, [script, file], { encoding: 'utf8' }), 'a\n@s/b\n', 'prints the list, one name per line');
	t.throws(() => execFileSync(process.execPath, [script], { stdio: 'pipe' }), /usage/, 'needs a file');
	t.end();
});
