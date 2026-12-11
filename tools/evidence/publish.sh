#!/usr/bin/env bash
# Updates the gh-pages branch (docs/verification.md, section 4).
#   publish.sh add <pr> <site-dir>   publish a gated evidence page as pr-<pr>/
#   publish.sh add master <site-dir> publish master's page as master/ (replaced on every merge)
#   publish.sh remove <pr>           remove pr-<pr>/ (the PR was closed)
# Rebuilds gh-pages as a single orphan commit each time, so evidence (videos,
# screenshots) never piles up in the branch's history.
# Every run also removes the page of any PR that isn't open (pages.mjs), and
# `add` skips a PR that has closed: a CI run still going when its PR merged
# must not bring the page back after evidence-cleanup removed it.
# Writes published=yes|no to $GITHUB_OUTPUT when set.
# Needs GH_TOKEN (contents: write, pull-requests: read) and GITHUB_REPOSITORY.
# EVIDENCE_PAGES_REMOTE overrides the remote, for tools/evidence/pages.test.mjs only.
set -euo pipefail
action=$1 pr=$2 site=${3:-}
[[ $action == add || $action == remove ]] || { echo "usage: publish.sh add|remove <pr> [site-dir]" >&2; exit 1; }
if [[ $pr == master ]]; then
  [[ $action == add ]] || { echo "master's page is only ever replaced, never removed" >&2; exit 1; }
  folder=master
elif [[ $pr =~ ^[0-9]+$ ]]; then
  folder="pr-$pr"
else
  echo "bad PR number: $pr" >&2; exit 1
fi
here=$(cd "$(dirname "$0")" && pwd)
remote=${EVIDENCE_PAGES_REMOTE:-"https://github.com/${GITHUB_REPOSITORY}.git"}
auth="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)"
git_() { git -c "http.https://github.com/.extraheader=$auth" "$@"; }

work=$(mktemp -d)
if [[ $action == add ]]; then site=$(cd "$site" && pwd); fi
cd "$work"
git init -q
if git_ ls-remote --exit-code --heads "$remote" gh-pages >/dev/null; then
  git_ fetch -q --depth=1 "$remote" gh-pages
  git checkout -q FETCH_HEAD -- .
fi
# Only open PRs keep a page. If GitHub can't say which PRs are open, master's
# page and a removal still go ahead (closed PRs' pages wait for the next run),
# but a PR's page isn't published, since its PR may have closed.
if ! state=$(node "$here/pages.mjs" prune . "$pr"); then
  if [[ $action == add && $pr != master ]]; then
    echo "couldn't check that PR #$pr is still open, so its page isn't published" >&2; exit 1
  fi
  echo "::warning::couldn't list open PRs; closed PRs' pages are left for the next publish" >&2
  state=unknown
fi
published=no
rm -rf "$folder"
if [[ $action == add ]]; then
  if [[ $state == closed ]]; then
    echo "PR #$pr is no longer open, so its page isn't published"
  else
    cp -R "$site" "$folder"; published=yes
  fi
fi
node "$here/index.mjs" . > index.html
touch .nojekyll
git checkout -q --orphan gh-pages
git add -A
msg="Evidence: $action $folder"
if [[ $action == add && $published == no ]]; then msg+=" skipped, PR not open"; fi
git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit -q -m "$msg"
git_ push -q --force "$remote" gh-pages
echo "gh-pages updated: $action $folder (published: $published)"
if [[ -n ${GITHUB_OUTPUT:-} ]]; then echo "published=$published" >> "$GITHUB_OUTPUT"; fi
