#!/usr/bin/env bash
# Updates the gh-pages branch (docs/verification.md, section 4).
#   publish.sh add <pr> <site-dir>   publish a gated evidence page as pr-<pr>/
#   publish.sh add master <site-dir> publish master's page as master/ (replaced on every merge)
#   publish.sh remove <pr>           remove pr-<pr>/ (the PR was closed)
# Rebuilds gh-pages as a single orphan commit each time, so evidence (videos,
# screenshots) never piles up in the branch's history.
# Needs GH_TOKEN (contents: write) and GITHUB_REPOSITORY.
set -euo pipefail
action=$1 pr=$2 site=${3:-}
if [[ $pr == master ]]; then
  [[ $action == add ]] || { echo "master's page is only ever replaced, never removed" >&2; exit 1; }
  folder=master
elif [[ $pr =~ ^[0-9]+$ ]]; then
  folder="pr-$pr"
else
  echo "bad PR number: $pr" >&2; exit 1
fi
here=$(cd "$(dirname "$0")" && pwd)
remote="https://github.com/${GITHUB_REPOSITORY}.git"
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
rm -rf "$folder"
case $action in
  add) cp -R "$site" "$folder" ;;
  remove) ;;
  *) echo "usage: publish.sh add|remove <pr> [site-dir]" >&2; exit 1 ;;
esac
node "$here/index.mjs" . > index.html
touch .nojekyll
git checkout -q --orphan gh-pages
git add -A
git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit -q -m "Evidence: $action $folder"
git_ push -q --force "$remote" gh-pages
echo "gh-pages updated: $action $folder"
