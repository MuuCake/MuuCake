#!/usr/bin/env bash
# Runs only in a disposable Actions checkout. Never force-push.
set -euo pipefail
export TZ=UTC
: "${COMMIT_EMAIL:?COMMIT_EMAIL is missing}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is missing}"
: "${GITHUB_STEP_SUMMARY:?GITHUB_STEP_SUMMARY is missing}"
git config user.name MuuCake
git config user.email "$COMMIT_EMAIL"
day=$(date -u +%F)
baseline=""
candidate=""
path=activity/latest.md
success() {
  printf 'committed=true\n' >> "$GITHUB_OUTPUT"
  printf '### ✅ Committed successfully\nCommit: %s\n' "$1" >> "$GITHUB_STEP_SUMMARY"
}
for attempt in 1 2 3 4; do
  if (( attempt > 1 )); then
    sleep "$((2 ** (attempt - 1)))"
  fi
  if [[ $(date -u +%F) != "$day" ]]; then
    echo "::warning::UTC date changed; the next scheduled attempt will update the new day."
    exit 1
  fi
  if ! git fetch --no-tags origin main; then
    echo "::warning::Fetch failed on attempt $attempt/4"
    continue
  fi
  # A push can succeed remotely even if the client loses its response.
  if [[ -n "$candidate" ]] && git merge-base --is-ancestor "$candidate" FETCH_HEAD; then
    success "$candidate"
    exit 0
  fi
  # Reset only the runner's disposable checkout to the current remote main.
  git reset --hard FETCH_HEAD
  if grep -Fxq "Date: $day (UTC)" "$path" && grep -Fxq "# Daily GitHub Snapshot — $day" "$path"; then
    echo "### ✅ Already updated today" >> "$GITHUB_STEP_SUMMARY"
    exit 0
  fi
  # Protect against an unexpected edit of the generated file while retrying.
  current=$(git rev-parse "HEAD:$path" 2>/dev/null || true)
  if [[ -z "$baseline" ]]; then
    baseline="blob:$current"
  elif [[ "blob:$current" != "$baseline" ]]; then
    echo "::error::Snapshot file changed remotely without today's marker; refusing to overwrite it."
    exit 1
  fi
  python scripts/daily_stats.py
  if [[ $(date -u +%F) != "$day" ]] || ! grep -Fxq "Date: $day (UTC)" "$path"; then
    echo "::warning::UTC date changed during generation; a later attempt will retry."
    exit 1
  fi
  git add "$path"
  if git diff --cached --quiet; then
    echo "### ✅ Already updated today" >> "$GITHUB_STEP_SUMMARY"
    exit 0
  fi
  # Keep the existing message used by the independent contribution audit.
  git commit -m "docs: update daily GitHub stats"
  candidate=$(git rev-parse HEAD)
  if [[ $(date -u +%F) != "$day" ]]; then
    echo "::warning::UTC date changed before push; refusing a cross-day update."
    exit 1
  fi
  if push_log=$(git push --porcelain origin HEAD:main 2>&1); then
    printf '%s\n' "$push_log"
    success "$candidate"
    exit 0
  fi
  printf '%s\n' "$push_log"
  if ! grep -Eiq 'non-fast-forward|fetch first|failed to update ref|cannot lock ref|connection|timed out|timeout|could not resolve|remote end hung up|RPC failed|HTTP (408|429|50[0234])|unable to access.*(408|429|50[0234])|broken pipe|early EOF' <<< "$push_log"; then
    echo "::error::Push failed for a non-retryable or unknown reason."
    exit 1
  fi
  echo "::warning::Recoverable push failure on attempt $attempt/4"
done
echo "::error::Daily snapshot exhausted its retry budget."
exit 1
