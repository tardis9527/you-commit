#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd -- "$root"
state="$root/.deploy"
env_file="${YOUCOMMIT_ENV_FILE:-$root/.env.production}"
project="${YOUCOMMIT_PROJECT_NAME:-${COMPOSE_PROJECT_NAME:-${root##*/}}}"
service=api
stage='验证部署前提'
cutover=0

log() { printf '%s\n' "$*"; }
fail() { log "部署失败（$stage）：$*" >&2; exit 1; }

verify_api() {
  local published port code
  published="$("$@" port "$service" 19728 2>/dev/null)" || return 1
  port="${published##*:}"
  [[ "$port" =~ ^[0-9]+$ ]] || return 1
  code="$(curl --noproxy '*' --silent --max-time 8 --output /dev/null --write-out '%{http_code}' \
    "http://127.0.0.1:$port/api/health")" || return 1
  [[ "$code" == 200 ]] || return 1
  # An empty quota query must fail validation before looking up any service key.
  code="$(curl --noproxy '*' --silent --max-time 8 --output /dev/null --write-out '%{http_code}' \
    "http://127.0.0.1:$port/api/quota")" || return 1
  [[ "$code" == 400 ]]
}

recover() {
  if [[ -z "${active_dir:-}" || ! -r "$active_dir/compose.json" ]]; then
    log '没有已验证的上一版部署快照。请按生产部署文档恢复。' >&2
    return 1
  fi
  log '正在恢复上次验证成功的 API 容器…' >&2
  local rollback=(docker compose --project-directory "$root" -p "$project" --env-file /dev/null -f "$active_dir/compose.json")
  if "${rollback[@]}" up -d --no-build --wait --wait-timeout 90 "$service" >/dev/null 2>&1 && verify_api "${rollback[@]}"; then
    log '上一版 API 已恢复并通过健康检查。' >&2
  else
    log '自动恢复未通过健康检查。请按生产部署文档使用上一版快照排查。' >&2
    return 1
  fi
}

on_exit() {
  local status=$?
  trap - EXIT
  if (( status != 0 && cutover )); then recover || true; fi
  exit "$status"
}
trap on_exit EXIT
trap 'fail "命令执行失败，请检查所示阶段。"' ERR
trap 'fail "部署被中断。"' INT TERM

[[ $# -eq 0 ]] || fail '请直接运行 scripts/deploy.sh。'
for tool in git docker curl flock sha256sum; do
  command -v "$tool" >/dev/null || fail "缺少依赖 $tool。"
done
[[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || fail 'Compose 项目名无效，请设置 YOUCOMMIT_PROJECT_NAME。'
[[ "$env_file" = /* ]] || env_file="$root/$env_file"
[[ -f "$env_file" && -r "$env_file" ]] || fail '找不到可读的 .env.production 或 YOUCOMMIT_ENV_FILE。'
docker info >/dev/null 2>&1 || fail '无法连接 Docker 服务。'
docker compose version >/dev/null 2>&1 || fail '需要 Docker Compose v2。'
config_help="$(docker compose config --help 2>/dev/null)"
up_help="$(docker compose up --help 2>/dev/null)"
[[ "$config_help" == *--no-env-resolution* && "$up_help" == *--wait-timeout* ]] || fail '请升级 Docker Compose，当前版本缺少部署所需选项。'

stage='获取部署锁'
mkdir -p -- "$state/releases"
exec 9>"$state/deploy.lock"
flock -n 9 || fail '另一个部署正在运行。'

stage='检查上一版恢复配置'
fingerprint() {
  local digest
  digest="$(sha256sum < "$1")" || return 1
  printf '%s\n' "${digest%% *}"
}
if [[ -e "$state/active.release" ]]; then
  active_tag="$(<"$state/active.release")"
  [[ "$active_tag" =~ ^[[:alnum:]_-]+$ ]] || fail '已验证版本记录无效。'
  active_dir="$state/releases/$active_tag"
  [[ -r "$active_dir/compose.json" ]] || fail '缺少上一版已验证的 Compose 快照。'
  [[ "$(<"$active_dir/project")" == "$project" ]] || fail 'Compose 项目名与上次部署不一致。'
  previous_env="$(<"$active_dir/env-path")"
  previous_sha="$(<"$active_dir/env-sha256")"
  [[ -r "$previous_env" && "$(fingerprint "$previous_env")" == "$previous_sha" ]] || \
    fail '上一版生产配置已改变。请恢复其原文件，再通过 YOUCOMMIT_ENV_FILE 指定新版本配置。'
fi
expected_env="$(fingerprint "$env_file")"

stage='校验当前生产 Compose 配置'
compose=(docker compose --project-directory "$root" -p "$project" --env-file "$env_file" -f "$root/docker-compose.production.yml")
YOUCOMMIT_IMAGE_TAG=preflight YOUCOMMIT_ENV_FILE="$env_file" "${compose[@]}" config --quiet >/dev/null 2>&1 || \
  fail '生产 Compose 配置无效，请检查环境文件和宿主机端口。'

stage='快进更新代码'
[[ -z "$(git status --porcelain)" ]] || fail '生产检出的 Git 工作区必须干净。'
branch="$(git symbolic-ref -q --short HEAD)" || fail '生产 checkout 必须位于分支。'
upstream="$(git rev-parse --symbolic-full-name '@{upstream}' 2>/dev/null)" || fail '当前分支没有 upstream。'
remote="$(git config --get "branch.$branch.remote")" || fail '无法识别 upstream remote。'
git fetch "$remote" >/dev/null 2>&1 || fail '无法抓取 upstream。'
git merge-base --is-ancestor HEAD "$upstream" || fail '本地分支无法快进到 upstream。'
git merge --ff-only "$upstream" >/dev/null 2>&1 || fail '快进更新失败。'

revision="$(git rev-parse --short=12 HEAD)"
YOUCOMMIT_IMAGE_TAG="$(date -u +%Y%m%dT%H%M%SZ)-$revision-$$"
YOUCOMMIT_ENV_FILE="$env_file"
export YOUCOMMIT_IMAGE_TAG YOUCOMMIT_ENV_FILE
release_dir="$state/releases/$YOUCOMMIT_IMAGE_TAG"

stage='校验生产 Compose 配置'
"${compose[@]}" config --quiet >/dev/null 2>&1 || fail '生产 Compose 配置无效，请检查环境文件和宿主机端口。'
stage='构建生产镜像'
log "正在构建镜像 $YOUCOMMIT_IMAGE_TAG…"
"${compose[@]}" build "$service" >/dev/null 2>&1 || fail '镜像构建失败，原容器继续运行。可在服务器上单独执行 Compose build 检查。'

stage='核对数据库迁移计划'
"${compose[@]}" run --rm --no-deps -T "$service" node dist/database/migrate.js --plan 2>/dev/null || fail '无法生成迁移计划。'
stage='执行数据库迁移'
"${compose[@]}" run --rm --no-deps -T "$service" node dist/database/migrate.js 2>/dev/null || fail '迁移失败，原容器继续运行。'
stage='只读验证数据库'
"${compose[@]}" run --rm --no-deps -T "$service" node dist/database/migrate.js --check 2>/dev/null || fail '数据库验证失败，原容器继续运行。'

stage='保存待切换的 Compose 快照'
[[ "$(fingerprint "$env_file")" == "$expected_env" ]] || fail '本次环境文件在部署中发生更改。'
if [[ -n "${previous_env:-}" ]]; then
  [[ -r "$previous_env" && "$(fingerprint "$previous_env")" == "$previous_sha" ]] || fail '上一版生产配置在部署中发生更改。'
fi
mkdir -- "$release_dir"
"${compose[@]}" config --no-env-resolution --format json >"$release_dir/compose.json" 2>/dev/null || fail '无法生成不含环境文件内容的 Compose 快照。'
printf '%s\n' "$env_file" >"$release_dir/env-path"
printf '%s\n' "$expected_env" >"$release_dir/env-sha256"
printf '%s\n' "$project" >"$release_dir/project"
printf '%s\n' "$YOUCOMMIT_IMAGE_TAG" >"$release_dir/version"

stage='切换容器并等待健康'
cutover=1
"${compose[@]}" up -d --no-build --wait --wait-timeout 90 "$service" >/dev/null 2>&1 || fail '新容器启动失败或未通过健康检查。'
stage='验证发布后的 API'
verify_api "${compose[@]}" || fail '宿主机端口健康检查或无凭据 API 校验失败。'

stage='保存成功版本'
if [[ -n "${active_dir:-}" ]]; then
  cp -- "$active_dir/compose.json" "$state/previous.compose.json"
  cp -- "$active_dir/version" "$state/previous.version"
fi
cp -- "$release_dir/compose.json" "$state/active.compose.json.next"
cp -- "$release_dir/version" "$state/active.version.next"
mv -f -- "$state/active.compose.json.next" "$state/active.compose.json"
mv -f -- "$state/active.version.next" "$state/active.version"
cp -- "$release_dir/version" "$state/active.release.next"
mv -f -- "$state/active.release.next" "$state/active.release"
cutover=0
log "部署成功：$YOUCOMMIT_IMAGE_TAG"
