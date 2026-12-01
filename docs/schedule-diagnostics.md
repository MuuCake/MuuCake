# Schedule diagnostics

[Weekly Schedule Diagnostics](https://github.com/MuuCake/MuuCake/actions/workflows/schedule-diagnostics.yml)
runs Mondays at **04:29 UTC / 13:29 Korea time**, on manual dispatch, and when its
own code/configuration/documentation changes on main. The push trigger provides
an initial report and validates future reporting changes. It does not run the
daily statistics, contribution verification, or snake workflows.

Open a run's **Summary** for the report. Its `schedule-diagnostics-<run>-<attempt>`
artifact contains `report.md`, `observations.json`, and `observations.csv`.
Requested artifact retention is 90 days, subject to repository/organization
limits. No report is committed to the repository.

## Data source and scope

The report reads Actions runs and job logs for `daily-stats.yml`,
`verify-contribution.yml`, and `snake.yml`, using the existing output:

```text
Event: schedule
Cron (UTC): 23 0 * * *
Runner start (UTC): 2026-12-01T00:33:00Z
```

Only scheduled runs on main are included. Dispatches used for recovery are
excluded; a rerun's **first attempt** is inspected, never the later attempt's
start time. Only the job containing the existing successful timing step is
read, so parallel recovery/verification jobs do not become extra samples.
Runs with a failed or absent timing step remain visible as exclusions.

The weekly window is the trailing 7 days and the trend window is the trailing
28 days, both ending at actual report execution and filtered by run creation
time. They are observation windows, not intended-schedule-date cohorts. A
delayed report therefore shifts both windows. An event that is not yet created
cannot appear, and a still-running attempt is excluded until a later report.
No current YAML is applied retroactively to historical runs.

## Attribution: what can and cannot be known

1. The logged expression identifies a cron **rule**, not an intended date.
2. For supported daily rules (numeric/list minute and hour, followed by
   `* * *`), enumerate every occurrence in the 24 hours ending at `created_at`.
   That bound is an explicit **assumption** that scheduler delay before run
   creation was less than 24 hours; it is not a GitHub guarantee.
3. One candidate is `inferred_single_slot`. Its nominal date and delay are
   conditional estimates. Older occurrences always remain possible: the true
   delay might be one or more whole days larger. Exact intended-date matches
   are always reported as zero with these existing logs.
4. Multiple candidates are `ambiguous_multiple_slots`. For example,
   `23,47 0 * * *` does not reveal which minute fired. All candidates, their
   delays, and UTC date crossings are retained. **Never pick the nearest one.**
5. Two runs assigned the same workflow/rule/nominal occurrence become
   `ambiguous_occurrence_collision`; both are excluded from nominal aggregates.
6. Unsupported rules, conflicting output, multiple logging jobs, invalid
   timestamps, absent logs, and collection errors are explicit exclusions.

The two existing combined expressions were split without changing their
time sets: daily statistics still runs at 00:23 and 00:47 UTC, and snake still
runs at 02:13, 03:13, 06:13, and 12:13 UTC. All other existing times are
unchanged. This improves future rule attribution; it cannot repair old logs
or resolve intended dates.

## Delay and UTC crossing definitions

- `creation_to_runner_minutes`: measured first-log time minus API run creation.
  This can include queueing, concurrency waits, runner startup and step setup.
  It is not a pure GitHub scheduler or queue measurement.
- `runner_delay_minutes`: first-log time minus inferred nominal time. Only
  single-slot, non-colliding estimates enter these aggregates.
- `creation_delay_minutes`: API creation minus inferred nominal time.
- `cross_day_utc`: nominal date differs from first-log date, **conditional** on
  that nominal date. A small delay across midnight counts as a crossing.
- `creation_to_runner_cross_day_utc`: a date crossing between two observed
  timestamps; no nominal-date assumption is needed.

Candidates are anchored to **creation**, not runner start. If a run is created
before midnight but waits more than a day for a runner, its delay is preserved,
not silently reduced modulo 24 hours. The logged “Runner start” label is the
existing first-step timestamp, not exact runner allocation time. API run/job
start timestamps are retained in JSON for comparison.

Mean, median, nearest-rank p95, maximum, sample counts, distinct UTC nominal
dates and conditional crossings are shown by workflow and logged expression
for 7 and 28 days. Ambiguous or unidentifiable samples never enter nominal-delay
statistics. Observed creation-to-log statistics can include ambiguous rules
because that interval does not require cron attribution.

## Recommendations

The report never changes timing automatically. It requests at least **14
samples across 7 UTC dates per slot** before quantified tuning advice. Daily
single-slot rules normally need at least two weeks to meet that threshold.
With enough evidence it flags late/cross-day slots, compares observed p95
across well-sampled slots, and separates large creation-to-runner waits from
pre-creation delay. Comparisons are observational, not causal.

For a slot whose conditional p95 is at least 60 minutes or which crossed UTC
midnight, it suggests a planning margin of p95 + 15 minutes (rounded up to 5)
before a user-chosen deadline. No deadline is assumed and no exact new cron is
invented. Validate the date assumption and compare shared dates before a
same-count experiment. Sparse or incomplete data produces “keep existing
times / collect more evidence”, not extra recurring attempts.

## Collection and operational limits

- Token permissions are only `contents: read` and `actions: read`; checkout
  does not persist credentials. There are no API writes, commits, pushes,
  recovery dispatches, external schedulers, extra secrets, or dependencies
  beyond Node.js and pinned official Actions.
- Runs/jobs are paginated (100/page, 10-page safety limit). A 1000-result API
  cap or page limit is reported as incomplete coverage. Four concurrent run
  readers bound API load. Requests have 30-second timeouts; 429/5xx responses
  retry twice with bounded waits. The job has a 25-minute overall timeout.
- Expired/removed logs, permission failures and other API errors appear as
  warnings. Partial reports are still written/uploaded, and collection
  warnings fail the reporting step so incomplete collection is visible.
  A hard job timeout or early setup/test failure can prevent report creation.
- Job logs are capped at 8 MiB and used only for timing extraction. Artifacts
  contain normalized observations, not raw logs or tokens. API authorization
  is never forwarded to the signed log-download URL.
- There is no missed-trigger percentage: observed runs alone cannot establish
  expected delivery, distinguish dropped from very late events, or reconstruct
  historical activation/disabled periods. Success of a job is also not proof
  that a daily snapshot commit was needed or created.
- This report uses the same GitHub scheduler and can itself be delayed,
  dropped, or disabled. It cannot guarantee a daily contribution or diagnose
  the infrastructure cause of missing runs.

GitHub documents
[schedule behavior and the event expression](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule),
[run listing and search limits](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow),
and [attempt-specific jobs and job logs](https://docs.github.com/en/rest/actions/workflow-jobs).

## Validation / offline replay

```sh
node --test tests/schedule_diagnostics.test.mjs
node scripts/schedule_diagnostics.mjs --output schedule-diagnostics
```

Live collection uses the workflow's `GH_TOKEN` and `GITHUB_REPOSITORY`.
For an offline replay, pass `--input fixture.json --now 2026-12-02T04:00:00Z`.
The fixture shape is `{ "observations": [{ "run": <API first-attempt run>,
"timing": { "status": "parsed", "cron": "...", "runner_start": "..." } }],
"warnings": [] }`. Fixtures are for validation, never evidence of real runs.
