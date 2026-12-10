#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Reports are data only: this program never evaluates report strings as code.
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Finding = { id: string; message: string };
type Result = { verdict: 'pass' | 'fail'; counts: Record<string, number>; failures: Finding[] };
const fail = (id: string, message: string): Finding => ({ id, message });
function parse(path: string): Json {
  try { return JSON.parse(readFileSync(path, 'utf8')) as Json; }
  catch (error) { throw new Error(`Cannot parse ${path}: ${String(error)}`); }
}
function positiveCounts(record: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of ['passed', 'failed', 'skipped', 'total']) {
    const n = record[key];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new Error(`invalid ${key} count`);
    out[key] = n;
  }
  return out;
}
function checkVitest(value: Json, exit: number): { counts: Record<string, number>; failures: Finding[] } {
  const failures: Finding[] = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Vitest report must be an object');
  const root = value as Record<string, unknown>;
  for (const key of ['numFailedTests', 'numPassedTests', 'numPendingTests', 'numTotalTests']) {
    if (typeof root[key] !== 'number') throw new Error(`Vitest report missing ${key}`);
  }
  if (!Array.isArray(root.testResults)) throw new Error('Vitest report missing testResults');
  const failed = Number(root.numFailedTests);
  const passed = Number(root.numPassedTests);
  const skipped = Number(root.numPendingTests);
  const total = Number(root.numTotalTests);
  const counts = positiveCounts({ passed, failed, skipped, total });
  let foundSkipped = 0;
  for (const suite of root.testResults) {
    if (!suite || typeof suite !== 'object' || Array.isArray(suite)) continue;
    const suiteRecord = suite as Record<string, unknown>;
    const file = String(suiteRecord.name ?? suiteRecord.file ?? '').replaceAll('\\', '/');
    const isPodmanFile = file.endsWith('/src/server/engine/podman.test.ts') || file === 'src/server/engine/podman.test.ts';
    const tests = suiteRecord.assertionResults;
    if (!Array.isArray(tests)) continue;
    for (const test of tests) {
      if (!test || typeof test !== 'object' || Array.isArray(test)) continue;
      const status = (test as Record<string, unknown>).status;
      if (status === 'pending' || status === 'skipped' || status === 'todo') {
        foundSkipped++;
        if (!isPodmanFile || (status !== 'pending' && status !== 'skipped')) {
          failures.push(fail('vitest.skipped', `Unexpected skipped test in ${file || '(unknown file)'} with status ${String(status)}`));
        }
      }
    }
  }
  if (foundSkipped !== skipped) failures.push(fail('vitest.skipped-count', `JSON summary reports ${skipped} skipped tests, found ${foundSkipped} skipped assertions`));
  if (exit !== 0) failures.push(fail('vitest.exit', `Vitest exited ${exit}`));
  if (!total) failures.push(fail('vitest.empty', 'Vitest suite was empty'));
  if (failed) failures.push(fail('vitest.failed', `${failed} failed tests`));
  return { counts, failures };
}
function checkPlaywright(value: Json, exit: number): { counts: Record<string, number>; failures: Finding[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Playwright report must be an object');
  const root = value as Record<string, unknown>;
  const stats = root.stats as Record<string, unknown> | undefined;
  if (!stats || typeof stats !== 'object') throw new Error('Playwright report missing stats');
  const total = stats.total ?? (Number(stats.expected ?? 0) + Number(stats.unexpected ?? 0) + Number(stats.flaky ?? 0) + Number(stats.skipped ?? 0));
  const counts = positiveCounts({ passed: stats.expected, failed: Number(stats.unexpected ?? 0) + Number(stats.flaky ?? 0), skipped: stats.skipped, total });
  const failures: Finding[] = [];
  if (exit !== 0) failures.push(fail('playwright.exit', `Playwright exited ${exit}`));
  if (!counts.total) failures.push(fail('playwright.empty', 'Playwright suite was empty'));
  if (counts.failed) failures.push(fail('playwright.failed', `${counts.failed} unexpected/flaky tests`));
  if (counts.skipped) failures.push(fail('playwright.skipped', `${counts.skipped} skipped tests`));
  return { counts, failures };
}
function checkStatus(value: Json, exit: number, kind: string): { counts: Record<string, number>; failures: Finding[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${kind} report must be an object`);
  const status = (value as Record<string, unknown>).status;
  const failures: Finding[] = [];
  if (exit !== 0) failures.push(fail(`${kind}.exit`, `${kind} exited ${exit}`));
  else if (status !== 'pass') failures.push(fail(`${kind}.status`, `${kind} reported ${String(status)}`));
  const ok = exit === 0 && status === 'pass';
  return { counts: positiveCounts({ passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, total: 1 }), failures };
}
function fixtureResult(name: string): Result {
  const base = dirname(fileURLToPath(import.meta.url));
  const value = parse(resolve(base, 'qa-fixtures', `${name}.json`));
  const checked = name.startsWith('vitest-') ? checkVitest(value, 0) : checkPlaywright(value, 0);
  return { verdict: checked.failures.length ? 'fail' : 'pass', counts: checked.counts, failures: checked.failures };
}
function selfTest(): void {
  // Expect a finding id, not just a verdict, so a schema error cannot pass as an expected failure.
  const fixtures: Array<[string, string]> = [
    ['vitest-pass', 'pass'], ['vitest-empty', 'vitest.empty'], ['vitest-missing', 'throws'], ['vitest-skipped', 'vitest.skipped'],
    ['vitest-failed', 'vitest.failed'], ['vitest-podman-skips', 'pass'], ['vitest-other-skip', 'vitest.skipped'],
    ['playwright-pass', 'pass'], ['playwright-empty', 'playwright.empty'], ['playwright-missing', 'throws'],
    ['playwright-skipped', 'playwright.skipped'], ['playwright-failed', 'playwright.failed'],
  ];
  let mismatch = false;
  for (const [name, expected] of fixtures) {
    let actual: string[] | 'throws';
    try {
      const result = fixtureResult(name);
      actual = result.verdict === 'pass' ? ['pass'] : result.failures.map((finding) => finding.id);
    } catch { actual = 'throws'; }
    const okay = typeof actual === 'string'
      ? expected === 'throws'
      : expected === 'pass' ? actual.length === 1 && actual[0] === 'pass' : actual.includes(expected);
    process.stdout.write(`${okay ? 'PASS' : 'FAIL'} ${name}: expected ${expected}, got ${typeof actual === 'string' ? actual : actual.join(',') || '(none)'}\n`);
    mismatch ||= !okay;
  }
  if (mismatch) process.exitCode = 1;
}
const args = process.argv.slice(2);
if (args[0] === '--self-test') selfTest();
else if (args[0] === '--fixture') {
  const fixture = args[1];
  if (!fixture) throw new Error('usage: qa-report.ts --fixture NAME');
  const result = fixtureResult(fixture);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (result.verdict === 'fail') process.exitCode = 1;
} else {
  if (args.length < 3) throw new Error('usage: qa-report.ts OUTPUT vitest|playwright|typecheck|build REPORT EXIT [vitest|playwright|typecheck|build REPORT EXIT ...]');
  const [output, ...items] = args;
  const failures: Finding[] = [];
  const counts: Record<string, number> = {};
  for (let i = 0; i < items.length;) {
    const kind = items[i++]; const path = items[i++]; const exitText = items[i++];
    if ((kind !== 'vitest' && kind !== 'playwright' && kind !== 'typecheck' && kind !== 'build') || !path || !exitText || !/^\d+$/.test(exitText)) throw new Error('malformed report arguments');
    const exit = Number(exitText);
    try {
      const checked = kind === 'vitest' ? checkVitest(parse(path), exit) : kind === 'playwright' ? checkPlaywright(parse(path), exit) : checkStatus(parse(path), exit, kind);
      Object.entries(checked.counts).forEach(([key, n]) => counts[`${kind}.${key}`] = n);
      failures.push(...checked.failures);
    } catch (error) { failures.push(fail(`${kind}.report`, String(error))); }
  }
  const result: Result = { verdict: failures.length ? 'fail' : 'pass', counts, failures };
  mkdirSync(dirname(resolve(output)), { recursive: true });
  writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (failures.length) process.exitCode = 1;
}
