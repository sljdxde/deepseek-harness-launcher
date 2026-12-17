#!/bin/zsh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# 前置自检：本脚本的源码不变量检查全部走 ripgrep，缺它时 zsh 只报
# 「command not found: rg」然后立刻退出——看起来像测试挂了，实际是工具链缺件。
# CI 用 brew 装 ripgrep，开发机通常没有；但 harness 自带一份，先回退到它，
# 真找不到再给一句能照做的提示（否则每次都要手工往 PATH 里加）。
if ! command -v rg >/dev/null 2>&1; then
  for candidate in ~/.dsh/runtime/node_modules/@vscode/ripgrep-*/bin/rg(N); do
    if [[ -x $candidate ]]; then
      path=(${candidate:h} $path); export PATH
      print "回归：使用 harness 自带的 ripgrep（$candidate）"
      break
    fi
  done
fi
if ! command -v rg >/dev/null 2>&1; then
  print -u2 "缺少 ripgrep：回归里的源码不变量检查依赖它（macOS: brew install ripgrep）"
  exit 127
fi

# 参数：默认全量回归；--fast 跳过打包（universal 构建、安装器、DMG），只跑断言。
# 迭代单条测试用 scripts/test-one.sh <suite>，别为此整跑一遍。
FAST=0
for arg in "$@"; do
  case $arg in
    --fast) FAST=1 ;;
    -h|--help)
      print "用法：scripts/test.sh [--fast]"
      print "  --fast  跳过打包三件套（universal 构建 / 安装器 / DMG），只跑断言"
      exit 0 ;;
    *)
      print -u2 "未知参数：$arg（唯一支持的参数是 --fast）"
      exit 2 ;;
  esac
done
node --check "$ROOT/Plugins/DSHArchiveManager/lib/index.js"
node --check "$ROOT/Plugins/DSHArchiveManager/client/client.js"
node --test "$ROOT/Plugins/DSHArchiveManager/test/running-session-ids.test.js"
node --test "$ROOT/Plugins/DSHArchiveManager/test/legacy-session-headers.test.js"
node --test "$ROOT/Plugins/DSHArchiveManager/test/workspace-auto-archive.test.js"
node --test "$ROOT/Plugins/DSHArchiveManager/test/health-route.test.js"
# 归档管理服务端全分支场景 + 客户端面板渲染（假 fetch / 极简 React，不发真实请求）。
node --test "$ROOT/Plugins/DSHArchiveManager/test/archive-manager.test.js"
node --test "$ROOT/Plugins/DSHArchiveManager/test/client-render.test.js"
rg -q 'patchWorkspaceDeleteForAutoArchive' "$ROOT/Plugins/DSHArchiveManager/lib/index.js"
node --check "$ROOT/Plugins/DSHSessionNotify/lib/index.js"
node --check "$ROOT/Plugins/DSHSessionNotify/client/client.js"
node --test "$ROOT/Plugins/DSHSessionNotify/test/session-notify.test.js"
node --test "$ROOT/Plugins/DSHSessionNotify/test/client.test.js"
node --check "$ROOT/Plugins/DSHInterruptedDot/lib/index.js"
node --check "$ROOT/Plugins/DSHInterruptedDot/client/client.js"
node --test "$ROOT/Plugins/DSHInterruptedDot/test/host.test.js" "$ROOT/Plugins/DSHInterruptedDot/test/client.test.js"
# 真实浏览器端到端：后台 Chrome 页面不得抢「打开会话」命令（无 Playwright 时自动 SKIP）。
node "$ROOT/scripts/test-session-jump-browser.mjs"
if rg -q 'stopRunningAgents|需要二次确认删除|只能删除已归档' "$ROOT/Plugins/DSHArchiveManager/lib/index.js"; then
  echo "archive deletion must not perform runtime or archive-state validation" >&2
  exit 1
fi
rg -Fq 'body: JSON.stringify({ sessionIds: confirmIds })' "$ROOT/Plugins/DSHArchiveManager/client/client.js"
node --check "$ROOT/Plugins/DSHPluginManager/lib/index.js"
node --check "$ROOT/Plugins/DSHPluginManager/client/client.js"
node --test "$ROOT/Plugins/DSHPluginManager/test/plugin-manager.test.js"
node --test "$ROOT/Plugins/DSHPluginManager/test/client-toasts.test.js"
node --test "$ROOT/Plugins/DSHPluginManager/test/client-updates.test.js"
# 客户端 UI 渲染冒烟：纯函数测不到的组件接线（工具栏/行内标记/批量轮询/多选/降级）。
node "$ROOT/Plugins/DSHPluginManager/test/client-render.smoke.mjs"
node --test "$ROOT/Plugins/DSHPluginManager/test/plugin-manager.integration.test.js"
# 插件停用/启用：行 id 发现 → patch 文本渲染 → 状态写入/启用移除 → 去重/不可停用过滤。
node --test "$ROOT/Plugins/DSHPluginManager/test/plugin-disabled.test.js"
node --test "$ROOT/Plugins/DSHPluginManager/test/plugin-updates.test.js"
# 安装前的源码 import 校验（残缺克隆不许换掉能用版本）。
node --test "$ROOT/Plugins/DSHPluginManager/test/plugin-source-imports.test.js"
# 插件写操作的安全网：装坏要撤销、回滚不许吞错、必需组件不许被拆。
node --test "$ROOT/Plugins/DSHPluginManager/test/plugin-mutation-safety.test.js"
# 插件 peer 区间语义，以及「兼容性门禁已移除」的回归保护。
node --test "$ROOT/Plugins/DSHPluginManager/test/plugin-peer-compat.test.js"
# 多插件源（sources.json / index.json / 聚合去重 / 异步刷新进度）+ 国内加速映射。
node --test "$ROOT/Plugins/DSHPluginManager/test/plugin-sources.test.js"
# 覆盖率补测：下面几个文件把 lib/index.js、lib/atomic.js、lib/operations.js
# 与 client/client.js 的分支走到 100%（门禁见脚本末尾）。
node --test "$ROOT/Plugins/DSHPluginManager/test/coverage-a-install.test.js"
node --test "$ROOT/Plugins/DSHPluginManager/test/coverage-b-update.test.js"
node --test "$ROOT/Plugins/DSHPluginManager/test/coverage-c-market.test.js"
node --test "$ROOT/Plugins/DSHPluginManager/test/coverage-d-routes.test.js"
node --test "$ROOT/Plugins/DSHPluginManager/test/coverage-e-atomic.test.js"
node --test "$ROOT/Plugins/DSHPluginManager/test/coverage-f-operations.test.js"
node --test "$ROOT/Plugins/DSHPluginManager/test/coverage-g-client.test.js"
node --test "$ROOT/Plugins/DSHPluginManager/test/coverage-h-gaps.test.js"
node --test "$ROOT/Plugins/DSHPluginManager/test/client-pure.test.js"
# 国内加速独立插件：镜像规则表、URL 映射、开关状态路由（临时 DSH_HOME）。
node --check "$ROOT/Plugins/DSHChinaMirror/lib/index.js"
node --test "$ROOT/Plugins/DSHChinaMirror/test/host.test.js"
if rg -q 'npx |git clone|github.com' "$ROOT/Plugins/DSHPluginManager/lib/index.js" >/dev/null && ! rg -q 'installCandidates|git\+' "$ROOT/Plugins/DSHPluginManager/lib/index.js"; then
  echo "plugin manager must expose npm-first / git-fallback install candidates" >&2
  exit 1
fi
rg -q 'dsh-plugin-manager' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -q 'sidebar.footer.action' "$ROOT/Plugins/DSHPluginManager/client/client.js"
# 插件版本检测与更新：双源判定、老克隆补标记、按来源分派更新动作、后台检测开关。
rg -q 'comparePluginVersions' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -q 'classifyPluginSource' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -q 'decidePluginUpdate' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq '.dsh-source.json' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'readRepositoryHint' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'GIT_TERMINAL_PROMPT' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq "'/dsh-plugin-manager/updates'" "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq "'/dsh-plugin-manager/update-many'" "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq '/dsh-plugin-manager/updates' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq 'update-many' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq '/dsh-plugin-manager/updates' "$ROOT/Sources/main.swift"
rg -Fq 'autoCheckPluginUpdates' "$ROOT/Sources/UpdateSupport.swift" "$ROOT/Sources/SettingsWindowController.swift" "$ROOT/Sources/main.swift"
rg -Fq 'decidePluginUpdate' "$ROOT/Plugins/DSHPluginManager/test/plugin-updates.test.js"
# 「忽略这个版本」：服务端记录 + 两个接口，客户端行内/批量入口，且不把忽略写进检测缓存。
rg -Fq "'/dsh-plugin-manager/ignore'" "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq "'/dsh-plugin-manager/unignore'" "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'isUpdateIgnored' "$ROOT/Plugins/DSHPluginManager/lib/index.js" "$ROOT/Plugins/DSHPluginManager/test/plugin-updates.test.js"
rg -Fq '/dsh-plugin-manager/ignore' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq '/dsh-plugin-manager/unignore' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq 'ignorableEntries' "$ROOT/Plugins/DSHPluginManager/test/client-updates.test.js"
# 插件停用/启用：服务端接口、状态文件与启动器读取链路必须都在。
rg -Fq "'/dsh-plugin-manager/disabled'" "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq "'/dsh-plugin-manager/set-disabled'" "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq '/dsh-plugin-manager/disabled' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq '/dsh-plugin-manager/set-disabled' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq 'setPluginDisabled' "$ROOT/Plugins/DSHPluginManager/lib/index.js" "$ROOT/Plugins/DSHPluginManager/test/plugin-disabled.test.js"
rg -Fq 'parseDumpConfigRows' "$ROOT/Plugins/DSHPluginManager/lib/index.js" "$ROOT/Plugins/DSHPluginManager/test/plugin-disabled.test.js"
rg -Fq 'renderDisabledPatch' "$ROOT/Plugins/DSHPluginManager/lib/index.js" "$ROOT/Plugins/DSHPluginManager/test/plugin-disabled.test.js"
# 场景 12：停用开关、失败回滚与重启确认在渲染冒烟里必须真的接线。
rg -Fq '场景12（插件停用/启用开关' "$ROOT/Plugins/DSHPluginManager/test/client-render.smoke.mjs"
# peer 区间工具仍保留（仅供语义单测复用），但主流程不再拿它们做兼容性判定。
rg -Fq 'readInstalledPeerDependencies' "$ROOT/Plugins/DSHPluginManager/lib/index.js" "$ROOT/Plugins/DSHPluginManager/test/plugin-peer-compat.test.js"
# 客户端更新 UI 的纯函数（多选/框选/角标/进度/批量 toast）必须有单测。
rg -Fq 'bandSelection' "$ROOT/Plugins/DSHPluginManager/test/client-updates.test.js"
rg -Fq 'rangeSelection' "$ROOT/Plugins/DSHPluginManager/test/client-updates.test.js"
rg -Fq 'updatesBadgeText' "$ROOT/Plugins/DSHPluginManager/test/client-updates.test.js"
rg -Fq 'batchToast' "$ROOT/Plugins/DSHPluginManager/test/client-updates.test.js"
rg -Fq 'progressStepText' "$ROOT/Plugins/DSHPluginManager/test/client-updates.test.js"
# macOS 面板入口：sidebar.panellist（dsh 的「更多」菜单），常驻面板由 OPEN_EVENT 打开；
# 旧的 sidebar.footer.action 单独入口已随 Windows 版合并移除（footer 三个入口太挤）。
rg -q "sidebar.panellist" "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -q "dsh-plugin-manager:open" "$ROOT/Plugins/DSHPluginManager/client/client.js"
# 侧边栏底部动作：宿主把该 slot 渲染成 Settings 旁边的一行 nowrap flex，
# 两个占位者都声称整行宽，第二个就会被排到侧边栏右边缘之外（DOM 里存在、
# 屏幕上看不见）。因此每个动作自己占一整行（容器 wrap + flex:0 0 100%），
# 折叠态（56px 竖栏）退回 36px 圆形图标按钮。
# 通过 slot 标记的 :has() 命中容器，不得依赖宿主 CSS-module 的哈希类名。
for client in "$ROOT/Plugins/DSHArchiveManager/client/client.js" "$ROOT/Plugins/DSHPluginManager/client/client.js"; do
  rg -Fq "div:has(> [data-slot='sidebar.footer.action']){flex-wrap:wrap}" "$client"
  rg -Fq 'flex:0 0 100%' "$client"
  rg -q '\-rail\{' "$client"
done
if rg -q '\[class\$="_footerActions"\]' "$ROOT/Plugins/DSHArchiveManager/client/client.js" "$ROOT/Plugins/DSHPluginManager/client/client.js"; then
  echo "sidebar footer layout must not patch the shell's hashed CSS-module class" >&2
  exit 1
fi
# 竖栏里只显示图标，且只在明确的 wide === false 时切换（折叠动画期间保持宽行）。
rg -Fq "const rail = wide === false" "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq "rail ? 'dsh-pm-trigger dsh-pm-trigger-rail' : 'dsh-pm-trigger'" "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq '!rail && h' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq "wide === false ? 'dsh-archive-trigger dsh-archive-trigger-rail' : 'dsh-archive-trigger'" "$ROOT/Plugins/DSHArchiveManager/client/client.js"
# 分类条（v3）：带数量的分段胶囊 + 「更多分类」原位展开 + 分类视图（查看全部）。
# 旧的「更多分类…」下拉已删除，不许回来（用户明确嫌丑）。
if rg -Fq "h('option', { value: 'all' }, '全部分类')" "$ROOT/Plugins/DSHPluginManager/client/client.js"; then
  echo "分类筛选不许退回下拉（v3 用分段胶囊 + 原位展开）" >&2
  exit 1
fi
rg -Fq 'dsh-pm-seg' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq 'openMarketDrilldown(setCategory)(active ? ' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq 'dsh-pm-sec2' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq 'dsh-pm-crumbs' "$ROOT/Plugins/DSHPluginManager/client/client.js"
# 方案 D 改版后分类胶囊不再按分类派生 hue（原型没有 hue 配色），选中态统一用 accent；
# 这里改守新的实现口径，避免守卫停留在旧类名上、把每次回归都卡在同一行。
rg -Fq "dsh-pm-seg\${active ? ' on' : ''}" "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq '.dsh-pm-seg.on{' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq '场景10（分类条：折叠/展开/分类视图/返回）' "$ROOT/Plugins/DSHPluginManager/test/client-render.smoke.mjs"
rg -Fq '场景16（分区查看全部 → 分类视图 + 分页）' "$ROOT/Plugins/DSHPluginManager/test/client-render.smoke.mjs"
rg -Fq '场景17（全屏切换）' "$ROOT/Plugins/DSHPluginManager/test/client-render.smoke.mjs"
rg -Fq '场景18（描述找插件：模型挑选 + 降级标注）' "$ROOT/Plugins/DSHPluginManager/test/client-render.smoke.mjs"
# 分类条已归并成 6 组（用户明确不要那么多分类，也不要横向展开）。
rg -Fq 'MARKET_GROUPS' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'marketGroupOf' "$ROOT/Plugins/DSHPluginManager/lib/index.js" "$ROOT/Plugins/DSHPluginManager/test/plugin-sources.test.js"
# 分类条：原始分类折叠（前 8 平铺 + 「全部 N 类」按钮），但下拉必须保持删除。
rg -Fq 'dsh-pm-seg more' "$ROOT/Plugins/DSHPluginManager/client/client.js"
# 展开态由容器上的 xp 类标记（方案 D 把「全部 N 类」原位换成全部分类 + 末尾收起）。
rg -Fq "dsh-pm-segs' + (catExpanded ? ' xp' : '')" "$ROOT/Plugins/DSHPluginManager/client/client.js"
# 展开后「全部 N 类」胶囊消失，收起入口是同一个分类条里的 xall 胶囊（文案「收起」）。
rg -Fq "'dsh-pm-seg xall'" "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq "'收起'" "$ROOT/Plugins/DSHPluginManager/client/client.js"
# 分类筛选参数：客户端必须用 category=（精确匹配原始分类），
# 不许再塞进 group=（服务端 group 只认 6 个分组 id，塞原始分类名会匹配不到
# 任何插件 → 用户报的现象：胶囊上写着「工作流 674」，点进去却是 0 个插件）。
if rg -Fq "['group', overrides" "$ROOT/Plugins/DSHPluginManager/client/client.js"; then
  echo "分类筛选不许用 group= 参数（那是服务端内部的分组 id）" >&2
  exit 1
fi
rg -Fq "['category', overrides.category ?? category]" "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq '分类筛选走 category= 参数' "$ROOT/Plugins/DSHPluginManager/test/client-render.smoke.mjs"
# 冒烟里的假服务端必须忠实复刻真实服务端语义（category= 精确分类），
# 否则它会替实现把「原始分类塞进 group=」这类错位掩盖成绿的。
rg -Fq "query.get('category')" "$ROOT/Plugins/DSHPluginManager/test/client-render.smoke.mjs"
rg -Fq 'keywordVariants' "$ROOT/Plugins/DSHPluginManager/lib/index.js" "$ROOT/Plugins/DSHPluginManager/test/plugin-sources.test.js"
# 描述找插件：本地预筛 + 模型挑选，上下文上限必须有守卫。
rg -Fq "'/dsh-plugin-manager/ai-search'" "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'AI_SEARCH_MAX_CANDIDATES' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'buildPluginSearchPrompt' "$ROOT/Plugins/DSHPluginManager/lib/index.js" "$ROOT/Plugins/DSHPluginManager/test/plugin-sources.test.js"
rg -Fq 'dsh-pm-ai-bar' "$ROOT/Plugins/DSHPluginManager/client/client.js"
# 检索走流式接口，UI 实时打印步骤与模型输出。
rg -Fq '/dsh-plugin-manager/ai-search/stream' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'searchPluginsByDescriptionStream' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'dsh-pm-ai-steps' "$ROOT/Plugins/DSHPluginManager/client/client.js"
# 全屏：面板可铺满窗口（顶栏按钮 + localStorage 记忆）。
rg -Fq 'dsh-pm-full' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq 'toggleFullscreen' "$ROOT/Plugins/DSHPluginManager/client/client.js"
# 发现页结构（v3）：本周推荐整行 → 双榜两列 → 分类条 → 分区（每区 6 张）。
rg -Fq 'dsh-pm-cols2' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq 'MARKET_SECTION_CARDS' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
# 市场刷新必须是**后台任务**：不得占用 busy（占 busy 会连关闭按钮一起锁住——用户
# 实测「刷新时点关闭关不上」），并且在途请求要单飞，避免关掉再开/多标签页并发
# 重建市场仓库（服务端会先 rm 再 clone，并发必然互相踩）。
rg -Fq "const closable = !busy || checking || updatingAll || busy === 'ignore'" "$ROOT/Plugins/DSHPluginManager/client/client.js"
if rg -q "setBusy\\('refresh'\\)|busy === 'refresh'" "$ROOT/Plugins/DSHPluginManager/client/client.js"; then
  echo "market refresh must be a background task, not a busy state (panel must stay closable mid-refresh)" >&2
  exit 1
fi
rg -Fq 'startMarketRefresh' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq 'createSingleFlight' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'createSingleFlight' "$ROOT/Plugins/DSHPluginManager/test/plugin-manager.test.js"
rg -q '/dsh-plugin-manager/installed' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -q '/dsh-plugin-manager/marketplace' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -q '/dsh-plugin-manager/install' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -q '/dsh-plugin-manager/uninstall' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
# 已安装列表排序：用户插件按「最近安装/更新」倒序在上、内置垫底、损坏最后。
# 不得退回按名字字母序（那样刚装的插件会掉到列表中间，用户找不到）。
rg -Fq 'compareInstalledPlugins' "$ROOT/Plugins/DSHPluginManager/lib/index.js" "$ROOT/Plugins/DSHPluginManager/test/plugin-manager.test.js"
rg -Fq 'pluginInstalledAtIso' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
if rg -Fq 'out.sort((a, b) => a.name.localeCompare(b.name))' "$ROOT/Plugins/DSHPluginManager/lib/index.js"; then
  echo "installed plugin list must sort by recency with bundled last, not by name" >&2
  exit 1
fi
rg -q '/dsh-plugin-manager/update' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -q 'cleanupPluginSources' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
# 本地开发目录的数据安全红线：自动更新绝不改 plugin-sources 之外的用户目录。
rg -q 'dev-linked' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
# 安装验收必须回读真实状态（pnpm 退出码 0 ≠ 装上了）。
rg -q '没有出现在 node_modules 里' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
# 批量更新遇本地开发链接插件：跳过并如实标注，不报「失败」。
rg -q 'isDevLinkedSource' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -q 'awesome-dsh-plugin' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -q 'ensurePnpmPath' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -q 'corepack' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -q 'pnpm-bin' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -q 'dsh-plugin-manager' "$ROOT/Plugins/DSHArchiveManager/cordis.patch.yml"
# 内存预算：最近会话与冷查询缓存必须有界，否则切过几个长会话就会把整份
# 事件日志和工具定义常驻在 Node 进程里。窗口数变化时同步更新补丁注释与测试。
rg -Fq 'recentViewLimit: 2' "$ROOT/Plugins/DSHArchiveManager/cordis.patch.yml"
rg -Fq 'preparedSessionCacheSize: 1' "$ROOT/Plugins/DSHArchiveManager/cordis.patch.yml"
# 会话完成通知插件随启动器打包，启动器仍轮询它的事件流来维护「未读会话数」：
# 这个数字驱动菜单栏角标与 Dock 数字（用户靠它知道任务完成）。侧栏红点不再由
# 启动器注入——展示归 DSH 自己，统计归启动器，两者不要混。
rg -q 'dsh-session-notify' "$ROOT/Plugins/DSHArchiveManager/cordis.patch.yml"
rg -Fq 'DSHSessionNotify' "$ROOT/scripts/build-app.sh" "$ROOT/scripts/build-universal.sh" "$ROOT/Sources/main.swift"
rg -Fq 'BundledPlugin(linkName: "dsh-session-notify", bundleMarker: "DSHSessionNotify", url: sessionNotifyPluginURL)' "$ROOT/Sources/main.swift"
rg -q '/dsh-session-notify/events' "$ROOT/Plugins/DSHSessionNotify/lib/index.js"
# 统计链路必须在：轮询 / 未读落盘 / 菜单栏角标 / Dock 数字 / 菜单区块一个都不能少。
rg -Fq '/dsh-session-notify/events?after=' "$ROOT/Sources/main.swift"
rg -Fq 'monitorSessionNotify' "$ROOT/Sources/main.swift"
rg -Fq 'SessionNotifyStore' "$ROOT/Sources/main.swift"
rg -Fq 'NSApp.dockTile.badgeLabel' "$ROOT/Sources/main.swift"
rg -Fq 'rebuildSessionNotifyMenuSection' "$ROOT/Sources/main.swift"
# 「完成提醒」的侧栏红点不要：统计只出数字（菜单栏 / Dock / 托盘 / 任务栏）。
# macOS 曾用注入脚本，Windows 曾用 launcher-config 开关，两条路都已删除。
# 注意区分：dsh-interrupted-dot 是把 DSH 自带的「已完成」点按异常结局染红
# （不新增第二个点），不在本守卫的范围里。
if rg -q 'dhl-completed-dot|sidebarCompletionScript|updateSidebarCompletionMarks|sidebarDots|completedIds|launcher-config' "$ROOT/Sources" "$ROOT/Plugins/DSHSessionNotify" "$ROOT/windows/internal/app" "$ROOT/windows/internal/assets/plugins/DSHSessionNotify"; then
  echo "启动器不得再往 Harness 侧栏注入红点（统计只出菜单栏/Dock/托盘/任务栏数字）" >&2
  exit 1
fi
# Windows 的完成统计链路必须在（与 macOS 同口径）：轮询 / 未读计数 / 任务栏数字。
rg -Fq 'startSessionMonitor' "$ROOT/windows/internal/app/controller.go"
rg -Fq 'sessionStore.UnreadCount()' "$ROOT/windows/internal/app/monitor.go"
rg -Fq 'setTaskbarBadge(unread)' "$ROOT/windows/internal/app/monitor.go"
# Windows 内置的异常结束状态点插件：资源列表 / 构建同步 / base patch 合成缺一不可。
rg -Fq 'DSHInterruptedDot' "$ROOT/windows/build.ps1" "$ROOT/windows/internal/assets/assets.go"
# 内置插件在面板里必须被认成 bundled（不参与更新检测、UI 不给卸载入口）。
rg -Fq "'DSHInterruptedDot'" "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'StagedBundledBasePatchFile' "$ROOT/windows/internal/pluginisolation/pluginisolation.go"
rg -Fq 'dsh-interrupted-dot' "$ROOT/Plugins/DSHInterruptedDot/cordis.patch.yml"
# 它是 Windows-only：写进共享 base patch 会让没有该包的 macOS 启动失败。
if rg -q 'dsh-interrupted-dot' "$ROOT/Plugins/DSHArchiveManager/cordis.patch.yml"; then
  echo "dsh-interrupted-dot 只能在 Windows 侧合成进 base patch，不能进 macOS 共享补丁" >&2
  exit 1
fi
# 提交的 Windows 内嵌副本必须与 Plugins/ 源一致（build.ps1 在构建时同步）。
# 但内嵌副本按发布口径**不含 test/**（build.ps1 复制后会删掉，见该脚本注释），
# 所以比对必须同样排除 test，否则这个守卫在源仓库有测试目录时永远红。
if ! diff -rq -x test "$ROOT/Plugins/DSHInterruptedDot" "$ROOT/windows/internal/assets/plugins/DSHInterruptedDot" >/dev/null; then
  echo "windows/internal/assets/plugins/DSHInterruptedDot 与 Plugins/DSHInterruptedDot 不同步" >&2
  exit 1
fi
# 国内加速独立插件（dsh-china-mirror）：资源列表 / 构建同步 / base patch 合成 /
# bundled 识别 / 与 Plugins/ 源一致，一条都不能少。
rg -Fq 'DSHChinaMirror' "$ROOT/windows/build.ps1" "$ROOT/windows/internal/assets/assets.go"
rg -Fq "'DSHChinaMirror'" "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'DSHChinaMirror' "$ROOT/windows/internal/pluginisolation/pluginisolation.go"
rg -Fq 'dsh-china-mirror' "$ROOT/Plugins/DSHChinaMirror/cordis.patch.yml"
# 它是 Windows-only：写进共享 base patch 会让没有该包的 macOS 启动失败。
if rg -q 'dsh-china-mirror' "$ROOT/Plugins/DSHArchiveManager/cordis.patch.yml"; then
  echo "dsh-china-mirror 只能在 Windows 侧合成进 base patch，不能进 macOS 共享补丁" >&2
  exit 1
fi
if ! diff -rq -x test "$ROOT/Plugins/DSHChinaMirror" "$ROOT/windows/internal/assets/plugins/DSHChinaMirror" >/dev/null; then
  echo "windows/internal/assets/plugins/DSHChinaMirror 与 Plugins/DSHChinaMirror 不同步" >&2
  exit 1
fi
if ! diff -rq -x test "$ROOT/Plugins/DSHUIEnhanced" "$ROOT/windows/internal/assets/plugins/DSHUIEnhanced" >/dev/null; then
  echo "windows/internal/assets/plugins/DSHUIEnhanced 与 Plugins/DSHUIEnhanced 不同步" >&2
  exit 1
fi
for plugin_file in DSHArchiveManager/cordis.patch.yml DSHPluginManager/lib/index.js; do
  cmp "$ROOT/Plugins/$plugin_file" "$ROOT/windows/internal/assets/plugins/$plugin_file"
done
# 插件管理器与镜像插件的耦合只允许「状态文件 + 规则表」这一条协议：
# 管理器读 /dsh-china-mirror/state 并用 table 做前缀替换，镜像插件不 import 管理器。
rg -Fq "'/dsh-china-mirror/state'" "$ROOT/Plugins/DSHPluginManager/lib/index.js" "$ROOT/Plugins/DSHChinaMirror/lib/index.js"
rg -Fq 'mirrorURLTable' "$ROOT/Plugins/DSHChinaMirror/lib/index.js"
rg -Fq 'mirrorMapURL' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'npm_config_registry' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
# 多源聚合：sources.json 落盘、index.json 解析、聚合读接口、异步刷新受理（202）。
rg -Fq 'sources.json' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'parseSourceIndex' "$ROOT/Plugins/DSHPluginManager/lib/index.js" "$ROOT/Plugins/DSHPluginManager/test/plugin-sources.test.js"
rg -Fq 'readMarketplaceAggregated' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq "'/dsh-plugin-manager/sources/add'" "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq "'/dsh-plugin-manager/sources/remove'" "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq "'/dsh-plugin-manager/sources/set-enabled'" "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq "'/dsh-plugin-manager/sources/progress'" "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq "'/dsh-plugin-manager/sources'" "$ROOT/Plugins/DSHPluginManager/client/client.js"
# 方案 B 的四个视图与国内加速开关必须在客户端真的接线（渲染冒烟 13/14 兜行为）。
rg -Fq "tab === 'discover' ? discoverTab" "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq "tab === 'builtin' ? builtinTab" "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq ": sourcesTab" "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq "className: 'dsh-pm-frame'" "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq 'dsh-pm-rail' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq 'aria-label' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq "'国内加速'" "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq "'/dsh-plugin-manager/china-mirror'" "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq '场景13（发现页：推荐位/双榜/分类/手动安装行）' "$ROOT/Plugins/DSHPluginManager/test/client-render.smoke.mjs"
rg -Fq '场景14（插件源页 + 国内加速开关）' "$ROOT/Plugins/DSHPluginManager/test/client-render.smoke.mjs"
# 源刷新是 202 异步受理：客户端必须轮询 /sources/progress 再重载，不得按同步响应读 count。
rg -Fq '场景15（源刷新 202 + 进度轮询 + 真实计数）' "$ROOT/Plugins/DSHPluginManager/test/client-render.smoke.mjs"
rg -Fq 'waitForSourceRefresh' "$ROOT/Plugins/DSHPluginManager/client/client.js"
# 市场查询必须走服务端分页（11k 插件时整包 9.6MB 不可接受）。
rg -Fq "'/dsh-plugin-manager/marketplace/query'" "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'queryMarketplace' "$ROOT/Plugins/DSHPluginManager/lib/index.js" "$ROOT/Plugins/DSHPluginManager/test/plugin-sources.test.js"
rg -Fq 'marketQueryURL' "$ROOT/Plugins/DSHPluginManager/client/client.js"
# 发现页的推荐位/双榜/分类/手动安装行一个都不能少（用户明确要求的结构）。
rg -Fq '今日推荐' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq '下载最多' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq '星标最多' "$ROOT/Plugins/DSHPluginManager/client/client.js"
rg -Fq '手动安装插件' "$ROOT/Plugins/DSHPluginManager/client/client.js"
# 页面存活心跳：标签页全关后 keep-alive 连接仍在，必须靠注入客户端的
# presence（轮询心跳 + pagehide bye）判断是否需要新开页面。
rg -q '/dsh-session-notify/presence' "$ROOT/Plugins/DSHSessionNotify/lib/index.js" "$ROOT/Plugins/DSHSessionNotify/client/client.js" "$ROOT/Sources/main.swift"
rg -q 'presenceActive' "$ROOT/Sources/BrowserConnectionSupport.swift" "$ROOT/Sources/main.swift"
rg -q '/dsh-session-notify/open' "$ROOT/Plugins/DSHSessionNotify/lib/index.js" "$ROOT/Sources/main.swift"
rg -q '/dsh-session-notify/commands/claim' "$ROOT/Plugins/DSHSessionNotify/lib/index.js"
# 打开会话命令：入队后的一小段窗口只让**有焦点**的页面领取。多实例环境里另一个
# 自动化浏览器中的 Harness 页面也「可见」（窗口在后面），若让它先领走，会话会切在
# 用户看不见的窗口里——表现成「浏览器前置了却还是旧会话」（2026-11-09 实测：命令被
# chrome-devtools-mcp 拉起的 Chrome 里的页面领走，用户的 Chrome 停在旧会话）。
rg -Fq 'focused: pageHasFocus()' "$ROOT/Plugins/DSHSessionNotify/client/client.js"
rg -Fq 'FOCUSED_CLIENT_GRACE_MS' "$ROOT/Plugins/DSHSessionNotify/lib/index.js" "$ROOT/Plugins/DSHSessionNotify/test/session-notify.test.js"
rg -Fq 'deferred-focused' "$ROOT/Plugins/DSHSessionNotify/lib/index.js"
# 会话跳转入口：dsh 客户端的 Session controller（ctx.sessions）没有 open，
# 跳转动作在 Workspace controller 服务 uiWorkspace.openSession 上（未声明的
# 服务只能经 ctx.get 取）。曾经这里锁的是 `ctx.sessions.open`——那个调用从来
# 不存在，TypeError 被空 catch 吞掉，于是「点完成提醒只前置浏览器、不切会话」
# 一直无人发现。正向断言新入口，反向断言旧写法不许回来。
rg -Fq "ctx.get('uiWorkspace')" "$ROOT/Plugins/DSHSessionNotify/client/client.js"
rg -Fq 'workspace.openSession(sessionId)' "$ROOT/Plugins/DSHSessionNotify/client/client.js"
if rg -q 'ctx\.sessions\.open\(' "$ROOT/Plugins/DSHSessionNotify/client/client.js"; then
  echo "session jump must go through uiWorkspace.openSession: ctx.sessions has no open()" >&2
  exit 1
fi
# 注入客户端仍随 750ms 轮询上报「用户正在看的会话」（会话跳转命令要靠它判断
# 哪个页面在前台）；插件侧的 viewed 记录保留，但启动器已不再消费它。
rg -Fq 'viewing=' "$ROOT/Plugins/DSHSessionNotify/client/client.js"
rg -Fq 'viewingSession' "$ROOT/Plugins/DSHSessionNotify/client/client.js"
rg -Fq "kind: 'viewed'" "$ROOT/Plugins/DSHSessionNotify/lib/index.js"
rg -Fq 'viewingNow' "$ROOT/Plugins/DSHSessionNotify/lib/index.js"
rg -Fq 'viewingNow' "$ROOT/Plugins/DSHSessionNotify/test/session-notify.test.js"
# 内置插件也不许再被构造成「插件可能与当前 dsh 版本不兼容」的 Issue：它们的加载状态
# 只由就绪探针写日志（monitorArchivePlugin）。这两条理由字符串是旧告警路径的指纹，
# 出现即代表「为启动器自带插件弹窗」的老逻辑回来了。
if rg -Fq 'reason: "归档管理插件未随当前 dsh 加载"' "$ROOT/Sources/main.swift"; then
  echo "内置插件不许进兼容性告警（用户不需要为启动器自带插件重启 dsh）" >&2
  exit 1
fi
if rg -Fq 'reason: "会话完成通知插件未随当前 dsh 加载"' "$ROOT/Sources/main.swift"; then
  echo "内置插件不许进兼容性告警（用户不需要为启动器自带插件重启 dsh）" >&2
  exit 1
fi
# 插件兼容性检测已整体移除：启动不调度静态扫描、更新不跑 peer 门禁、安装不判 engines。
# 这两条字符串是老路径的指纹，出现即代表「又开始检测插件兼容性了」。
if rg -Fq 'schedulePluginCompatibilityCheck' "$ROOT/Sources/main.swift"; then
  echo "启动流程不许再调度插件兼容性扫描" >&2
  exit 1
fi
if rg -Fq 'peer-incompatible' "$ROOT/Plugins/DSHPluginManager/lib/index.js"; then
  echo "插件更新不许再被 peer 兼容性门禁阻断" >&2
  exit 1
fi
# 通用弹窗护栏仍在（长正文要封顶、压回屏幕内），与兼容性告警无关。
rg -Fq 'AlertDesign.setBoundedText' "$ROOT/Sources/main.swift"
rg -Fq 'detailCharacterThreshold' "$ROOT/Sources/AlertBoundary.swift" "$ROOT/scripts/test-alert-design.swift"
rg -Fq 'escapeKeyEquivalent' "$ROOT/Sources/AlertBoundary.swift" "$ROOT/scripts/test-alert-design.swift"
rg -Fq 'maxDetailHeight' "$ROOT/Sources/AlertBoundary.swift" "$ROOT/scripts/test-alert-design.swift"
# 压缩流程的两条前提：找到**压得动**的面板（不是第一个滚动视图，NSPopUpButton 内部
# 那个没有高度约束），以及改完约束后把按 frame 定高的卡片容器一起收缩——少任何一条，
# 更新弹窗在低分辨率屏上都会「压了等于没压」。
rg -Fq 'shrinkablePanes' "$ROOT/Sources/AlertBoundary.swift"
rg -Fq 'refitFrames' "$ROOT/Sources/AlertBoundary.swift"
# 只读滚动面板只允许一份构造实现：说明面板自己 new NSScrollView 的话，
# 「scroll 自持一条可修改的高度约束」这条不变量就会在其中一处静默失效。
rg -Fq 'AlertBoundary.textPane' "$ROOT/Sources/DSHUpdateVersionPicker.swift"
if rg -q 'let scroll = NSScrollView\(\)' "$ROOT/Sources/DSHUpdateVersionPicker.swift"; then
  echo "说明面板必须复用 AlertBoundary.textPane（小屏压缩依赖它的可改高度约束）" >&2
  exit 1
fi
if rg -Fq 'upgradePluginIssue' "$ROOT/Sources/main.swift"; then
  echo "兼容性告警不许再串「升级插件 → 重启 → 下一个弹窗」的 modal 链（会卡死）" >&2
  exit 1
fi
# 所有提示框必须走统一入口（AlertDesign.run → AlertBoundary.run：挂 Esc、正文封顶、
# 窗口压回屏幕内）；直接 runModal 绕过了护栏。安装器是独立编译目标，链
# Sources/AlertBoundary.swift 用同一套护栏，不许自己 runModal。
for guarded in "$ROOT/Sources/main.swift" "$ROOT/Sources/SettingsWindowController.swift" "$ROOT/Installer/main.swift"; do
  if rg -Fq 'alert.runModal()' "$guarded"; then
    echo "提示框必须走 AlertDesign.run / AlertBoundary.run（$guarded 里不许直接 alert.runModal()）" >&2
    exit 1
  fi
done
rg -Fq 'AlertBoundary.setBoundedText' "$ROOT/Installer/main.swift"
rg -Fq 'installTimeoutExitCode' "$ROOT/Installer/main.swift"
# 子进程输出必须写文件：写管道的话，安装器超时退出后读端关闭，还在跑的 ditto/cp
# 会吃到 SIGPIPE，把半份安装留在磁盘上。
rg -Fq 'installerLogTail' "$ROOT/Installer/main.swift"
if rg -qF 'task.standardOutput = pipe' "$ROOT/Installer/main.swift"; then
  echo "安装器不许把子进程输出接到自己持有的管道（超时退出会打断安装）" >&2
  exit 1
fi
# 安装器链的是 AlertBoundary（AlertDesign 依赖 App 侧类型，拖不进独立目标）。
rg -Fq 'Sources/AlertBoundary.swift' "$ROOT/scripts/build-installer-app.sh"
# 菜单行文案的唯一出口：版本号与包名来自远端，长度不可控，行视图宽度固定 360pt。
rg -Fq 'AlertBoundary.singleLine' "$ROOT/Sources/main.swift"
# 设置窗口高度受屏幕预算约束（不可缩放又不滚动时，「保存/取消」会被顶出屏幕）。
rg -Fq 'Self.windowHeight' "$ROOT/Sources/SettingsWindowController.swift"
rg -Fq 'TopLeftClipView' "$ROOT/Sources/SettingsWindowController.swift" "$ROOT/scripts/test-settings-window.swift"
# 内置插件的就绪探测只认确定性证据：
# - 探针走零成本的 /health（重接口 /archives 要读会话日志，本机热启 2.3s、冷启 >4s，
#   拿它当就绪探针就是误报来源）；
# - 判定分 ready/missing/unknown 三态，只有整段窗口最后一次响应是 404 才算 missing
#   并留下「未随当前 dsh 加载」的日志结论；超时、5xx、200 但形状不符都只能是 unknown。
# 旧实现「1.5s 超时轮询 40 次」/「web 就绪 12s 后单次 3s 判定」把「慢」误报成
# 「插件未随当前 dsh 加载」，重启 dsh 也不会好，因为下次启动照样慢。
rg -Fq 'BuiltinPluginProbePolicy' "$ROOT/Sources/ArchivePluginSupport.swift" "$ROOT/scripts/test-launcher-support.swift"
rg -Fq 'BuiltinPluginVerdict' "$ROOT/Sources/ArchivePluginSupport.swift" "$ROOT/Sources/main.swift" "$ROOT/scripts/test-launcher-support.swift"
rg -Fq 'BuiltinPluginReadiness.inspect' "$ROOT/Sources/main.swift" "$ROOT/scripts/test-launcher-support.swift"
rg -Fq 'policy: .readiness' "$ROOT/Sources/main.swift"
rg -Fq "'/dsh-archive-manager/health'" "$ROOT/Plugins/DSHArchiveManager/lib/index.js" "$ROOT/Sources/main.swift"
# 兜底判定必须保留：health 404 时回退到重接口再确认一次（老版本插件 / 同名第三方插件），
# 不能让「没有 /health」直接等于「没加载」。
rg -Fq 'legacyEndpointFallback' "$ROOT/Sources/main.swift" "$ROOT/Sources/ArchivePluginSupport.swift"
rg -Fq 'case .unknown:' "$ROOT/Sources/main.swift"
# 原子写要自己收干净临时文件：进程被杀留下的 <file>.<pid>.tmp 会一直躺在 profile 里
# （实测 ~/.dsh/profiles/web/.plugin-updates.json.11800.tmp），写同一个文件前收掉
# 「进程已不在」的那些；活进程（EPERM）的一律保留。
rg -Fq 'reapStaleStaging' "$ROOT/Plugins/DSHPluginManager/lib/index.js" "$ROOT/Plugins/DSHArchiveManager/lib/index.js"
rg -Fq 'EPERM' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'ignored.json.999999.tmp' "$ROOT/Plugins/DSHPluginManager/test/plugin-updates.test.js"
# git 来源的更新检测要能穿过 raw.githubusercontent 被限速/断流的网络（实测 14～60 秒
# 且中途断流）：raw 失败时用 api.github.com 兜一次，否则这类插件永远显示「失败」。
rg -Fq 'api.github.com/repos/' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'readRemoteJSON' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
rg -Fq 'raw 卡住/超时时用 api.github.com 兜底' "$ROOT/Plugins/DSHPluginManager/test/plugin-updates.test.js"
rg -q '"\./client": "\./client/client.js"' "$ROOT/Plugins/DSHSessionNotify/package.json"
rg -q '"client"' "$ROOT/Plugins/DSHSessionNotify/package.json"
# 菜单栏角标画两种内容：未读会话数（红胶囊 + 数字）与「有可用更新」（蓝箭头圆盘）。
# 未读数字必须来自 SessionNotifyStore 的会话级统计，并同步到 Dock 数字。
# 角标是「画」出来的，符号/坐标写错不会崩、只会画歪或看不见，
# 所以除源码不变量外还有 scripts/test-status-badge.swift 逐像素验证。
rg -q 'StatusBadgeSupport' "$ROOT/Sources/main.swift"
rg -Fq 'StatusBadgeSupport.plan(' "$ROOT/Sources/main.swift"
rg -Fq 'private var updateAvailable: Bool' "$ROOT/Sources/main.swift"
rg -Fq 'pendingUpdate != nil || (dshUpdateBadgeVisible' "$ROOT/Sources/main.swift"
# 标题 / 角标 / tooltip 必须来自同一个判断：跳过记录之外的最高版本（bestAnnounceable）。
# 只比对 best 的旧口径会让「在下拉里跳过次新版本」清掉整份报告，下一轮又按 best 公告。
rg -Fq 'DSHUpdatePlanner.bestAnnounceable' "$ROOT/Sources/main.swift" "$ROOT/Sources/DSHUpdateSupport.swift"
rg -Fq 'private func applyDSHUpdatePresentation()' "$ROOT/Sources/main.swift"
if rg -q 'makeSessionNotifyBadgeImage' "$ROOT/Sources/main.swift"; then
  echo "badge drawing must live in StatusBadgeSupport so it can be tested offscreen" >&2
  exit 1
fi
# 后台检查常开：设置里不许再有「要不要自动检查更新」的开关。历史上它一关，启动器
# 自检就只剩手动点击（用户会以为根本没有后台定时任务），而 dsh 检查却照跑。
if rg -q 'autoUpdateEnabled' "$ROOT/Sources" "$ROOT/scripts/test-settings-window.swift"; then
  echo "update checks must stay always-on: no autoUpdateEnabled toggle" >&2
  exit 1
fi
rg -Fq 'scheduleAutoUpdateChecks' "$ROOT/Sources/main.swift"
rg -Fq 'self.performUpdateCheck(interactive: false)' "$ROOT/Sources/main.swift"
rg -Fq 'self.performDSHUpdateCheck(interactive: false)' "$ROOT/Sources/main.swift"
# 首检只排一次：启动传 true，保存设置重挂定时器时用默认 false。否则每保存一次设置
# 就多排一个 8 秒首检（多一轮联网检查），6 小时周期也被反复推后。
rg -Fq 'scheduleAutoUpdateChecks(initialCheck: true)' "$ROOT/Sources/main.swift"
rg -Fq 'scheduleAutoUpdateChecks(initialCheck: Bool = false)' "$ROOT/Sources/main.swift"
rg -Fq 'self.scheduleAutoUpdateChecks()' "$ROOT/Sources/main.swift"
rg -Fq 'AutoUpdateSchedule.intervalSeconds' "$ROOT/Sources/main.swift" "$ROOT/Sources/UpdateSupport.swift"
rg -q 'dsh-session-notify' "$ROOT/scripts/uninstall.sh"
rg -q 'DSHSessionNotify' "$ROOT/Plugins/DSHPluginManager/lib/index.js"
if rg -Fq 'alert.informativeText = manifest.notes' "$ROOT/Sources/main.swift"; then
  echo "update notes must be rendered as markdown, not dumped into informativeText" >&2
  exit 1
fi
rg -q 'ReleaseNotesMarkdown.attributedString' "$ROOT/Sources/DSHUpdateVersionPicker.swift"
rg -q 'UpdateDownloadWindowController' "$ROOT/Sources/main.swift" "$ROOT/Sources/UpdateDownloadWindowController.swift"
rg -q 'UpdateDownloadProgress' "$ROOT/Sources/UpdateSupport.swift"
rg -q 'miniaturizable' "$ROOT/Sources/UpdateDownloadWindowController.swift"
# 三种更新的进度窗口都走 DSHInstallWindowController，必须可最小化。
rg -Fq '.titled, .closable, .miniaturizable' "$ROOT/Sources/DSHInstallWindowController.swift"
rg -Fq 'static let pluginUpdate = ProgressWindowWording(' "$ROOT/Sources/DSHInstallWindowController.swift"
# 插件更新不弹原生窗口（进度归插件管理面板呈现），启动器只更新角标与日志。
if rg -Fq 'DSHInstallWindowController(wording: .pluginUpdate)' "$ROOT/Sources/main.swift"; then
  echo "plugin updates must not pop the native progress window (panel renders progress)" >&2
  exit 1
fi
rg -Fq 'PluginUpdatesSnapshot.parse' "$ROOT/Sources/main.swift"
rg -Fq '/dsh-plugin-manager/updates' "$ROOT/Sources/main.swift"
rg -q 'onProgress' "$ROOT/Sources/UpdateSupport.swift" "$ROOT/Sources/main.swift"
rg -Fq 'DSHPluginManager' "$ROOT/scripts/build-app.sh" "$ROOT/scripts/build-universal.sh" "$ROOT/Sources/main.swift"
rg -q 'window.isOpaque = true' "$ROOT/Sources/SettingsWindowController.swift"
rg -q 'visualEffect.blendingMode = .withinWindow' "$ROOT/Sources/SettingsWindowController.swift"
# 勾选框：标签文字**不能**留在 NSButton 上。NSButton 的标题（title /
# attributedTitle）在深色窗口里会被解析成近黑（#070808 on #1D1E1E = 1.2:1），
# 而且塞进 attributedTitle 的动态色也不会随外观重新解析（白天创建、夜里切深色
# 仍是黑字）。所以按钮只负责开关字形，文字交给 NSTextField。
if rg -q 'checkbox\.attributedTitle\s*=' "$ROOT/Sources/SettingsWindowController.swift"; then
  echo "勾选框标签不能用 attributedTitle（深色下解析成近黑且不随外观刷新）" >&2
  exit 1
fi
rg -Fq 'checkbox.title = ""' "$ROOT/Sources/SettingsWindowController.swift"
rg -Fq 'checkbox.contentTintColor = .controlAccentColor' "$ROOT/Sources/SettingsWindowController.swift"
rg -Fq 'let label = makeLabel(title, size: 13, weight: .regular, color: .labelColor)' "$ROOT/Sources/SettingsWindowController.swift"
if rg -q 'feedField|updateFeedURL|更新清单' "$ROOT/Sources/SettingsWindowController.swift" "$ROOT/Sources/UpdateSupport.swift" "$ROOT/Sources/main.swift"; then
  echo "update source must be fixed to GitHub Releases" >&2
  exit 1
fi
rg -Fq 'sljdxde/deepseek-harness-launcher' "$ROOT/Sources/UpdateSupport.swift"
rg -Fq 'api.github.com/repos' "$ROOT/Sources/UpdateSupport.swift"
rg -Fq 'Deepseek.Harness.Launcher.dmg' "$ROOT/Sources/UpdateSupport.swift"
if rg -Fq 'DHL.dmg' "$ROOT/Sources/UpdateSupport.swift"; then
  echo "update asset must use the full DMG name" >&2
  exit 1
fi
rg -q 'case \.noPublishedRelease' "$ROOT/Sources/UpdateSupport.swift" "$ROOT/Sources/main.swift"
# 归档面板现在还要 main slot 页面 + layout 服务（点图标静默无效的修复），只锁缺省两项。
rg -q "return \{ inject: \['slots', 'locale'" "$ROOT/Plugins/DSHArchiveManager/client/client.js"
rg -q 'dsh-archive-select-all' "$ROOT/Plugins/DSHArchiveManager/client/client.js"
rg -q 'selectAllRef\.current\.indeterminate' "$ROOT/Plugins/DSHArchiveManager/client/client.js"
plutil -lint "$ROOT/Resources/Info.plist"
plutil -extract CFBundleExecutable raw "$ROOT/Resources/Info.plist" | grep -qx 'DHL'
plutil -extract CFBundleDisplayName raw "$ROOT/Resources/Info.plist" | grep -qx 'Deepseek Harness Launcher'
# 内置窗口是常规 App：Dock 要常驻图标，LSUIElement=true 会把它重新变成纯菜单栏 App。
if [[ "$(plutil -extract LSUIElement raw "$ROOT/Resources/Info.plist" 2>/dev/null)" != "false" ]]; then
  echo "Resources/Info.plist 的 LSUIElement 必须为 false（Dock 图标 + 主菜单）" >&2
  exit 1
fi
plutil -extract CFBundleName raw "$ROOT/Resources/Info.plist" | grep -qx 'Deepseek Harness Launcher'
# 版本号规则见 AGENTS.md：正式 x.y.z；提测 x.y.z-a.b；开发 x.y.z-a.b-SNAPSHOT。
# 门禁只校验格式规则与两处 plist 一致性，不锁定具体版本号。
APP_VERSION="$(plutil -extract CFBundleShortVersionString raw "$ROOT/Resources/Info.plist")"
INSTALLER_VERSION="$(plutil -extract CFBundleShortVersionString raw "$ROOT/Resources/InstallerInfo.plist")"
VERSION_PATTERN='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9]+\.[0-9]+(-SNAPSHOT)?)?$'
echo "$APP_VERSION" | grep -Eqx "$VERSION_PATTERN" || { echo "Info.plist 版本不符合 AGENTS.md 规则: $APP_VERSION" >&2; exit 1; }
echo "$INSTALLER_VERSION" | grep -Eqx "$VERSION_PATTERN" || { echo "InstallerInfo.plist 版本不符合 AGENTS.md 规则: $INSTALLER_VERSION" >&2; exit 1; }
[[ "$APP_VERSION" == "$INSTALLER_VERSION" ]] || { echo "版本不一致: $APP_VERSION vs $INSTALLER_VERSION" >&2; exit 1; }
rg -Fq '正在安装 DHL' "$ROOT/Installer/main.swift"
rg -Fq '已更新，正在重新启动 DHL' "$ROOT/Installer/main.swift"
zsh -n "$ROOT/scripts/install.sh"
zsh -n "$ROOT/scripts/install-from-app.sh"
zsh -n "$ROOT/scripts/uninstall.sh"
rg -q "cleanup_legacy_volumes" "$ROOT/scripts/uninstall.sh"
rg -q "unregister_legacy_paths" "$ROOT/scripts/uninstall.sh" "$ROOT/scripts/install-from-app.sh"
rg -q "remove_backups" "$ROOT/scripts/uninstall.sh"
rg -q "remove_dsh_runtime" "$ROOT/scripts/uninstall.sh"
rg -q "runtime.installing-" "$ROOT/scripts/uninstall.sh"
rg -q "prune_backups" "$ROOT/scripts/install-from-app.sh"
rg -q "xattr -dr com.apple.quarantine" "$ROOT/scripts/install-from-app.sh"
zsh -n "$ROOT/scripts/Install DHL.command"
# 提权安装分支必须和「双击完成安装或更新.app」传同一套参数、用同一套转义：
# - 少 DHL_USER_HOME → root 的 $HOME=/var/root，脚本里按用户目录的清理全打错目标；
# - 少 --no-open → 以 root 身份 open 用户的 App，把 ~/Library 写成 root 属主；
# - 手动给 printf %q 的结果再包一层 \"…\" → DMG 卷名（/Volumes/Deepseek Harness Launcher）
#   里的空格变成 \ ，root 的 /bin/sh 在双引号内不认，提权安装必然「找不到文件」。
rg -Fq 'DHL_USER_HOME=' "$ROOT/scripts/Install DHL.command"
rg -Fq -- '--no-open' "$ROOT/scripts/Install DHL.command"
if rg -q '\\\"\$SCRIPT_DIR' "$ROOT/scripts/Install DHL.command"; then
  echo "Install DHL.command 不许手动给 printf %q 的结果包引号（会把空格变成 sh 不认的 \\ ）" >&2
  exit 1
fi
zsh -n "$ROOT/scripts/build-installer-app.sh"
zsh -n "$ROOT/scripts/swift-slice.sh"
zsh -n "$ROOT/scripts/build-dmg.sh"
"$ROOT/scripts/test-installer.sh"
# 安装器测试必须限定进程停止作用域：禁止回归运行杀掉真实安装的 launcher/dsh。
rg -q 'DHL_STOP_SCOPE' "$ROOT/scripts/install-from-app.sh" "$ROOT/scripts/test-installer.sh"
# 夹具必须先 exec 成 launcher argv 再跑安装器（否则 DHL_STOP_SCOPE=target 下安装器
# 认不出它），而且等它退出的代码必须有上限：裸 wait 在竞态下会把整个回归挂死
# （实测卡死 20 分钟，看起来像「测试跑不完」）。
rg -Fq 'exec_ready' "$ROOT/scripts/test-installer.sh"
if rg -q '^[[:space:]]*wait "\$PID"' "$ROOT/scripts/test-installer.sh"; then
  echo "installer test must not wait for the fixture without a timeout" >&2
  exit 1
fi
rg -q 'signal_processes launcher_pids KILL' "$ROOT/scripts/install-from-app.sh"
rg -q 'signal_processes dsh_pids KILL' "$ROOT/scripts/install-from-app.sh"
rg -q 'wait_for_processes launcher_pids' "$ROOT/scripts/install-from-app.sh"
rg -q 'Previous app backup' "$ROOT/scripts/install-from-app.sh"
if rg -q 'tell application id|DHL_SKIP_BUNDLE_QUIT|DSH_SKIP_BUNDLE_QUIT' "$ROOT/scripts/install-from-app.sh"; then
  echo "installer must stop old processes without Apple Events" >&2
  exit 1
fi
rg -q 'ensureBundledPluginLinks' "$ROOT/Sources/main.swift"
rg -q 'ensureBundledPluginLink' "$ROOT/Sources/ArchivePluginSupport.swift"
rg -q 'BundledPlugin\(' "$ROOT/Sources/main.swift"
# 旧内置插件软链回收：启动链路、实现、单测、卸载脚本四处都要在，缺一处就会
# 让升级用户继续看到「装了但加载失败」的幽灵插件。逐文件断言，别用多文件 rg -q
# （任一命中即通过，会把主流程删掉而测试文件还在的情况判成通过）。
for f in "$ROOT/Sources/main.swift" "$ROOT/Sources/ArchivePluginSupport.swift" "$ROOT/scripts/test-launcher-support.swift"; do
  rg -Fq 'removeLegacyBundledPluginLinks' "$f"
done
rg -Fq 'dsh-more-menu:DSHMoreMenu' "$ROOT/scripts/uninstall.sh"
rg -Fq 'dsh-sidebar-deck:DSHSidebarDeck' "$ROOT/scripts/uninstall.sh"
rg -Fq '/Contents/Resources/$PLUGIN_MARKER' "$ROOT/scripts/uninstall.sh"
rg -Fq 'Plugins/DSHPluginManager' "$ROOT/Sources/main.swift"
rg -q 'executablePath\(named: "npm"' "$ROOT/Sources/main.swift"
rg -q 'DSHRuntimeSupport.install' "$ROOT/Sources/main.swift"
rg -q 'runtime.installing-' "$ROOT/Sources/DSHRuntimeSupport.swift"
rg -q 'cleanupInterruptedInstalls' "$ROOT/Sources/DSHRuntimeSupport.swift"
rg -Fq '已检测到完整 dsh runtime，跳过 npm 下载' "$ROOT/Sources/DSHRuntimeSupport.swift"
rg -q 'SIGKILL' "$ROOT/Sources/DSHRuntimeSupport.swift"
rg -q 'cordis-plugin-group/package.json' "$ROOT/Sources/DSHRuntimeSupport.swift"
# 启动期不得强制装/更新运行环境：有更新只代表「可以更新」，是否更新由用户决定，
# 拒绝后必须仍能用现有环境启动（「装不装」的判据 isInstalled 与「能不能用」的
# canAttemptLaunch 必须分开，别把还能跑的环境判死）。被中断的替换要把快照换回来，
# 而不是逼用户重装一次。
rg -Fq 'RuntimeLaunchPlanner.plan' "$ROOT/Sources/main.swift" "$ROOT/Sources/RuntimeLaunchPlanner.swift"
rg -Fq 'RuntimeLaunchInput(' "$ROOT/Sources/main.swift"
rg -Fq 'canAttemptLaunch' "$ROOT/Sources/DSHRuntimeSupport.swift" "$ROOT/Sources/main.swift"
rg -Fq 'guard confirmBundledRuntimeUpgrade(upgrade) else' "$ROOT/Sources/main.swift"
rg -Fq 'guard confirmRuntimeRebuild() else' "$ROOT/Sources/main.swift"
rg -Fq 'declineRuntimeRebuild' "$ROOT/Sources/main.swift"
rg -Fq 'deferredBundledRuntimeVersion' "$ROOT/Sources/main.swift" "$ROOT/Sources/UpdateSupport.swift"
rg -Fq 'fixRuntimeFromMenu' "$ROOT/Sources/main.swift"
# 反例守卫：启动流程里不许再出现「检测到需要升级就直接开装」的老路径。
if rg -Fq 'needsRuntimeUpgrade(environment: environment) {' "$ROOT/Sources/main.swift"; then
  echo "startup must not begin a runtime upgrade without user confirmation" >&2
  exit 1
fi
rg -Fq 'restoreRuntimeSnapshot' "$ROOT/Sources/DSHRuntimeSupport.swift" "$ROOT/Sources/main.swift"
rg -Fq 'runtimeSnapshotURL' "$ROOT/Sources/DSHRuntimeSupport.swift"
rg -Fq '已从快照恢复现有运行环境' "$ROOT/Sources/DSHRuntimeSupport.swift" "$ROOT/scripts/test-dsh-runtime-support.swift"
rg -Fq 'restore_interrupted_runtime' "$ROOT/scripts/uninstall.sh"
# 卸载不得删掉用户唯一一份运行环境：runtime.previous-* 是「替换 runtime 中途被打断」
# 时的完整快照，正式 runtime 缺失时要先换回去（zsh 里 local path 会让 PATH 变空，
# 所以必须用绝对路径调用 mv）。
rg -Fq '/bin/mv "$snapshot"' "$ROOT/scripts/uninstall.sh"
rg -Fq 'runtime.broken-' "$ROOT/scripts/uninstall.sh"
rg -q 'DSHInstallWindowController' "$ROOT/Sources/main.swift"
rg -q 'DSHInstallProgressTracker' "$ROOT/Sources/main.swift"
rg -Fq '本地未检测到 DeepSeek Harness' "$ROOT/Sources/DSHInstallWindowController.swift" "$ROOT/Sources/main.swift"
rg -Fq '安装命令：npx @deepseek-ai/dsh web' "$ROOT/Sources/DSHInstallWindowController.swift"
rg -Fq '安装进度：正在下载 npm 依赖' "$ROOT/Sources/DSHInstallWindowController.swift"
rg -Fq '安装完成后会自动打开 DeepSeek Harness Web 页面' "$ROOT/Sources/DSHInstallWindowController.swift"
rg -Fq '打开 Deepseek Harness' "$ROOT/Sources/main.swift"
rg -Fq '退出 Deepseek Harness' "$ROOT/Sources/main.swift"
rg -Fq '重启 Deepseek Harness' "$ROOT/Sources/main.swift"
rg -q 'restartDSH' "$ROOT/Sources/main.swift"
rg -q 'stopDHL \{' "$ROOT/Sources/main.swift"
# 重启竞态：旧实例的 terminationHandler 可能在新实例已启动后才回到主线程，
# 必须比对「当前受管进程」身份，否则重启成功也会弹「启动失败」并清空新实例引用。
rg -Fq 'guard self.process === terminatedProcess else {' "$ROOT/Sources/main.swift"
rg -Fq '旧实例退出不计入启动失败' "$ROOT/Sources/main.swift"
if rg -Fq 'menuRowItem(title: "打开 Deepseek Harness Launcher"' "$ROOT/Sources/main.swift" || rg -Fq 'menuRowItem(title: "退出 Deepseek Harness Launcher"' "$ROOT/Sources/main.swift"; then
  echo "menu labels must use the shorter Deepseek Harness name" >&2
  exit 1
fi
if rg -Fq '停止后台' "$ROOT/Sources/main.swift"; then
  echo "obsolete Stop Backend menu item must not be present" >&2
  exit 1
fi
rg -q 'if elapsedTimer == nil' "$ROOT/Sources/DSHInstallWindowController.swift"
if rg -q '预计时长|预计剩余|estimate' "$ROOT/Sources/DSHInstallWindowController.swift" "$ROOT/Sources/DSHInstallProgress.swift" "$ROOT/Sources/main.swift"; then
  echo "installation UI must not show fabricated time estimates" >&2
  exit 1
fi
rg -q 'progress\.isIndeterminate = true' "$ROOT/Sources/DSHInstallWindowController.swift"
rg -q 'openWhenReady' "$ROOT/Sources/main.swift"
rg -q 'openBrowserWhenReadyIfNeeded' "$ROOT/Sources/main.swift"
rg -q 'installWindow\.present\(\)' "$ROOT/Sources/main.swift"
rg -q 'NSRunningApplication' "$ROOT/Sources/main.swift"
rg -q 'createsNewApplicationInstance = false' "$ROOT/Sources/main.swift"
# Web 入口复用已有页面：用 lsof 客户端连接 + ps 父子链找浏览器主进程，
# 命中后由 Apple Events 选中已有 Harness 标签，避免 NSWorkspace.open 重复创建标签页。
rg -q 'BrowserConnectionSupport' "$ROOT/Sources/main.swift"
rg -q 'clientPIDs' "$ROOT/Sources/BrowserConnectionSupport.swift"
rg -q 'browserPID' "$ROOT/Sources/BrowserConnectionSupport.swift"
rg -q 'BrowserAutomationSupport' "$ROOT/Sources/main.swift"
rg -q 'NSAppleScript' "$ROOT/Sources/BrowserAutomationSupport.swift"
rg -q 'browserFocusScript' "$ROOT/Sources/BrowserAutomationSupport.swift"
plutil -extract NSAppleEventsUsageDescription raw "$ROOT/Resources/Info.plist" | grep -q '定位并打开已存在的 Deepseek Harness'
rg -Fq 'BrowserConnectionTests' "$ROOT/scripts/test-browser-connection.swift"
xcrun swiftc -o /tmp/dsh-test-browser-connection "$ROOT/Sources/BrowserConnectionSupport.swift" "$ROOT/Sources/BrowserAutomationSupport.swift" "$ROOT/scripts/test-browser-connection.swift" -framework AppKit
/tmp/dsh-test-browser-connection
# 浏览器回退模式的决策链必须留在可单测的 SessionJumpSupport 里（main.swift 只执行）：
# 页面重开 / 重启接管关旧标签 / 单实例与多实例的失败诊断 / 失败降级顺序。
# 这些判断曾散在 main.swift 的异步回调里，改一处坏另一处、grep 字符串又抓不住。
# 逐文件断言：多文件 rg -q 是「任一命中即通过」，主流程把调用删了照样蒙混过关
# （clickDisposition 就是被这样一条空转守卫护了好几个版本）。
for f in "$ROOT/Sources/main.swift" "$ROOT/Sources/SessionJumpSupport.swift" "$ROOT/scripts/test-session-jump.swift"; do
  rg -Fq 'SessionJumpSupport' "$f"
done
# 多实例寻址：只有 AppleScript 确实会发给「连着 Harness 的那个实例」时才允许
# 选中/关闭标签页；否则会在另一个实例（自动化浏览器恢复出来的旧页面）里选中
# 一个 Harness 标签页，把用户带去错误窗口。判定必须留在可单测的 SessionJumpSupport。
# 不可达时「只前置 vs 新开标签」由页面可见性决定，且必须按 pid 定向新开。
for symbol in pagePlan focusPlan appleScriptReachesConnectedInstance unreachableInstancePlan unreachablePresentation newTabOpened; do
  rg -Fq "$symbol" "$ROOT/Sources/main.swift"
  rg -Fq "$symbol" "$ROOT/Sources/SessionJumpSupport.swift"
done
rg -Fq 'runningInstances' "$ROOT/Sources/BrowserAutomationSupport.swift"
rg -Fq 'runningInstances' "$ROOT/Sources/main.swift"
rg -Fq 'presenceVisible' "$ROOT/Sources/BrowserConnectionSupport.swift"
rg -Fq 'presenceVisible' "$ROOT/Sources/main.swift"
rg -Fq 'openURL' "$ROOT/Sources/BrowserAutomationSupport.swift"
rg -Fq 'openURL' "$ROOT/Sources/main.swift"
# 「点完成提醒 → 投递打开会话命令」是可用功能，不许再被当成死代码删掉：
# 决策在 SessionJumpSupport（可单测），HTTP 投递在 ServiceProbe.postJSON。
rg -Fq 'static func clickDisposition' "$ROOT/Sources/SessionJumpSupport.swift"
rg -Fq 'static func openSessionPayload' "$ROOT/Sources/SessionJumpSupport.swift"
rg -Fq 'func requestSessionOpen' "$ROOT/Sources/main.swift"
rg -Fq 'static func postJSON' "$ROOT/Sources/ServiceProbe.swift"
# 内置窗口是默认界面：Dock 常驻、主菜单装上。回退到浏览器只能通过设置显式开启。
rg -Fq 'HarnessWindowController' "$ROOT/Sources/main.swift" "$ROOT/Sources/HarnessWindowController.swift"
rg -Fq 'HarnessWindowSupport.action' "$ROOT/Sources/main.swift" "$ROOT/Sources/HarnessWindowSupport.swift"
rg -Fq 'NSApp.setActivationPolicy(.regular)' "$ROOT/Sources/main.swift"
if rg -q 'setActivationPolicy(.accessory)' "$ROOT/Sources/main.swift"; then
  echo "启动器必须是常规 App（Dock 图标 + 主菜单），不能退回 LSUIElement" >&2
  exit 1
fi
rg -Fq 'AppMenuSupport.makeMainMenu' "$ROOT/Sources/main.swift" "$ROOT/Sources/AppMenuSupport.swift"
rg -Fq 'settings.embeddedHarnessWindow' "$ROOT/Sources/main.swift" "$ROOT/Sources/SettingsWindowController.swift" "$ROOT/Sources/UpdateSupport.swift"
rg -Fq 'presentHarnessWindow' "$ROOT/Sources/main.swift"
# 运行中存活看护不许被删：接管（复用）的实例没有进程句柄，它退出后启动器若
# 仍停在 running，每次「打开」都只会把同一个死端口再加载一遍——用户看到的就是
# 「Harness 页面打不开 / Could not connect to the server」，而且再也进不去。
rg -Fq 'startRuntimeWatchdog' "$ROOT/Sources/main.swift"
rg -Fq 'recoverDeadHarness' "$ROOT/Sources/main.swift"
rg -Fq 'onConnectionFailure' "$ROOT/Sources/main.swift" "$ROOT/Sources/HarnessWindowController.swift"
rg -Fq 'NSSelectorFromString("setSecurityRestrictionMode:")' "$ROOT/Sources/HarnessWindowController.swift"
rg -Fq 'setValue(' "$ROOT/Sources/HarnessWindowController.swift"
rg -Fq 'forKey: "securityRestrictionMode"' "$ROOT/Sources/HarnessWindowController.swift"
rg -Fq 'shouldUseWebKitCompatibilityMode' "$ROOT/Sources/HarnessWindowSupport.swift" "$ROOT/scripts/test-harness-window.swift"
rg -Fq 'isConnectionFailure' "$ROOT/Sources/RuntimeHealthSupport.swift"
rg -Fq 'window.setFrameAutosaveName' "$ROOT/Sources/HarnessWindowController.swift"
rg -Fq 'runOpenPanelWith' "$ROOT/Sources/HarnessWindowController.swift"
rg -Fq 'WKDownloadDelegate' "$ROOT/Sources/HarnessWindowController.swift"
# 关窗/重启必须释放并重建页面，否则一个长会话的 WebContent 会在后台常驻；
# 用户主动关窗后也不许被自动重启重新拉起来。
rg -Fq 'releaseWebView' "$ROOT/Sources/HarnessWindowController.swift"
rg -Fq 'shouldRecreateWebView' "$ROOT/Sources/HarnessWindowSupport.swift" "$ROOT/Sources/main.swift"
rg -Fq 'shouldAutoPresentHarness' "$ROOT/Sources/HarnessWindowSupport.swift" "$ROOT/Sources/main.swift"
rg -Fq 'harnessWindowClosedByUser' "$ROOT/Sources/main.swift"
rg -Fq 'WebContentReloadPolicy' "$ROOT/Sources/HarnessWindowSupport.swift" "$ROOT/Sources/HarnessWindowController.swift" "$ROOT/scripts/test-harness-window.swift"
rg -Fq 'RapidRestartGuard' "$ROOT/Sources/RuntimeHealthSupport.swift" "$ROOT/Sources/main.swift" "$ROOT/scripts/test-runtime-health.swift"
# 只有 HarnessWindowController 能碰 WebKit：页面代码散回 main.swift 就不可测了。
# 只查 import（注释里提到 WKWebView 是正常的架构说明，不能拿它当违规）。
if rg -q '^import WebKit' "$ROOT/Sources/main.swift"; then
  echo "WebKit 只许出现在 Sources/HarnessWindowController.swift" >&2
  exit 1
fi
# 反例守卫：标签定位失败的文案与分支只许在 SessionJumpSupport 里定义，回退到
# main.swift 的 switch 就是把可测逻辑又塞回不可测的地方。
if rg -q '未找到匹配标签页' "$ROOT/Sources/main.swift"; then
  echo "标签定位失败的判断/文案只许在 SessionJumpSupport（main.swift 只调用）" >&2
  exit 1
fi
rg -q -- '--registry' "$ROOT/Sources/DSHRuntimeSupport.swift"
if rg -q 'npx --prefer-offline --yes @deepseek-ai/dsh' "$ROOT/Sources/main.swift" "$ROOT/Sources/DSHUpdateSupport.swift"; then
  echo "launcher must not bootstrap dsh through npx" >&2
  exit 1
fi
rg -q 'npm_config_legacy_peer_deps.*false' "$ROOT/Sources/LauncherEnvironment.swift"
rg -q 'npm_config_fetch_retries' "$ROOT/Sources/LauncherEnvironment.swift"
# First-install memory budget: fetch concurrency is capped at 16 and npm's V8
# heap ceiling is bounded (see npmMaxOldSpaceSizeMB) so a fresh dsh install
# stays far below the ~3GB peak that unbounded settings produced.
rg -q 'npm_config_maxsockets.*"16"' "$ROOT/Sources/LauncherEnvironment.swift"
if rg -q 'npm_config_maxsockets.*"50"' "$ROOT/Sources/LauncherEnvironment.swift"; then
  echo "npm fetch concurrency must stay at 16 for the first-install memory budget" >&2
  exit 1
fi
rg -q 'npmMaxOldSpaceSizeMB' "$ROOT/Sources/DSHRuntimeSupport.swift"
rg -q 'appendCapturedOutput' "$ROOT/Sources/DSHRuntimeSupport.swift"
rg -q 'maxCapturedOutputBytes' "$ROOT/Sources/DSHRuntimeSupport.swift"
# Lockfile-based first install: the bundled dsh-runtime spec must exist, the
# install path must switch to `npm ci` when it is present, and build scripts
# must ship it inside the app bundle.
test -s "$ROOT/Resources/dsh-runtime/package.json"
test -s "$ROOT/Resources/dsh-runtime/package-lock.json"
rg -q 'bundledRuntimeSpec' "$ROOT/Sources/DSHRuntimeSupport.swift"
rg -q '"ci", "--prefix"' "$ROOT/Sources/DSHRuntimeSupport.swift"
rg -q 'Resources/dsh-runtime' "$ROOT/scripts/build-app.sh" "$ROOT/scripts/build-universal.sh"
if [[ "$(rg -c -- '--no-package-lock' "$ROOT/Sources/DSHRuntimeSupport.swift")" != "1" ]]; then
  echo "--no-package-lock must only appear once, on the fallback (no bundled spec) install path" >&2
  exit 1
fi
# Irregular-update path: version mismatch must drive a forced lockfile reinstall
rg -q 'needsRuntimeUpgrade' "$ROOT/Sources/DSHRuntimeSupport.swift"
rg -q 'bundledDSHVersion' "$ROOT/Sources/DSHRuntimeSupport.swift"
rg -q 'installedDSHVersion' "$ROOT/Sources/DSHRuntimeSupport.swift"
rg -q 'force: isUpgrade' "$ROOT/Sources/main.swift"
rg -q 'DSHInstallMode' "$ROOT/Sources/main.swift"
rg -q 'hasHarnessInstall' "$ROOT/Sources/DSHRuntimeSupport.swift" "$ROOT/Sources/main.swift"
rg -q 'case firstInstall, upgrade, repair' "$ROOT/Sources/main.swift"
rg -Fq '检测到已有 DeepSeek Harness 安装' "$ROOT/Sources/main.swift"
rg -Fq '不影响你的会话、归档与插件数据' "$ROOT/Sources/main.swift"
if rg -q 'npm_config_progress.*false|--progress=false' "$ROOT/Sources/DSHRuntimeSupport.swift" "$ROOT/Sources/LauncherEnvironment.swift"; then
  echo "npm installation progress must remain enabled" >&2
  exit 1
fi
rg -q '启动超过 10 分钟' "$ROOT/Sources/main.swift"
rg -q 'DSHRuntimeSupport.isInstalled' "$ROOT/Sources/DSHUpdateSupport.swift"
rg -q 'runtime.installing-' "$ROOT/Sources/main.swift" "$ROOT/scripts/install-from-app.sh" "$ROOT/scripts/uninstall.sh"
rg -q '正在安装 Deepseek Harness' "$ROOT/Sources/main.swift"
rg -q '"web",' "$ROOT/Sources/main.swift"
rg -Fq 'npx @deepseek-ai/dsh web' "$ROOT/Sources/main.swift" "$ROOT/README.md"
if rg -q 'func applicationWillTerminate' "$ROOT/Sources/main.swift"; then
  echo "launcher exit must not synchronously stop the Harness backend" >&2
  exit 1
fi
rg -q 'menu\.showsStateColumn = false' "$ROOT/Sources/main.swift"
rg -q 'item\.offStateImage = nil' "$ROOT/Sources/main.swift"
rg -q 'let settingsItem = makeSettingsMenuItem()' "$ROOT/Sources/main.swift"
rg -Fq 'menuRowItem(title: "设置…", action: #selector(openSettings), keyEquivalent: ",")' "$ROOT/Sources/main.swift"
rg -Fq 'keyEquivalent: ","' "$ROOT/Sources/main.swift"
rg -Fq 'keyEquivalentModifierMask = keyEquivalent.isEmpty ? [] : [.command]' "$ROOT/Sources/main.swift"
rg -Fq 'RegisterEventHotKey' "$ROOT/Sources/GlobalHotKey.swift"
rg -Fq '"view", "@deepseek-ai/dsh", "version"' "$ROOT/Sources/DSHUpdateSupport.swift"
rg -Fq 'scheduleDSHUpdateCheck' "$ROOT/Sources/main.swift"
rg -Fq 'ServiceProbe.body' "$ROOT/Sources/main.swift"
rg -Fq 'nodeEnvironment' "$ROOT/Sources/LauncherEnvironment.swift"
rg -Fq '检查 Deepseek Harness 更新' "$ROOT/Sources/main.swift"
# dsh 更新检查：npm dist-tags + GitHub Release 双来源（npm 的 latest 常落后于刚发的
# Release），是否安装由用户决定（更新/稍后/跳过此版本），跳过会被记住。
rg -Fq '["view", "@deepseek-ai/dsh", "dist-tags", "versions", "--json"]' "$ROOT/Sources/DSHUpdateSupport.swift"
rg -Fq 'deepseek-ai/deepseek-harness/releases.atom' "$ROOT/Sources/DSHUpdateSupport.swift"
rg -Fq 'compareDSHVersions' "$ROOT/Sources/NpmVersionSupport.swift" "$ROOT/Sources/DSHUpdateSupport.swift" "$ROOT/scripts/test-dsh-version-support.swift"
rg -Fq 'static func bestAnnounceable' "$ROOT/Sources/DSHUpdateSupport.swift"
rg -Fq 'checkAnnounceable' "$ROOT/scripts/test-dsh-version-support.swift"
if rg -q 'DSHUpdatePlanner\.shouldAnnounce' "$ROOT/Sources" "$ROOT/scripts"; then
  echo "dsh 公告口径只能有一个入口（bestAnnounceable），不要再引入 shouldAnnounce" >&2
  exit 1
fi
rg -Fq 'if interactive { presentDSHUpdate(report: report) }' "$ROOT/Sources/main.swift"
rg -Fq '跳过此版本' "$ROOT/Sources/main.swift"
rg -Fq 'skippedDSHVersion' "$ROOT/Sources/main.swift" "$ROOT/Sources/UpdateSupport.swift"
# 「忽略/跳过」是两条链路都有的能力（启动器自更新以前没有，角标会一直亮到更新为止）：
# 跳过的版本不进菜单标题、不亮角标，但手动点菜单仍会弹窗，所以第三个按钮要在
# 「跳过此版本 / 取消跳过此版本」之间切换。
rg -Fq 'skippedLauncherVersion' "$ROOT/Sources/main.swift" "$ROOT/Sources/UpdateSupport.swift"
rg -Fq 'LauncherUpdatePolicy.shouldAnnounce' "$ROOT/Sources/main.swift"
rg -Fq 'skipped ? "取消跳过此版本" : "跳过此版本"' "$ROOT/Sources/main.swift"
# 跳过记录只在「真的装上了 ≥ 跳过版本」之后作废（检查开头的自愈），以及用户点
# 「取消跳过」。历史 bug 是在安装脚本动手前就清空：hdiutil/安装失败时版本没换成，
# 跳过决定却已经丢了。清空点只有这两处；新增第三处请连同这条断言一起改。
rg -Fq 'LauncherUpdatePolicy.shouldClearSkip' "$ROOT/Sources/main.swift" "$ROOT/Sources/UpdateSupport.swift" "$ROOT/scripts/test-update-support.swift"
if [[ "$(rg -c 'skippedLauncherVersion = nil' "$ROOT/Sources/main.swift")" != "2" ]]; then
  echo "skippedLauncherVersion 只允许在「检查开头自愈」与「取消跳过」两处清空" >&2
  exit 1
fi
# 菜单标题只在 LauncherMenuTitle 里定义：四个检查结果各自写字面量，正是「.failed 只改
# 标题、角标却不动」那类不一致的来源。
rg -Fq 'enum LauncherMenuTitle' "$ROOT/Sources/UpdateSupport.swift"
rg -Fq 'LauncherMenuTitle.launcherUpdate' "$ROOT/Sources/main.swift"
rg -Fq 'LauncherMenuTitle.idle' "$ROOT/Sources/main.swift"
rg -Fq 'launcherUpdate(pendingVersion: nil)' "$ROOT/scripts/test-update-support.swift"
if rg -Fq '检测启动器（DHL）更新' "$ROOT/Sources/main.swift"; then
  echo "菜单标题必须走 LauncherMenuTitle，main.swift 里不许再写标题字面量" >&2
  exit 1
fi
# main.swift 约 2700 行且主类只有一个：定位靠 // MARK 分区，少一段等于那一段又得靠
# grep 从头翻。新增章节时把名字加进这个列表。
for section in 顶部辅助类型 生命周期 状态栏与菜单 'dsh 更新检查' 浏览器打开与连接探测 进程停止与重启 设置窗口与全局快捷键 启动器自更新 启动与端口选择 运行环境安装与恢复 菜单栏角标; do
  if ! rg -Fq "// MARK: - $section" "$ROOT/Sources/main.swift"; then
    echo "main.swift 缺少 // MARK 分区：$section" >&2
    exit 1
  fi
done
rg -Fq 'isSkipped' "$ROOT/scripts/test-update-support.swift" "$ROOT/scripts/test-dsh-version-support.swift"
# 跳过之后菜单行必须回到普通标题：再挂一个「（已跳过 vX）」长标题，正是用户抱怨的
# 「那行一直占在最显眼的位置」。
if rg -Fq '（已跳过' "$ROOT/Sources/main.swift"; then
  echo "skipped versions must not leave a long menu title behind" >&2
  exit 1
fi
# 多个新版本时让用户挑：下拉列出全部比当前新的候选，切换时刷新说明与按钮。
rg -Fq 'DSHUpdatePlanner.selectableUpdates' "$ROOT/Sources/main.swift" "$ROOT/Sources/DSHUpdateSupport.swift"
rg -Fq 'NSPopUpButton' "$ROOT/Sources/DSHUpdateVersionPicker.swift"
rg -Fq 'DSHUpdateVersionPicker(' "$ROOT/Sources/main.swift"
# 提示框统一外观：SF Symbol 语气图标 + 圆角信息卡，正文不堆细节。
rg -Fq 'AlertDesign.style' "$ROOT/Sources/main.swift"
rg -Fq 'AlertDesign.accessory' "$ROOT/Sources/main.swift"
rg -Fq 'AlertDesign.card' "$ROOT/Sources/main.swift"
rg -Fq 'NSImage.SymbolConfiguration' "$ROOT/Sources/AlertDesign.swift"
rg -Fq 'cornerCurve = .continuous' "$ROOT/Sources/AlertDesign.swift"
# 插件侧仍按会话收敛事件（启动器已不消费，但缓冲语义别退化）。
rg -Fq 'sessionLabelFromId' "$ROOT/Plugins/DSHSessionNotify/lib/index.js"
# 排队消息场景：被打断的回合不算完成；新一轮开始（turn/start）要撤销该会话的未读提醒。
rg -Fq "if (reason === 'aborted') return null;" "$ROOT/Plugins/DSHSessionNotify/lib/index.js"
rg -Fq 'summarizeTurnStart' "$ROOT/Plugins/DSHSessionNotify/lib/index.js"
rg -Fq "kind: 'resumed'" "$ROOT/Plugins/DSHSessionNotify/lib/index.js"
rg -Fq 'snapshotEvents' "$ROOT/Plugins/DSHSessionNotify/lib/index.js"
rg -Fq 'selectableUpdates' "$ROOT/scripts/test-dsh-version-support.swift"
# 自动检查只改菜单标题：不得出现「检查完直接安装」的路径。
if rg -q 'applyDSHUpdateReport.*updateDSHNow|performDSHUpdateCheck.*updateDSHNow' "$ROOT/Sources/main.swift"; then
  echo "dsh updates must never install without the user choosing Update" >&2
  exit 1
fi
rg -Fq 'npm dist-tags' "$ROOT/README.md" "$ROOT/README.en.md"
# README 里的「当前 App 版本」必须与包内版本一致：脚本化之前两边各走各的
# （README 停在 0.3.9，包内已是 0.3.10-1.1），用户照 README 会以为是另一版。
rg -Fq "当前 App 版本为 \`$APP_VERSION\`" "$ROOT/README.md"
rg -Fq "The current App version is \`$APP_VERSION\`" "$ROOT/README.en.md"
if rg -Fq 'dsh 检查只比较 npm 最新版本' "$ROOT/README.md"; then
  echo "README must document the dual-source dsh update check" >&2
  exit 1
fi
# 文档标点：区间与约数一律用 `-` / 「约」，不写 `~`。这套渲染器把成对的 `~` 当
# 删除线，中文写作又习惯拿它当区间符，结果是「0.3~0.6GB … ~3GB」整段被划掉并误读。
# 路径里的 `~/` 不动（`~` 后面不是数字），所以只堵「数字~数字」和「~数字」。
if rg -n -e '[0-9]~[0-9]' -e '~[0-9]' "$ROOT/README.md" "$ROOT/README.en.md" "$ROOT/TESTING.md"; then
  echo "文档里的区间/约数请用 - 或「约」，不要用 ~（成对的 ~ 会渲染成删除线）" >&2
  exit 1
fi
# 中英两份 README 是同一份内容的两个手写副本，长期以来一直漂移（补齐前：中文 11 个
# 二级标题 / 英文 10 个，表格行 24 vs 27）。这里卡结构与行数，不卡措辞：新增一节或
# 一行表格必须同时落到两份文件上。
for marker in '^## ' '^### ' '^\| '; do
  zh="$(rg -c "$marker" "$ROOT/README.md" || true)"
  en="$(rg -c "$marker" "$ROOT/README.en.md" || true)"
  if [[ "${zh:-0}" != "${en:-0}" ]]; then
    echo "中英 README 结构不一致：$marker 中文 ${zh:-0} 处 / 英文 ${en:-0} 处" >&2
    exit 1
  fi
done
rg -Fq 'globalHotKeyEnabled' "$ROOT/Sources/UpdateSupport.swift"
rg -Fq '请按下快捷键' "$ROOT/Sources/SettingsWindowController.swift"
# 复用的设置窗口：窗口不可见时 present() 必须重新按已保存设置填一遍控件。
rg -Fq 'loadSettings()' "$ROOT/Sources/SettingsWindowController.swift"
rg -Fq '取消后再打开设置，勾选状态必须回到已保存的设置' "$ROOT/scripts/test-settings-window.swift"
rg -Fq 'globalHotKeyManager' "$ROOT/Sources/main.swift"
if rg -q 'SettingsMenuItemView' "$ROOT/Sources/main.swift"; then
  echo "legacy settings-only menu view must be removed" >&2
  exit 1
fi
if rg -q '"web", "--no-open".*"--patch"' "$ROOT/Sources/main.swift"; then
  echo "invalid Harness argument order" >&2
  exit 1
fi
mkdir -p "$ROOT/build"
swiftc "$ROOT/scripts/test-update-support.swift" "$ROOT/Sources/UpdateSupport.swift" -o "$ROOT/build/test-update-support"
"$ROOT/build/test-update-support"
swiftc "$ROOT/scripts/test-release-notes.swift" "$ROOT/Sources/ReleaseNotesSupport.swift" -o "$ROOT/build/test-release-notes"
"$ROOT/build/test-release-notes"
# Web 入口解析：dsh 打印的公开地址（--public-url，如 Tailscale 域名）必须 rebase
# 回本机 loopback；否则内置窗口拿公开域名换 cookie，任何网络波动都会落到 401 页。
swiftc "$ROOT/scripts/test-harness-web-compat.swift" "$ROOT/Sources/HarnessWebCompatibility.swift" -o "$ROOT/build/test-harness-web-compat"
"$ROOT/build/test-harness-web-compat"
swiftc "$ROOT/scripts/test-dsh-update-readiness.swift" "$ROOT/Sources/DSHUpdateReadiness.swift" -o "$ROOT/build/test-dsh-update-readiness"
"$ROOT/build/test-dsh-update-readiness"
swiftc "$ROOT/scripts/test-plugin-isolation.swift" "$ROOT/Sources/PluginIsolationSupport.swift" -o "$ROOT/build/test-plugin-isolation"
"$ROOT/build/test-plugin-isolation"
swiftc "$ROOT/scripts/test-plugin-updates.swift" "$ROOT/Sources/PluginUpdateSupport.swift" -o "$ROOT/build/test-plugin-updates"
"$ROOT/build/test-plugin-updates"
# 会话完成统计：未读按会话去重、bootId 重启重置、resumed/viewed/aborted 撤销、
# 落盘恢复、菜单文案与角标文本。这是菜单栏 / Dock 数字的唯一数据源。
swiftc "$ROOT/scripts/test-session-notify.swift" "$ROOT/Sources/SessionNotifySupport.swift" -o "$ROOT/build/test-session-notify"
"$ROOT/build/test-session-notify"
# 浏览器回退模式打开页面与完成提醒跳转：点击处置 / 请求体 / 页面计划 /
# 失败诊断 / 降级顺序 / 多实例寻址。
swiftc "$ROOT/scripts/test-session-jump.swift" "$ROOT/Sources/SessionJumpSupport.swift" "$ROOT/Sources/BrowserConnectionSupport.swift" "$ROOT/Sources/BrowserAutomationSupport.swift" -o "$ROOT/build/test-session-jump" -framework AppKit
"$ROOT/build/test-session-jump"
# 内置 Harness 窗口（WKWebView）的决策：打开/重载/只前置、外链外开、下载落点、
# 失败页与主菜单（没有编辑菜单，WKWebView 的 ⌘C/⌘V 会静默失效）。
swiftc "$ROOT/scripts/test-harness-window.swift" "$ROOT/Sources/HarnessWindowSupport.swift" "$ROOT/Sources/AppMenuSupport.swift" -o "$ROOT/build/test-harness-window" -framework AppKit
"$ROOT/build/test-harness-window"
# 提示框外观与版本选择器：纯 AppKit 视图，直接构造/量尺寸/触发动作来断言。
swiftc "$ROOT/scripts/test-alert-design.swift" "$ROOT/Sources/AlertDesign.swift" "$ROOT/Sources/AlertBoundary.swift" "$ROOT/Sources/DSHUpdateVersionPicker.swift" "$ROOT/Sources/ReleaseNotesSupport.swift" "$ROOT/Sources/NpmVersionSupport.swift" "$ROOT/Sources/DSHUpdateSupport.swift" "$ROOT/Sources/UpdateSupport.swift" "$ROOT/Sources/LauncherEnvironment.swift" "$ROOT/Sources/DSHRuntimeSupport.swift" "$ROOT/Sources/RuntimeLaunchPlanner.swift" -o "$ROOT/build/test-alert-design" -framework AppKit
"$ROOT/build/test-alert-design"
swiftc "$ROOT/scripts/test-launcher-support.swift" "$ROOT/Sources/ArchivePluginSupport.swift" "$ROOT/Sources/LogSupport.swift" -o "$ROOT/build/test-launcher-support"
"$ROOT/build/test-launcher-support"
# 菜单栏角标：离屏合成后逐像素验（画歪/画重叠/看不见都不会崩，只能这么测）。
swiftc "$ROOT/scripts/test-status-badge.swift" "$ROOT/Sources/StatusBadgeSupport.swift" -o "$ROOT/build/test-status-badge" -framework AppKit
"$ROOT/build/test-status-badge"
# 设置窗口是复用的：取消后再打开必须回到已保存的设置（否则界面显示的是被取消掉的
# 勾选与间隔，用户以为生效了）。
swiftc "$ROOT/scripts/test-settings-window.swift" "$ROOT/Sources/SettingsWindowController.swift" "$ROOT/Sources/DynamicLayerView.swift" "$ROOT/Sources/AlertDesign.swift" "$ROOT/Sources/AlertBoundary.swift" "$ROOT/Sources/UpdateSupport.swift" "$ROOT/Sources/DSHUpdateSupport.swift" "$ROOT/Sources/NpmVersionSupport.swift" "$ROOT/Sources/DSHRuntimeSupport.swift" "$ROOT/Sources/RuntimeLaunchPlanner.swift" "$ROOT/Sources/LauncherEnvironment.swift" "$ROOT/Sources/GlobalHotKey.swift" -o "$ROOT/build/test-settings-window" -framework AppKit
"$ROOT/build/test-settings-window"
swiftc "$ROOT/scripts/test-global-hotkey.swift" "$ROOT/Sources/GlobalHotKey.swift" -o "$ROOT/build/test-global-hotkey"
"$ROOT/build/test-global-hotkey"
swiftc "$ROOT/scripts/test-dsh-version-support.swift" "$ROOT/Sources/UpdateSupport.swift" "$ROOT/Sources/LauncherEnvironment.swift" "$ROOT/Sources/DSHRuntimeSupport.swift" "$ROOT/Sources/RuntimeLaunchPlanner.swift" "$ROOT/Sources/NpmVersionSupport.swift" "$ROOT/Sources/DSHUpdateSupport.swift" -o "$ROOT/build/test-dsh-version-support"
"$ROOT/build/test-dsh-version-support"
swiftc "$ROOT/scripts/test-dsh-install-progress.swift" "$ROOT/Sources/DSHInstallProgress.swift" -o "$ROOT/build/test-dsh-install-progress"
"$ROOT/build/test-dsh-install-progress"
# 启动期运行环境决策：每个分支都必须是「直接启动」或「先问用户」，不允许自己开装。
swiftc "$ROOT/scripts/test-runtime-launch-plan.swift" "$ROOT/Sources/RuntimeLaunchPlanner.swift" -o "$ROOT/build/test-runtime-launch-plan"
"$ROOT/build/test-runtime-launch-plan"
# 运行期存活判据：接管实例退出后必须重启（否则「Harness 页面打不开 /
# Could not connect」且再也进不去），同时不能因为一次慢探测误杀健康实例。
swiftc "$ROOT/scripts/test-runtime-health.swift" "$ROOT/Sources/RuntimeHealthSupport.swift" -o "$ROOT/build/test-runtime-health" -framework Foundation
"$ROOT/build/test-runtime-health"
# 界面文字对比度：夜间模式下勾选框标签曾只有 1.2:1（近黑画在深色卡片上），
# 三级灰小字也只有 2.3:1。这里按 WCAG 算系统语义色的真实对比度，并守卫
# 关键文案必须用正文色。
swiftc -parse-as-library "$ROOT/scripts/test-contrast.swift" -o "$ROOT/build/test-contrast" -framework AppKit
"$ROOT/build/test-contrast"
# 旧版 WebKit 没有 CSS 锚点定位，而 DSH 前端只靠它定位弹层且无降级——不注入
# 降级脚本时，macOS 15 及更早系统上所有菜单都叠在窗口左上角。
swiftc -parse-as-library "$ROOT/scripts/test-anchor-fallback.swift" "$ROOT/Sources/HarnessAnchorFallback.swift" -o "$ROOT/build/test-anchor-fallback"
"$ROOT/build/test-anchor-fallback"
# 降级脚本的行为（用 node 跑真实逻辑）：不支持锚点时按触发元素摆位、支持时不动。
if command -v node >/dev/null 2>&1; then
  node "$ROOT/scripts/test-anchor-fallback.js"
else
  echo "跳过 test-anchor-fallback.js：未找到 node"
fi
# 动态颜色不能被 .cgColor 冻结：浅色下创建的窗口切到夜间后必须重新解析图层色，
# 否则卡片停在纯白底、配白字（真实事故）。
swiftc -parse-as-library "$ROOT/scripts/test-dynamic-layer.swift" "$ROOT/Sources/DynamicLayerView.swift" -o "$ROOT/build/test-dynamic-layer" -framework AppKit
"$ROOT/build/test-dynamic-layer"
swiftc "$ROOT/scripts/test-dsh-runtime-support.swift" "$ROOT/Sources/LauncherEnvironment.swift" "$ROOT/Sources/DSHRuntimeSupport.swift" "$ROOT/Sources/NpmVersionSupport.swift" "$ROOT/Sources/DSHUpdateSupport.swift" "$ROOT/Sources/UpdateSupport.swift" "$ROOT/Sources/RuntimeLaunchPlanner.swift" -o "$ROOT/build/test-dsh-runtime-support"
RUNTIME_TEST_HOME="$(mktemp -d /tmp/dsh-runtime-home.XXXXXX)"
# macOS ignores the HOME env var for NSHomeDirectory(); DSHRuntimeSupport honors
# DSH_HOME, so use it to isolate the runtime tests from the real ~/.dsh.
DSH_HOME="$RUNTIME_TEST_HOME" "$ROOT/build/test-dsh-runtime-support"
find "$RUNTIME_TEST_HOME" -depth -type f -delete 2>/dev/null || true
find "$RUNTIME_TEST_HOME" -depth -type l -delete 2>/dev/null || true
find "$RUNTIME_TEST_HOME" -depth -type d -empty -delete 2>/dev/null || true
# 打包三件套（universal 构建 / 安装器 / DMG）占了整轮回归的大头，却和逻辑改动
# 无关：迭代时用 --fast 跳过，提交前和 CI 仍然跑全量。
if (( FAST )); then
  echo "跳过打包（--fast）：universal 构建 / 安装器 / DMG 均未跑"
else
  "$ROOT/scripts/build-app.sh" >/dev/null
  test -x "$ROOT/build/Deepseek Harness Launcher.app/Contents/MacOS/DHL"
  plutil -extract CFBundleDisplayName raw "$ROOT/build/Deepseek Harness Launcher.app/Contents/Info.plist" | grep -qx 'Deepseek Harness Launcher'
  test -f "$ROOT/build/Deepseek Harness Launcher.app/Contents/Resources/DHL.icns"
  test -x "$ROOT/build/Deepseek Harness Launcher.app/Contents/Resources/install-from-app.sh"
  "$ROOT/scripts/build-universal.sh" >/dev/null
  lipo -info "$ROOT/build/Deepseek Harness Launcher.app/Contents/MacOS/DHL" | grep -q 'x86_64.*arm64\|arm64.*x86_64'
  test -f "$ROOT/build/Deepseek Harness Launcher.app/Contents/Resources/menubar-creature.png"
  # 发布包必须带齐三个内置插件的运行时文件，但不能把仓库里的 test/ 与空的
  # Sources/ 占位目录一起签进去。查产物本身，不查脚本里有没有写 --exclude。
  for plugin in DSHArchiveManager DSHPluginManager DSHSessionNotify DSHUIEnhanced; do
    plugin_dir="$ROOT/build/Deepseek Harness Launcher.app/Contents/Resources/$plugin"
    test -f "$plugin_dir/package.json"
    test -f "$plugin_dir/cordis.patch.yml"
    test -d "$plugin_dir/lib"
    if [[ -d "$plugin_dir/test" || -d "$plugin_dir/Sources" ]]; then
      echo "release bundle must not ship plugin tests or empty placeholders: $plugin" >&2
      exit 1
    fi
  done
  codesign --verify --deep --strict "$ROOT/build/Deepseek Harness Launcher.app"
  "$ROOT/scripts/build-installer-app.sh" >/dev/null
  test -x "$ROOT/build/双击完成安装或更新.app/Contents/MacOS/DHLInstaller"
  test -x "$ROOT/build/双击完成安装或更新.app/Contents/Resources/install-from-app.sh"
  test -d "$ROOT/build/双击完成安装或更新.app/Contents/Resources/Deepseek Harness Launcher.app"
  lipo -info "$ROOT/build/双击完成安装或更新.app/Contents/MacOS/DHLInstaller" | grep -q 'x86_64.*arm64\|arm64.*x86_64'
  codesign --verify --deep --strict "$ROOT/build/双击完成安装或更新.app"
  rg -Fq 'appendingPathComponent(".Deepseek Harness Launcher-payload.app")' "$ROOT/Installer/main.swift"
  rg -Fq 'cp -R "$ROOT/build/Deepseek Harness Launcher.app" "$STAGE/.Deepseek Harness Launcher-payload.app"' "$ROOT/scripts/build-dmg.sh"
  if rg -Fq 'ln -s /Applications' "$ROOT/scripts/build-dmg.sh"; then
    echo "DMG must expose only the installation entry" >&2
    exit 1
  fi
  "$ROOT/scripts/build-dmg.sh" >/dev/null
  DMG="$ROOT/dist/Deepseek Harness Launcher.dmg"
  test -s "$DMG"
  # CI 偶发在 DMG 刚生成后遇到 "Resource temporarily unavailable"；短暂退避后
  # 再验，连续失败仍然让回归失败，不能把真实损坏当成瞬时占用放过去。
  dmg_verify_ok=0
  for attempt in 1 2 3; do
    if dmg_verify_output="$(hdiutil verify "$DMG" 2>&1)"; then
      dmg_verify_ok=1
      break
    fi
    print -u2 "hdiutil verify 第 $attempt 次失败：$dmg_verify_output"
    if (( attempt < 3 )); then
      sleep $((attempt * 2))
    fi
  done
  if (( ! dmg_verify_ok )); then
    print -u2 "DMG 校验失败（已重试 3 次）：$DMG"
    exit 1
  fi
fi
# 覆盖率门禁：插件的每个源文件都要 100% 行覆盖。
# 放在打包之前 —— 它是逻辑门禁，不该被 macOS 打包步骤挡住（Windows CI 上跳过打包
# 时也要能跑）。判定由 coverage-check.mjs 自己解 V8 原始覆盖数据得出
# （不用 node 的报告表格：它跨进程聚合时会掩盖「某个进程没跑到」的分支，
#  给出假绿灯 —— 详见那个脚本里的说明）。
if [[ "${DHL_SKIP_COVERAGE:-0}" != "1" ]]; then
  node "$ROOT/scripts/coverage-check.mjs"
fi
echo "Deepseek Harness Launcher regression checks passed"
