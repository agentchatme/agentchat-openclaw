#!/usr/bin/env bash
# Opens, updates or closes the one issue that says the nightly run against the
# newest OpenClaw is red. Run by .github/workflows/openclaw-latest.yml (job
# `report`), on scheduled runs (and dispatches with report_issue), with the
# workflow's GITHUB_TOKEN — no other secret.
#
# The issue is the open issue with the title below, created by
# github-actions[bot]:
#   green run (the job succeeded) → comment on it and close it (every open
#                                   one with that title, should a lookup
#                                   failure have opened a second);
#   anything else                 → comment on the oldest with the job's
#                                   result and its red steps, or open it.
# A job that timed out or lost its runner can report `cancelled`; that is red.
# A run that was itself cancelled (a newer run superseded it) never gets here:
# the job runs only when `!cancelled()`.
#
# A red night must not lose its alert to an API hiccup: when the open issue
# cannot be looked up, a new one is opened; when the job list cannot be read,
# the issue says so. A green night that cannot look up the issue fails this
# job, so the run shows red instead of leaving a stale issue.
#
# A dispatch (report_issue) reports to its own issue, never the nightly's: it
# may test another dist-tag or a branch's code, so its green must not close
# the real alert.
#
# Environment: GH_TOKEN (issues: write, actions: read), GH_REPO, RUN_ID,
# RUN_URL, EVENT_NAME, JOB_RESULT (the openclaw-latest job's result: success,
# failure, cancelled or skipped), OPENCLAW_SPEC (the dist-tag or version asked
# for) and OPENCLAW_VERSION (what it resolved to; empty if it did not).
set -euo pipefail

if [[ "${EVENT_NAME:-}" == schedule ]]; then
  TITLE="Nightly: the plugin fails against the newest OpenClaw"
else
  TITLE="Nightly (dispatch test): the plugin fails against the newest OpenClaw"
fi

# Every open issue with the title, oldest first, one number per line.
open_issues() {
  gh api -X GET "repos/$GH_REPO/issues" -f state=open -f creator='github-actions[bot]' -f per_page=100 --paginate \
    | jq -rs --arg title "$TITLE" '[.[][] | select(.pull_request == null and .title == $title) | .number] | sort | .[]'
}

# The job and each step that did not succeed. filter=latest: each job's newest
# attempt, so a re-run reports what it ran.
red_steps() {
  gh api "repos/$GH_REPO/actions/runs/$RUN_ID/jobs?filter=latest&per_page=100" --paginate \
    | jq -rs '.[].jobs[] | select(.name | startswith("openclaw@"))
        | "- \(.name): **\(.conclusion // .status)**",
          (.steps[] | select(.conclusion == "failure" or .conclusion == "cancelled") | "  - step \(.name): **\(.conclusion)**")'
}

lookup_ok=1
issues="$(open_issues)" || { echo "::warning::could not look up the open nightly issue"; issues=""; lookup_ok=0; }
issue="$(head -n 1 <<< "$issues")"

release="openclaw@${OPENCLAW_SPEC:-latest}"
if [[ -n "${OPENCLAW_VERSION:-}" ]]; then
  release="$release ($OPENCLAW_VERSION)"
fi

if [[ "$JOB_RESULT" == success ]]; then
  if [[ "$lookup_ok" == 0 ]]; then
    echo "::error::green, but the open nightly issue could not be looked up to close it"
    exit 1
  fi
  if [[ -z "$issues" ]]; then
    echo "Green: no open nightly issue."
    exit 0
  fi
  while read -r number; do
    gh issue comment "$number" --body "Green again: every step passed against $release in $RUN_URL. Closing."
    gh issue close "$number" --reason completed
    echo "Green: closed #$number."
  done <<< "$issues"
  exit 0
fi

body="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/nightly-issue.md"
{
  echo "The nightly run of this plugin against $release is red."
  echo
  red_steps || echo "- (the job list could not be read; see the run)"
  echo
  # One echo per paragraph: GitHub shows a line break inside an issue paragraph as a break.
  echo "What a red step means. **Resolve** or **Install**: npm could not give that release, or it does not run on the job's Node line. **Test (the plugin's suite)**: the newest OpenClaw changed something the plugin uses, or something dated in the suite came due (the same test then fails in ci.yml). **Test (how OpenClaw stores hosted calls)**: OpenClaw now stores hosted AgentChat calls differently, so the plugin's count of them may be wrong on this release; or, when the \`openclaw-internals\` test is red, the test harness lost track of OpenClaw's code and those rows are unverified (\`tests/helpers/openclaw-internals.mjs\`). **Use OpenClaw's zod**: OpenClaw moved to a zod outside the plugin's range. **Type-check** or **Build**: OpenClaw's plugin SDK types or exports changed."
  echo
  echo "Each check runs once the install worked, whatever the others did (the type-check and the build once OpenClaw's zod is in the tree), so each red step is its own finding. Run: $RUN_URL"
  echo
  if [[ "${EVENT_NAME:-}" == schedule ]]; then
    echo "Every red scheduled run comments here; the next green scheduled run closes this issue (\`.github/workflows/openclaw-latest.yml\`)."
  else
    echo "A test of the report itself: every red dispatch with report_issue comments here, and the next green one closes this issue. The nightly's own issue is separate (\`.github/workflows/openclaw-latest.yml\`)."
  fi
} > "$body"

if [[ -n "$issue" ]]; then
  gh issue comment "$issue" --body-file "$body"
  echo "Red: updated #$issue."
else
  gh issue create --title "$TITLE" --body-file "$body"
  echo "Red: opened the nightly issue."
fi
