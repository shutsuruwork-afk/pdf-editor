#!/usr/bin/env bash
# main から変わったパッケージ（と、それに依存するパッケージ）だけでスクリプトを実行する。
# パッケージ外（ルート設定・lockfile など）が変わっていたら全部実行する。
#
# 変わったパッケージは git diff から自分で出す。pnpm の --filter "...[ref]" は .git を
# ディレクトリとしてしか探さず、追加の作業場所（git worktree、.git がファイル）では
# 変更があっても0件になって、何も検査せずに成功で終わっていたため（2026-12-15）。
set -euo pipefail
script="$1"
base="${BASE_REF:-origin/main}"
changed="$(
  git diff --name-only "$(git merge-base "$base" HEAD)" HEAD
  git diff --name-only HEAD
  git ls-files --others --exclude-standard
)"
changed="$(printf '%s\n' "$changed" | sed '/^$/d' | sort -u)"

if printf '%s\n' "$changed" | grep -qvE '^(apps|packages)/|^docs/|^$|\.md$'; then
  echo "パッケージ外の変更あり：全パッケージで $script を実行"
  exec pnpm -r "$script"
fi

# apps/<名前>/… と packages/<名前>/… から、変わったパッケージのディレクトリを出す
dirs="$(printf '%s\n' "$changed" | grep -E '^(apps|packages)/[^/]+/' | cut -d/ -f1-2 | sort -u || true)"
if [ -z "$dirs" ]; then
  echo "パッケージの変更なし（docs・.md だけ）：$script は実行しない"
  exit 0
fi

filters=()
for d in $dirs; do
  if [ ! -f "$d/package.json" ]; then
    # パッケージが消えた・作りかけなど。絞り込めないので全部実行する
    echo "$d に package.json がない：全パッケージで $script を実行"
    exec pnpm -r "$script"
  fi
  filters+=(--filter "...{./$d}")
done
echo "変わったパッケージ：$(echo $dirs)（とそれに依存するもの）で $script を実行"
# 変更があるのに対象が0件なら、成功にせず失敗させる
exec pnpm --fail-if-no-match "${filters[@]}" "$script"
