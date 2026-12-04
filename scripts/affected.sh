#!/usr/bin/env bash
# main から変わったパッケージ（と、それに依存するパッケージ）だけでスクリプトを実行する。
# パッケージ外（ルート設定・lockfile など）が変わっていたら全部実行する。
set -euo pipefail
script="$1"
base="${BASE_REF:-origin/main}"
changed="$(git diff --name-only "$(git merge-base "$base" HEAD)" HEAD; git diff --name-only HEAD)"
if echo "$changed" | grep -qvE '^(apps|packages)/|^docs/|^$|\.md$'; then
  echo "パッケージ外の変更あり：全パッケージで $script を実行"
  exec pnpm -r "$script"
fi
exec pnpm --filter "...[$base]" "$script"
