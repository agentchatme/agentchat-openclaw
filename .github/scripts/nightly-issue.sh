#!/usr/bin/env bash
# Opens, updates or closes the nightly issues, one per leg: the plugin against
# `openclaw@latest`, and against `openclaw@beta` when beta is ahead of latest.
# Run by .github/workflows/openclaw-latest.yml (job `report`), on scheduled
# runs (and dispatches with report_issue), with the workflow's GITHUB_TOKEN —
# no other secret.
#
# A leg's issue is the open issue with its title (below), created by
# github-actions[bot]:
#   the leg was green          → comment on it and close it (every open one
#                                with that title, should a lookup failure
#                                have opened a second);
#   the leg was left out       → the same, saying why (beta not ahead of
#                                latest: nothing new to test);
#   anything else              → comment on the oldest with the leg's result
#                                and its red steps, or open it.
# A leg that timed out or lost its runner can report `cancelled`; that is red.
# A run that was itself cancelled (a newer run superseded it) never gets here:
# the job runs only when `!cancelled()`.
#
# A red night must not lose its alert to an API hiccup: when the open issue
# cannot be looked up, a new one is opened; when the job list cannot be read,
# the legs' overall result decides and the issue says so. A green leg whose
# issue cannot be looked up fails this job, so the run shows red instead of
# leaving a stale issue.
#
# A dispatch (report_issue) reports to its own issue, never the nightly's: it
# may test another dist-tag or a branch's code, so its green must not close
# the real alert.
#
# Environment: GH_TOKEN (issues: write, actions: read), GH_REPO, RUN_ID,
# RUN_URL, EVENT_NAME; TRACKED (the legs that report, space-separated
# dist-tags or versions); LEGS_RESULT and SUITE_RESULT (the legs job's and the
# test legs' overall results: success, failure, cancelled or skipped); MATRIX
# (`{include: [{spec, version}]}`, what the legs job planned; may be empty);
# NOT_RUN (`{spec: reason}` for legs left out on purpose; may be empty).
set -euo pipefail

spec_shape='^[A-Za-z0-9][A-Za-z0-9.+-]*$'

title_for() {
  if [[ "${EVENT_NAME:-}" == schedule ]]; then
    printf 'Nightly: the plugin fails against openclaw@%s' "$1"
  else
    printf 'Nightly (dispatch test): the plugin fails against openclaw@%s' "$1"
  fi
}

# Every open issue with the title, oldest first, one number per line.
open_issues() {
  gh api -X GET "repos/$GH_REPO/issues" -f state=open -f creator='github-actions[bot]' -f per_page=100 --paginate \
    | jq -rs --arg title "$1" '[.[][] | select(.pull_request == null and .title == $title) | .number] | sort | .[]'
}

# filter=latest: each job's newest attempt, so a re-run reports what it ran.
jobs_ok=1
jobs="$(gh api "repos/$GH_REPO/actions/runs/$RUN_ID/jobs?filter=latest&per_page=100" --paginate | jq -s '[.[].jobs[]]')" \
  || { echo "::warning::could not read the run's job list"; jobs='[]'; jobs_ok=0; }

# One leg's issue. Each gh call that fails returns 1, so one leg's API failure
# never stops the next leg's report; the job then ends red.
report_leg() {
  local spec="$1" title lookup_ok=1 issues issue version release why_not_run job result comment body number
  title="$(title_for "$spec")"
  issues="$(open_issues "$title")" || { echo "::warning::could not look up the open issue for openclaw@$spec"; issues=""; lookup_ok=0; }
  issue="$(head -n 1 <<< "$issues")"
  version="$(jq -r --arg spec "$spec" '[.include[]? | select(.spec == $spec) | .version][0] // ""' <<< "${MATRIX:-"{}"}" 2>/dev/null || true)"
  release="openclaw@$spec"
  if [[ -n "$version" ]]; then release="$release ($version)"; fi
  why_not_run="$(jq -r --arg spec "$spec" '.[$spec] // ""' <<< "${NOT_RUN:-"{}"}" 2>/dev/null || true)"
  job="$(jq -c --arg name "openclaw@$spec" '[.[] | select(.name == $name)][0] // empty' <<< "$jobs")"

  if [[ -n "$job" ]]; then
    result="$(jq -r '.conclusion // .status' <<< "$job")"
  elif [[ -n "$why_not_run" ]]; then
    result=not_run
  elif [[ "$jobs_ok" == 0 && "${LEGS_RESULT:-}" == success && "${SUITE_RESULT:-}" == success ]]; then
    result=success
  else
    result=missing
  fi

  if [[ "$result" == success || "$result" == not_run ]]; then
    if [[ "$lookup_ok" == 0 ]]; then
      echo "::error::openclaw@$spec is $result, but its open issue could not be looked up to close it"
      return 1
    fi
    if [[ -z "$issues" ]]; then
      echo "openclaw@$spec $result: no open issue."
      return 0
    fi
    if [[ "$result" == success ]]; then
      comment="Green again: every step passed against $release in $RUN_URL. Closing."
    else
      comment="Not tested in $RUN_URL: $why_not_run. Closing; a red run of this leg opens a new issue."
    fi
    while read -r number; do
      gh issue comment "$number" --body "$comment" || return 1
      gh issue close "$number" --reason completed || return 1
      echo "openclaw@$spec $result: closed #$number."
    done <<< "$issues"
    return 0
  fi

  body="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/nightly-issue-$spec.md"
  {
    echo "The nightly run of this plugin against $release is red."
    echo
    if [[ -n "$job" ]]; then
      jq -r '"- \(.name): **\(.conclusion // .status)**",
        (.steps[] | select(.conclusion == "failure" or .conclusion == "cancelled") | "  - step \(.name): **\(.conclusion)**")' <<< "$job"
    elif [[ "$jobs_ok" == 0 ]]; then
      echo "- openclaw@$spec: **red** (the job list could not be read; the legs' overall result was ${SUITE_RESULT:-unknown}; see the run)"
    else
      echo "- openclaw@$spec: **did not run** (the job Resolve the OpenClaw releases: ${LEGS_RESULT:-unknown}; see the run)"
    fi
    echo
    # One echo per paragraph: GitHub shows a line break inside an issue paragraph as a break.
    if [[ "$spec" == beta ]]; then
      echo "This is OpenClaw's \`beta\`, the next release: users on \`latest\` are not affected yet, and this is the time to fix it."
      echo
    fi
    echo "What a red step means. **Resolve** or **Install**: npm could not give that release, or it does not run on the job's Node line. **Test (the plugin's suite)**: that OpenClaw changed something the plugin uses, or something dated in the suite came due (the same test then fails in ci.yml). **Test (how OpenClaw stores hosted calls)**: OpenClaw now stores hosted AgentChat calls differently, so the plugin's count of them may be wrong on this release; or, when the \`openclaw-internals\` test is red, the test harness lost track of OpenClaw's code and those rows are unverified (\`tests/helpers/openclaw-internals.mjs\`). **Use OpenClaw's zod**: OpenClaw moved to a zod outside the plugin's range. **Type-check** or **Build**: OpenClaw's plugin SDK types or exports changed."
    echo
    echo "Each check runs once the install worked, whatever the others did (the type-check and the build once OpenClaw's zod is in the tree), so each red step is its own finding. Run: $RUN_URL"
    echo
    if [[ "${EVENT_NAME:-}" == schedule ]]; then
      echo "Every red scheduled run of this leg comments here; its next green scheduled run closes this issue (\`.github/workflows/openclaw-latest.yml\`)."
    else
      echo "A test of the report itself: every red dispatch with report_issue comments here, and the next green one closes this issue. The nightly's own issues are separate (\`.github/workflows/openclaw-latest.yml\`)."
    fi
  } > "$body"

  if [[ -n "$issue" ]]; then
    gh issue comment "$issue" --body-file "$body" || return 1
    echo "openclaw@$spec red: updated #$issue."
  else
    gh issue create --title "$title" --body-file "$body" || return 1
    echo "openclaw@$spec red: opened its issue."
  fi
}

failed=0
# Split on spaces only, never glob-expanded.
read -r -a tracked <<< "${TRACKED:-}"
for spec in "${tracked[@]}"; do
  if [[ ! "$spec" =~ $spec_shape ]]; then
    echo "::error::a tracked leg is not a dist-tag or version"
    failed=1
    continue
  fi
  report_leg "$spec" || failed=1
done

if [[ "${#tracked[@]}" == 0 ]]; then
  echo "::error::no leg to report on"
  failed=1
fi
exit "$failed"
