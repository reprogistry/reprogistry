import { spawn } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { setTimeout as delay } from 'timers/promises';

const [
	name, version, outDir,
] = process.argv.slice(2);

if (name && version && outDir) {
	writeFileSync(path.join(outDir, `${name}@${version}.env`), JSON.stringify({
		cache: process.env.REPRODUCE_CACHE_DIR,
		npmCache: process.env.npm_config_cache,
		outcome: JSON.parse(readFileSync(path.join(outDir, 'outcomes', name, `v${version}.json`), 'utf8')).outcome,
		tmp: tmpdir(),
	}));
	if (name === 'slow') {
		await delay(60e3);
	}
	if (name === 'orphan') {
		// a descendant in its own process group, holding this process's output open after it exits
		spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5e3)'], { detached: true, stdio: 'inherit' }).unref();
	}
	process.exitCode = {
		fail: 1,
		ok: 0,
		nosrc: 64,
		nobuild: 66,
		oldnpm: 67,
	}[name] ?? 0;
}
