#!/usr/bin/env bash
# Validates the security audit's target (security-audit.yml, ADR-0012 amendment 2026-12-11) before anything uses it.
#
# Env: TARGET_REPO (`owner/name`, exact casing), TARGET_REF (optional branch, tag or SHA), TARGETS_FILE (the allowlist:
# `owner/name id` per line, `#` comments). The repo must match a fixed pattern and be listed; the ref, if given, must be
# a plain branch, tag or commit (no pull request refs). Prints `key=value` lines for $GITHUB_OUTPUT: repo, id, ref, runs_prefix, latest_pointer, broker_job.
# Exits non-zero with an ::error:: line otherwise. Values are never echoed back in errors.
set -euo pipefail

fail() {
  echo "::error::$1" >&2
  exit 1
}

repo="${TARGET_REPO-}"
ref="${TARGET_REF-}"
file="${TARGETS_FILE:?TARGETS_FILE is not set}"

case "$repo$ref" in
  *$'\n'* | *$'\r'*) fail "repo and ref must be one line" ;;
esac
# owner: GitHub's login rules; name: GitHub's repo name characters. Exactly one slash.
[[ "$repo" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$ ]] || fail "repo must be owner/name"
name="${repo#*/}"
[[ "$name" != "." && "$name" != ".." ]] || fail "repo must be owner/name"

id=""
while read -r listed listed_id rest || [ -n "${listed-}" ]; do
  case "$listed" in "" | "#"*) continue ;; esac
  [ -z "${rest-}" ] || fail "malformed allowlist line"
  [[ "$listed_id" =~ ^[1-9][0-9]{0,19}$ ]] || fail "malformed allowlist line"
  if [ "$listed" = "$repo" ]; then
    id="$listed_id"
    break
  fi
done < "$file"
[ -n "$id" ] || fail "repo is not in the audit allowlist (.github/security-audit-targets.txt)"

if [ -n "$ref" ]; then
  [[ "$ref" =~ ^[A-Za-z0-9._/-]{1,200}$ ]] || fail "ref has characters outside [A-Za-z0-9._/-]"
  case "$ref" in
    -* | /* | .* | */ | *. | *.lock | *..* | *//* | */.*) fail "ref is not a plain git ref" ;;
  esac
  # Only the target's own branches, tags or commits: no pull request refs (they carry fork code), and no other
  # refs/ namespace. The workflow also checks the commit is on a branch or tag of the target after checkout.
  case "$ref" in
    refs/heads/?* | refs/tags/?*) ;;
    refs/* | pull/* | */pull/*) fail "ref must be a branch, a tag or a commit of the target" ;;
  esac
fi

# The factory repo keeps the layout earlier runs used; any other target is keyed by its name.
if [ "$repo" = "anlinguist/globalhost" ]; then
  runs_prefix="globalhost/runs"
  latest_pointer="globalhost/published/latest"
else
  runs_prefix="globalhost/runs/${repo}"
  latest_pointer="globalhost/published/${repo}/latest"
fi

printf 'repo=%s\nid=%s\nref=%s\nruns_prefix=%s\nlatest_pointer=%s\nbroker_job=audit-%s\n' \
  "$repo" "$id" "$ref" "$runs_prefix" "$latest_pointer" "$id"
