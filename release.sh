#!/usr/bin/env bash
# dsh-commit-plugin 一键发布脚本。
#
# 用法:
#   ./release.sh                # 完整流程: 检查 -> 测试 -> npm publish -> 打 tag -> 推送
#   ./release.sh --otp 123456   # 账号开了 2FA 时带一次性验证码发布 (验证码 6 位)
#   ./release.sh --skip-tests   # 跳过 npm test (不推荐)
#   ./release.sh --dry-run      # 只跑检查并预览打包内容, 不发布、不打 tag、不推送
#   NPM_REGISTRY=https://registry.npmjs.org/ ./release.sh   # 换发布目标 registry (默认 npmjs)
#
# 发布前提 (仓库约定):
#   1. CHANGELOG.md 的 [未发布] 段已改名为 ## [x.y.z] - YYYY-MM-DD;
#   2. package.json 的 version 与之一致, ROADMAP.md 对应里程碑已标注已发布;
#   3. 发版改动已提交, 已跟踪文件无未提交改动。
#
# 发布目标 registry 默认是 npmjs, 与本机 ~/.npmrc 无关: 国内常用 npmmirror 只做只读同步,
# 发上去不会出现在 npmjs, 且镜像有延迟会让重发检查失效。
#
# 未登录 npm 时脚本会自动执行 npm login --registry <registry>; --dry-run 只预览, 不强制登录。
set -euo pipefail
cd "$(dirname "$0")"

info() { echo "==> $*"; }
die()  { echo "错误: $*" >&2; exit 1; }

# ---------- 参数 ----------
OTP_ARG=""
SKIP_TESTS=0
DRY_RUN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --otp)       [[ $# -ge 2 ]] || die "--otp 需要一个 6 位验证码"; OTP_ARG="$2"; shift 2 ;;
    --otp=*)     OTP_ARG="${1#*=}"; shift ;;
    --skip-tests) SKIP_TESTS=1; shift ;;
    --dry-run)   DRY_RUN=1; shift ;;
    -h|--help)   sed -n '2,/^set -euo pipefail$/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)           die "未知参数: $1 (用 ./release.sh --help 查看用法)" ;;
  esac
done

# ---------- 环境与版本 ----------
command -v git  >/dev/null || die "找不到 git"
command -v npm  >/dev/null || die "找不到 npm"
command -v node >/dev/null || die "找不到 node"

VERSION="$(node -p 'require("./package.json").version')"
[[ -n "$VERSION" ]] || die "读不到 package.json 的 version"

# 发布目标 registry: 不跟随 ~/.npmrc, 避免把包发到只读镜像上。
REGISTRY="${NPM_REGISTRY:-https://registry.npmjs.org/}"

# ~/.npm/_cacache 里可能有 root 属主的残留文件导致 EPERM, 用临时缓存目录绕开。
NPM_CACHE="$(mktemp -d "${TMPDIR:-/tmp}/dsh-npm-cache.XXXXXX")"
trap 'rm -rf "$NPM_CACHE"' EXIT
export npm_config_cache="$NPM_CACHE"

# ---------- 检查 1: 工作区干净 ----------
git update-index -q --refresh
if ! git diff --quiet HEAD --; then
  die "工作区有未提交的改动, 请先提交 (或 stash) 后再发布"
fi
if [[ -n "$(git ls-files --others --exclude-standard)" ]]; then
  echo "警告: 工作区有未跟踪的文件, 不影响发布产物 (files 白名单会过滤), 但别忘了提交" >&2
fi

# ---------- 检查 2: CHANGELOG / ROADMAP 与本版本一致 ----------
grep -Eq "^## \[${VERSION}\] - [0-9]{4}-[0-9]{2}-[0-9]{2}$" CHANGELOG.md \
  || die "CHANGELOG.md 没有 '## [${VERSION}] - YYYY-MM-DD' 段落, 先按约定完成发版改名"
if ! grep -Eq "^## ${VERSION} .*已发布" ROADMAP.md; then
  echo "警告: ROADMAP.md 的 ${VERSION} 里程碑标题还没标注已发布 (不阻塞)" >&2
fi

# ---------- 检查 3: 登录身份与版本未被占用 ----------
# 未登录时直接进入 npm 自己的登录流程, 不再让用户退出脚本手动执行。
if ! WHOAMI="$(npm whoami --registry "$REGISTRY" 2>/dev/null)"; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    WHOAMI="未登录"
    echo "警告: npm 未登录 ${REGISTRY}; --dry-run 不发布, 跳过登录" >&2
  else
    [[ -t 0 ]] || die "npm 未登录, 且当前不是交互式终端, 无法自动登录; 先执行: npm login --registry $REGISTRY"
    info "npm 未登录 ${REGISTRY}, 自动执行登录流程…"
    npm login --registry "$REGISTRY" \
      || die "npm 登录失败或已取消; 重试: npm login --registry $REGISTRY"
    WHOAMI="$(npm whoami --registry "$REGISTRY" 2>/dev/null)" \
      || die "npm 登录后仍无法确认身份; 检查 ${REGISTRY} 的连通性或重新运行"
    info "登录成功: ${WHOAMI}"
  fi
fi
if npm view "dsh-commit-plugin@${VERSION}" version --registry "$REGISTRY" >/dev/null 2>&1; then
  die "${REGISTRY} 上已存在 ${VERSION}, 版本号不能重复发布 (先 bump 版本)"
fi
info "检查通过: ${VERSION} 未发布过 · npm 身份 ${WHOAMI} · ${REGISTRY}"

# ---------- 检查 4: 测试 ----------
if [[ "$SKIP_TESTS" -eq 1 ]]; then
  echo "警告: 已跳过 npm test" >&2
else
  # 测试自身输出较啰嗦, 收进日志文件; 失败时贴出末尾并保留完整日志。
  TEST_LOG="${TMPDIR:-/tmp}/dsh-release-test.log"
  if ! npm test >"$TEST_LOG" 2>&1; then
    echo "npm test 失败, 输出末尾:" >&2
    tail -25 "$TEST_LOG" >&2
    die "测试未通过, 完整日志: $TEST_LOG"
  fi
  info "npm test 通过"
fi

# ---------- 预览/发布 ----------
if [[ "$DRY_RUN" -eq 1 ]]; then
  PACK="$(npm pack --dry-run 2>&1 | awk -F': ' '/package size/ {s=$2} /total files/ {f=$2} END {print s "|" f}')"
  info "dry-run: ${PACK%%|*}, ${PACK##*|} 个文件; 未发布、未打 tag、未推送"
  exit 0
fi

if [[ -n "$OTP_ARG" ]]; then
  npm publish --registry "$REGISTRY" --otp "$OTP_ARG"
else
  npm publish --registry "$REGISTRY"
fi

# ---------- 打 tag 并推送 (沿用 <版本>-release 惯例) ----------
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
[[ "$BRANCH" != "HEAD" ]] || die "当前处于 detached HEAD, 无法推送分支; 请先切到分支再重跑 (包已发布, tag 可手动补)"
TAG="${VERSION}-release"
if git rev-parse -q --verify "refs/tags/${TAG}" >/dev/null; then
  echo "警告: 本地已存在 tag ${TAG}, 跳过创建" >&2
else
  git tag -a "$TAG" -m "release ${VERSION}"
fi

REMOTE="origin"
git remote | grep -qx "github" && REMOTE="github"
git push "$REMOTE" "HEAD:${BRANCH}"
git push "$REMOTE" "$TAG"

info "发布完成: ${VERSION} · tag ${TAG} · ${REMOTE}/${BRANCH}"
