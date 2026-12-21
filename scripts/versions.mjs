import path from 'path';

import { setOutput } from '@actions/core';

import missingVersions from './missing-versions.mjs';

const { PACKAGE: pkg } = process.env;
if (!pkg) {
	throw new Error('`PACKAGE` is required');
}

const found = await missingVersions(pkg, path.join(process.cwd(), 'data'));

if ('removed' in found) {
	console.log(`Package ${pkg}: ${found.removed}, marking for removal`);
	setOutput('missingRepros', '');
	setOutput('removed', 'true');
	setOutput('removedReason', found.removed);
} else {
	setOutput('missingRepros', found.missing.join('||'));
}
