/**
 * Read-only GitHub schedule diagnostics. Node.js 22+, no third-party packages.
 * A cron identifies a rule, NOT its intended date. Never call estimates exact.
 */
import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const DAY = 86_400_000;
export const WORKFLOWS = ['daily-stats.yml', 'verify-contribution.yml', 'snake.yml'];
const LOG_STEP = 'Record schedule and runner time';
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const iso = ms => new Date(ms).toISOString();
const timestamp = value => typeof value === 'string' && ISO.test(value)
  ? Date.parse(value) : NaN;
const minutes = ms => Math.round(ms / 600) / 100;
const unique = values => [...new Set(values)];

export function dailySlots(expression) {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5 || fields.slice(2).some(x => x !== '*')) return null;
  const values = (field, max) => {
    if (!/^\d+(,\d+)*$/.test(field)) return null;
    const items = unique(field.split(',').map(Number));
    return items.every(x => x <= max) ? items : null;
  };
  const mins = values(fields[0], 59), hours = values(fields[1], 23);
  if (!mins || !hours) return null;
  return hours.flatMap(h => mins.map(m => h * 60 + m)).sort((a, b) => a - b);
}

export function parseTimingLog(text) {
  // Match output lines, never the echoed shell command or environment dump.
  const lines = text.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map(line =>
    line.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+/, '').trim());
  const records = [];
  for (let i = 0; i + 2 < lines.length; i++) {
    if (lines[i] !== 'Event: schedule') continue;
    const cron = /^Cron \(UTC\): (.+)$/.exec(lines[i + 1]);
    const start = /^Runner start \(UTC\): (.+)$/.exec(lines[i + 2]);
    if (cron && start) records.push({
      cron: cron[1].trim().replace(/\s+/g, ' '), runner_start: start[1],
    });
  }
  const distinct = unique(records.map(x => JSON.stringify(x))).map(x => JSON.parse(x));
  if (distinct.length > 1) return { status: 'conflicting_timing_logs' };
  if (!distinct.length) return { status: 'no_timing_log' };
  return { status: 'parsed', ...distinct[0] };
}

export function analyzeRun(run, timing = {}) {
  const row = {
    run_id: run.id, workflow: run.path?.split('/').at(-1),
    url: run.html_url, head_sha: run.head_sha,
    latest_attempt: run.run_attempt ?? 1, analyzed_attempt: 1,
    event: run.event, created_at: run.created_at,
    api_run_started_at: run.run_started_at ?? null,
    conclusion: run.conclusion, run_status: run.status,
    cron: timing.cron ?? null, runner_start: timing.runner_start ?? null,
    job_id: timing.job_id ?? null, job_started_at: timing.job_started_at ?? null,
    status: timing.status || 'no_timing_log',
    date_attribution: 'unknown', candidates: [],
  };
  if (run.event !== 'schedule') return { ...row, status: 'excluded_non_schedule' };
  if (timing.status !== 'parsed') return row;
  const created = timestamp(run.created_at), started = timestamp(timing.runner_start);
  const apiStarted = timestamp(run.run_started_at);
  if (!Number.isFinite(created) || !Number.isFinite(started) ||
      started < created || (Number.isFinite(apiStarted) && started < apiStarted)) {
    return { ...row, status: 'invalid_timestamps' };
  }
  row.creation_to_runner_minutes = minutes(started - created);
  // This is an observed interval, not a pure GitHub scheduler/queue measurement.
  row.creation_to_runner_cross_day_utc = run.created_at.slice(0, 10) !== timing.runner_start.slice(0, 10);
  const slots = dailySlots(timing.cron);
  if (!slots) return { ...row, status: 'unsupported_cron' };
  const midnight = Math.floor(created / DAY) * DAY;
  row.date_attribution = 'conditional_on_creation_delay_under_24h';
  row.older_occurrences_possible = true;
  row.candidates = slots.map(slot => {
    let nominal = midnight + slot * 60_000;
    if (nominal > created) nominal -= DAY;
    return {
      nominal_utc: iso(nominal),
      creation_delay_minutes: minutes(created - nominal),
      runner_delay_minutes: minutes(started - nominal),
      cross_day_utc: iso(nominal).slice(0, 10) !== iso(started).slice(0, 10),
    };
  }).sort((a, b) => a.nominal_utc.localeCompare(b.nominal_utc));
  if (slots.length > 1) return { ...row, status: 'ambiguous_multiple_slots' };
  return { ...row, status: 'inferred_single_slot', ...row.candidates[0] };
}

export function markCollisions(rows) {
  const groups = new Map();
  for (const row of rows.filter(r => r.status === 'inferred_single_slot')) {
    const key = JSON.stringify([row.workflow, row.cron, row.nominal_utc]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const row of group) {
      row.status = 'ambiguous_occurrence_collision';
      row.colliding_run_ids = group.map(r => r.run_id);
      // Duplicate/old delayed events cannot both be assigned confidently here.
      for (const field of ['nominal_utc', 'creation_delay_minutes', 'runner_delay_minutes', 'cross_day_utc']) {
        delete row[field];
      }
    }
  }
  return rows;
}

export function stats(values) {
  if (!values.length) return null;
  const ordered = [...values].sort((a, b) => a - b);
  const n = ordered.length, middle = Math.floor(n / 2);
  const round = n => Math.round(n * 100) / 100;
  return {
    n, mean: round(ordered.reduce((a, b) => a + b, 0) / n),
    median: round(n % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2),
    p95: ordered[Math.ceil(n * 0.95) - 1], max: ordered.at(-1),
  };
}

export function slotStats(rows, since) {
  const groups = new Map();
  for (const row of rows) {
    if (row.status !== 'inferred_single_slot' || timestamp(row.created_at) < since) continue;
    const key = JSON.stringify([row.workflow, row.cron]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.values()].map(group => ({
    workflow: group[0].workflow, cron: group[0].cron,
    days: unique(group.map(r => r.nominal_utc.slice(0, 10))).length,
    delay: stats(group.map(r => r.runner_delay_minutes)),
    observed: stats(group.map(r => r.creation_to_runner_minutes)),
    cross_day: group.filter(r => r.cross_day_utc).length,
  })).sort((a, b) => a.workflow.localeCompare(b.workflow) || a.cron.localeCompare(b.cron));
}

export function recommendations(rows, now, warnings = []) {
  const advice = [];
  const groups = slotStats(rows, now - 28 * DAY);
  const single = rows.filter(r => r.status === 'inferred_single_slot');
  if (warnings.length) advice.push(
    'Collection is incomplete. Resolve the listed API/log errors before changing any schedule.');
  if (single.length < 14 || !groups.some(g => g.delay.n >= 14 && g.days >= 7)) {
    advice.push('Insufficient attributable history: keep all existing times. Collect at least 14 samples over 7 UTC dates per slot before considering a change.');
  }
  const ambiguous = rows.filter(r => r.status.startsWith('ambiguous_')).length;
  if (ambiguous) advice.push(
    ambiguous + ' ambiguous runs are excluded from nominal-delay statistics. Old combined cron logs cannot be repaired by guessing the nearest time.');
  const missing = rows.filter(r => r.status !== 'inferred_single_slot' && !r.status.startsWith('ambiguous_')).length;
  if (missing) advice.push(
    missing + ' runs lack usable attribution. Preserve the existing timing step and check log retention/access; do not infer cron from run start time.');
  for (const group of groups) {
    if (group.delay.n < 14 || group.days < 7 || warnings.length) continue;
    const label = group.workflow + ' [' + group.cron + ']';
    const late = group.cross_day || group.delay.p95 >= 60;
    if (late) {
      const buffer = Math.ceil((group.delay.p95 + 15) / 5) * 5;
      advice.push(label + ': ' + group.delay.n + ' conditional samples / ' + group.days +
        ' dates; p95 ' + group.delay.p95 + ' min, cross-day ' + group.cross_day +
        '. Before proposing an earlier slot, verify long-delay/date ambiguity. If a completion deadline is chosen, budget at least ' +
        buffer + ' min before it (observed p95 + 15 min, rounded up to 5); this is a planning margin, not a guarantee.');
    }
    if (group.observed.p95 >= 10) advice.push(label +
      ': creation-to-first-log p95 is ' + group.observed.p95 +
      ' min. Inspect runner/concurrency waits separately before moving cron times.');
  }
  for (const workflow of WORKFLOWS) {
    const eligible = groups.filter(g => g.workflow === workflow && g.delay.n >= 14 && g.days >= 7);
    if (eligible.length < 2 || warnings.length) continue;
    eligible.sort((a, b) => a.delay.p95 - b.delay.p95);
    const best = eligible[0], worst = eligible.at(-1);
    if (worst.delay.p95 - best.delay.p95 >= 30) advice.push(workflow +
      ': observed p95 is ' + best.delay.p95 + ' min for [' + best.cron + '] versus ' +
      worst.delay.p95 + ' min for [' + worst.cron +
      ']. Compare both on shared dates before a same-count timing experiment; unequal samples and missing events prevent a causal claim.');
  }
  advice.push('No automatic retiming, added daily attempts, commits, or recovery dispatches. These observations do not measure dropped events or guarantee delivery; retain coverage while gathering evidence.');
  return advice;
}

class CollectionError extends Error {}
export class GitHub {
  constructor(repository, token, fetcher = fetch) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw Error('Invalid repository');
    this.repository = repository;
    this.token = token;
    this.fetcher = fetcher;
  }
  async request(path, log = false) {
    const url = 'https://api.github.com/repos/' + this.repository + '/' + path;
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await this.fetcher(url, {
        headers: {
          Authorization: 'Bearer ' + this.token, Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'MuuCake-Schedule-Diagnostics',
        }, redirect: 'manual', signal: AbortSignal.timeout(30_000),
      });
      if ((response.status === 429 || response.status >= 500) && attempt < 2) {
        const retry = Number(response.headers.get('retry-after')) || 2 ** attempt;
        if (retry > 30) throw new CollectionError('API backoff exceeds 30s; collection incomplete');
        await response.body?.cancel();
        await new Promise(done => setTimeout(done, retry * 1000));
        continue;
      }
      let result = response;
      if (log && response.status === 302) {
        const location = new URL(response.headers.get('location'));
        if (location.protocol !== 'https:') throw new CollectionError('Non-HTTPS log redirect rejected');
        // Signed GitHub log download: NEVER forward the API authorization header.
        result = await this.fetcher(location, { signal: AbortSignal.timeout(30_000) });
      }
      if (!result.ok) throw new CollectionError('HTTP ' + result.status + ' for ' + path);
      if (!log) return result.json();
      const chunks = [];
      let size = 0;
      for await (const chunk of result.body) {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) throw new CollectionError('Job log exceeds 8 MiB limit');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString('utf8');
    }
    throw new CollectionError('API retry limit reached');
  }
  async pages(path, key, warnings) {
    const rows = [], seen = new Set();
    for (let page = 1; page <= 10; page++) {
      const data = await this.request(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
      const batch = data[key];
      if (!Array.isArray(batch)) throw new CollectionError('Unexpected API response: ' + key);
      for (const item of batch) if (!seen.has(item.id)) {
        seen.add(item.id); rows.push(item);
      }
      if (data.total_count > 1000 && page === 1) warnings.push(path.split('?')[0] + ': API result cap (1000) exceeded');
      if (batch.length < 100) return rows;
    }
    warnings.push(path.split('?')[0] + ': 10-page safety limit reached; coverage may be incomplete');
    return rows;
  }
}

async function mapLimited(items, fn, limit = 4) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  }));
  return results;
}

export async function collect(api, now) {
  const warnings = [], runs = [];
  const start = now - 28 * DAY;
  const range = iso(start) + '..' + iso(now);
  for (const workflow of WORKFLOWS) {
    try {
      const query = new URLSearchParams({ event: 'schedule', branch: 'main', created: range, exclude_pull_requests: 'true' });
      runs.push(...await api.pages('actions/workflows/' + workflow + '/runs?' + query, 'workflow_runs', warnings));
    } catch (error) { warnings.push(workflow + ': run listing unavailable (' + error.message + ')'); }
  }
  const distinct = [...new Map(runs.map(r => [r.id, r])).values()].filter(r =>
    r.event === 'schedule' && r.head_branch === 'main' &&
    WORKFLOWS.includes(r.path?.split('/').at(-1)) &&
    timestamp(r.created_at) >= start && timestamp(r.created_at) < now);
  const rows = await mapLimited(distinct, async run => {
    try {
      const original = (run.run_attempt ?? 1) > 1
        ? { ...await api.request('actions/runs/' + run.id + '/attempts/1'), run_attempt: run.run_attempt }
        : run;
      if (original.status !== 'completed') return analyzeRun(original, { status: 'pending_first_attempt' });
      const jobs = await api.pages('actions/runs/' + run.id + '/attempts/1/jobs', 'jobs', warnings);
      const logging = jobs.filter(j => j.steps?.some(s => s.name === LOG_STEP && s.status === 'completed' && s.conclusion === 'success'));
      if (!logging.length) return analyzeRun(original, { status: 'no_timing_step' });
      const observations = [];
      for (const job of logging) {
        const parsed = parseTimingLog(await api.request('actions/jobs/' + job.id + '/logs', true));
        observations.push({ ...parsed, job_id: job.id, job_started_at: job.started_at });
      }
      if (observations.length !== 1) return analyzeRun(original, { status: 'ambiguous_logging_jobs' });
      return analyzeRun(original, observations[0]);
    } catch (error) {
      warnings.push('Run ' + run.id + ': ' + error.message);
      return analyzeRun(run, { status: 'collection_error' });
    }
  });
  return { rows: markCollisions(rows), warnings: unique(warnings) };
}

const cell = value => String(value ?? '—').replace(/[|<>\r\n]/g, ' ');
const number = value => Number.isFinite(value) ? value.toFixed(2) : '—';

export function renderReport(data, now, repository) {
  const { rows, warnings } = data;
  const week = rows.filter(r => timestamp(r.created_at) >= now - 7 * DAY);
  const counts = list => [...new Set(list.map(r => r.status))].sort()
    .map(status => status + ': ' + list.filter(r => r.status === status).length).join('; ') || 'no observed runs';
  const lines = [
    '# Weekly GitHub Schedule Diagnostics', '',
    'Repository: ' + repository + ' · generated ' + iso(now), '',
    'Weekly window: [' + iso(now - 7 * DAY) + ', ' + iso(now) + ') by run creation time (UTC).',
    'Trend window: 28 days ending at the same time. First attempts only; manual/recovery dispatches excluded.', '',
    '## Evidence and limits', '',
    '**Cron expressions are observed; nominal dates are inferred, never exact.** Single-slot estimates assume the scheduled event was created less than 24 hours after its intended occurrence. Older dates remain possible and would increase the delay by whole days.',
    'Candidates come from the logged cron in the 24 hours ending at run creation, not from current YAML or the nearest runner time. Combined cron expressions and occurrence collisions are excluded from delay aggregates.',
    '“Runner start” is the existing first-step timestamp, after job/runner setup. Creation-to-runner is observed elapsed time, not a pure scheduler or queue metric. Cross-day means a UTC date boundary, not merely a delay of 24 hours.',
    'Missing/deleted logs, cancelled or pending jobs, and runs before logging was added are unknown. No observed run does not prove a dropped trigger. The reporting workflow itself can be delayed or dropped.', '',
    '## Coverage', '',
    '- 7 days: ' + week.length + ' observed scheduled runs; ' + counts(week),
    '- 28 days: ' + rows.length + ' observed scheduled runs; ' + counts(rows),
    '- Exact intended-date matches: 0 (the existing logs do not record an intended date).',
    '- Collection: ' + (warnings.length ? 'INCOMPLETE — ' + warnings.length + ' warnings; see artifact.' : 'API requests completed; this does not establish delivery completeness.'), '',
    '## Conditional nominal-to-runner delay (minutes)', '',
    '| Window | Workflow | Logged cron UTC | n / dates | Mean | Median | p95 | Max | Cross-day UTC |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|',
  ];
  for (const days of [7, 28]) {
    for (const group of slotStats(rows, now - days * DAY)) lines.push(
      '| ' + [days + 'd', group.workflow, group.cron, group.delay.n + ' / ' + group.days,
        number(group.delay.mean), number(group.delay.median), number(group.delay.p95),
        number(group.delay.max), group.cross_day].map(cell).join(' | ') + ' |');
  }
  if (!rows.some(r => r.status === 'inferred_single_slot')) lines.push('', 'No attributable single-slot samples yet. No nominal-delay estimate is reported.');
  lines.push('', 'p95 uses the nearest-rank method; small samples and missing events make tail estimates weak.', '',
    '## Observed creation-to-first-log interval (minutes)', '',
    '| Window | n | Mean | Median | p95 | Max | Observed UTC date crossings |',
    '|---|---:|---:|---:|---:|---:|---:|');
  for (const days of [7, 28]) {
    const selected = rows.filter(r => timestamp(r.created_at) >= now - days * DAY && Number.isFinite(r.creation_to_runner_minutes));
    const summary = stats(selected.map(r => r.creation_to_runner_minutes));
    if (summary) lines.push('| ' + [days + 'd', summary.n, number(summary.mean), number(summary.median),
      number(summary.p95), number(summary.max), selected.filter(r => r.creation_to_runner_cross_day_utc).length].join(' | ') + ' |');
  }
  lines.push('', '## Recommendations (review only)', '',
    ...recommendations(rows, now, warnings).map(x => '- ' + x),
    '', '## Weekly observations', '',
    '| Run | Workflow | Cron UTC | Created UTC | First log UTC | Attribution | Nominal UTC (conditional) | Delay min | UTC cross-day |',
    '|---|---|---|---|---|---|---|---:|---|');
  const sorted = [...week].sort((a, b) => b.created_at.localeCompare(a.created_at));
  for (const row of sorted.slice(0, 150)) {
    lines.push('| ' + [
      '[' + row.run_id + '](https://github.com/' + repository + '/actions/runs/' + row.run_id + ')',
      row.workflow, row.cron, row.created_at, row.runner_start, row.status,
      row.status === 'inferred_single_slot' ? row.nominal_utc : 'ambiguous / unknown',
      row.status === 'inferred_single_slot' ? number(row.runner_delay_minutes) : 'excluded',
      row.status === 'inferred_single_slot' ? (row.cross_day_utc ? 'YES (inferred)' : 'no (inferred)')
        : row.candidates.length ? 'possible: see candidates' : 'unknown',
    ].map(cell).join(' | ') + ' |');
  }
  if (week.length > 150) lines.push('', 'Table limited to the newest 150 weekly runs; full observations are in observations.json/csv.');
  lines.push('', '## Ambiguous candidate details', '');
  const ambiguous = rows.filter(r => r.status.startsWith('ambiguous_'));
  for (const row of ambiguous.slice(0, 50)) lines.push(
    '- Run ' + row.run_id + ' (' + cell(row.cron) + '): ' + row.status + '. ' +
    (row.candidates.map(c => c.nominal_utc + ' → ' + c.runner_delay_minutes +
      ' min; UTC cross-day ' + (c.cross_day_utc ? 'YES' : 'no')).join('; ') || 'No unique logging job.') +
    ' Older occurrences also possible.');
  if (!ambiguous.length) lines.push('None observed in this window.');
  if (ambiguous.length > 50) lines.push('Details limited to 50 here; all candidates are in observations.json.');
  if (warnings.length) lines.push('', '## Collection warnings', '',
    ...warnings.slice(0, 30).map(w => '- ' + cell(w)),
    ...(warnings.length > 30 ? ['- More warnings in observations.json.'] : []));
  lines.push('', 'Method and interpretation: docs/schedule-diagnostics.md. No raw job logs or tokens are published.', '');
  return lines.join('\n');
}

export function toCsv(rows) {
  const fields = ['run_id', 'workflow', 'created_at', 'runner_start', 'cron', 'status',
    'date_attribution', 'nominal_utc', 'runner_delay_minutes', 'creation_to_runner_minutes',
    'cross_day_utc', 'creation_to_runner_cross_day_utc', 'older_occurrences_possible', 'candidates', 'url'];
  const quote = value => {
    let str = typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '');
    if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
    return '"' + str.replaceAll('"', '""') + '"';
  };
  return [fields.join(','), ...rows.map(row => fields.map(f =>
    // Do not export a single nominal/delay for an ambiguous collision.
    quote(row.status !== 'inferred_single_slot' && ['nominal_utc', 'runner_delay_minutes', 'cross_day_utc'].includes(f)
      ? null : row[f])).join(','))].join('\n') + '\n';
}

export async function main(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: {
    output: { type: 'string', default: 'schedule-diagnostics' },
    input: { type: 'string' }, now: { type: 'string' },
  } });
  const now = values.now ? timestamp(values.now) : Date.now();
  if (!Number.isFinite(now)) throw Error('--now must be an ISO UTC timestamp');
  const repository = process.env.GITHUB_REPOSITORY || 'MuuCake/MuuCake';
  const output = resolve(values.output);
  await mkdir(output, { recursive: true });
  let data;
  if (values.input) {
    // Offline replay uses parsed observations, never executes downloaded code.
    const input = JSON.parse(await readFile(values.input, 'utf8'));
    data = { rows: markCollisions(input.observations.map(x => analyzeRun(x.run, x.timing))),
      warnings: input.warnings || [] };
  } else {
    if (!process.env.GH_TOKEN) throw Error('GH_TOKEN is required for live collection');
    data = await collect(new GitHub(repository, process.env.GH_TOKEN), now);
  }
  data.rows.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.run_id - b.run_id);
  const report = renderReport(data, now, repository);
  const exportData = { schema_version: 1, repository, generated_at: iso(now),
    window_start: iso(now - 28 * DAY), week_start: iso(now - 7 * DAY),
    assumptions: ['Nominal date is conditional on event creation delay <24h; older occurrences remain possible.',
      'Runner start is the existing first log step, not the exact runner allocation timestamp.'],
    ...data, recommendations: recommendations(data.rows, now, data.warnings) };
  await writeFile(join(output, 'report.md'), report, 'utf8');
  await writeFile(join(output, 'observations.json'), JSON.stringify(exportData, null, 2) + '\n', 'utf8');
  await writeFile(join(output, 'observations.csv'), toCsv(data.rows), 'utf8');
  // Never put synthetic replay/test data in the live Actions summary.
  if (process.env.GITHUB_STEP_SUMMARY && !values.input) await appendFile(process.env.GITHUB_STEP_SUMMARY, report, 'utf8');
  console.log('Report written: ' + data.rows.length + ' runs; ' + data.warnings.length + ' collection warnings.');
  // Reports/artifacts survive a partial collection; Actions visibly signals it.
  return data.warnings.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    console.error('Schedule diagnostics failed: ' + error.message);
    process.exitCode = 1;
  });
}
