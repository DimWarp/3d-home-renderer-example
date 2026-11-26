#!/usr/bin/env sh
# 启动示例工程：装依赖 → 构建库 → 起 dev server
#
#   ./start.sh              普通启动
#   ./start.sh --no-build   跳过库构建（库没改过时更快）
#   ./start.sh --rebuild    强制重装依赖
#
# 库是通过 file: 链接进来的，示例消费的是它的 dist/，所以改完库源码必须重新构建。
set -eu
cd "$(dirname "$0")"

LIB_DIR="../3d-home-renderer"
PORT=5178

say() { printf '%s\n' "$*"; }
die() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

BUILD=1
REINSTALL=0
for arg in "$@"; do
  case "$arg" in
    --no-build) BUILD=0 ;;
    --rebuild)  REINSTALL=1 ;;
    -h|--help)  sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "未知参数：$arg（试 --help）" ;;
  esac
done

command -v node >/dev/null 2>&1 || die "找不到 node，请先安装 Node.js 18 或更高版本"
command -v npm  >/dev/null 2>&1 || die "找不到 npm"

NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 18 ] || die "Node 版本过低（当前 $(node -v)），需要 18+"

# ── 1. 依赖 ──────────────────────────────────────────────
if [ "$REINSTALL" = 1 ] || [ ! -d node_modules/vite ]; then
  say "→ 安装示例依赖…"
  npm install --no-audit --no-fund
fi

[ -d "$LIB_DIR" ] || die "找不到库仓库 $LIB_DIR —— 两个仓库需要并排放在同一目录下"

if [ "$REINSTALL" = 1 ] || [ ! -d "$LIB_DIR/node_modules/typescript" ]; then
  say "→ 安装库依赖…"
  ( cd "$LIB_DIR" && npm install --no-audit --no-fund )
fi

# ── 2. 构建库 ────────────────────────────────────────────
if [ "$BUILD" = 1 ]; then
  say "→ 构建库（示例读的是 dist/，不是源码）…"
  ( cd "$LIB_DIR" && npm run build --silent ) || die "库构建失败，先单独跑一次 npm run build 看报错"
fi

[ -f "$LIB_DIR/dist/index.js" ] || die "库没有构建产物 $LIB_DIR/dist/index.js"

# ── 3. 起服务 ────────────────────────────────────────────
say ""
say "  示例地址   http://localhost:$PORT/pages/interior.html"
say "  参考场景   http://localhost:$PORT/legacy/scene.html"
say ""
say "  诊断参数   ?lights=sun   只看太阳       ?noenv=1   关环境光"
say "             ?noshadow=1   关阴影         ?lights=sun&noenv=1   最干净的窗棂影子"
say ""
say "  改库源码后需要重新构建：cd $LIB_DIR && npm run dev:lib   （watch 模式）"
say ""

exec npx vite --port "$PORT" --strictPort
