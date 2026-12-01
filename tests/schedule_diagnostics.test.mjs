import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DAY, WORKFLOWS, dailySlots, parseTimingLog, analyzeRun, markCollisions,
  stats, slotStats, recommendations, GitHub, collect, renderReport, toCsv, main,
} from '../scripts/schedule_diagnostics.mjs';

const NOW = Date.parse('2026-12-02T04:00:00Z');
const makeRun = (changes = {}) => ({
  id: 101, path: '.github/workflows/daily-stats.yml', head_branch: 'main',
  head_sha: 'abc', event: 'schedule', run_attempt: 1, status: 'completed',
  conclusion: 'success', created_at: '2026-12-01T00:31:00Z',
  run_started_at: '2026-12-01T00:32:00Z',
  html_url: 'https://github.com/MuuCake/MuuCake/actions/runs/101', ...changes,
});
const timing = (changes = {}) => ({
  status: 'parsed', cron: '23 0 * * *', runner_start: '2026-12-01T00:33:00Z', ...changes,
});
const log = (cron = '23 0 * * *', start = '2026-12-01T00:33:00Z') =>
  '2026-12-01T00:33:00.1234567Z Event: schedule\n' +
  '2026-12-01T00:33:00.1234567Z Cron (UTC): ' + cron + '\n' +
  '2026-12-01T00:33:00.1234567Z Runner start (UTC): ' + start + '\n';

test('only actual consecutive output lines identify cron, never echoed commands', () => {
  const text = "##[group]Run printf 'Event: %s\\nCron (UTC): %s\\nRunner start (UTC): %s\\n'\n" +
    '  SCHEDULE_EXPRESSION: 23 0 * * *\n' + log();
  assert.deepEqual(parseTimingLog(text), timing());
  assert.equal(parseTimingLog(text.split('2026-')[0]).status, 'no_timing_log');
  assert.equal(parseTimingLog(log().replace('Event: schedule', 'Event: workflow_dispatch')).status, 'no_timing_log');
  assert.equal(parseTimingLog(log() + log('47 0 * * *')).status, 'conflicting_timing_logs');
  assert.equal(parseTimingLog(log() + log()).status, 'parsed');
});

test('support repository daily syntax, refuse broader cron instead of misinterpreting it', () => {
  assert.deepEqual(dailySlots('23,47 0 * * *'), [23, 47]);
  assert.deepEqual(dailySlots('13 2,3,6,12 * * *'), [133, 193, 373, 733]);
  assert.deepEqual(dailySlots('23,23 0 * * *'), [23]);
  for (const value of ['60 0 * * *', '23 24 * * *', '*/5 * * * *', '29 4 * * 1', '0 0 1 * *']) {
    assert.equal(dailySlots(value), null);
  }
});

test('single slot is explicitly conditional, with observed interval separate', () => {
  const row = analyzeRun(makeRun(), timing());
  assert.equal(row.status, 'inferred_single_slot');
  assert.equal(row.nominal_utc, '2026-12-01T00:23:00.000Z');
  assert.equal(row.runner_delay_minutes, 10);
  assert.equal(row.creation_to_runner_minutes, 2);
  assert.equal(row.creation_delay_minutes, 8);
  assert.equal(row.older_occurrences_possible, true);
  assert.match(row.date_attribution, /conditional/);
});

test('cross-midnight delayed creation is assigned previous UTC day, never negative', () => {
  const row = analyzeRun(makeRun({
    created_at: '2026-12-02T00:10:00Z', run_started_at: '2026-12-02T00:11:00Z',
  }), timing({ cron: '53 20 * * *', runner_start: '2026-12-02T00:12:00Z' }));
  assert.equal(row.nominal_utc, '2026-12-01T20:53:00.000Z');
  assert.equal(row.runner_delay_minutes, 199);
  assert.equal(row.cross_day_utc, true);
  assert.equal(row.creation_to_runner_cross_day_utc, false);
});

test('runner queue crossing midnight or multiple days stays anchored at run creation', () => {
  const row = analyzeRun(makeRun({
    created_at: '2026-12-01T20:55:00Z', run_started_at: '2026-12-03T00:10:00Z',
  }), timing({ cron: '53 20 * * *', runner_start: '2026-12-03T00:12:00Z' }));
  assert.equal(row.nominal_utc, '2026-12-01T20:53:00.000Z');
  assert.equal(row.runner_delay_minutes, 1639);
  assert.equal(row.creation_to_runner_minutes, 1637);
  assert.equal(row.creation_to_runner_cross_day_utc, true);
});

test('combined minutes stay ambiguous even when one is much closer', () => {
  const row = analyzeRun(makeRun({
    created_at: '2026-12-01T00:50:00Z', run_started_at: '2026-12-01T00:51:00Z',
  }), timing({ cron: '23,47 0 * * *', runner_start: '2026-12-01T00:52:00Z' }));
  assert.equal(row.status, 'ambiguous_multiple_slots');
  assert.deepEqual(row.candidates.map(c => c.runner_delay_minutes), [29, 5]);
  assert.equal(row.runner_delay_minutes, undefined);
  assert.deepEqual(slotStats([row], 0), []);
});

test('combined hours enumerate previous-day candidates rather than silently rolling dates', () => {
  const row = analyzeRun(makeRun({
    created_at: '2026-12-01T03:30:00Z', run_started_at: '2026-12-01T03:31:00Z',
  }), timing({ cron: '13 2,3,6,12 * * *', runner_start: '2026-12-01T03:32:00Z' }));
  assert.equal(row.candidates.length, 4);
  assert.equal(row.candidates.filter(c => c.cross_day_utc).length, 2);
  assert.equal(row.status, 'ambiguous_multiple_slots');
});

test('duplicate nominal occurrence is flagged and removed from aggregates', () => {
  const a = analyzeRun(makeRun(), timing());
  const b = analyzeRun(makeRun({ id: 102 }), timing());
  markCollisions([a, b]);
  assert.equal(a.status, 'ambiguous_occurrence_collision');
  assert.deepEqual(a.colliding_run_ids, [101, 102]);
  assert.deepEqual(slotStats([a, b], 0), []);
  assert.equal(toCsv([a]).split('\n')[1].includes('"10"'), false);
});

test('unknown, non-schedule and invalid timestamp records do not generate nominal estimates', () => {
  assert.equal(analyzeRun(makeRun(), {}).status, 'no_timing_log');
  assert.equal(analyzeRun(makeRun({ event: 'workflow_dispatch' }), timing()).status, 'excluded_non_schedule');
  assert.equal(analyzeRun(makeRun(), timing({ runner_start: 'garbage' })).status, 'invalid_timestamps');
  assert.equal(analyzeRun(makeRun(), timing({ runner_start: '2026-11-30T00:33:00Z' })).status, 'invalid_timestamps');
  assert.equal(analyzeRun(makeRun(), timing({ cron: '*/5 * * * *' })).status, 'unsupported_cron');
});

test('median and nearest-rank p95 have defined small/empty sample behavior', () => {
  assert.equal(stats([]), null);
  assert.deepEqual(stats([1, 2, 3, 10]), { n: 4, mean: 4, median: 2.5, p95: 10, max: 10 });
});

test('recommendations abstain with weak evidence and quantify a mature late slot', () => {
  assert.match(recommendations([], NOW).join('\n'), /Insufficient/);
  const rows = Array.from({ length: 14 }, (_, i) => {
    const day = new Date(NOW - (i + 1) * DAY).toISOString().slice(0, 10);
    return analyzeRun(makeRun({ id: i + 1, created_at: day + 'T02:30:00Z', run_started_at: day + 'T02:31:00Z' }),
      timing({ runner_start: day + 'T02:32:00Z' }));
  });
  const advice = recommendations(rows, NOW).join('\n');
  assert.match(advice, /p95 129 min/);
  assert.match(advice, /145 min/);
  assert.match(advice, /No automatic retiming/);
  assert.doesNotMatch(recommendations(rows, NOW, ['HTTP 403']).join('\n'), /budget at least/);
});

test('pagination fetches beyond first 100 and deduplicates stable run ids', async () => {
  const api = new GitHub('MuuCake/MuuCake', 'test');
  const pages = [];
  api.request = async path => {
    const page = Number(new URL('https://api.test/' + path).searchParams.get('page'));
    pages.push(page);
    return { jobs: page === 1 ? Array.from({ length: 100 }, (_, id) => ({ id })) : [{ id: 99 }, { id: 100 }] };
  };
  const warnings = [];
  assert.equal((await api.pages('path', 'jobs', warnings)).length, 101);
  assert.deepEqual(pages, [1, 2]);
  assert.deepEqual(warnings, []);
});

test('page cap is surfaced instead of claiming complete data', async () => {
  const api = new GitHub('MuuCake/MuuCake', 'test');
  let page = 0;
  api.request = async () => {
    const base = page++ * 100;
    return { total_count: 1005, workflow_runs: Array.from({ length: 100 }, (_, i) => ({ id: base + i })) };
  };
  const warnings = [];
  await api.pages('path?event=schedule', 'workflow_runs', warnings);
  assert.ok(warnings.some(w => w.includes('1000')));
  assert.ok(warnings.some(w => w.includes('10-page')));
});

test('log redirect download never receives API authorization', async () => {
  const calls = [];
  const api = new GitHub('MuuCake/MuuCake', 'test-secret', async (url, options) => {
    calls.push({ url: String(url), options });
    return calls.length === 1
      ? new Response(null, { status: 302, headers: { location: 'https://logs.example.test/signed' } })
      : new Response(log());
  });
  assert.equal(await api.request('actions/jobs/1/logs', true), log());
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-secret');
  assert.equal(calls[1].options.headers, undefined);
});

test('collector isolates first attempt, paginates jobs, filters dispatch and other workflows', async () => {
  const calls = [];
  const rerun = makeRun({ run_attempt: 2, run_started_at: '2026-12-02T03:00:00Z' });
  const api = {
    async pages(path, key) {
      calls.push(path);
      if (key === 'workflow_runs') return path.includes('daily-stats.yml') ?
        [rerun, makeRun({ id: 300, event: 'workflow_dispatch' }),
          makeRun({ id: 301, path: '.github/workflows/unrelated.yml' })] : [];
      assert.match(path, /attempts\/1\/jobs/);
      return [{ id: 10, started_at: '2026-12-01T00:32:00Z', steps: [
        { name: 'Record schedule and runner time', status: 'completed', conclusion: 'success' },
      ] }];
    },
    async request(path) {
      calls.push(path);
      return path.endsWith('attempts/1') ? makeRun() : log();
    },
  };
  const data = await collect(api, NOW);
  assert.equal(data.rows.length, 1);
  assert.equal(data.rows[0].latest_attempt, 2);
  assert.equal(data.rows[0].analyzed_attempt, 1);
  assert.equal(data.rows[0].runner_delay_minutes, 10);
  assert.deepEqual(data.warnings, []);
  assert.ok(calls.includes('actions/runs/101/attempts/1'));
});

test('pre-instrumentation, cancelled, pending and missing logs are visible exclusions', async () => {
  const api = {
    async pages(path, key) {
      if (key === 'workflow_runs') return path.includes('daily-stats.yml') ? [
        makeRun({ id: 1 }), makeRun({ id: 2, status: 'in_progress' }),
        makeRun({ id: 3, conclusion: 'cancelled' }), makeRun({ id: 4 }),
      ] : [];
      if (path.includes('/4/')) return [{ id: 44, steps: [
        { name: 'Record schedule and runner time', status: 'completed', conclusion: 'success' },
      ] }];
      return [];
    },
    async request() { throw Error('HTTP 410: logs expired'); },
  };
  const data = await collect(api, NOW);
  assert.deepEqual(data.rows.map(r => r.status), ['no_timing_step', 'pending_first_attempt', 'no_timing_step', 'collection_error']);
  assert.equal(data.warnings.length, 1);
  const report = renderReport(data, NOW, 'MuuCake/MuuCake');
  assert.match(report, /INCOMPLETE/);
  assert.match(report, /No attributable single-slot samples/);
  assert.match(report, /Exact intended-date matches: 0/);
  assert.doesNotMatch(report, /NaN/);
});

test('one failed workflow listing does not suppress other workflow data', async () => {
  const api = {
    async pages(path, key) {
      if (path.includes('snake.yml')) throw Error('HTTP 403');
      if (key === 'jobs') return [];
      return path.includes('daily-stats.yml') ? [makeRun()] : [];
    },
  };
  const data = await collect(api, NOW);
  assert.equal(data.rows.length, 1);
  assert.equal(data.warnings.length, 1);
});

test('report includes ambiguity candidates, UTC crossings and explicit inference limits', () => {
  const row = analyzeRun(makeRun(), timing({ cron: '23,47 0 * * *' }));
  const report = renderReport({ rows: [row], warnings: [] }, NOW, 'MuuCake/MuuCake');
  assert.match(report, /ambiguous_multiple_slots/);
  assert.match(report, /2026-11-30T00:47:00.000Z/);
  assert.match(report, /UTC cross-day YES/);
  assert.match(report, /Older dates remain possible/);
  assert.match(report, /No observed run does not prove/);
});

test('CSV quotes commas and prevents spreadsheet formula interpretation', () => {
  const csv = toCsv([{ run_id: 1, workflow: '=danger', cron: '23,47 0 * * *', candidates: [] }]);
  assert.ok(csv.includes('"' + "'=danger" + '"'));
  assert.ok(csv.includes('"23,47 0 * * *"'));
});

test('splitting expressions preserves every original daily trigger exactly', async () => {
  const original = {
    'daily-stats.yml': ['23,47 0 * * *', '17 1 * * *', '41 3 * * *', '13 7 * * *',
      '17 9 * * *', '43 12 * * *', '23 16 * * *', '37 20 * * *'],
    'snake.yml': ['13 2,3,6,12 * * *'],
    'verify-contribution.yml': ['53 0 * * *', '37 5 * * *', '37 10 * * *', '47 15 * * *', '53 20 * * *'],
  };
  for (const workflow of WORKFLOWS) {
    const text = await readFile(new URL('../.github/workflows/' + workflow, import.meta.url), 'utf8');
    const expressions = [...text.matchAll(/^\s+- cron: ['"]([^'"]+)['"]/gm)].map(m => m[1]);
    assert.ok(expressions.every(c => dailySlots(c).length === 1));
    assert.deepEqual(expressions.flatMap(dailySlots).sort((a, b) => a - b),
      original[workflow].flatMap(dailySlots).sort((a, b) => a - b));
  }
});

test('offline end-to-end writes Markdown, JSON and CSV without a GitHub token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'schedule-diagnostics-test-'));
  const fixture = join(dir, 'input.json');
  await writeFile(fixture, JSON.stringify({ observations: [{ run: makeRun(), timing: timing() }] }));
  assert.equal(await main(['--input', fixture, '--now', '2026-12-02T04:00:00Z', '--output', join(dir, 'report')]), 0);
  const data = JSON.parse(await readFile(join(dir, 'report', 'observations.json'), 'utf8'));
  assert.equal(data.rows[0].runner_delay_minutes, 10);
  assert.match(await readFile(join(dir, 'report', 'report.md'), 'utf8'), /Weekly GitHub Schedule Diagnostics/);
  assert.match(await readFile(join(dir, 'report', 'observations.csv'), 'utf8'), /run_id,workflow/);
});
