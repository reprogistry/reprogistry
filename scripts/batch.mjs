/**
 * Splitting an ingest batch into jobs.
 *
 * @module batch
 */

import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';

/** @typedef {import('./queue.mjs').Task} Task */

/** GitHub Actions runs at most 256 jobs from one matrix. */
const MAX_JOBS = 256;
/** Taken versions are off the queue until their run commits, so a run holds at most this many. */
const MAX_TASKS = 50000;
/** The defaults: 48 of the 60 jobs a GitHub Team plan runs at once, leaving the rest for the run's other jobs and other workflows; each gets more versions than it can likely reproduce before its deadline, so it never sits idle waiting for the others. */
const DEFAULT_JOBS = 48;
const DEFAULT_PER_JOB = 400;

/**
 * How many jobs to split an ingest batch into, and how many versions each gets, within GitHub Actions' limits.
 *
 * @param {string | undefined} jobs - requested number of jobs (default 48)
 * @param {string | undefined} perJob - requested versions per job (default 400)
 * @returns {{ jobs: number, perJob: number }}
 */
export function batchSize(jobs, perJob) {
	/** @type {(value: string | undefined, fallback: number, max: number) => number} */
	const clamp = (value, fallback, max) => {
		const n = Math.floor(Number(value || fallback));
		return Math.min(max, Math.max(1, Number.isNaN(n) ? fallback : n));
	};
	const perJobCount = clamp(perJob, DEFAULT_PER_JOB, MAX_TASKS);
	return { jobs: clamp(jobs, DEFAULT_JOBS, Math.min(MAX_JOBS, Math.floor(MAX_TASKS / perJobCount))), perJob: perJobCount };
}

/**
 * Split tasks into as few chunks of at most `size` as there can be, dealing them out in turn.
 * Neighboring tasks tend to take about as long as each other (eg, a monorepo's versions, which are taken together), so contiguous slices would leave some jobs done in minutes while others ran out of time;
 * dealt out, every chunk gets about the same mix, and the jobs finish at about the same time.
 *
 * @param {Task[]} tasks
 * @param {number} size
 * @returns {Task[][]}
 */
export function chunk(tasks, size) {
	/** @type {Task[][]} */
	const chunks = Array.from({ length: Math.ceil(tasks.length / size) }, () => []);
	tasks.forEach((task, i) => {
		chunks[i % chunks.length].push(task);
	});
	return chunks;
}

/**
 * @param {Task[]} tasks
 * @returns {string}
 */
export function summarize(tasks) {
	return `${tasks.length} versions of ${new Set(tasks.map((task) => task.package)).size} packages`;
}

/**
 * Write a batch's tasks as JSON, creating the file's directory if need be; does nothing without a file.
 *
 * @param {string | undefined} file
 * @param {unknown} value
 */
export function writeJSON(file, value) {
	if (file) {
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(value));
	}
}
