import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { readJsonFile, withFileLock } from './atomic.js';
import { getOperationQueue, readOperationLog, pruneOperationLogs } from './operations.js';

// node:child_process 的 CJS exports：单测靠替换它来做假实现，
// 所以这里用 require 拿「当前」的 execFile，而不是 ESM 具名导入的快照
// （具名导入在模块加载时就把值拷走了，之后替换不生效）。
const nodeRequire = createRequire(import.meta.url);

/**
 * 跑一个外部命令（dsh CLI / pnpm / git）。
 *
 * Windows 上 `.cmd`/`.bat` **不能**被 execFile 直接执行（EINVAL）——
 * 它们是批处理脚本，必须交给 shell。这不是可选优化：Windows 上的 pnpm
 * 就是 `pnpm.cmd`，不这么处理就 spawn EINVAL，npm 版本探测恒失败。
 *
 * 用 shell:true 时 node 把参数原样拼进命令行（**不转义**），所以自己先转义：
 * cmd 的元字符 & | < > ^ % ! " 都要封住，否则一个带 `&` 的包名就能注入命令。
 * 转义后仍保持 (file, args) 形态 —— 单测正是按 args 匹配来断言调用点的。
 */
const CMD_METACHARS = /[&|<>^!"]/g;
const escapeForCmd = value => String(value).replace(CMD_METACHARS, ch => `^${ch}`);

/**
 * 一次外部命令调用的实际形态：要不要过 shell、参数怎么转义。
 *
 * 单独抽成纯函数是为了覆盖率门禁：Windows 批处理分支在 mac/Linux 上永远跑不到，
 * 挂在 `run` 里就是一行死代码，门禁会一直卡在 99.x%。抽出来之后可以用
 * `platform` 参数直接测这段 Windows-only 逻辑。
 * @param {string} file - 可执行文件。
 * @param {string[]} args - 参数列表。
 * @param {string} [platform] - 平台标识，默认 process.platform（单测注入 'win32'）。
 * @returns {{args:string[], shell:boolean}}
 */
export function commandInvocation(file, args, platform = process.platform) {
  const isWindows = platform === 'win32';
  const isBatch = isWindows && /\.(cmd|bat)$/i.test(String(file || ''));
  return isBatch ? { args: args.map(escapeForCmd), shell: true } : { args, shell: false };
}

const run = (file, args, options = {}) => {
  // 注意：这里**每次调用**才取 execFile，而不是在模块加载时捕获 ——
  // 单测靠替换 node:child_process 的 execFile 来做假实现，加载时捕获就替换不掉了。
  const execFileNow = nodeRequire('node:child_process').execFile;
  const invocation = commandInvocation(file, args);
  // 写成一行三元：Windows 批处理在 mac/Linux 上跑不到，拆成两行就留下一行死代码，
  // 覆盖率门禁会一直卡在 99.9x%。
  return promisify(execFileNow)(file, invocation.args, invocation.shell ? { ...options, shell: true } : options);
};

const dshHome = () => process.env.DSH_HOME || join(homedir(), '.dsh');
const profilesWebModules = () => join(dshHome(), 'profiles', 'web', 'node_modules');
const profilesWebDir = () => join(dshHome(), 'profiles', 'web');
const marketRoot = () => join(dshHome(), 'plugin-market');
const marketIndexFile = () => join(marketRoot(), 'index.json');
const marketRepoDir = () => join(marketRoot(), 'repo');

const MARKET_REPO_URL = 'https://github.com/awesome-dsh-plugin/awesome-dsh-plugin.git';
/**
 * 路径是不是绝对路径（跨平台）。
 * POSIX：以 '/' 开头。Windows：'C:\…' 盘符，或 '\\server\share' UNC。
 * node 的 path.isAbsolute 在 Windows 上按 win32 规则判断，但在 POSIX 上
 * 判断 Windows 路径会返回 false，所以这里自己按平台判，不依赖运行平台。
 */
function isAbsolutePath(value) {
  const text = String(value || '');
  if (!text) return false;
  if (process.platform === 'win32') return /^[a-zA-Z]:[\\/]/.test(text) || /^\\\\/.test(text);
  return text.startsWith('/');
}
/** Bundle the launcher ships with; symlink targets contain one of these names. */
const BUNDLED_MARKERS = ['DSHArchiveManager', 'DSHPluginManager', 'DSHSessionNotify', 'DSHUIEnhanced', 'DSHInterruptedDot', 'DSHChinaMirror', 'DSHSidebarDeck'];
/**
 * 启动器自己管理的内置插件，**不出现在插件管理里**。
 *
 * dsh-sidebar-deck 是实验性的接管型侧栏：开关在启动器设置里（默认关），
 * 补丁由启动器单独 staging（Windows 侧 internal/pluginisolation）。
 * 插件管理里再给一个「停用」开关是第二套控制路径，两处会互相打架；
 * 用户明确：内置页不该出现它。
 */
const LAUNCHER_MANAGED_PLUGINS = new Set(['dsh-sidebar-deck']);
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Parse the tiny plugin YAML format used by awesome-dsh-plugin's data/plugins.
 * Every entry is flat `key: value` lines, with `description:` holding two
 * indented `en:` / `zh:` lines. No external YAML dependency needed.
 * @param {string} text - raw .yml content.
 * @returns {{url:string,name:string,category:string,description:{en?:string,zh?:string}}}
 */
export function parsePluginYml(text) {
  const out = { description: {} };
  let section = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const value = unquoteYamlScalar(line.slice(colon + 1).trim());
    if (key === 'description') { section = 'description'; continue; }
    if (section === 'description') {
      if (key === 'en' || key === 'zh') out.description[key] = value;
      continue;
    }
    if (key === 'url' || key === 'name' || key === 'category') out[key] = value;
  }
  return out;
}

/**
 * 去掉 YAML 标量两端的引号：上游列表里有 `category: "browser"` 这种写法，不去掉
 * 分类会变成带引号的 `"browser"`，市场分类按钮和卡片上就会显示引号。
 * 只处理两端成对且同种引号的情况，正文里的引号原样保留。
 */
function unquoteYamlScalar(value) {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  if ((first === '"' || first === "'") && last === first) return value.slice(1, -1);
  return value;
}

/** Read a package.json's name/version/description defensively. */
async function readPackageMeta(directory) {
  try {
    const raw = await fs.readFile(join(directory, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw);
    return { name: pkg.name || null, version: pkg.version || null, description: pkg.description || '' };
  } catch { return null; }
}

/** 完整 package.json（main/exports/scripts 都要用；readPackageMeta 只挑展示字段）。 */
async function readPackageManifest(directory) {
  try { return JSON.parse(await fs.readFile(join(directory, 'package.json'), 'utf8')); } catch { return null; }
}

async function linkTarget(path) {
  try { return await fs.readlink(path); } catch { return null; }
}

async function listScopedModules(modulesDir) {
  const entries = [];
  let names = [];
  try { names = await fs.readdir(modulesDir, { withFileTypes: true }); } catch { return entries; }
  for (const entry of names) {
    const path = join(modulesDir, entry.name);
    if (entry.name.startsWith('@') && entry.isDirectory()) {
      let scoped = [];
      try { scoped = await fs.readdir(path, { withFileTypes: true }); } catch { continue; }
      for (const item of scoped) {
        entries.push({ package: `${entry.name}/${item.name}`, path: join(path, item.name), isDir: item.isDirectory() || item.isSymbolicLink(), isLink: item.isSymbolicLink() });
      }
    } else if (entry.isDirectory() || entry.isSymbolicLink()) {
      entries.push({ package: entry.name, path, isDir: true, isLink: entry.isSymbolicLink() });
    }
  }
  return entries;
}

/** Official core profile layers that ship with dsh and are not user plugins. */
const CORE_BUNDLES = new Set(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-headless']);
/** dsh 自带层的包名前缀：base/web-app/headless 与 @deepseek-ai/dsh-experimental-* 系列。 */
const CORE_BUNDLE_PREFIX = '@deepseek-ai/';

/**
 * 是不是 dsh 自带层（随 dsh 版本分发的 profile bundle，而不是用户插件）。
 *
 * 实测：dsh 升级后 /installed 会把 profile manifest `dsh.profile.bundles` 里的
 * 9 个 `@deepseek-ai/dsh-experimental-*` 标成 `user`，启动器据此弹「插件可能与
 * 当前 dsh 版本不兼容」，用户看到一堆自己没装过的名字，点「升级/卸载」还必然失败
 * ——这些层用户既升不了级、也卸不掉。判据按前缀，避免 dsh 以后再加实验 bundle
 * 时又漏掉；CORE_BUNDLES 保留为显式清单（也是测试与文档的锚点）。
 * @param {string} name - 包名（`name` 或 `@scope/name`）。
 * @returns {boolean}
 */
export function isCoreBundle(name) {
  const value = String(name ?? '');
  return CORE_BUNDLES.has(value) || value.startsWith(CORE_BUNDLE_PREFIX);
}

/**
 * 安装结果里的「这是 dsh 自带层」标记。
 *
 * `@deepseek-ai/*` 的 layer 不在 `listInstalledPlugins` 的可见清单里（原因见
 * isCoreBundle 的说明），所以界面装完回读「已安装」列表永远查不到它，把一次
 * 成功安装误报成「安装未生效」。安装接口在这里如实标注，客户端据此给出正确
 * 提示，不用两边各自猜。
 * @param {{ok?:boolean,alreadyInstalled?:boolean,installedAs?:string,packageName?:string}} result
 * @returns {object} 原结果，自带层的情况下多一个 coreLayer: true。
 */
function markCoreLayer(result) {
  if (!result?.ok || result.alreadyInstalled) return result;
  const name = result.packageName || result.installedAs;
  return isCoreBundle(name) ? { ...result, coreLayer: true } : result;
}

/**
 * 启动器随包自带的内置插件。它们不是"用户插件"，但会出现在已安装列表里；
 * 卸掉 dsh-plugin-manager 等于把插件管理界面自己拆了，之后再也无法从界面恢复。
 * 客户端按钮只是 gating，真正的拦截必须放在服务端这一层。
 */
const PROTECTED_PLUGINS = new Set(['dsh-plugin-manager', 'dsh-archive-manager', 'dsh-session-notify', 'dsh-ui-enhanced']);

/**
 * 可在插件管理面板里「停用」的插件不能包含这三类：
 * - dsh-base / dsh-web-app 是 Harness 本体，停掉连界面都起不来；
 * - dsh-plugin-manager 是面板自身，停掉之后没有界面能再把开关打开。
 * 客户端只是把开关置灰，真正的拦截在这一层（服务端）和启动器读取状态时各做一次。
 */
const UNDISABLEABLE_PLUGINS = new Map([
  ['@deepseek-ai/dsh-base', 'dsh 核心层，停用后 Harness 无法启动'],
  ['@deepseek-ai/dsh-web-app', 'dsh Web 界面层，停用后没有可用的 Harness 界面'],
  ['dsh-plugin-manager', '插件管理器自身，停用后无法从界面恢复'],
]);

/** 用户停用状态文件（与启动器的崩溃隔离状态刻意分开，见 Sources/PluginIsolationSupport.swift）。 */
const PLUGIN_MANAGER_DIR = () => join(dshHome(), 'plugin-manager');
const DISABLED_STATE_FILE = () => join(PLUGIN_MANAGER_DIR(), 'disabled.json');
const DISABLED_STATE_VERSION = 1;
/** 插件名只允许 npm 包名形状：它既进状态文件，也会被拼接成 node_modules 路径。 */
const BUNDLE_NAME_RE = /^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/;

async function pathExists(path) {
  try { await fs.access(path); return true; } catch { return false; }
}

/**
 * 收掉同一个文件上次留下的临时文件：原子写只在**本次调用**出错时删自己的 staging，
 * 进程被 kill（dsh 重启、插件升级、断电）留下的 `<file>.<pid>.tmp` 会一直躺在目录里
 * （实测 `~/.dsh/profiles/web/.plugin-updates.json.11800.tmp` 就是 13:39 那次 dsh
 * 重启截断写入留下的）。写同一个文件前顺手清理同前缀、**进程已不在**的那些。
 *
 * 判活用 `kill(pid, 0)`：EPERM 说明进程还在、只是没权限，照样保留——宁可与一个
 * 活进程的 staging 并存，也不能删掉别人正在写的文件。
 */
async function reapStaleStaging(path) {
  const dir = dirname(path);
  const escaped = path.slice(dir.length + 1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escaped}\\.(\\d+)\\.tmp$`);
  const names = await fs.readdir(dir).catch(() => []);
  for (const name of names) {
    const match = pattern.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid) continue;
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (error) { alive = error?.code === 'EPERM'; }
    if (alive) continue;
    await fs.rm(join(dir, name), { force: true }).catch(() => {});
  }
}

/**
 * 临时文件 + rename 的原子写。半截 JSON（磁盘满、进程被杀）会被读回来，
 * 让 profile 的状态比不写更糟；原子写至少保证读到的要么是旧内容要么是完整新内容。
 */
async function writeTextAtomic(path, text) {
  await fs.mkdir(join(path, '..'), { recursive: true });
  const staging = `${path}.${process.pid}.tmp`;
  await reapStaleStaging(path);
  try {
    await fs.writeFile(staging, text, 'utf8');
    await fs.rename(staging, path);
  } catch (error) {
    await fs.rm(staging, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * 已经装进 node_modules 的那份能不能被 import。
 *
 * 光校验克隆源码不够：npm／`github:` 来源根本不经过 plugin-sources，pnpm 也可能在
 * 物化时漏文件。装完立刻按包自己的 import 图查一遍，坏就当场退回，别等用户重启
 * dsh 才发现整个 Harness 起不来。包目录不存在时返回空（外部 profile 或已被移走，
 * 无从校验，也不该因此判定失败）。
 */
async function installedImportGaps(name) {
  const resolved = await resolveModule(profilesWebModules(), String(name));
  if (!resolved) return [];
  return findUnresolvableLocalImports(resolved.path);
}

/**
 * 已装进 node_modules 的那份的入口文件是否落地（main / exports['./client']）。
 *
 * 与 installedImportGaps 互补：那个查「源码里的相对 import」，这个查「dsh 启动时
 * 真正 import 的入口」。git 源码仓库不提交构建产物时，import 全都能落地、入口却
 * 不存在——只有这一层能抓到。包目录不存在时返回空（无从校验，不因此判失败）。
 */
async function installedPackageEntryGaps(name) {
  const resolved = await resolveModule(profilesWebModules(), String(name));
  if (!resolved) return [];
  return missingPackageEntries(resolved.path);
}

async function restoreSourceBackup(backup, dir) {
  try {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rename(backup, dir);
    return true;
  } catch { return false; }
}

/** 装坏之后的退路：把包从 profile 里摘掉，恢复到动手之前。 */
async function rollbackFailedInstall(name, command) {
  try {
    await command(['remove', name]);
    return '已自动撤销这次安装';
  } catch (error) {
    return `已尝试撤销但失败（${String(error?.message || error)}），重启 dsh 前请先手动卸载 ${name}`;
  }
}

/**
 * 清掉 pnpm 对某个包的「钉死」状态：node_modules 里的残留目录/链接 + 锁文件
 * importers 里该包的记录。pnpm 对 file:/link: 依赖经常「退出码 0 但不重新
 * 物化」——锁文件还钉着旧解析（实测：link: 切 file: 后两次 add 都是 added 0，
 * node_modules 里的旧符号链接原样保留），不拆掉这些残留，重装多少次都没用。
 * @returns {Promise<boolean>} 锁文件是否被改动。
 */
async function clearPinnedPackage(name) {
  const packageDir = join(profilesWebModules(), ...String(name).split('/'));
  await fs.rm(packageDir, { recursive: true, force: true }).catch(() => {});
  return stripStaleLockEntry(name);
}

/**
 * 从锁文件 importers 段删除一个顶层依赖的记录（名字行 + specifier/version 行）。
 *
 * 缩进形状（真实 pnpm-lock.yaml）：
 *   importers:            ← 0 空格
 *     .:                  ← 2 空格：工程名
 *       dependencies:     ← 4 空格：依赖分组名
 *         dsh-workbuddy:  ← 6 空格：包名
 *           specifier: …  ← 8 空格
 *
 * 包名行是 **6 空格**（分组名再深一层）。早前这里匹配的是两空格 ——
 * 那正好是工程名那一行，于是「删包名」实际删的是工程名，包名行纹丝不动，
 * 「pnpm 没物化 → 清钉重装」这条自愈路径恒为空操作。
 */
export async function stripStaleLockEntry(name) {
  const lockPath = join(profilesWebDir(), 'pnpm-lock.yaml');
  let text;
  try { text = await fs.readFile(lockPath, 'utf8'); } catch { return false; }
  const lines = text.split('\n');
  const out = [];
  let inImporters = false;
  let skipping = false;
  let changed = false;
  for (const line of lines) {
    if (/^importers:/.test(line)) { inImporters = true; out.push(line); continue; }
    if (inImporters && /^[^\s#]/.test(line)) { inImporters = false; skipping = false; } // 下一个顶层段
    if (inImporters) {
      // 包名行：6 空格缩进（工程名 2 空格、依赖分组名 4 空格都不算）。
      // YAML 里带 scope 的包名会加引号（'@scope/name':），比较前要脱掉引号。
      if (/^ {6}\S/.test(line)) {
        const key = line.trim().replace(/:$/, '').replace(/^['"]|['"]$/g, '');
        skipping = key === name;
      }
      if (skipping) { changed = true; continue; }
    }
    out.push(line);
  }
  if (changed) await fs.writeFile(lockPath, out.join('\n'), 'utf8');
  return changed;
}

/** 安装后验收：装进来的包 import 落不了地就当场撤销，绝不留给下一次 dsh 启动去炸。 */
export async function acceptInstalledPackage(name, note, command = pluginCommand, verifyPresent, spec, allowRetry = true) {
  // `pnpm add` 退出码 0 不等于装上了：依赖可能没物化（node_modules 里根本没有这个包）。
  // 先回读真实状态（magpie 的规矩：操作后回读，而不是转述命令退出码），再说 import。
  const present = verifyPresent ?? (async () => (await installedVersionOf(name)) !== null);
  if (!(await present(name))) {
    // 没物化的常见根因是 pnpm 把 file:/link: 的旧解析钉在锁文件里。自动
    // 「清钉 + 重装一次」再验收；还不行才回滚报错（重试是机制，不是碰运气）。
    if (allowRetry && spec) {
      await clearPinnedPackage(name);
      await command(['add', spec]);
      return acceptInstalledPackage(name, note, command, verifyPresent, spec, false);
    }
    const rollback = await rollbackFailedInstall(name, command);
    return { ok: false, error: `安装命令已执行，但 ${name} 没有出现在 node_modules 里（未生效）；${rollback}` };
  }
  const missingEntries = await installedPackageEntryGaps(name);
  if (missingEntries.length > 0) {
    const rollback = await rollbackFailedInstall(name, command);
    return { ok: false, error: `装进来的 ${name} 缺入口文件 ${missingEntries.join('、')}（dsh 重启后会整条 entry 加载失败）；${rollback}` };
  }
  const gaps = await installedImportGaps(name);
  if (!gaps.length) return { ok: true, note };
  const rollback = await rollbackFailedInstall(name, command);
  return { ok: false, error: `${describeUnresolvableImports(gaps)}；${rollback}` };
}

/** Resolve a package name (`name` or `@scope/name`) inside a modules dir. */
async function resolveModule(modulesDir, packageName) {
  const path = join(modulesDir, packageName);
  try { await fs.access(path); return { path, package: packageName }; } catch { return null; }
}

/**
 * 当前真正装着的 dsh 官方自带层（`@deepseek-ai/*` 里除 base/web-app/headless 之外的部分）。
 *
 * 这些层不进「已安装」页（原因见 isCoreBundle：用户既升不了级也卸不掉，列出来只是噪音），
 * 但市场卡片必须认得出「它已经装了」——否则官方推荐位装完之后按钮还写着「安装」，
 * 用户会以为没装上、反复点。所以单独给客户端一份只用于**状态判定**的名单。
 * @returns {Promise<string[]>} 已装配的官方 layer 包名。
 */
export async function listInstalledCoreLayers() {
  const modulesDir = profilesWebModules();
  const manifest = await readProfileManifest();
  const bundles = manifest?.dsh?.profile?.bundles ?? [];
  const names = [];
  for (const bundle of bundles) {
    if (!isCoreBundle(bundle) || CORE_BUNDLES.has(bundle)) continue;
    const entry = await resolveModule(modulesDir, bundle);
    if (!entry) continue;
    const meta = await readPackageMeta(entry.path);
    if (meta?.name) names.push(meta.name);
  }
  return names;
}

/**
 * List the plugins a user can manage. A plugin is either a user bundle listed
 * in the profile manifest's `dsh.profile.bundles` (dsh's own notion of a
 * plugin layer), one of the launcher's bundled plugins, or a broken leftover
 * of a failed install. dsh's own layers (`@deepseek-ai/*`, see isCoreBundle)
 * and ordinary npm dependencies (d3, lodash, …) that happen to sit in
 * node_modules are NOT user plugins and must never be listed.
 * @returns {Promise<Array<{name:string,version:string|null,description:string,source:'bundled'|'user'|'broken',installedAt:string|null,broken?:boolean}>>}
 */
export async function listInstalledPlugins() {
  const modulesDir = profilesWebModules();
  // 1) User plugin layer: read the profile manifest's bundle list.
  const manifestPath = join(modulesDir, '..', 'package.json');
  let bundles = [];
  try {
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    bundles = manifest.dsh?.profile?.bundles ?? [];
  } catch { /* no manifest yet */ }

  const out = [];
  const seen = new Set();
  const seenBundles = new Set();
  for (const bundleName of bundles) {
    if (isCoreBundle(bundleName)) continue;
    seenBundles.add(bundleName);
    const entry = await resolveModule(modulesDir, bundleName);
    if (!entry) continue;
    const meta = await readPackageMeta(entry.path);
    if (meta?.name) {
      const target = await linkTarget(entry.path);
      const source = target && BUNDLED_MARKERS.some(marker => target.includes(marker)) ? 'bundled' : 'user';
      seen.add(meta.name);
      out.push({ name: meta.name, version: meta.version, description: meta.description, source, installedAt: await pluginInstalledAtIso(entry.path) });
    }
  }

  // 2) Launcher-bundled plugins (symlinked into node_modules, not in bundles).
  const entries = await listScopedModules(modulesDir);
  for (const entry of entries) {
    const target = await linkTarget(entry.path);
    if (target && BUNDLED_MARKERS.some(marker => target.includes(marker))) {
      const meta = await readPackageMeta(entry.path);
      if (meta?.name && !seen.has(meta.name)) {
        seen.add(meta.name);
        out.push({ name: meta.name, version: meta.version, description: meta.description, source: 'bundled', installedAt: await pluginInstalledAtIso(entry.path) });
      }
    }
  }

  // 3) Broken leftovers: dangling symlinks that do not back a real bundle.
  for (const entry of entries) {
    if (!entry.isLink || seen.has(entry.package)) continue;
    // dsh 自带层的断链残留不列为 broken：用户既升不了也卸不掉，清理只会拆坏 dsh
    // 自身的层（实测 @deepseek-ai/dsh-experimental-* 在旧接口下会被看成悬空软链）。
    if (isCoreBundle(entry.package)) continue;
    const meta = await readPackageMeta(entry.path);
    if (!meta?.name) {
      seen.add(entry.package);
      out.push({ name: entry.package, version: null, description: '安装不完整或已损坏，可清理后重新安装', source: 'broken', installedAt: null, broken: true });
    }
  }

  // 启动器管理的实验插件不在用户可管理的清单里（见 LAUNCHER_MANAGED_PLUGINS）。
  const visible = out.filter(item => !LAUNCHER_MANAGED_PLUGINS.has(item.name));
  visible.sort(compareInstalledPlugins);
  return visible;
}

/**
 * 已安装列表的排序：用户插件在上面并按「最近安装/更新」倒序（越新越靠上），
 * 启动器自带的内置插件固定垫底（它们永远不能卸载、版本恒为 0.1.0，排在
 * 中间只会挤占视线）。损坏残留（source 恒为 broken）属于用户层的残留，与用户
 * 插件同档，但它取不到时间，天然落在该档末尾。档内时间越新越靠前，时间相同按名字兜底，
 * 保证顺序稳定可复现。
 */
export function compareInstalledPlugins(left, right) {
  const rank = item => (item.source === 'bundled' ? 1 : 0);
  const byRank = rank(left) - rank(right);
  if (byRank !== 0) return byRank;
  const byTime = stampMs(right.installedAt) - stampMs(left.installedAt);
  if (byTime !== 0) return byTime;
  return String(left.name).localeCompare(String(right.name));
}

/** ISO 时间串转毫秒；取不到（null / 非法值）返回 -1，永远排在有时间的之后。 */
function stampMs(value) {
  const ms = Date.parse(value ?? '');
  return Number.isFinite(ms) ? ms : -1;
}

/**
 * 插件「最近一次安装/更新」的时刻，取以下几个信号里最新的那个：
 * - 来源标记 `.dsh-source.json` 的 clonedAt / updatedAt（本插件在克隆或本地
 *   pull 时写入，语义最准，且不受文件系统时间戳语义差异影响）；
 * - 插件目录的 mtime（node_modules 里指向 plugin-sources 的软链先解析真实路径）。
 *   只用目录 mtime：安装必然新建目录，更新会增删其中的文件；package.json 这类
 *   文件的 mtime 会保留打包时间、不可信；birthtime 不用——复制/迁移目录会把它
 *   刷成当下，比 mtime 更会骗人。
 * 全都取不到时返回 null（例如悬空软链的损坏残留）。
 * @returns {Promise<string|null>}
 */
async function pluginInstalledAtIso(directory) {
  const real = await fs.realpath(directory).catch(() => directory);
  let best = -1;
  const marker = await readJsonQuiet(join(real, SOURCE_MARKER_NAME));
  for (const value of [marker?.clonedAt, marker?.updatedAt]) {
    const ms = stampMs(value);
    if (ms > best) best = ms;
  }
  const info = await fs.stat(real).catch(() => null);
  if (info && Number.isFinite(info.mtimeMs) && info.mtimeMs > best) best = info.mtimeMs;
  return best >= 0 ? new Date(best).toISOString() : null;
}

// MARK: - 插件停用 / 启用
//
// 语义：停用 = 把该插件在 dsh 装配树里贡献的顶层行写成 `- id: <rowId>` +
// `disabled: true` 的 --patch 覆盖层；启用 = 移除这条覆盖。状态落盘在
// `$DSH_HOME/plugin-manager/disabled.json`，**启动器**（Sources/PluginIsolationSupport.swift）
// 在下次拉起 dsh 时读取并渲染成 overlay——写 profile 文件会被 dsh plugin 的
// reconcile 覆盖掉，只有 --patch 是稳定可撤销的。
//
// 行 id 以 `dsh web --dump-config` 为准（启动器还会把内置插件补丁一起传进来，
// 内置插件的行归属靠 dump 里的 `name:` 认领）。dump 输出里可能含用户配置的
// 密钥类字段，所以这里只保留 `# ==` 段与顶层 `- id:` / `name:`，绝不把 dump
// 原文、也不把它写进日志或 HTTP 响应。dump 很便宜（实测 ~0.1s）但没必要每次
// 都跑：结果按 profile/patch/dsh 版本的 mtime 指纹缓存。

/**
 * 一次 dump-config 的解析结果：顶层装配行（缩进的子行由父行连带 disabled）。
 * @typedef {{id:string,name:string|null,bundle:string,patched:boolean}} DumpRow
 */

/** 插件名归一化 + 校验（只认 npm 包名形状，既进状态文件也被拼进 node_modules 路径）。 */
export function normalizeDisabledBundle(bundle) {
  const value = typeof bundle === 'string' ? bundle.trim() : '';
  return BUNDLE_NAME_RE.test(value) && !value.includes('..') ? value : null;
}

/** 该 bundle 不允许停用的原因；允许停用返回 null。 */
export function undisableableReason(bundle) {
  return UNDISABLEABLE_PLUGINS.get(String(bundle ?? '')) ?? null;
}

/** 行 id 会被写进 YAML；只放过与启动器 `PluginIsolationSupport.isSafeRowId` 一致的字符集。 */
export function isSafeRowId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && /^[A-Za-z0-9_.:@/-]+$/.test(value);
}

/** 行 id 列表归一化：去空、去不安全字符、去重（保持原顺序）。 */
function normalizeRowIds(rowIds) {
  const out = [];
  const seen = new Set();
  for (const id of Array.isArray(rowIds) ? rowIds : []) {
    if (!isSafeRowId(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * 把 `dsh web --dump-config` 的输出解析成顶层行列表。
 *
 * 只认顶格（第 0 列）的 `- id:`：缩进的子行由父 group 继承 disabled，单独禁它
 * 会把别人的 config 当成覆盖目标。`# == <owner>` / `# == <owner>, patched by <x>`
 * 记录这一段的来源；`patched by` 段里的行是「改别人的行」，不能算作 owner 自己
 * 贡献的新行——这与启动器 `PluginIsolationSupport.ownRowIds` 的口径一致。
 *
 * @param {string} dump - dump-config 原文（仅在进程内使用）。
 * @returns {DumpRow[]}
 */
export function parseDumpConfigRows(dump) {
  const rows = [];
  let section = null;
  let current = null;
  const flush = () => {
    if (current) rows.push(current);
    current = null;
  };
  for (const raw of String(dump ?? '').split('\n')) {
    if (raw.startsWith('# == ')) {
      flush();
      const owners = raw.slice(5).split(',');
      const bundle = (owners[0] ?? '').trim();
      section = bundle ? { bundle, patched: raw.includes('patched by') } : null;
      continue;
    }
    if (!section) continue;
    const idMatch = /^- id: (.+)$/.exec(raw);
    if (idMatch) {
      flush();
      current = { id: idMatch[1].trim(), name: null, bundle: section.bundle, patched: section.patched };
      continue;
    }
    if (!current) continue;
    const nameMatch = /^ {2}name: (.+)$/.exec(raw);
    if (nameMatch) current.name = unquoteYamlScalar(nameMatch[1].trim());
  }
  flush();
  return rows.filter(row => isSafeRowId(row.id));
}

/**
 * 某个 bundle 在装配树里的顶层行 id。
 *
 * 1. 自己那一节的顶层行（`# == <bundle>`，且不是 patched by 段）；
 * 2. 没有自己那一节时（内置插件经启动器补丁插入、或 bundle 只被用户 patch
 *    改过），按行的 `name:` 认领——dsh 的行本来就声明「这一行装的是哪个包」。
 *
 * @param {string} bundle
 * @param {DumpRow[]} rows - parseDumpConfigRows 的结果。
 * @returns {string[]}
 */
export function rowIdsForBundleFromRows(bundle, rows) {
  const name = String(bundle ?? '');
  const list = Array.isArray(rows) ? rows : [];
  const own = list.filter(row => !row.patched && row.bundle === name).map(row => row.id);
  const seen = new Set();
  const unique = ids => ids.filter(id => !seen.has(id) && seen.add(id));
  if (own.length > 0) return unique(own);
  const named = list
    .filter(row => row.name === name || (typeof row.name === 'string' && row.name.startsWith(`${name}/`)))
    .map(row => row.id);
  return unique(named);
}

/** 从插件自己的 cordis.patch.yml 里解析 `- insert:` 块里的 (id, name) 声明。 */
export function declaredRowsFromPatchYaml(yaml) {
  const rows = [];
  let anchor = null; // null = 不在 insert 块；-1 = 在块里但还没遇到第一行；其余 = 首行缩进
  let current = null;
  const flush = () => {
    if (current) rows.push(current);
    current = null;
  };
  for (const raw of String(yaml ?? '').split('\n')) {
    const indent = raw.length - raw.trimStart().length;
    const body = raw.trim();
    if (!body || body.startsWith('#')) continue;
    if (indent === 0) {
      flush();
      anchor = body.startsWith('- insert:') ? -1 : null;
      continue;
    }
    if (anchor === null) continue;
    const idMatch = /^- id: (.+)$/.exec(body);
    if (idMatch) {
      if (anchor === -1) anchor = indent;
      if (indent === anchor) {
        flush();
        current = { id: unquoteYamlScalar(idMatch[1].trim()), name: null };
      }
      continue;
    }
    if (current && indent === anchor + 2) {
      const nameMatch = /^name: (.+)$/.exec(body);
      if (nameMatch) current.name = unquoteYamlScalar(nameMatch[1].trim());
    }
  }
  flush();
  return rows.filter(row => isSafeRowId(row.id));
}

/** 从插件自己 patch 的声明里取它插入的行（按 name 认领，name 缺省时不猜）。 */
export function rowIdsFromDeclaredRows(bundle, declared) {
  const name = String(bundle ?? '');
  const ids = (Array.isArray(declared) ? declared : [])
    .filter(row => row.name === name || (typeof row.name === 'string' && row.name.startsWith(`${name}/`)))
    .map(row => row.id);
  return normalizeRowIds(ids);
}

/** 启动器拉起 dsh 时带的 --patch 路径（内置插件行只在这些补丁里出现）。 */
export function patchPathsFromArgv(argv) {
  const list = Array.isArray(argv) ? argv : [];
  const paths = [];
  for (let index = 0; index < list.length; index += 1) {
    if (list[index] !== '--patch') continue;
    const value = list[index + 1];
    if (typeof value === 'string' && value) paths.push(value);
    index += 1;
  }
  return paths;
}

/** argv 取不到时，从 node_modules 里 DSHArchiveManager 的软链反查启动器补丁。 */
async function launcherBasePatchPath(options = {}) {
  const modulesDir = options.modulesDir ?? profilesWebModules();
  const entries = await listScopedModules(modulesDir);
  for (const entry of entries) {
    const target = await linkTarget(entry.path);
    if (!target || !target.includes('DSHArchiveManager')) continue;
    const patch = join(resolve(dirname(entry.path), target), 'cordis.patch.yml');
    if (await pathExists(patch)) return patch;
  }
  return null;
}

async function launcherPatchPaths(options = {}) {
  if (Array.isArray(options.patches)) {
    return [...new Set(options.patches.filter(value => typeof value === 'string' && value))];
  }
  const fromArgv = [];
  for (const path of patchPathsFromArgv(options.argv ?? process.argv)) {
    if (await pathExists(path)) fromArgv.push(path);
  }
  if (fromArgv.length > 0) return [...new Set(fromArgv)];
  const base = await launcherBasePatchPath(options);
  return base ? [base] : [];
}

/**
 * 跑一次 `dsh web --dump-config`（带上启动器当前的 --patch）。
 * 输出可能包含用户 patch 里的密钥字段：只在内存里解析，绝不落盘/打日志。
 */
async function dumpProfileConfig(options = {}) {
  const patches = options.patches ?? await launcherPatchPaths(options);
  const args = ['web', '--dump-config'];
  for (const patch of patches) args.push('--patch', patch);
  const { stdout } = await run(dshCli(), args, {
    cwd: dshHome(),
    timeout: 30000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env },
  });
  return String(stdout ?? '');
}

async function fileStampMs(path) {
  const info = await fs.stat(path).catch(() => null);
  return info && Number.isFinite(info.mtimeMs) ? info.mtimeMs : null;
}

/** dump 结果缓存指纹：profile 清单、用户补丁、内置插件补丁、dsh 版本任一变化就重跑。 */
async function discoveryFingerprint(options = {}) {
  if (typeof options.fingerprint === 'string') return options.fingerprint;
  const patches = options.patches ?? await launcherPatchPaths(options);
  const stamps = await Promise.all([
    fileStampMs(join(profilesWebDir(), 'package.json')),
    fileStampMs(join(profilesWebDir(), 'cordis.patch.yml')),
    fileStampMs(join(dshHome(), 'runtime', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')),
    ...patches.map(patch => fileStampMs(patch)),
  ]);
  return JSON.stringify(stamps);
}

/** @type {{fingerprint:string, rows:Map<string,string[]>, dumpOk:boolean}|null} */
let rowIdCache = null;

/** 安装/卸载/更新后行 id 可能变化；指纹通常能覆盖，显式清缓存留给需要强刷的调用方。 */
export function invalidatePluginRowCache() {
  rowIdCache = null;
}

/**
 * 发现每个 bundle 的顶层行 id（带进程内缓存）。
 * @param {{force?:boolean, dump?:string, patches?:string[], argv?:string[], modulesDir?:string, fingerprint?:string}} [options]
 * @returns {Promise<Map<string,string[]>>}
 */
export async function discoverPluginRowIds(options = {}) {
  const fingerprint = await discoveryFingerprint(options);
  if (options.force !== true && rowIdCache && rowIdCache.fingerprint === fingerprint) return rowIdCache.rows;

  let dumpOk = typeof options.dump === 'string';
  let dump = options.dump;
  if (typeof dump !== 'string') {
    try {
      dump = await dumpProfileConfig(options);
      dumpOk = true;
    } catch {
      dump = '';
      dumpOk = false;
    }
  }

  const rows = parseDumpConfigRows(dump);
  const candidates = new Set();
  for (const row of rows) {
    if (row.bundle && !row.bundle.startsWith('/')) candidates.add(row.bundle);
    if (row.name) candidates.add(row.name);
  }
  const map = new Map();
  for (const bundle of candidates) {
    const ids = rowIdsForBundleFromRows(bundle, rows);
    if (ids.length > 0) map.set(bundle, ids);
  }
  rowIdCache = { fingerprint, rows: map, dumpOk };
  return map;
}

/** 读插件自己的 cordis.patch.yml（dump 不可用时的回退；按 name 认领，不按目录位置猜）。 */
async function declaredRowsForBundle(bundle, options = {}) {
  const modulesDir = options.modulesDir ?? profilesWebModules();
  const patch = join(modulesDir, ...bundle.split('/'), 'cordis.patch.yml');
  let text;
  try { text = await fs.readFile(patch, 'utf8'); } catch { return []; }
  return declaredRowsFromPatchYaml(text);
}

/** 结合 dump 结果与插件 patch 声明解析一个 bundle 的行 id（dump 里没有才回退）。 */
async function rowsForBundleFromCache(bundle, cache, options = {}) {
  const fromDump = cache.rows.get(bundle) ?? [];
  if (fromDump.length > 0) return fromDump;
  // dump 成功但树里没有这个 bundle：说明它当前没有被装配，不能拿 patch 声明
  // 里「本该插入」的行去停用——那会把不存在的东西写进 overlay。
  if (cache.dumpOk === true) return [];
  return rowIdsFromDeclaredRows(bundle, await declaredRowsForBundle(bundle, options));
}

/**
 * 一个 bundle 当前的顶层行 id（供 set/describe 使用）。
 * @returns {Promise<string[]>}
 */
export async function pluginRowIds(bundle, options = {}) {
  const name = normalizeDisabledBundle(bundle);
  if (!name) return [];
  if (options.rowsByBundle) {
    const direct = typeof options.rowsByBundle.get === 'function' ? options.rowsByBundle.get(name) : options.rowsByBundle[name];
    return normalizeRowIds(direct);
  }
  const cache = await cachedRowDiscovery(options);
  return rowsForBundleFromCache(name, cache, options);
}

async function cachedRowDiscovery(options = {}) {
  const fingerprint = await discoveryFingerprint(options);
  if (options.force !== true && rowIdCache && rowIdCache.fingerprint === fingerprint) return rowIdCache;
  await discoverPluginRowIds({ ...options, force: true });
  return rowIdCache ?? { fingerprint, rows: new Map(), dumpOk: false };
}

/** 把状态文件读成经过校验的停用记录；缺失/畸形/含不可停用 bundle 的记录一律丢弃。 */
export async function readDisabledState(options = {}) {
  const file = options.stateFile ?? DISABLED_STATE_FILE();
  const document = await readJsonQuiet(file);
  const list = Array.isArray(document?.disabled) ? document.disabled : [];
  const out = [];
  const seen = new Set();
  for (const entry of list) {
    const bundle = normalizeDisabledBundle(entry?.bundle);
    if (!bundle || seen.has(bundle) || UNDISABLEABLE_PLUGINS.has(bundle)) continue;
    const rowIds = normalizeRowIds(entry?.rowIds);
    if (rowIds.length === 0) continue;
    seen.add(bundle);
    out.push({ bundle, rowIds, disabledAt: typeof entry?.disabledAt === 'string' ? entry.disabledAt : null });
  }
  return out;
}

/** 原子写状态文件（版本 + 时间戳；人可读，也允许手工修）。 */
async function writeDisabledState(entries, options = {}) {
  const file = options.stateFile ?? DISABLED_STATE_FILE();
  const disabled = (Array.isArray(entries) ? entries : [])
    .map(entry => ({
      bundle: normalizeDisabledBundle(entry?.bundle),
      rowIds: normalizeRowIds(entry?.rowIds),
      disabledAt: typeof entry?.disabledAt === 'string' ? entry.disabledAt : new Date().toISOString(),
    }))
    .filter(entry => entry.bundle && !UNDISABLEABLE_PLUGINS.has(entry.bundle) && entry.rowIds.length > 0);
  const payload = { version: DISABLED_STATE_VERSION, updatedAt: new Date().toISOString(), disabled };
  await writeTextAtomic(file, JSON.stringify(payload, null, 2) + '\n');
}

/** 与启动器一致的 overlay 文本（启动器侧才是权威渲染器；这里供接口预览与单测锁形状）。 */
export function renderDisabledPatch(entries) {
  const seen = new Set();
  const lines = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const bundle = normalizeDisabledBundle(entry?.bundle);
    if (!bundle || UNDISABLEABLE_PLUGINS.has(bundle)) continue;
    for (const id of normalizeRowIds(entry?.rowIds)) {
      if (seen.has(id)) continue;
      seen.add(id);
      lines.push(`- id: ${id}\n  disabled: true\n`);
    }
  }
  return lines.join('');
}

async function pluginInstalled(bundle, options = {}) {
  const modulesDir = options.modulesDir ?? profilesWebModules();
  return (await resolveModule(modulesDir, bundle)) !== null;
}

/**
 * 停用 / 启用一个插件并落盘。服务端是最后一道闸：不可停用的 bundle、找不到
 * 行 id 的 bundle 一律拒绝，绝不写一条禁不掉任何东西的覆盖。
 *
 * @param {string} bundle
 * @param {boolean} disabled
 * @param {{stateFile?:string, rowsByBundle?:Map<string,string[]>|Record<string,string[]>, modulesDir?:string, dump?:string, patches?:string[], fingerprint?:string, force?:boolean, skipInstalledCheck?:boolean}} [options]
 * @returns {Promise<{ok:boolean,bundle?:string,disabled?:boolean,rowIds?:string[],restartRequired?:boolean,code?:string,error?:string}>}
 */
export async function setPluginDisabled(bundle, disabled, options = {}) {
  const name = normalizeDisabledBundle(bundle);
  if (!name) return { ok: false, code: 'bad-name', error: '缺少合法的插件名' };
  const reason = undisableableReason(name);
  if (reason) return { ok: false, code: 'protected', error: `${name} 不能停用：${reason}` };

  const file = options.stateFile ?? DISABLED_STATE_FILE();
  await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 });
  try {
    return await withFileLock(file, async () => {
      const state = await readDisabledState({ ...options, stateFile: file });
      const existing = state.find(entry => entry.bundle === name);
      if (disabled !== true) {
        await writeDisabledState(state.filter(entry => entry.bundle !== name), { stateFile: file });
        return { ok: true, bundle: name, disabled: false, rowIds: existing?.rowIds ?? [], restartRequired: true };
      }
      if (options.skipInstalledCheck !== true && !(await pluginInstalled(name, options))) {
        return { ok: false, code: 'not-installed', error: `${name} 不在已安装插件里，无法停用` };
      }
      const rowIds = await pluginRowIds(name, options);
      if (rowIds.length === 0) {
        return {
          ok: false,
          code: 'row-not-found',
          error: `没有从 dsh 配置里找到 ${name} 的行 id；请确认它当前随 dsh 一起装配（重启启动器后再试）`,
        };
      }
      await writeDisabledState([
        ...state.filter(entry => entry.bundle !== name),
        { bundle: name, rowIds, disabledAt: new Date().toISOString() },
      ], { stateFile: file });
      return { ok: true, bundle: name, disabled: true, rowIds, restartRequired: true };
    }, { waitMs: 15000 });
  } catch (error) {
    return { ok: false, code: 'io', error: `写入停用状态失败：${String(error?.message || error)}` };
  }
}

/** 卸载/清理后清掉该插件的停用记录：覆盖层里留着不存在的行只有告警、没有意义。 */
export async function removeDisabledBundle(bundle, options = {}) {
  const name = normalizeDisabledBundle(bundle);
  if (!name) return false;
  const file = options.stateFile ?? DISABLED_STATE_FILE();
  try {
    await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 });
    return await withFileLock(file, async () => {
      const state = await readDisabledState({ stateFile: file });
      if (!state.some(entry => entry.bundle === name)) return false;
      await writeDisabledState(state.filter(entry => entry.bundle !== name), { stateFile: file });
      return true;
    }, { waitMs: 5000 });
  } catch {
    return false;
  }
}

/**
 * 已安装插件 + 停用状态 + 行 id 的合成视图，供 `GET /dsh-plugin-manager/disabled`。
 * @param {{installed?:Array<object>, ...}} [options]
 * @returns {Promise<{items:Array<{bundle:string,rowIds:string[],disabled:boolean,canDisable:boolean,reason:string|null}>}>}
 */
export async function describeDisabledPlugins(options = {}) {
  const installed = Array.isArray(options.installed) ? options.installed : await listInstalledPlugins();
  const state = await readDisabledState(options);
  const stateByBundle = new Map(state.map(entry => [entry.bundle, entry]));
  const cache = await cachedRowDiscovery(options);

  const items = [];
  for (const plugin of installed) {
    const name = normalizeDisabledBundle(plugin?.name);
    if (!name) continue;
    const stateEntry = stateByBundle.get(name) ?? null;
    const reason = undisableableReason(name);
    let rowIds = stateEntry?.rowIds ?? [];
    const discovered = await rowsForBundleFromCache(name, cache, options).catch(() => []);
    if (discovered.length > 0) rowIds = discovered;
    // 已停用但当前 dump 里找不到行（插件刚升级换了行 id、或 dump 不可用）时仍允许
    // 「启用」——否则用户会被一条自己关不掉的记录卡住。只有「未停用且找不到行」
    // 才禁用开关并给出原因。
    const foundRows = rowIds.length > 0;
    const canDisable = reason === null && (stateEntry !== null || foundRows);
    items.push({
      bundle: name,
      rowIds,
      disabled: stateEntry !== null,
      canDisable,
      reason: reason ?? (stateEntry === null && !foundRows
        ? '没有从 dsh 配置里定位到这个插件的行 id，暂时无法停用'
        : null),
    });
  }
  return { items };
}

/**
 * dsh CLI 的可执行路径。Windows 上 npm 的 bin 目录同时有 `dsh`（sh 脚本）、
 * `dsh.cmd` 与 `dsh.ps1`：execFile 直接跑无扩展名的 `dsh` 会 ENOENT
 * （CreateProcess 不认 shebang，也不会按 PATHEXT 补扩展名）。必须取 `dsh.cmd`，
 * run() 才会用 shell 执行它。
 */
const dshCli = () => join(
  dshHome(), 'runtime', 'node_modules', '.bin',
  process.platform === 'win32' ? 'dsh.cmd' : 'dsh'
);

/**
 * 命令能否在给定 PATH 上解析出来。
 *
 * 跨平台两处坑（Windows 上踩过）：
 *  1. PATH 分隔符：POSIX 用 ':'，Windows 用 ';'。按 ':' 切分在 Windows 上
 *     永远切不开 → 整个 PATH 被当成一个目录 → 永远找不到命令。
 *  2. 可执行位：POSIX 的 mode 带 0o111 执行位；Windows 的 mode 只反映
 *     只读属性，没有执行位 → 即便文件在，也判不出「可执行」。
 *     Windows 上改用扩展名判定（.exe/.cmd/.bat/.com 才是能直接执行的）。
 */
export async function hasCommandOnPath(name, path) {
  const pathValue = path ?? process.env.PATH ?? '';
  const separator = process.platform === 'win32' ? ';' : ':';
  const directories = pathValue.split(separator).filter(Boolean);
  const isWindows = process.platform === 'win32';
  // Windows 上命令要带扩展名才可直接执行；裸名要试常见的几个。
  // 注意：裸名（无扩展名）**不算**可执行——cmd.exe 不认它。
  const candidates = isWindows
    ? (/\.(exe|cmd|bat|com)$/i.test(name) ? [name] : [name + '.exe', name + '.cmd', name + '.bat'])
    : [name];
  for (const directory of directories) {
    for (const candidateName of candidates) {
      try {
        const candidate = join(directory, candidateName);
        const stat = await fs.stat(candidate);
        if (!stat.isFile()) continue;
        if (isWindows || (stat.mode & 0o111)) return candidate;
      } catch { /* keep looking */ }
    }
  }
  return null;
}

/**
 * dsh forwards plugin installs to `pnpm`, which is often absent from a user's
 * PATH. When that happens we prepare a local shim that forwards to the pnpm
 * shipped by node's corepack, and prepend its directory to the PATH we hand to
 * the dsh CLI. Nothing outside ~/.dsh is modified.
 *
 * Windows 上 shim 必须是 .cmd（cmd.exe 不认 `#!/bin/sh` 脚本）：
 * 用同样的名字做 .cmd 才能被 PATH 解析到——这与 hasCommandOnPath 的
 * 扩展名判定是一套。
 * @returns {Promise<[string, string]>} [child PATH, note]
 */
export async function ensurePnpmPath() {
  const existing = await hasCommandOnPath('pnpm');
  if (existing) return [process.env.PATH, `found pnpm at ${existing}`];
  const corepack = await hasCommandOnPath('corepack');
  if (!corepack) return [process.env.PATH, 'pnpm unavailable: no pnpm and no corepack on PATH'];
  const binDir = join(dshHome(), 'pnpm-bin');
  await fs.mkdir(binDir, { recursive: true });
  const isWindows = process.platform === 'win32';
  const shimName = isWindows ? 'pnpm.cmd' : 'pnpm';
  const shim = join(binDir, shimName);
  const forwarded = isWindows
    ? `@echo off\r\n"${process.execPath}" "${corepack}" pnpm %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${corepack}" pnpm "$@"\n`;
  if (await fs.readFile(shim, 'utf8').catch(() => '') !== forwarded) {
    await fs.writeFile(shim, forwarded, { mode: 0o755 });
  }
  const separator = isWindows ? ';' : ':';
  return [`${binDir}${separator}${process.env.PATH}`, `pnpm shim prepared via corepack at ${binDir}`];
}

/**
 * 找到可执行的 pnpm，并给出跑它用的 PATH。
 *
 * 优先从 PATH 里解析（这是关键：Windows 上 shim 叫 pnpm.cmd，
 * 且 pnpm 已经在 PATH 上时压根不建 shim —— 早前 6 处调用点都拼死路径
 * `pnpm-bin/pnpm`，Windows 上必然 ENOENT，npm 探测与装依赖全都不成立）。
 *
 * PATH 里找不到时回落到 shim 目录（pnpm-bin/pnpm，或 Windows 的 pnpm.cmd）：
 * 那是 ensurePnpmPath 在「只有 corepack」时造出来的转发脚本。
 *
 * @returns {Promise<{cli:string,path:string}|null>} 找不到返回 null。
 */
async function resolvePnpmCli() {
  const [pathWithPnpm] = await ensurePnpmPath();
  const onPath = await hasCommandOnPath('pnpm', pathWithPnpm);
  if (onPath) return { cli: onPath, path: pathWithPnpm };
  // PATH 里没有就回落 shim 目录里的那个（ensurePnpmPath 在「只有 corepack」
  // 时造的转发脚本；Windows 上是 pnpm.cmd）。执行失败由调用方兜住。
  const shim = join(dshHome(), 'pnpm-bin', process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm');
  return { cli: shim, path: pathWithPnpm };
}

async function pluginCommand(args) {
  await ensurePnpmWorkspace();
  const cli = dshCli();
  const [pathWithPnpm, note] = await ensurePnpmPath();
  // 国内加速打开时注入 registry 环境变量（npm/pnpm 两个前缀），安装链路整体走镜像。
  const { stdout, stderr } = await run(cli, ['plugin', '--profile', 'web', ...args], {
    timeout: 240000,
    env: await pnpmEnvironment().then(env => ({ ...env, PATH: pathWithPnpm })),
    cwd: dshHome()
  });
  return { stdout, stderr, note };
}

/**
 * 为「版本钉死被 dsh 拒绝」的插件登记**精确版本豁免**（dsh 官方逃生通道，原文：
 * "grant the exact-version exemption ... then retry the installation"）。豁免落在
 * profile 的 .plugin-manager 状态里，之后重试安装不再被拒。
 * 用户必须在界面上显式确认过风险，这里才会被调用。
 * @param {{name:string,version:string,dshVersion:string}} p
 * @returns {Promise<{ok:boolean,note?:string,error?:string}>}
 */
export async function allowPluginVersion({ name, version, dshVersion }, command = pluginCommand) {
  for (const [key, value] of Object.entries({ name, version, dshVersion })) {
    if (!value || !/^[A-Za-z0-9@._\/-]+$/.test(value)) {
      return { ok: false, error: `参数不合法：${key}` };
    }
  }
  try {
    const result = (await command(['allow-version', `${name}@${version}`, '--dsh-version', dshVersion, '--accept-risk'])) ?? {};
    const text = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    // dsh 失败时输出带 error/rejected 字样；成功时是确认文案。
    if (/installation rejected|command failed|ERR_/i.test(text)) {
      return { ok: false, error: text.slice(0, 800) || 'dsh 没有接受这次豁免' };
    }
    return { ok: true, note: text.slice(0, 400) || undefined };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

/** 本地 git 命令（dev-linked 插件的就地更新用），统一带交互关闭与超时。 */
async function gitInDir(cwd, args, timeoutMs = 60000) {
  const { stdout, stderr } = await run('git', args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/true' }
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

/**
 * 所有改 profile 的操作（安装/更新/卸载/批量）都走这一条串行队列：
 * 状态落盘到 .plugin-manager/operations.json（界面重开/宿主重启后仍能看到结果），
 * 每条操作的命令输出写到独立日志。
 * @returns {Promise<object>} 终态操作记录（含 result / error）
 */
async function runMutation(kind, targets, label, task, options = {}) {
  const queue = getOperationQueue(profilesWebDir());
  const profileDir = profilesWebDir();
  const lockPath = join(profileDir, '.plugin-manager', 'profile-mutation.lock');
  return queue.run({ kind, targets: targets ?? [], label, from: options.from ?? null, to: options.to ?? null }, async ctx => {
    await ctx.appendLog(`[${new Date().toISOString()}] ${kind} ${(targets ?? []).join(', ')}\n`);
    // 跨进程锁：即便另一个进程（或终端里的 dsh plugin）也在改 profile，也排队等待。
    return withFileLock(lockPath, () => task({
      ...ctx,
      /** 执行 dsh plugin 命令并把输出写进本操作日志。 */
      command: async args => {
        await ctx.appendLog(`$ dsh plugin ${args.join(' ')}\n`);
        try {
          const result = await pluginCommand(args);
          await ctx.appendLog([result.stdout, result.stderr].filter(Boolean).join('\n'));
          return result;
        } catch (error) {
          await ctx.appendLog(`${String(error?.message || error)}\n`);
          throw error;
        }
      }
    }), { waitMs: 300_000 });
  });
}

/** 操作结果快照（HTTP /operations 用）。 */
async function operationSnapshot() {
  const queue = getOperationQueue(profilesWebDir());
  const snapshot = await queue.journal.snapshot(30);
  await pruneOperationLogs(profilesWebDir()).catch(() => {});
  return snapshot;
}

/**
 * pnpm 10+ blocks dependency build scripts unless approved, and `pnpm add`
 * hard-fails with ERR_PNPM_IGNORED_BUILDS when a dependency (e.g. a native
 * addon like node-pty) has a build script that was not approved. The shipped
 * dsh profile workspace only sets `autoInstallPeers: false`, so a plugin with
 * native deps cannot be installed. Approve dependency builds on the web
 * profile so such plugins install cleanly.
 */
export async function ensurePnpmWorkspace() {
  const workspacePath = join(profilesWebDir(), 'pnpm-workspace.yaml');
  try {
    const content = await fs.readFile(workspacePath, 'utf8');
    if (content.includes('dangerouslyAllowAllBuilds') || content.includes('allowBuilds')) return;
    await writeTextAtomic(workspacePath, `${content.replace(/\n*$/, '')}\ndangerouslyAllowAllBuilds: true\n`);
  } catch {
    await fs.mkdir(profilesWebDir(), { recursive: true });
    await writeTextAtomic(workspacePath, 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\ndangerouslyAllowAllBuilds: true\n');
  }
}

/**
 * npm package candidates for a market entry (`author/repo`, or a plugin living
 * in a repo subdirectory), then a git URL for whole-repo installs. A subdir
 * plugin has no valid npm package name and no whole-repo git URL — it must be
 * installed from the git subdirectory, so we surface it as `repoRef.subdir`.
 *
 * 子目录有两个来源，**以 url 为准**：市场条目的 `name` 里 `#` 后面可能只是展示
 * 用短标签（`strukto-ai/mirage#dsh`），真实路径在 GitHub tree 链接里
 * （`…/tree/main/typescript/packages/dsh`）。按短标签取子目录会找不到
 * package.json（实测报「子目录 dsh 没有 package.json」）。
 * @param {{name?:string,url?:string}} entry
 * @returns {{candidates:string[],git:string|null,repoRef:{author:string,repo:string,subdir:string|null,full:string}|null}}
 */
export function installCandidates(entry) {
  const name = String(entry.name || '').trim();
  const url = String(entry.url || '').trim();
  // `@scope/name` 本身就是一个 npm 包名，不能再按「作者/仓库」拆：拆出来会拼成
  // `@@scope/name` 这种不存在的包名，还配一个 `github.com/@scope/…` 的假仓库。
  // 官方插件（@deepseek-ai/…）全走这条。
  if (/^@[^/@\s]+\/[^/@\s#]+$/.test(name)) {
    return { candidates: [name], git: null, repoRef: null };
  }
  const slash = name.indexOf('/');
  let author = slash >= 0 ? name.slice(0, slash) : '';
  const rest = slash >= 0 ? name.slice(slash + 1) : name;
  const hash = rest.indexOf('#');
  let repo = hash >= 0 ? rest.slice(0, hash) : rest;
  let subdir = hash >= 0 ? rest.slice(hash + 1) : null;
  // GitHub tree 链接：https://github.com/<owner>/<repo>/tree/<branch>/<path>
  // 有它就用链接里的 owner/repo/子目录覆盖名字里的解析结果（名字可能是短标签）。
  const tree = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#]+)\/tree\/[^/\s]+\/(.+?)\/?$/i.exec(url);
  if (tree) {
    author = tree[1];
    repo = tree[2].replace(/\.git$/i, '');
    subdir = tree[3].replace(/\/+$/, '');
  }
  const candidates = [];
  if (author && repo) candidates.push(`@${author.toLowerCase()}/${repo.toLowerCase()}`);
  if (repo) candidates.push(repo.toLowerCase());
  const git = author && repo && !subdir ? `https://github.com/${author}/${repo}.git` : null;
  return {
    candidates,
    git,
    repoRef: author && repo ? { author, repo, subdir, full: `${author}/${repo}${subdir ? '#' + subdir : ''}` } : null
  };
}

/**
 * Fast existence probe against the npm registry. `pnpm add <name>` on a
 * package that does not exist makes pnpm wait on network round-trips before
 * failing; probing first (≈0.2–1.5s) lets us skip straight to a name that
 * actually resolves, or move on to git quickly. Returns false when the name
 * does not resolve, or when the registry is unavailable / times out.
 *
 * Uses the launcher-owned pnpm shim (never the system `npm`, which is usually
 * absent from a GUI-launched app's PATH), so it resolves over the same
 * registry/network stack pnpm install uses.
 * @param {string} name - npm package name.
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
async function npmViewExists(name, timeoutMs = 8000) {
  /// true = 包存在；false = 确认不存在（404）；'unreachable' = registry 暂时
  /// 连不上（超时/DNS/拒连）。把「连不上」误报成「包不存在」会误导用户去排查
  /// 一个不存在的包名，真实的网络问题反而被掩盖。
  try {
    const pnpm = await resolvePnpmCli();
    if (!pnpm) return false;
    await run(pnpm.cli, ['view', name, 'version'], {
      timeout: timeoutMs,
      env: await pnpmEnvironment().then(env => ({ ...env, PATH: pnpm.path })),
    });
    return true;
  } catch (error) {
    const message = [error?.message, error?.stderr, error?.stdout].filter(Boolean).join(' ');
    if (/E404|404\s|not found/i.test(message) && !/ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|fetch failed|timed out/i.test(message)) return false;
    if (/E404/i.test(message)) return false;
    return 'unreachable';
  }
}

/**
 * npm 包的 repository 是否指向市场条目的 github `author/repo`。
 *
 * 市场条目只记 github 仓库，代码却会按 `author/repo` 拼出 npm 候选名。无 scope 的
 * 候选名很容易撞上**别人的同名包**（实测 `dsh-genui` 是 lhuans/dsh-genui，而市场条目
 * `omdsh-dev/dsh-genui` 的发行版叫 `@changfenhuang/dsh-genui`）——不校验 repository
 * 就会把插件装成另一个人的包。scoped 候选（@author/repo）不做这层校验：scope 已经
 * 绑定了作者，再查一次只是多一次网络往返。
 * @param {string|{url?:string}} repository - npm 的 repository 字段。
 * @param {{author?:string,repo?:string}} ref - 市场条目的 github 引用。
 */
export function repoMatchesEntry(repository, ref) {
  const raw = typeof repository === 'string' ? repository : repository?.url;
  if (!raw || !ref?.author || !ref?.repo) return false;
  const normalized = String(raw).toLowerCase()
    .replace(/^git\+/, '')
    .replace(/^git@github\.com:/, 'https://github.com/')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
  return normalized === `https://github.com/${String(ref.author).toLowerCase()}/${String(ref.repo).toLowerCase()}`;
}

/**
 * 识别 dsh 的「版本钉死拒绝」。dsh 在插件声明的运行时版本与当前不匹配时拒绝安装
 * 并给出豁免通道，原文形如：
 *   dsh: installation rejected: Plugin @a/b@1.2.3 is incompatible with dsh 0.2.2-rc.2:
 *   requirements {"@deepseek-ai/dsh-fs":"0.2.0-rc.2",...}. Running it may cause crashes...
 * 命中时返回 {name, version, dshVersion, requirements}（requirements 缺省 null）；
 * 不是这类拒绝返回 null。
 * @param {string} raw - 命令的 stderr/stdout 原文。
 */
export function parseVersionRejection(raw) {
  const text = String(raw || '');
  const m = /Plugin\s+(\S+)@(\S+)\s+is incompatible with dsh\s+([^\s:]+)/.exec(text);
  if (!m) return null;
  // 句尾标点可能黏在版本号上（"…dsh 1.2.3."）：剥掉再返回。
  const dshVersion = m[3].replace(/[.,;:]+$/, '');
  if (!dshVersion) return null;
  const req = /requirements\s+(\{[^}]*\})/.exec(text);
  return { name: m[1], version: m[2], dshVersion, requirements: req ? req[1] : null };
}

/** 把版本拒绝整理成用户能读懂的一句话（细节进确认弹窗，不在 toast 里堆原文）。 */
function describeVersionRejection(rejection) {
  const req = rejection.requirements ? `，插件要求 ${rejection.requirements}` : '';
  return `dsh 拒绝安装 ${rejection.name}@${rejection.version}：与当前 dsh ${rejection.dshVersion} 不兼容${req}。可在插件中心选择「接受风险并安装」（可能不稳定），或等插件发布兼容版本。`;
}

/** 读 npm 包的 repository 字段（探不到/网络失败返回 null，由调用方保守处理）。 */
async function npmRepositoryOf(name, timeoutMs = 8000) {
  try {
    const pnpm = await resolvePnpmCli();
    if (!pnpm) return null;
    const { stdout } = await run(pnpm.cli, ['view', name, 'repository', '--json'], {
      timeout: timeoutMs,
      env: await pnpmEnvironment().then(env => ({ ...env, PATH: pnpm.path })),
    });
    return JSON.parse(String(stdout).trim() || 'null');
  } catch { return null; }
}

/** 一条 import 语句里的模块说明符，覆盖静态、动态与副作用三种写法。 */
const LOCAL_IMPORT_RES = [
  /(?:^|[\s;(=])(?:import|export)\b[^;'"]*?from\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /(?:^|[\s;])import\s*["']([^"']+)["']/g
];

/** Node 允许省扩展名时补齐的后缀（含 TS：有的插件带 loader 跑 .mts）。 */
const LOCAL_MODULE_EXTENSIONS = ['', '.mjs', '.js', '.cjs', '.mts', '.ts', '.cts'];

/** 不参与 import 校验的目录：不是这个包的运行时代码。 */
const UNSCANNED_PACKAGE_DIRS = new Set(['node_modules', '.git', 'test', 'tests', '__tests__', 'fixtures', 'coverage', 'scripts', 'examples']);

function localImportSpecifiers(source) {
  const found = new Set();
  for (const re of LOCAL_IMPORT_RES) {
    for (const match of source.matchAll(re)) found.add(match[1]);
  }
  return [...found];
}

async function listPackageModuleFiles(dir, out = []) {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      // node_modules 里的东西不归这个包负责；测试与覆盖率目录 dsh 启动时不加载，而插件
      // 仓库的 test/ 引用到仓库里的 fixture 是常态，报出来全是误报。
      if (UNSCANNED_PACKAGE_DIRS.has(entry.name)) continue;
      await listPackageModuleFiles(path, out);
    } else if (/\.(?:mjs|cjs|js|mts|cts)$/.test(entry.name)
      && !/\.(?:test|spec|smoke)\.(?:mjs|cjs|js|mts|cts)$/.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

async function resolvesAsLocalModule(target) {
  for (const extension of LOCAL_MODULE_EXTENSIONS) {
    try { if ((await fs.stat(`${target}${extension}`)).isFile()) return true; } catch { /* 换下一个候选 */ }
  }
  for (const extension of LOCAL_MODULE_EXTENSIONS.slice(1)) {
    try { if ((await fs.stat(join(target, `index${extension}`))).isFile()) return true; } catch { /* 换下一个候选 */ }
  }
  return false;
}

/**
 * 装之前先问源码自己：你 import 的相对路径都在吗？
 *
 * 一些上游把公共模块移出 git、改成 pack 时生成（OpenViking 的 `shared/` 就是
 * `prepack: node ../memory-plugin-shared/sync.mjs` 的产物），而子目录插件的安装方式是
 * 「sparse clone 那个子目录 + `pnpm add file:`」：既不会跑 prepack，也拿不到兄弟目录，
 * 于是装出来的源码缺一整批模块。版本复核（verifyUpdateApplied）只看 package.json 的
 * version，对此毫无察觉——真正炸的时机是用户下次重启 dsh，而且一炸整个 Harness 起不来。
 *
 * 只查解析后仍落在包目录内的相对路径：`../` 出界的部分在 pnpm 的 node_modules 布局里
 * 另有解析规则，报出来只会是误报。
 * @param {string} dir - 待校验的包目录（克隆出来的 plugin-sources 副本）。
 * @returns {Promise<Array<{importer:string,specifier:string}>>} 落不了地的 import，按引用方排序。
 */
export async function findUnresolvableLocalImports(dir) {
  const root = resolve(dir);
  const missing = [];
  for (const file of await listPackageModuleFiles(root)) {
    const source = await fs.readFile(file, 'utf8').catch(() => null);
    if (source === null) continue;
    for (const specifier of localImportSpecifiers(source)) {
      if (!specifier.startsWith('.')) continue;
      const target = resolve(dirname(file), specifier);
      if (!target.startsWith(root + sep)) continue;
      if (!(await resolvesAsLocalModule(target))) {
        missing.push({ importer: relative(root, file), specifier });
      }
    }
  }
  return missing.sort((a, b) => `${a.importer}${a.specifier}`.localeCompare(`${b.importer}${b.specifier}`));
}

/** 缺失模块要说人话：点名前三个模块和它们的引用方，再说清为什么缺。 */
function describeUnresolvableImports(missing) {
  const shown = missing.slice(0, 3)
    .map(item => `${item.specifier}（由 ${item.importer} 引用）`)
    .join('、');
  const rest = missing.length > 3 ? ` 等 ${missing.length} 处` : '';
  return `插件源码缺少模块 ${shown}${rest}：上游大概只在 npm 打包时才生成这些文件，从 git 目录装出来就是残缺的，装上会让 dsh 起不来`;
}

/**
 * Clone `author/repo` into a persistent source folder under the profile and
 * return the resolved plugin's package.json name. When `subdir` is given, only
 * that subdirectory is materialized via a `blob:none` sparse checkout (a few
 * MB / a few seconds instead of a full-repo clone); older git falls back to a
 * plain shallow clone. The source folder is stable across restarts, so the
 * `file:` dependency installed from it does not break.
 * @param {{author:string,repo:string,subdir:string|null,full:string}} ref
 * @param {string|null} subdir - subdirectory to materialize, or null for root.
 * @returns {Promise<{ok:boolean,dest?:string,packageName?:string,error?:string}>}
 */
/**
 * clone 的 URL 候选链（按序尝试，第一个成功的生效）：
 *   1. 国内加速开启时的镜像前缀（ghfast 这类公共代理今天能用明天就挂）；
 *   2. GitHub 直连 https；
 *   3. ssh（用户配过 key 时可用；GIT_TERMINAL_PROMPT=0 + 空 ASKPASS 保证无 key 时快速失败）。
 * 任何一个候选都不能是唯一依赖——实测 ghfast.top 整机不可达时安装直接失败。
 * @param {{author:string,repo:string}} ref
 * @param {Array<{match:string,replace:string}>|null} mirrorTable - activeMirrorTable() 结果（null = 关闭）。
 */
export function gitCloneUrlChain(ref, mirrorTable) {
  const plain = `https://github.com/${ref.author}/${ref.repo}.git`;
  const mirrored = mirrorMapURL(plain, mirrorTable);
  const urls = mirrored !== plain ? [mirrored] : [];
  urls.push(plain);
  urls.push(`git@github.com:${ref.author}/${ref.repo}.git`);
  return urls;
}

async function cloneToSources(ref, subdir) {
  const sourcesDir = join(profilesWebModules(), '..', 'plugin-sources');
  const safeName = ((subdir ? subdir.split('/').pop() : ref.repo) || 'plugin').replace(/[^a-zA-Z0-9._-]/g, '-');
  const dest = join(sourcesDir, `${ref.author}-${ref.repo}${subdir ? '-' + safeName : ''}`);
  const tmpRoot = await fs.mkdtemp(join(tmpdir(), 'dsh-pm-'));
  const cloneDir = join(tmpRoot, 'repo');
  // 每个候选 URL 依次把「sparse →（失败）→ plain」整组试一遍；clone 成功后
  // 用实际生效的 URL 记 marker（更新检测靠它反推远端）。
  const urlChain = gitCloneUrlChain(ref, await activeMirrorTable());
  let usedUrl = null;
  // 无 TTY 环境里 git 需要认证时会一直等输入：关掉提示，让它快速失败进下一个候选。
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' };
  try {
    let lastCloneError = '';
    for (const candidate of urlChain) {
      try {
        if (subdir) {
          // Sparse checkout materializes only the subdirectory — a few MB instead
          // of the whole repo. Fall back to a plain shallow clone on older git.
          try {
            await run('git', ['clone', '--depth', '1', '--filter=blob:none', '--sparse', candidate, cloneDir], { timeout: 300000, env: gitEnv });
            await run('git', ['-C', cloneDir, 'sparse-checkout', 'set', subdir], { timeout: 120000, env: gitEnv });
          } catch {
            await fs.rm(cloneDir, { recursive: true, force: true }).catch(() => {});
            await run('git', ['clone', '--depth', '1', candidate, cloneDir], { timeout: 300000, env: gitEnv });
          }
        } else {
          // Whole-repo plugin: a plain shallow clone (sparse would drop the
          // subdirectories the plugin source depends on).
          await run('git', ['clone', '--depth', '1', candidate, cloneDir], { timeout: 300000, env: gitEnv });
        }
        usedUrl = candidate;
        break;
      } catch (error) {
        lastCloneError = String(error?.message || error);
        await fs.rm(cloneDir, { recursive: true, force: true }).catch(() => {});
      }
    }
    if (!usedUrl) {
      return {
        ok: false,
        error: `clone 失败（${urlChain.length} 个地址都试过了：镜像 → GitHub 直连 → ssh）`
          + `，最后错误：${lastCloneError.slice(0, 600)}。请检查网络或稍后再试`,
      };
    }
    const repoUrl = usedUrl;
    const src = subdir ? join(cloneDir, subdir) : cloneDir;
    const meta = await readPackageMeta(src);
    if (!meta?.name) {
      return { ok: false, error: `仓库 ${ref.full}${subdir ? ' 的子目录 ' + subdir : ' 根目录'}没有 package.json，无法作为插件安装` };
    }
    // 先落一份同目录下的暂存副本、验过再换掉旧源码。原来的「先 rm 再 cp」意味着
    // 只要后面任何一步失败（包括校验拒绝、pnpm 失败），上一个能用的版本就已经没了。
    const staging = `${dest}.staged-${process.pid}-${Date.now()}`;
    await fs.mkdir(join(dest, '..'), { recursive: true });
    await fs.cp(src, staging, { recursive: true });
    // 记下来源与 commit：更新检测靠它反推远端、判断"远端是否只是有新提交"。
    const head = await run('git', ['-C', cloneDir, 'rev-parse', 'HEAD'], { timeout: 30000 })
      .then(result => String(result.stdout).trim().toLowerCase())
      .catch(() => null);
    await fs.writeFile(join(staging, SOURCE_MARKER_NAME), JSON.stringify({
      author: ref.author,
      repo: ref.repo,
      subdir: subdir ?? null,
      url: repoUrl,
      commit: /^[0-9a-f]{40}$/.test(head ?? '') ? head : null,
      clonedAt: new Date().toISOString()
    }, null, 2), 'utf8').catch(() => {});
    // 相对 import 落不了地**不在这里一票否决**：monorepo 子包的 dist 常常只在
    // npm 包里（实测 hindsight：index.js import ./dist/*.js，git 目录就是没有），
    // 而它的 npm 发行版装上完全没问题——这里否决会把能装的插件一起挡掉。
    // gaps 如实带回：npm 路径用不到源码；file: 路径在 materialize 里装前还有
    // 一道无条件复查，残缺源码照样进不了 profile。
    const gaps = await findUnresolvableLocalImports(staging);
    await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
    await fs.rename(staging, dest);
    return { ok: true, dest, packageName: meta.name, gaps };
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * package.json 声明了、但目录里不存在的入口文件。
 *
 * dsh 启动时 import 的正是 `main` 与 `exports['./client']`；git 仓库常常不提交构建
 * 产物（dsh-genui 的 lib/ 就是这样），只 clone 不构建就会装出一个「文件都在、入口
 * 不在」的包：dsh 启动时整条 entry 加载失败，用户侧表现为插件静默失效（例如 dsh-ui
 * 围栏退化成普通代码块），插件管理里却还显示「已安装」。
 * @param {string} dir - 包目录。
 * @param {object} [meta] - 已读到的 package.json（省一次读盘）。
 * @returns {Promise<string[]>} 缺失的入口相对路径。
 */
/**
 * 从 exports 的条件对象里取一个代表性的文件目标（default > import > require >
 * node > browser，再退到任意字符串分支）。只用来回答「入口文件在不在」：
 * 拿到一个存在的目标就算过，不追求穷举每种条件。
 */
function firstExportTarget(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const item of value) { const target = firstExportTarget(item); if (target) return target; }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const key of ['default', 'import', 'require', 'node', 'browser', 'development', 'production']) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        const target = firstExportTarget(value[key]);
        if (target) return target;
      }
    }
    for (const item of Object.values(value)) {
      const target = firstExportTarget(item);
      if (target) return target;
    }
  }
  return null;
}

export async function missingPackageEntries(dir, meta) {
  const root = resolve(dir);
  const declaration = meta ?? await readPackageManifest(dir);
  if (!declaration) return [];
  const targets = [];
  if (typeof declaration.main === 'string' && declaration.main) targets.push(declaration.main);
  // 只声明 exports（没有 main）的包同样要校验：不少新包这么写，dsh 按它解析入口。
  // 顶层字符串 exports 等价于 exports["."]；对象则取 "." 条件里第一个可用目标。
  const rootExport = typeof declaration.exports === 'string'
    ? declaration.exports
    : firstExportTarget(declaration.exports?.['.']);
  if (rootExport) targets.push(rootExport);
  const clientExport = firstExportTarget(declaration.exports?.['./client']);
  if (clientExport) targets.push(clientExport);
  const missing = [];
  for (const target of [...new Set(targets)]) {
    const file = resolve(root, target);
    // 出界的 entry（../x）不是这个包自己的文件，不归这里管。
    if (!file.startsWith(root + sep)) continue;
    // 按 node 的解析规则判断（省略扩展名 / 目录 index 都算存在），避免误报。
    if (!(await resolvesAsLocalModule(file))) missing.push(target);
  }
  return missing;
}

/** 在插件源码目录里跑一条 pnpm 命令（装依赖 / 构建），走与安装链路同一个 pnpm shim。 */
async function runPnpmInSource(dir, args, timeoutMs = 300000) {
  const pnpm = await resolvePnpmCli();
  if (!pnpm) throw new Error('pnpm 不在 PATH 上，无法在源码目录里跑 pnpm');
  return run(pnpm.cli, args, {
    cwd: dir,
    timeout: timeoutMs,
    env: await pnpmEnvironment().then(env => ({ ...env, PATH: pnpm.path })),
  });
}

/**
 * 默认构建实现：装依赖 → 跑 `build`（没有则 `prepare`）。
 * 与 pullLocalUpdate（dev-linked 插件就地更新）同一口径——很多插件只在构建时
 * 生成 lib/ 入口与 client 产物。
 */
async function buildSourcePackage(dir, meta) {
  const script = meta?.scripts?.build ? 'build' : (meta?.scripts?.prepare ? 'prepare' : null);
  if (!script) return { ok: false, error: 'package.json 没有 build/prepare 脚本，无法生成入口文件' };
  try {
    // --ignore-scripts：pnpm install 默认会跑 prepare 生命周期脚本，
    // 之后下面又显式跑一次 build —— 同一个构建跑两遍，且第一遍的失败信息
    // 被称为 install 失败，很难看懂（实测 dsh-market：prepare 的 tsc 报错
    // 被包成 ERR_PNPM_EXECUTOR_LIFECYCLE_SCRIPT_FAILED）。关掉自动脚本，
    // 构建只在这里显式跑一次，错误也直接来自 build 本身。
    await runPnpmInSource(dir, ['install', '--ignore-scripts']);
    await runPnpmInSource(dir, ['run', script]);
    return { ok: true, script };
  } catch (error) {
    return { ok: false, error: String(error?.message || error), script };
  }
}

/**
 * 让克隆出来的源码包「可安装」：入口缺失时先装依赖、跑构建，构建后仍缺就**拒绝安装**。
 *
 * 绝不能把缺入口的包 `pnpm add file:` 进 profile——dsh 重启后会整条 entry 加载失败，
 * 而插件管理里还显示「已安装」；用户只会看到功能静默消失（dsh-genui 就是这样让
 * dsh-ui 围栏退化成代码块的）。
 * @param {string} dir - cloneToSources 产出的源码目录。
 * @param {{runBuild?: (dir:string, meta:object) => Promise<{ok:boolean,error?:string,script?:string}>}} [options]
 *   单测注入构建实现，避免真跑 pnpm。
 * @returns {Promise<{ok:boolean,built?:boolean,missing?:string[],error?:string}>}
 */
export async function prepareClonedSource(dir, options = {}) {
  const meta = await readPackageManifest(dir);
  if (!meta?.name) return { ok: false, error: `插件源码目录没有可用的 package.json：${dir}` };
  const missing = await missingPackageEntries(dir, meta);
  if (missing.length === 0) return { ok: true, built: false, missing: [] };
  const runBuild = options.runBuild ?? buildSourcePackage;
  const built = await runBuild(dir, meta);
  // 构建装出来的 devDependencies 不进包：pnpm add file: 会把整个目录带进 profile。
  await fs.rm(join(dir, 'node_modules'), { recursive: true, force: true }).catch(() => {});
  if (!built.ok) {
    return { ok: false, error: `插件需要先构建才能安装（缺入口 ${missing.join('、')}），但构建失败：${built.error}` };
  }
  const still = await missingPackageEntries(dir, meta);
  if (still.length > 0) {
    return { ok: false, error: `插件构建后仍缺入口文件 ${still.join('、')}，已拒绝安装（否则重启 dsh 后该插件会加载失败）` };
  }
  return { ok: true, built: true, missing: [] };
}

/**
 * 把克隆出来的插件真正装进 profile。
 *
 * 先按**克隆包自己的 package.json name** 探测 npm：市场条目名与 npm 包名经常不是
 * 一回事（dsh-genui 的市场名是 `omdsh-dev/dsh-genui`，npm 名却是
 * `@changfenhuang/dsh-genui`），死按条目名探测永远落空、只能退回 git 源码。发行版
 * 自带构建产物，是更省事也更稳的路。
 *
 * 走 file: 之前必须先 prepareClonedSource：构建出入口、校验通过才允许 add。
 * @param {{ok:boolean,dest:string,packageName:string}} src - cloneToSources 的结果。
 * @param {{command:Function,verifyPresent?:Function,npmProbe?:Function,prepare?:Function}} options
 */
async function materializeClonedPlugin(src, options) {
  const { command, verifyPresent } = options;
  const npmProbe = options.npmProbe ?? npmViewExists;
  const prepare = options.prepare ?? prepareClonedSource;
  const repositoryOf = options.repositoryOf ?? npmRepositoryOf;

  // 注意：npmProbe 返回 'unreachable'（registry 暂时连不上，国内镜像常用）时
  // 不能当成「不存在」—— 它会把有 npm 发行版的插件（dsh-market/dshmarket）
  // 逼去走上游构建坏掉的 git 源码。'unreachable' 当成「可能存在」，直接尝试装；
  // 装不上会在下面 catch 里回退源码路径，代价只是一次失败的 pnpm add。
  let npmCandidate = false;
  try { npmCandidate = (await npmProbe(src.packageName)) !== false; } catch { npmCandidate = false; }
  let published = npmCandidate;
  // 无 scope 的包名仍可能撞上别人的同名包：按仓库验证一次 identity（scoped 名已绑定作者）。
  // **只有「明确查到不同的 repository」才否决**：src.packageName 来自 clone 出来的
  // package.json，本身就是权威身份；国内镜像下 `pnpm view repository` 常常返回 null
  // （超时/字段缺失），把它当成「对不上」会误否决，逼着走「上游构建坏掉的 git 源码」
  // 这条路（实测 dsh-market：npm 包 dshmarket 存在且 repository 正确，却被误判）。
  if (published && options.sourceRef && !String(src.packageName).startsWith('@')) {
    try {
      const repository = await repositoryOf(src.packageName);
      if (repository && !repoMatchesEntry(repository, options.sourceRef)) published = false;
    } catch { /* 查不到 repository 不否决，信任源码 package.json 的 name */ }
  }
  let npmError = '';
  if (published) {
    try {
      const result = (await command(['add', src.packageName])) ?? {};
      const accepted = await acceptInstalledPackage(src.packageName, result.note, command, verifyPresent, src.packageName);
      if (accepted.ok) {
        return { ok: true, installedAs: src.packageName, packageName: src.packageName, note: accepted.note, fromNpm: true };
      }
      npmError = accepted.error || 'npm 包装上后验收没通过';
    } catch (error) {
      // 记住 npm 失败的原因：如果源码构建也失败，用户看到的是最终那条错误；
      // 把两条都带上，才能分辨「上游发布坏了」还是「本机网络/镜像问题」。
      npmError = String(error?.message || error);
      // dsh 明确拒绝（版本钉死等）：源码构建产物带着同样的 requirements 声明，
      // 注定被拒。直接如实上报并给「接受风险并安装」的通道，不再白跑构建。
      const rejection = parseVersionRejection(npmError);
      if (rejection) {
        return { ok: false, error: describeVersionRejection(rejection), reason: `${rejection.name}@${rejection.version} 与当前 dsh ${rejection.dshVersion} 不兼容`, allowVersion: rejection };
      }
    }
  }

  const prepared = await prepare(src.dest);
  if (!prepared.ok) {
    // monorepo 子包的源码构建注定失败（workspace:* 依赖要整仓的 workspace 根），
    // 这里把根因翻译出来，别让用户对着一屏 pnpm 报错猜。
    const workspaceHint = /workspace packages were not loaded|Cannot resolve package from workspace/i.test(prepared.error || '')
      ? '（这个插件是 monorepo 子包，源码构建需要整个仓库的 workspace，单独克隆子目录装不了；只能等它的 npm 发行版兼容当前 dsh）'
      : '';
    const hint = npmError
      ? `；此前 npm 发行版 ${src.packageName} 也没装上：${npmError.slice(0, 800)}`
      : '';
    return { ok: false, error: (prepared.error || '插件源码准备失败') + workspaceHint + hint };
  }
  // 构建后重新扫一遍相对 import：构建产物里也可能有落不了地的本地引用。
  const gaps = await findUnresolvableLocalImports(src.dest);
  if (gaps.length) return { ok: false, error: describeUnresolvableImports(gaps) };
  try {
    const result = (await command(['add', `file:${src.dest}`])) ?? {};
    const accepted = await acceptInstalledPackage(src.packageName, result.note, command, verifyPresent, `file:${src.dest}`);
    if (!accepted.ok) return accepted;
    const note = prepared.built && accepted.note ? `${accepted.note}（源码已构建）` : (accepted.note ?? (prepared.built ? '源码已构建' : undefined));
    return { ok: true, installedAs: `file:${src.dest}`, packageName: src.packageName, note };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}


/**
 * Install a plugin that lives in a git repo subdirectory (`author/repo#subdir`).
 * Such plugins are not npm packages, so they cannot go through `pnpm add <pkg>`.
 * We sparse-clone the repo, copy the subdirectory into a persistent source
 * folder under the profile, and add it as a `file:` dependency so pnpm records
 * it in the profile manifest and node_modules (and dsh reconciles its bundle).
 * Import gaps in the cloned source do **not** block here: materializeClonedPlugin
 * installs the published npm release first (its dist is complete even when the
 * git checkout is not) and unconditionally re-scans before any `file:` add, so
 * a broken source still never reaches the profile. A clone that needs a build
 * before its entry files exist is built there too (materializeClonedPlugin).
 * @param {{author:string,repo:string,subdir:string,full:string}} ref
 * @param {Set<string>} installedNames - lower-cased names already present.
 * @returns {Promise<{ok:boolean,alreadyInstalled?:boolean,installedAs?:string,packageName?:string,note?:string,error?:string}>}
 */
async function installSubdirPlugin(ref, installedNames, command = pluginCommand, options = {}) {
  // clone 可注入（与 installPlugin 的整仓路径同一约定）：单测不发真网络请求。
  const clone = options.clone ?? cloneToSources;
  const src = await clone(ref, ref.subdir);
  if (!src.ok) return src;
  if (installedNames.has(src.packageName.toLowerCase())) {
    return { ok: true, alreadyInstalled: true, installedAs: src.packageName, packageName: src.packageName };
  }
  return materializeClonedPlugin(src, {
    command,
    verifyPresent: options.verifyPresent,
    npmProbe: options.npmProbe,
    repositoryOf: options.npmRepository,
    sourceRef: ref,
    prepare: options.prepare
  });
}

/**
 * Install a market entry. Pure `author/repo` plugins are installed through the
 * npm candidates first (probed fast via `npm view`), falling back to a shallow
 * clone added as a `file:` dependency. `author/repo#subdir` plugins are
 * installed from their git subdirectory via a sparse clone. Both paths are
 * idempotent: an already-installed package is reported as `alreadyInstalled`
 * instead of being reinstalled.
 * @param {{name?:string,url?:string}} entry
 * @returns {Promise<{ok:boolean,alreadyInstalled?:boolean,installedAs?:string,packageName?:string,note?:string,error?:string}>}
 */
export async function installPlugin(entry, command = pluginCommand, options = {}) {
  const verifyPresent = options.verifyPresent;
  const npmProbe = options.npmProbe ?? npmViewExists;
  const clone = options.clone ?? cloneToSources;
  const repositoryOf = options.npmRepository ?? npmRepositoryOf;
  const { candidates, repoRef } = installCandidates(entry);
  const installed = await listInstalledPlugins();
  const installedNames = new Set(installed.filter(item => !item.broken).map(item => item.name.toLowerCase()));

  // Subdirectory plugins cannot be addressed by npm name; route them to the
  // sparse-clone installer (which does its own idempotence check).
  if (repoRef?.subdir) {
    return markCoreLayer(await installSubdirPlugin(repoRef, installedNames, command, options));
  }

  // Idempotence for whole-repo plugins: any candidate or repo name already
  // present in node_modules counts as installed.
  if (repoRef) {
    const existing = installed.find(item => {
      if (item.broken) return false;
      const n = item.name.toLowerCase();
      return candidates.includes(n) || n === repoRef.repo.toLowerCase() || n.endsWith('/' + repoRef.repo.toLowerCase());
    });
    if (existing) return { ok: true, alreadyInstalled: true, installedAs: existing.name, packageName: existing.name };
  }

  let lastError = '';
  // Probe candidates in parallel first: only `pnpm add` a name that really
  // exists, so a missing name never makes pnpm wait on a network failure.
  //
  // 探测失败不能整个安装崩掉：npm 探测只是「优先走 npm」的优化，
  // 探不通时应当降级到下面的 git 源码路径。所以单个探测失败记成
  // 'unreachable' 继续，而不是让 Promise.all 直接 reject。
  //
  // 必须**真并行**：两个候选串行时，网络差（每个 8s 超时）光探测就 16s+。
  const probes = await Promise.all(candidates.map(async (name) => {
    try {
      return await npmProbe(name);
    } catch (error) {
      lastError = String(error?.message || error);
      return 'unreachable';
    }
  }));
  for (let i = 0; i < candidates.length; i++) {
    if (probes[i] === 'unreachable') { lastError = lastError || `npm registry 暂时不可达，无法确认 ${candidates[i]}（网络恢复后会自动重试 git 源）`; continue; }
    if (!probes[i]) { lastError = `npm 上没有 ${candidates[i]}`; continue; }
    // 无 scope 的候选名容易撞上别人的同名包（实测 dsh-genui 是另一个作者的包）：
    // repository 对不上就跳过，宁可变慢走 git 源码，也不能把插件装成别人的包。
    if (repoRef && !candidates[i].startsWith('@')) {
      let repository = null;
      try {
        repository = await repositoryOf(candidates[i]);
      } catch (error) {
        lastError = String(error?.message || error);
        continue;
      }
      if (!repoMatchesEntry(repository, repoRef)) {
        lastError = `npm 上的 ${candidates[i]} 不是 ${repoRef.author}/${repoRef.repo} 发布的（repository 对不上），已跳过以免装错插件`;
        continue;
      }
    }
    try {
      const result = (await command(['add', candidates[i]])) ?? {};
      const accepted = await acceptInstalledPackage(candidates[i], result.note, command, verifyPresent, candidates[i]);
      if (!accepted.ok) return accepted;
      return markCoreLayer({ ok: true, installedAs: candidates[i], packageName: candidates[i], note: accepted.note });
    } catch (error) {
      lastError = String(error?.message || error);
      // dsh 明确拒绝（版本钉死等）：换候选名、克隆源码、重新构建都过不了同一道
      // 验收（构建产物带着同样的 requirements 声明）。立即如实上报，别让用户等
      // 一场注定失败的 5 分钟构建，更别把真正的拒绝埋进 240 字的拼接错误里。
      const rejection = parseVersionRejection(lastError);
      if (rejection) {
        return { ok: false, error: describeVersionRejection(rejection), reason: `${rejection.name}@${rejection.version} 与当前 dsh ${rejection.dshVersion} 不兼容`, allowVersion: rejection };
      }
    }
  }
  // Git fallback: shallow-clone into a persistent source folder, then either
  // install the clone's own npm release (market entry names often differ from
  // the npm package name) or build the source and add it as a `file:`
  // dependency. A clone without entry files is refused instead of installed.
  if (repoRef && !repoRef.subdir) {
    // clone 抛错（真 git 失败、磁盘满）也要变成 ok:false，
    // 不能让异常穿透成 500 —— 界面要拿到「安装失败：原因」。
    let src = null;
    try {
      src = await clone(repoRef, null);
    } catch (error) {
      lastError = String(error?.message || error);
      src = { ok: false, error: lastError };
    }
    if (src.ok) {
      const materialized = await materializeClonedPlugin(src, {
        command,
        verifyPresent,
        npmProbe,
        repositoryOf,
        sourceRef: repoRef,
        prepare: options.prepare
      });
      if (materialized.ok) return markCoreLayer(materialized);
      lastError = materialized.error || lastError;
    } else {
      lastError = src.error || lastError;
    }
  }
  return { ok: false, error: lastError || '安装失败' };
}

async function readProfileManifest() {
  const manifestPath = join(profilesWebModules(), '..', 'package.json');
  try { return JSON.parse(await fs.readFile(manifestPath, 'utf8')); } catch { return null; }
}

/**
 * 卸载后清理 git 安装路径留下的源码目录：`author/repo`（回退）与
 * `author/repo#subdir` 插件会被克隆到 `~/.dsh/profiles/web/plugin-sources/`
 * 并以 `file:` 依赖安装；`pnpm remove` 只删 node_modules 与依赖记录，
 * 源码目录会永远留在磁盘上。这里在卸载成功后删除对应目录——仅当它是
 * 本次卸载的依赖原样引用、且没有其他依赖仍指向同一目录时。
 * @param {object|null} before - 卸载前读到的 profile manifest。
 * @param {string[]} names - 刚刚卸载的包名列表。
 * @returns {Promise<string[]>} 实际删除的目录（用于提示与测试）。
 */
export async function cleanupPluginSources(before, names) {
  const removed = [];
  if (!before?.dependencies) return removed;
  const root = resolve(join(profilesWebModules(), '..', 'plugin-sources'));
  const after = await readProfileManifest();
  const remainingSpecs = new Set(Object.values(after?.dependencies ?? {}).map(String));
  for (const name of names) {
    const spec = String(before.dependencies[name] ?? '');
    if (!spec.startsWith('file:')) continue;
    const dir = resolve(spec.slice('file:'.length));
    if (!dir.startsWith(root + sep)) continue; // 只清理我们自己克隆的目录，防止误删任意 file: 依赖
    if (remainingSpecs.has(spec)) continue;    // 其他依赖仍引用同一目录
    try {
      await fs.rm(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch { /* 清理尽力而为，不影响卸载结果 */ }
  }
  return removed;
}

/**
 * 卸载后验收：依赖记录与 node_modules 都要真的没了。pnpm 偶尔返回成功但
 * 物化没删干净（断链/目录残留），界面却提示「已卸载」——用户再看它还在，
 * 就会觉得「也不知道卸没卸成功」。
 */
async function verifyUninstalled(name) {
  // name 必须是字符串：join() 收到非字符串会抛 TypeError，
  // 整个卸载流程就崩在「验证」这一步（用户看到的是异常，不是「卸载失败」）。
  const pluginName = String(name ?? '');
  const manifest = await readProfileManifest();
  const fields = [manifest?.dependencies, manifest?.devDependencies, manifest?.optionalDependencies];
  const stillInManifest = fields.some(group => group && Object.prototype.hasOwnProperty.call(group, pluginName));
  const packageDir = join(profilesWebModules(), pluginName);
  const stillOnDisk = await pathExists(packageDir);
  if (stillInManifest || stillOnDisk) {
    const leftovers = [
      stillInManifest ? 'package.json 里仍有依赖记录' : null,
      stillOnDisk ? `node_modules/${pluginName} 仍在磁盘上` : null
    ].filter(Boolean).join('；');
    return { ok: false, leftovers };
  }
  return { ok: true };
}

export async function uninstallPlugin(name, command = pluginCommand) {
  if (PROTECTED_PLUGINS.has(String(name))) {
    return { ok: false, error: `${name} 是启动器随包自带的内置插件，卸载它会连插件管理界面一起失去，启动器会在下次启动时重新链接它` };
  }
  const before = await readProfileManifest();
  try {
    const result = await command(['remove', name]);
    const removedSources = await cleanupPluginSources(before, [name]);
    // 卸载后「忽略记录」没有意义了：留着只会让用户重新装上时对不上号。
    await unignorePluginUpdates([name]).catch(() => {});
    // 验收：pnpm 说成功不等于真的卸掉。残留就如实上报并再试一次手动清理。
    const verification = await verifyUninstalled(name);
    if (!verification.ok) {
      await cleanupBrokenPlugin(name).catch(() => {});
      const second = await verifyUninstalled(name);
      if (!second.ok) {
        return { ok: false, error: `卸载命令已执行，但 ${verification.leftovers}；请重试或重启 dsh 后再卸载` };
      }
    }
    const note = removedSources.length > 0 ? `${result.note}；已清理插件源码目录` : result.note;
    // 停用记录跟着插件走：卸掉之后覆盖层里再留着它的行 id 只会得到一条
    // 「entry not found」的启动告警，没有意义。
    await removeDisabledBundle(name).catch(() => {});
    // 插件已从 node_modules 移除，但当前 dsh 进程仍在内存里加载着它（侧边栏
    // slot、事件监听都还在）。返回 needsRestart 让前端引导用户重启 dsh。
    return { ok: true, note, removedSources, needsRestart: true, verified: true };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

/** Uninstall several plugins, reporting the outcome of each. */
export async function uninstallPlugins(names, command = pluginCommand) {
  const results = [];
  for (const name of names) {
    try {
      const result = await uninstallPlugin(name, command);
      results.push({ name, ok: result.ok, error: result.error, note: result.note });
    } catch (error) {
      results.push({ name, ok: false, error: String(error?.message || error) });
    }
  }
  return { ok: results.every(result => result.ok), results };
}

/**
 * Upgrade one installed plugin to its latest version via `dsh plugin update`.
 * @param {string} name - package name as listed by listInstalledPlugins.
 * @returns {Promise<{ok:boolean,note?:string,error?:string}>}
 */
/**
 * 缓存里这条插件的更新决策（更新按钮 / 批量更新直接复用，不再每点一次都重新联网探测：
 * git ls-remote 实测要十几秒甚至超时，界面表现为「点更新卡很久」）。
 * 只接受状态明确、带目标版本的条目；拿不到就返回 null（调用方再走联网探测）。
 */
async function cachedDecisionFor(name, cacheFile) {
  const cached = await readUpdateCache({ cacheFile }).catch(() => null);
  const entry = cached?.inventory?.find(item => item.name === name) ?? null;
  if (entry && entry.status === 'update-available' && entry.latestVersion) return entry;
  return null;
}

export async function updatePlugin(name, options = {}) {
  if (typeof name !== 'string' || !/^[@a-zA-Z0-9._/-]+$/.test(name) || name.includes('..')) {
    return { ok: false, error: '非法的插件名' };
  }
  const ownsProgress = options.batch !== true;
  if (ownsProgress) {
    beginUpdateProgress('single', [name]);
    // 检测远端版本要联网，可能好几秒：先把「当前插件 + 正在检查」写进进度，
    // 否则面板这几秒里只显示「等待中」，看不出到底在更新谁。
    stepUpdateProgress(name, '正在检查远端最新版本');
  }
  const finish = async result => {
    if (ownsProgress) {
      recordUpdateProgress({ name, ...result });
      finishUpdateProgress();
      if (result.ok) await patchUpdateCacheAfterUpdate([{ name, ...result }], options.cacheFile);
    }
    return result;
  };
  try {
    const sources = await collectPluginSources();
    const source = sources.find(item => item.name === name);
    if (!source) {
      return finish({ ok: false, status: 'unknown', error: '未找到可更新的已安装插件' });
    }
    // 开发链接的两个显式动作不需要远端版本决策：
    // pull-local 直接在用户 checkout 里拉最新；switch-release 自己查 npm。
    if (options.mode === 'pull-local') {
      stepUpdateProgress(name, '正在更新本地开发目录…');
      return finish(await pullLocalUpdate(source, options.target ?? null).catch(error => ({
        ok: false, status: 'dev-linked', error: String(error?.message || error)
      })));
    }
    if (options.mode === 'switch-release') {
      stepUpdateProgress(name, '正在切换为 npm 发行版…');
      return finish(await switchToRelease(source, options.command ?? pluginCommand).catch(error => ({
        ok: false, status: 'dev-linked', error: String(error?.message || error)
      })));
    }
    // 复用检测缓存里的决策（面板列出的可更新版本就是它）；缺失 / 强制重测时才联网。
    const cached = options.check ? null : await cachedDecisionFor(name, options.cacheFile);
    const checkOverride = cached ? { check: async () => [cached] } : {};
    if (cached) stepUpdateProgress(name, `正在更新到 v${cached.latestVersion}…`);
    // 不再注入 peerProbe：更新前不做任何兼容性探测，少一次 registry 往返。
    const result = await applyPluginUpdate(source, { ...checkOverride, ...options });
    return finish(result);
  } catch (error) {
    return finish({ ok: false, error: String(error?.message || error) });
  }
}

/**
 * 已安装包在 node_modules 里的实际版本（复核用）。
 * @returns {Promise<string|null>}
 */
export async function installedVersionOf(name) {
  const meta = await readPackageMeta(join(profilesWebModules(), ...String(name).split('/')));
  return meta?.version ?? null;
}

/**
 * 复核更新是否真的落到 node_modules：`file:` 依赖换了源码之后，pnpm 有时不会重新
 * 物化（版本停在旧值），界面就会一直显示"可更新"。没生效就删掉包目录重装一次。
 * @returns {Promise<boolean>} 版本已达到目标
 */
async function verifyUpdateApplied(name, target) {
  const installed = await installedVersionOf(name);
  if (!installed || !target) return false;
  return comparePluginVersions(installed, target) >= 0;
}

/**
 * 【已停用】下面这组 peer 区间工具（satisfiesPluginRange / findPeerIncompatibilities /
 * fetchTargetPeerDependencies / readRuntimePeerVersions / readInstalledPeerDependencies）
 * 不再被更新、安装或启动流程调用：插件兼容性检测已整体移除。保留实现仅供区间语义
 * 单测锁住 npm 规则，将来若要恢复检测可以直接复用；不要在主流程里重新接上。
 *
 * 区间求值：这套规则现在只有这里一份实现（启动器侧的 Swift 副本因主流程 0 调用已删除）。
 *
 * 支持 `*`/`x`-range、`^`、`~`、`>= 0.1.0`（操作符后有空格）、`||` 分支，比较用
 * `comparePluginVersions`（npm 语义，`rc.1 < rc.6`）。刻意**不**照搬 npm 默认的预发布
 * 门控：dsh 生态常态就是装 rc runtime，套上去会把所有只写正式区间的插件一律报成不兼容。
 * 保留的只有一条安全边界：越过排他上界的预发布不算满足（`<0.2.0` 不接受 `0.2.0-rc.9`）。
 */
export function satisfiesPluginRange(version, range) {
  return String(range ?? '').split('||').some(branch => {
    const comparators = joinSplitComparators(branch);
    if (!comparators.length) return true;
    return comparators.every(comparator => satisfiesPluginComparator(version, comparator));
  });
}

const RANGE_OPERATORS = new Set(['>=', '<=', '>', '<', '=', '^', '~']);

/** `>= 0.1.0` 这种写法不能被拆成两段：拆断后 `>=` 会退化成「必须精确等于」。 */
function joinSplitComparators(branch) {
  const tokens = String(branch ?? '').split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (RANGE_OPERATORS.has(tokens[i]) && i + 1 < tokens.length) {
      out.push(tokens[i] + tokens[i + 1]);
      i += 1;
    } else {
      out.push(tokens[i]);
    }
  }
  return out;
}

function versionBase(value) {
  return String(value).replace(/^v(?=\d)/i, '').split('-')[0];
}

function hasPrerelease(value) {
  return String(value).replace(/^v(?=\d)/i, '').split('+')[0].includes('-');
}

/** `^`/`~`/x-range 展开成 `>=` + `<` 上下界；空串与 `*` 是不约束。 */
function expandPluginComparator(comparator) {
  const trimmed = String(comparator).trim();
  if (!trimmed || trimmed === '*' || trimmed === 'x' || trimmed === 'X') return [];
  if (trimmed[0] === '^' || trimmed[0] === '~') return caretOrTildeAtoms(trimmed.slice(1), trimmed[0] === '^');
  const match = /^(>=|<=|>|<|=)?\s*(.*)$/.exec(trimmed);
  const op = match[1] ?? '=';
  const value = match[2];
  if (!value || value === 'x' || value === 'X') return [];
  if (/[xX]/.test(value)) return xRangeAtoms(value);
  return [{ op, value }];
}

function caretOrTildeAtoms(base, caret) {
  const parts = base.split('.').map(part => (/^\d+$/.test(part) ? Number(part) : 0));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const patch = parts[2] ?? 0;
  let upper;
  if (!caret) upper = `${major}.${minor + 1}.0`;
  else if (major > 0) upper = `${major + 1}.0.0`;
  else if (minor > 0) upper = `0.${minor + 1}.0`;
  else upper = `0.0.${patch + 1}`;
  return [{ op: '>=', value: base }, { op: '<', value: upper }];
}

function xRangeAtoms(value) {
  const tokens = value.split('.');
  const wildcard = tokens.findIndex(token => token === 'x' || token === 'X' || token === '');
  const numbers = tokens.slice(0, wildcard < 0 ? tokens.length : wildcard).map(Number);
  if (!numbers.length) return [];
  if (numbers.length === 1) return [{ op: '>=', value: `${numbers[0]}.0.0` }, { op: '<', value: `${numbers[0] + 1}.0.0` }];
  return [{ op: '>=', value: `${numbers[0]}.${numbers[1]}.0` }, { op: '<', value: `${numbers[0]}.${numbers[1] + 1}.0` }];
}

function satisfiesPluginComparator(version, comparator) {
  return expandPluginComparator(comparator).every(atom => {
    // 越界的预发布：插件写 `<0.2.0` 排除的就是 0.2 这条线，rc 只是它的更早快照。
    if ((atom.op === '<' || atom.op === '<=') && hasPrerelease(version)
      && !hasPrerelease(atom.value) && versionBase(version) === versionBase(atom.value)) return false;
    const order = comparePluginVersions(version, atom.value);
    if (atom.op === '>=') return order >= 0;
    if (atom.op === '<=') return order <= 0;
    if (atom.op === '>') return order > 0;
    if (atom.op === '<') return order < 0;
    return order === 0;
  });
}

/** peer 声明 vs 已装的 dsh 组件版本：返回不满足的条目。读不到版本的 peer 跳过（宁可不判，不误伤）。 */
export function findPeerIncompatibilities(peers, installedVersions) {
  const problems = [];
  for (const [peer, range] of Object.entries(peers ?? {})) {
    const installed = installedVersions?.[peer];
    if (!installed || !range) continue;
    if (!satisfiesPluginRange(installed, range)) problems.push({ peer, range, installed });
  }
  return problems;
}

/** 目标版本声明的 peerDependencies：npm 走 registry，git 走远端 package.json。失败返回空（不阻断）。 */
export async function fetchTargetPeerDependencies(source, version, deps = {}) {
  const remote = source?.remote ?? {};
  try {
    if (remote.type === 'npm') {
      const pnpm = await resolvePnpmCli();
      if (!pnpm) return {};
      const { stdout } = await run(pnpm.cli, ['view', `${remote.package ?? source.name}@${version}`, 'peerDependencies', '--json'], {
        timeout: PROBE_TIMEOUT_MS,
        env: await pnpmEnvironment().then(env => ({ ...env, PATH: pnpm.path })),
      });
      const parsed = JSON.parse(stdout);
      return parsed && typeof parsed === 'object' ? parsed : {};
    }
    if (remote.type === 'git' && remote.author && remote.repo) {
      const commit = source.installedCommit && version === source.installedVersion ? source.installedCommit : 'HEAD';
      // 与更新检测共用同一条 raw → api.github.com 兜底：raw 在国内网络常被限速/断流，
      // 以前这里静默返回 {}，等于门禁在那种网络下根本不生效。
      const result = await fetchRepoJSON(
        { author: remote.author, repo: remote.repo, subdir: remote.subdir, commit }, PROBE_TIMEOUT_MS, deps
      );
      if (result.error) return {};
      const peers = result.value?.peerDependencies;
      return peers && typeof peers === 'object' ? peers : {};
    }
  } catch { /* 问不到就不阻断更新：预检是加分项，不是新故障源 */ }
  return {};
}

/** 已装 dsh 各组件的版本（peer 都指向它们）。读不到的键直接缺席，交由上层跳过判定。 */
export async function readRuntimePeerVersions(peers) {
  const base = join(dshHome(), 'runtime', 'node_modules');
  const out = {};
  for (const peer of peers) {
    const meta = await readPackageMeta(join(base, peer));
    if (meta?.version) out[peer] = meta.version;
  }
  return out;
}

/** 【已停用】读已装插件声明的 peer（本地 package.json，不联网）。仅供区间语义单测使用。 */
export async function readInstalledPeerDependencies(name) {
  const safe = String(name ?? '');
  if (!safe || safe.includes('..')) return {};
  const meta = await readJsonQuiet(join(profilesWebModules(), ...safe.split('/'), 'package.json'));
  const peers = meta?.peerDependencies;
  return peers && typeof peers === 'object' ? peers : {};
}

/**
 * 就地更新「link: 到用户自己 checkout」的开发链接插件（用户明确点了更新才会走这里，
 * 默认仍然拒绝——见 applyPluginUpdate 里的 dev-linked 分支）。
 *
 * 流程：工作区干净门禁 → fetch → 快进合并 → 依赖变化时 pnpm install → 重新构建 →
 * 版本与入口验收。绝不改用户分支、绝不 reset/丢弃本地提交。
 * @returns 更新结果（与 applyPluginUpdate 同形状）
 */
async function pullLocalUpdate(source, target) {
  const dir = resolve(source.remote.dir);
  const inside = await gitInDir(dir, ['rev-parse', '--is-inside-work-tree'], 10000).catch(() => null);
  if (!inside || !/true/.test(inside.stdout)) {
    return { ok: false, status: 'dev-linked', error: `目录 ${dir} 不是 git 仓库，无法就地更新` };
  }
  const branch = (await gitInDir(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], 10000).catch(() => null))?.stdout.trim();
  if (!branch || branch === 'HEAD') {
    return { ok: false, status: 'dev-linked', error: `${dir} 处于分离 HEAD 状态，为避免动你的工作区，请先切回分支再更新` };
  }
  // 工作区有未提交改动时直接拒绝（忽略 untracked：node_modules、.dsh-source.json 都是）。
  const dirty = await gitInDir(dir, ['status', '--porcelain', '--untracked-files=no'], 10000).catch(() => ({ stdout: '' }));
  if (dirty.stdout.trim()) {
    return {
      ok: false,
      status: 'dev-linked-dirty',
      error: `目录 ${dir} 有未提交改动，为避免覆盖你的工作请先提交或暂存：\n${dirty.stdout.trim().slice(0, 600)}`
    };
  }
  // 上游分支：优先跟踪的 @{u}，否则 origin/<当前分支>。
  let upstream = (await gitInDir(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], 10000)
    .catch(() => null))?.stdout.trim() || '';
  if (!upstream) {
    const remotes = await gitInDir(dir, ['remote'], 10000).catch(() => ({ stdout: '' }));
    const remoteName = remotes.stdout.split(/\s+/).find(item => item === 'origin') || remotes.stdout.split(/\s+/)[0];
    if (!remoteName) return { ok: false, status: 'dev-linked', error: `目录 ${dir} 没有配置 git 远程，无法更新` };
    upstream = `${remoteName}/${branch}`;
  }
  await gitInDir(dir, ['fetch', '--all', '--prune'], 120000);
  // 本地领先于上游就不自动合并，避免把用户的提交搞乱。
  const aheadBehind = await gitInDir(dir, ['rev-list', '--left-right', '--count', `HEAD...${upstream}`], 15000)
    .catch(() => ({ stdout: '0\t0' }));
  const [ahead = 0, behind = 0] = aheadBehind.stdout.trim().split(/\s+/).map(Number);
  if (ahead > 0) {
    return {
      ok: false,
      status: 'dev-linked-ahead',
      error: `目录 ${dir} 有 ${ahead} 个本地提交尚未推送到 ${upstream}，自动快进会丢掉它们；请先自行处理本地提交`
    };
  }
  if (behind === 0) {
    return { ok: false, status: 'up-to-date', error: `${upstream} 没有新提交` };
  }
  const manifestBefore = await fs.readFile(join(dir, 'package.json'), 'utf8').catch(() => '');
  await gitInDir(dir, ['merge', '--ff-only', upstream], 120000);
  const manifestAfter = await fs.readFile(join(dir, 'package.json'), 'utf8').catch(() => '');
  const depsChanged = manifestBefore !== manifestAfter;
  // package.json 变了：先在 checkout 里装依赖（link 依赖不会自动装子目录的依赖）。
  const [pathWithPnpm] = await ensurePnpmPath();
  const childEnv = await pnpmEnvironment().then(env => ({ ...env, PATH: pathWithPnpm }));
  if (depsChanged) {
    await ensurePnpmPath();
    const corepack = await hasCommandOnPath('corepack');
    const pnpmArgs = ['pnpm', 'install'];
    await run(process.execPath, [corepack, ...pnpmArgs], {
      cwd: dir, timeout: 300000, env: childEnv
    });
  }
  // 构建：很多插件（dsh-genui 等）需要 build 后才生成 dist 与 client 产物。
  const meta = JSON.parse(manifestAfter);
  const script = meta?.scripts?.build ? 'build' : (meta?.scripts?.prepare ? 'prepare' : null);
  if (script) {
    await ensurePnpmPath();
    const corepack = await hasCommandOnPath('corepack');
    await run(process.execPath, [corepack, 'pnpm', 'run', script], {
      cwd: dir, timeout: 300000, env: childEnv
    });
  }
  // 验收：版本号与入口文件。
  const version = meta?.version || null;
  const entryChecks = [
    meta?.main ? join(dir, meta.main) : null,
    meta?.exports?.['./client'] ? join(dir, meta.exports['./client']) : null
  ].filter(Boolean);
  for (const file of entryChecks) {
    if (!(await pathExists(file))) {
      return { ok: false, status: 'dev-linked', error: `更新后入口文件缺失：${file}；构建可能失败，请在 ${dir} 里查看` };
    }
  }
  // 把来源标记里的 commit 更新到新 HEAD，下次检测才知道现在装的是哪个版本。
  const head = await gitInDir(dir, ['rev-parse', 'HEAD'], 10000).catch(() => ({ stdout: '' }));
  const commit = head.stdout.trim().toLowerCase();
  if (/^[0-9a-f]{40}$/.test(commit)) {
    await fs.writeFile(join(dir, SOURCE_MARKER_NAME), JSON.stringify({
      author: source.remote.author,
      repo: source.remote.repo,
      subdir: source.remote.subdir ?? null,
      url: source.remote.url,
      commit,
      updatedAt: new Date().toISOString()
    }, null, 2), 'utf8').catch(() => {});
  }
  return {
    ok: true,
    updatedTo: version || target,
    verified: Boolean(version && (!target || comparePluginVersions(version, target) >= 0)),
    restartRequired: true,
    note: `已在本地目录 git pull 到 ${version ? `v${version}` : upstream}${depsChanged ? '（并重装了依赖）' : ''}${script ? '、重新构建' : ''}，重启 dsh 后生效`
  };
}

/**
 * 放弃本地开发链接，改用 npm 上的发行版（dev-linked 插件的第二条出路）。
 * 用户的本地 checkout 不动：pnpm add 会把 package.json 里的 link: 规格换成 npm 包。
 */
async function switchToRelease(source, command) {
  const pnpm = await resolvePnpmCli();
  if (!pnpm) return { ok: false, error: 'pnpm 不在 PATH 上，无法切换到发行版' };
  const { cli, path: pathWithPnpm } = pnpm;
  const view = await run(cli, ['view', source.name, 'version', '--json'], {
    timeout: PROBE_TIMEOUT_MS, env: await pnpmEnvironment().then(env => ({ ...env, PATH: pathWithPnpm }))
  }).catch(() => null);
  const npmVersion = view ? JSON.parse(String(view.stdout).trim() || 'null') : null;
  if (!npmVersion) {
    return { ok: false, status: 'dev-linked', error: `npm 上没有发布 ${source.name}，无法切换为发行版；可在本地目录 git pull 更新` };
  }
  if (source.installedVersion && comparePluginVersions(npmVersion, source.installedVersion) <= 0) {
    return {
      ok: false,
      status: 'dev-linked',
      error: `npm 上最新发行版是 v${npmVersion}，不比本地链接的 v${source.installedVersion} 新，切换没有意义`
    };
  }
  stepUpdateProgress(source.name, `正在从 npm 安装发行版 v${npmVersion}…`);
  await command(['add', `${source.name}@${npmVersion}`]);
  const gaps = await installedImportGaps(source.name);
  if (gaps.length) {
    return {
      ok: false,
      status: 'rolled-back',
      restartRequired: true,
      error: `${describeUnresolvableImports(gaps)}；${await restorePreviousVersion(source, command)}`
    };
  }
  const applied = await verifyUpdateApplied(source.name, npmVersion);
  return {
    ok: true,
    updatedTo: npmVersion,
    verified: applied,
    restartRequired: true,
    note: applied
      ? `已切换为 npm 发行版 v${npmVersion}（本地目录 ${source.remote.dir} 未动），重启 dsh 后生效`
      : `已安装 npm 发行版 v${npmVersion}，但 node_modules 版本未变，重启 dsh 后确认`
  };
}

/**
 * 按来源分派更新动作：
 * - npm：`pnpm add <name>@<latest>`（显式指定版本，插件记录里就是新版本号）；
 * - `github:` 依赖：按原 spec 重新解析（pnpm 会拉到默认分支最新 commit）；
 * - plugin-sources 的克隆：先备份成 `.bak-<时间戳>` 再重新 clone 覆盖，失败回滚。
 *   克隆出来的源码若自己的相对 import 都落不了地，同样算失败并回滚——残缺源码装进
 *   profile 之后版本号是对的，只有重启 dsh 才会炸。
 * - link: 指向用户开发 checkout：默认拒绝；用户显式选择 mode=pull-local（就地
 *   git pull + 构建）或 mode=switch-release（换成 npm 发行版）后才执行。
 * 服务端插件代码要重启 dsh 才生效，所以统一回 `restartRequired: true`。
 */
export async function applyPluginUpdate(source, options = {}) {
  const check = options.check ?? (sources => runUpdateCheck(sources, options.probe ?? {}));
  const command = options.command ?? pluginCommand;
  const clone = options.clone ?? cloneToSources;
  const [entry] = await check([source]);
  if (!entry || entry.status !== 'update-available') {
    return { ok: false, status: entry?.status ?? 'unknown', error: entry?.error ?? '没有检测到可更新的版本' };
  }
  const target = entry.latestVersion;
  const remote = source.remote;
  stepUpdateProgress(source.name, `正在解析最新版本 v${target}…`);

  // 兼容性门禁已移除：不再联网探测目标版本的 peerDependencies、不再与 dsh 运行时
  // 逐项比对，也不再因为「目标版本要求了更新的 dsh」而挡住升级。插件市场与 dsh
  // 本体的版本线经常错开，门禁只会把用户卡在一个升不动的旧版本上，还多一次
  // pnpm view 的往返。装坏的版本仍由下面的安装验收（installedImportGaps）与
  // 启动器侧的启动隔离兜底。

  if (source.kind === 'npm') {
    stepUpdateProgress(source.name, `正在下载并安装 v${target}…`);
    await command(['add', `${source.name}@${target}`]);
    const gaps = await installedImportGaps(source.name);
    if (gaps.length) {
      return {
        ok: false,
        status: 'rolled-back',
        restartRequired: true,
        error: `${describeUnresolvableImports(gaps)}；${await restorePreviousVersion(source, command)}`
      };
    }
    stepUpdateProgress(source.name, `正在同步 profile…`);
    // verifyApplied 可注入：离线单测没有真实 node_modules 物化，注入固定结论。
    const verify = options.verifyApplied ?? verifyUpdateApplied;
    let applied = await verify(source.name, target);
    if (!applied) {
      // pnpm 对既有包的版本更新常不重新物化（退出 0、node_modules 停在旧值）：
      // 清掉包目录与锁文件记录再装一次，能掰回来就不把「重启确认」推给用户。
      await clearPinnedPackage(source.name);
      await command(['add', `${source.name}@${target}`]);
      applied = await verify(source.name, target);
    }
    return {
      ok: true,
      updatedTo: target,
      restartRequired: true,
      verified: applied,
      note: applied ? `已更新到 v${target}` : `已安装 v${target}，但 node_modules 版本未变，重启 dsh 后确认`
    };
  }

  if (source.kind === 'git' && remote) {
    if (remote.dir) {
      // 数据安全红线：备份-改名-重克隆流程只允许动 plugin-sources 里由启动器克隆的
      // 目录。link:/file: 指向用户自己的开发 checkout（如 ~/项目/dsh-genui）时，
      // 这套流程会把用户的目录改名成 .bak——实测已经把一个本地目录这么挪走过。
      // 对用户目录一律拒绝自动更新，并给出明确出路。
      const sourcesRoot = resolve(join(profilesWebModules(), '..', 'plugin-sources'));
      if (!resolve(remote.dir).startsWith(sourcesRoot + sep)) {
        // 用户自己的开发 checkout：默认绝不擅动。界面拿到 dev-linked 后会给出
        // 两个明确动作，二选一、且必须用户显式发起：
        //   - mode=pull-local：在用户目录里 git pull + 装依赖 + 重新构建（pullLocalUpdate）
        //   - mode=switch-release：改用 npm 发行版，不碰用户目录（switchToRelease）
        if (options.mode === 'pull-local') {
          stepUpdateProgress(source.name, '正在更新本地开发目录…');
          return await pullLocalUpdate(source, target);
        }
        if (options.mode === 'switch-release') {
          stepUpdateProgress(source.name, '正在切换为 npm 发行版…');
          return await switchToRelease(source, command);
        }
        return {
          ok: false,
          status: 'dev-linked',
          error: `该插件链接到本地目录（${remote.dir}），自动更新会改动这个目录，已被拒绝。可在界面上选择「更新本地目录」（git pull + 重新构建）或「切换为 npm 发行版」；也可在目录内自行 git pull 后重启 dsh`
        };
      }
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const backup = `${remote.dir}.bak-${stamp}`;
      const hadSource = await pathExists(remote.dir);
      if (hadSource) {
        await fs.rm(backup, { recursive: true, force: true }).catch(() => {});
        // 备份这一步以前是 .catch(() => {})：备份没做成和"本来就没有旧目录"长得一模一样，
        // 后面 clone 一失败就能把唯一能用的源码 rm 掉。现在让它如实抛错，此时还没动过任何东西。
        await fs.rename(remote.dir, backup);
      }
      let clonedDest = null;
      try {
        stepUpdateProgress(source.name, '正在重新克隆源码…');
        const cloned = await clone(
          { author: remote.author, repo: remote.repo, subdir: remote.subdir ?? null, full: `${remote.author}/${remote.repo}` },
          remote.subdir ?? null
        );
        if (!cloned.ok) throw new Error(cloned.error || '重新克隆失败');
        clonedDest = cloned.dest ?? null;
        // 校验放在 pnpm add 之前：源码残缺就 throw 出去，让下面的 catch 把 .bak 换回来，
        // profile 一行都不动。
        stepUpdateProgress(source.name, '正在校验插件源码…');
        const missing = await findUnresolvableLocalImports(clonedDest ?? remote.dir);
        if (missing.length) throw new Error(describeUnresolvableImports(missing));
        // 入口缺失（git 仓库不提交构建产物）时先构建：装一个缺 lib/ 的包进去，
        // dsh 下次启动就会整条 entry 加载失败，用户只看到功能静默消失。
        stepUpdateProgress(source.name, '正在校验构建产物…');
        const prepared = await (options.prepare ?? prepareClonedSource)(clonedDest ?? remote.dir);
        if (!prepared.ok) throw new Error(prepared.error);
        const builtGaps = await findUnresolvableLocalImports(clonedDest ?? remote.dir);
        if (builtGaps.length) throw new Error(describeUnresolvableImports(builtGaps));
        stepUpdateProgress(source.name, '正在同步 profile…');
        // 用 clonedDest ?? remote.dir（与上面几处一致）：clone 实现若没给 dest，
        // 直接拼 cloned.dest 会装成 file:undefined。
        await command(['add', `file:${clonedDest ?? remote.dir}`]);
      } catch (error) {
        if (hadSource && !(await restoreSourceBackup(backup, remote.dir))) {
          throw new Error(`${String(error?.message || error)}；旧版本没能从 ${backup.split('/').pop()} 放回原位，`
            + `dsh 可能已经起不来，请按日志里的路径手工恢复该目录`);
        }
        throw error;
      }
      await pruneSourceBackups(remote.dir);
      return {
        ok: true,
        updatedTo: target,
        restartRequired: true,
        ...(await finalizeFileSourceUpdate(
          source.name, target, clonedDest ?? remote.dir, command, backup, remote.dir
        ))
      };
    }
    stepUpdateProgress(source.name, `正在重新解析 ${source.spec ?? `github:${remote.author}/${remote.repo}`}…`);
    await command(['add', source.spec ?? `github:${remote.author}/${remote.repo}`]);
    const gaps = await installedImportGaps(source.name);
    if (gaps.length) {
      return {
        ok: false,
        status: 'rolled-back',
        restartRequired: true,
        error: `${describeUnresolvableImports(gaps)}；${await restorePreviousVersion(source, command)}`
      };
    }
    const parsed = await verifyUpdateApplied(source.name, target);
    return {
      ok: true,
      updatedTo: target,
      restartRequired: true,
      verified: parsed,
      note: parsed ? `已更新到 v${target}` : `已重新解析依赖，但 node_modules 版本未变，重启 dsh 后确认`
    };
  }

  return { ok: false, error: '该插件来源无法自动更新' };
}

/**
 * 升级装出来一个 import 落不了地的版本时，把 profile 退回升级**之前**的那一份。
 * 退不回去就如实说，别把用户留在"看起来更新成功、其实起不来"的状态。
 */
async function restorePreviousVersion(source, command) {
  const previous = source.installedVersion;
  if (source.kind === 'npm') {
    if (!previous) return `无法自动退回：不知道 v${source.name} 升级前的版本号，请在插件管理里手动重装`;
    try {
      await command(['add', `${source.name}@${previous}`]);
      return `已退回原版本 v${previous}，重启 dsh 后生效`;
    } catch (error) {
      return `退回 v${previous} 也失败（${String(error?.message || error)}），该插件现在需要手动重装或卸载`;
    }
  }
  const remote = source.remote ?? {};
  if (source.kind === 'git' && remote.author && remote.repo && source.installedCommit) {
    const spec = `github:${remote.author}/${remote.repo}#${source.installedCommit}`;
    try {
      await command(['add', spec]);
      return `已退回原 commit ${String(source.installedCommit).slice(0, 8)}，重启 dsh 后生效`;
    } catch (error) {
      return `退回 ${spec} 失败（${String(error?.message || error)}），该插件现在需要手动重装或卸载`;
    }
  }
  return '没有足够的版本信息自动退回，请在插件管理里手动重装或卸载该插件';
}

/**
 * 收尾阶段（已经 `pnpm add` 过新源码）的回滚：把更新前的源码**换回依赖指向的那个目录**，
 * 再让 pnpm 指回它。
 *
 * 以前这里是 `pnpm add file:<.bak 目录>`——把 package.json 的依赖改成指向备份目录。
 * 于是下一次更新把 `.bak-…` 当成"当前源码"，又给它套一层 `.bak-…`；用户实测的
 * `…bak-20261021090041.bak-20261021090348.bak-20261021090644` 就是这么滚出来的，
 * 依赖永远指在一个名字带 `.bak` 的目录上，更新再也回不到正轨。
 */
async function rollbackFileSourceUpdate(name, command, backup, sourceDir, dest) {
  if (!backup || !(await pathExists(backup))) {
    return `旧版本源码副本已不在（${backup ?? '无备份'}），请在插件管理里重装或卸载 ${name}`;
  }
  // 新克隆出来的目录和依赖目录不是同一个时先清掉，别把两份源码同时留着。
  if (resolve(dest) !== resolve(sourceDir)) await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
  if (!(await restoreSourceBackup(backup, sourceDir))) {
    return `旧版本没能从 ${backup.split('/').pop()} 放回 ${sourceDir}，请按日志里的路径手工恢复该目录`;
  }
  try {
    await command(['add', `file:${sourceDir}`]);
    return `已改回更新前的源码副本（${backup.split('/').pop()}），重启 dsh 后确认`;
  } catch (error) {
    return `旧源码已放回 ${sourceDir}，但 profile 没能同步（${String(error?.message || error)}），重启 dsh 前请确认该插件`;
  }
}

/**
 * `file:` 来源更新后的收尾：复核 node_modules 里的版本，没跟上就删掉包目录重装一次
 * 再复核。pnpm 对未变化的 `file:` 依赖有时不会重新物化，这一步能把它掰回来；
 * 仍然不生效就如实上报 verified=false，让界面提示用户重启 dsh。
 * @param {string} dest - 这次装进去的新源码目录。
 * @param {string} backup - 更新前源码的备份目录（`<sourceDir>.bak-<时间戳>`）。
 * @param {string} sourceDir - 依赖记录指向的源码目录（回滚时内容要换回这里）。
 */
async function finalizeFileSourceUpdate(name, target, dest, command, backup, sourceDir = dest) {
  const backupNote = `（旧版本保留为 ${backup.split('/').pop()}）`;
  if (await verifyUpdateApplied(name, target)) {
    return { verified: true, note: `已更新到 v${target}${backupNote}` };
  }
  // node_modules 里压根没有这个包（例如手工删过）：重装也复核不出结果，如实上报。
  if (!(await installedVersionOf(name))) {
    return { verified: false, note: `源码已更新到 v${target}${backupNote}，node_modules 里没有该包，重启 dsh 后确认` };
  }
  const packageDir = join(profilesWebModules(), ...String(name).split('/'));
  await fs.rm(packageDir, { recursive: true, force: true }).catch(() => {});
  await stripStaleLockEntry(name);
  try {
    await command(['add', `file:${dest}`]);
  } catch (error) {
    // 包目录已经删了、重装又失败：profile 正处于"这个包不存在"的半坏状态，先把旧源码换回去。
    const detail = `重装 v${target} 失败（${String(error?.message || error)}）；`
      + await rollbackFileSourceUpdate(name, command, backup, sourceDir, dest);
    return { ok: false, verified: false, error: detail, note: detail };
  }
  // 重装成功不等于装对了：pnpm 的 file: 链接会原样反映源码目录，源码残缺时版本复核
  // 照样通过（那次事故就是这样）。所以只校验**这次装进去的那份新源码** `dest`——以前
  // 查的是 node_modules 解析出来的目录，pnpm 没重新物化时会把旧目录原有的缺口当成本次
  // 更新的问题：用户实测 qoder 插件卡在 0.5.0，每点一次更新都把它 0.5.0 开发目录里的
  // 老缺口报成"新源码残缺"，回滚一次名字就多一层 `.bak-`，永远升不上去。
  const gaps = await findUnresolvableLocalImports(dest);
  if (gaps.length) {
    const detail = `${describeUnresolvableImports(gaps)}；`
      + await rollbackFileSourceUpdate(name, command, backup, sourceDir, dest);
    return { ok: false, verified: false, error: detail, note: detail };
  }
  if (await verifyUpdateApplied(name, target)) {
    return { verified: true, note: `已更新到 v${target}${backupNote}（重装了一次让 node_modules 跟上）` };
  }
  // 源码已经是新版、只是 node_modules 还没跟上：这是"重启 dsh 后确认"的状态，不算失败，
  // 更不能拿旧目录的缺口再回滚一次（那正是老代码的死循环）。
  return {
    verified: false,
    note: `源码已更新到 v${target}${backupNote}，但 node_modules 里还是旧版本（可能仍链到旧目录），重启 dsh 后确认`
  };
}

/** 只保留最近一个 `.bak-*` 备份，避免 plugin-sources 越滚越大。 */
export async function pruneSourceBackups(dest) {
  // 路径拆分要跨平台：Windows 的分隔符是 '\'，只按 '/' 拆会得到整个路径，
  // 前缀匹配随之失效（.staged-* 清不掉、备份保留策略失效）。
  const normalized = String(dest || '').replace(/[\\/]+$/, '');
  const dir = normalized.replace(/[\\/][^\\/]*$/, '');
  const name = normalized.split(/[\\/]/).filter(Boolean).pop();
  if (!dir || !name) return [];
  let entries = [];
  try { entries = await fs.readdir(dir); } catch { return []; }
  const backups = entries.filter(entry => entry.startsWith(`${name}.bak-`)).sort().reverse();
  const removed = [];
  // 被 Ctrl+C 或崩溃打断的克隆会把 `.staged-*` 留在原地，下次更新用不到它。
  for (const stale of entries.filter(entry => entry.startsWith(`${name}.staged-`))) {
    await fs.rm(join(dir, stale), { recursive: true, force: true }).catch(() => {});
    removed.push(stale);
  }
  for (const stale of backups.slice(1)) {
    await fs.rm(join(dir, stale), { recursive: true, force: true }).catch(() => {});
    removed.push(stale);
  }
  return removed;
}

/** 批量更新（面板的「全部更新」）：逐个来，单个失败不影响其它。 */
let lastBatchUpdate = null;
// 同一时间只允许一个批次。更新是顺序执行的（pnpm 只写一个 profile），两个批次撞在
// 一起会互相覆盖进度、并发写同一个 profile：界面卡在「更新中…」，汇总数字也对不上。
let batchUpdateRunning = false;

/** 最近一次批量更新的结果（客户端轮询 `/updates` 时读它来汇总提示）。 */
export function readLastBatchUpdate() {
  return lastBatchUpdate;
}

/** 是否有批量更新正在执行（`/update-many` 用它拒绝重复受理）。 */
export function isBatchUpdateRunning() {
  return batchUpdateRunning;
}

/**
 * link:/file: 依赖指向 plugin-sources 之外的目录 = 用户自己的开发 checkout
 *（批量更新对它们只能跳过：动用户目录是红线，见 applyPluginUpdate 的守卫）。
 */
export function isDevLinkedSource(source) {
  const dir = source?.remote?.dir;
  if (!dir) return false;
  const sourcesRoot = resolve(join(profilesWebModules(), '..', 'plugin-sources'));
  return !resolve(dir).startsWith(sourcesRoot + sep);
}

export async function updatePlugins(names, options = {}) {
  if (batchUpdateRunning) {
    return { ok: false, busy: true, error: '已有批量更新正在进行，请等它结束后再试' };
  }
  const list = (Array.isArray(names) ? names : []).filter(name => typeof name === 'string' && name);
  if (list.length === 0) return { ok: false, error: '没有要更新的插件' };
  batchUpdateRunning = true;
  const startedAt = new Date().toISOString();
  lastBatchUpdate = { startedAt, finishedAt: null, updated: 0, failed: 0, results: [] };
  beginUpdateProgress('batch', list);
  const results = [];
  const summary = { startedAt, finishedAt: null, updated: 0, failed: 0, results };
  try {
    // 一次解析来源，逐个判断：dev-linked（本地开发目录链接）的插件批量跳过——
    // 默认模式会拒绝它们（实测：全部更新每跑一次就报一次失败，用户以为坏了），
    // 正确出路是行内「更新」的二选一确认块。
    const sources = await collectPluginSources();
    const byName = new Map(sources.map(item => [item.name, item]));
    for (const name of list) {
      // 轮到谁就把「当前插件 + 正在检查」写进进度：从受理到联网探测完的这几秒里，
      // 面板要能显示正在检查谁，而不是全列「等待中」。
      stepUpdateProgress(name, '正在检查远端最新版本');
      if (isDevLinkedSource(byName.get(name))) {
        const skipped = {
          name, ok: false, skipped: true, status: 'dev-linked',
          error: '本地开发目录链接的插件不走批量更新；请在行内「更新」里选择「更新本地目录」或「切换为发行版」',
        };
        recordUpdateProgress({ ...skipped });
        results.push(skipped);
        continue;
      }
      // eslint-disable-next-line no-await-in-loop -- 顺序更新避免 pnpm 并发写同一个 profile
      const result = await updatePlugin(name, { ...options, batch: true });
      recordUpdateProgress({ name, ...result });
      results.push({ name, ...result });
    }
  } finally {
    // 中途抛错也要把进度收尾，否则面板/启动器会一直显示「更新中…」。
    summary.finishedAt = new Date().toISOString();
    summary.updated = results.filter(item => item.ok).length;
    summary.failed = results.filter(item => !item.ok).length;
    lastBatchUpdate = summary;
    finishUpdateProgress();
    batchUpdateRunning = false;
  }
  // 有一个成功就失效，让面板/启动器马上看到真实状态。
  await patchUpdateCacheAfterUpdate(results, options.cacheFile);
  return { ok: results.every(item => item.ok), ...summary };
}

/**
 * Remove a leftover of a failed install (dangling symlink / partial checkout)
 * from the profile's node_modules. Only a bare package path (optionally under
 * an `@scope` directory) is accepted, so the path cannot escape the modules
 * directory. Also drops any matching entry from the profile's package.json
 * dependencies, so a stale `link:`/`file:` record cannot resurrect the broken
 * symlink on the next `pnpm add`.
 * @param {string} name - module name, e.g. `foo` or `@scope/foo`.
 * @returns {Promise<{ok:boolean}>}
 */
export async function cleanupBrokenPlugin(name) {
  if (typeof name !== 'string' || !/^[@a-zA-Z0-9._/-]+$/.test(name) || name.includes('..')) {
    throw new Error('非法的插件名');
  }
  // 清理坏安装的手段本身不能用来拆掉必需组件：内置插件与 dsh 自带层（@deepseek-ai/*，
  // 含 base/web-app/headless 与 experimental bundles）一旦被删，dsh 会直接缺服务，
  // 而 UI 的 gating 挡不住直接打接口的调用。
  if (PROTECTED_PLUGINS.has(name) || isCoreBundle(name)) {
    throw new Error(`${name} 是启动器/dsh 的必需组件，不能清理`);
  }
  const target = join(profilesWebModules(), name);
  await fs.rm(target, { recursive: true, force: true });
  // Also drop any stale dependency / bundle record from the profile manifest
  // so the broken entry cannot come back on the next install.
  const manifestPath = join(profilesWebModules(), '..', 'package.json');
  try {
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    let changed = false;
    if (manifest.dependencies && Object.prototype.hasOwnProperty.call(manifest.dependencies, name)) {
      delete manifest.dependencies[name];
      changed = true;
    }
    if (manifest.dsh?.profile?.bundles && manifest.dsh.profile.bundles.includes(name)) {
      manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(entry => entry !== name);
      changed = true;
    }
    if (changed) {
      await writeTextAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    }
  } catch { /* no manifest to clean */ }
  return { ok: true };
}

const MARKET_ARCHIVE_URLS = [
  'https://codeload.github.com/awesome-dsh-plugin/awesome-dsh-plugin/tar.gz/refs/heads/main',
  'https://codeload.github.com/awesome-dsh-plugin/awesome-dsh-plugin/tar.gz/refs/heads/master',
  'https://codeload.github.com/awesome-dsh-plugin/awesome-dsh-plugin/tar.gz/HEAD',
];

/**
 * Windows 上没装 Git 时 `git clone` 直接 ENOENT，插件市场会永远刷不出来。
 * 退回到 Git 自己的 GitHub 归档接口（tar.gz），用系统自带的 tar 解包：
 * Windows 10 1803+ / macOS / Linux 都有。URL 同样走国内镜像表。
 */
async function fetchMarketArchive(dest) {
  const table = await activeMirrorTable();
  let lastError = '没有可用的归档地址';
  for (const url of MARKET_ARCHIVE_URLS) {
    try {
      const response = await fetch(mirrorMapURL(url, table), { signal: AbortSignal.timeout(120000) });
      if (!response.ok) { lastError = `HTTP ${response.status}`; continue; }
      const archive = join(marketRoot(), `repo-${process.pid}.tar.gz`);
      await fs.writeFile(archive, Buffer.from(await response.arrayBuffer()));
      try {
        await run('tar', ['-xzf', archive, '-C', dest, '--strip-components=1'], { timeout: 180000 });
      } finally {
        await fs.rm(archive, { force: true }).catch(() => {});
      }
      return;
    } catch (error) {
      lastError = String(error?.message || error);
    }
  }
  throw new Error(`市场仓库压缩包下载失败：${lastError}`);
}

async function refreshMarketRepo() {
  await fs.rm(marketRepoDir(), { recursive: true, force: true });
  await fs.mkdir(marketRoot(), { recursive: true });
  // 国内加速打开时 clone 地址过镜像表（ghfast 前缀代理）。
  try {
    await run('git', ['clone', '--depth', '1', mirrorMapURL(MARKET_REPO_URL, await activeMirrorTable()), marketRepoDir()], { timeout: 300000 });
    return marketRepoDir();
  } catch (gitError) {
    // 没装 git（Windows 默认如此）或 clone 失败时，改用 fetch + tar 归档。
    await fs.rm(marketRepoDir(), { recursive: true, force: true });
    await fs.mkdir(marketRepoDir(), { recursive: true });
    try {
      await fetchMarketArchive(marketRepoDir());
      return marketRepoDir();
    } catch (archiveError) {
      throw new Error(`市场仓库更新失败（git：${String(gitError?.message || gitError)}；归档：${String(archiveError?.message || archiveError)}）`);
    }
  }
}

async function readJsonIfExists(path) {
  try { return JSON.parse(await fs.readFile(path, 'utf8')); } catch { return {}; }
}

// ---------------------------------------------------------------------------
// 官方插件源已下线：DeepSeek 官方插件（@deepseek-ai/*）是 dsh 运行时自带的东西，
// 放进插件市场只会让人看到一堆「装了/卸不掉」的条目，界面噪音大于价值。
// 市场索引从今只由社区清单与用户自定义源构成；旧索引里的 official 条目在聚合
// 读取时会被过滤掉（见 readMarketplaceAggregated），不需要等重建。
// ---------------------------------------------------------------------------

/** 先出现的条目优先，按 url（或包名）去重；同一插件只保留一份。 */
export function mergeMarketPlugins(primary, secondary) {
  const seen = new Set();
  const merged = [];
  for (const plugin of [...(primary ?? []), ...(secondary ?? [])]) {
    if (!plugin) continue;
    const key = String(plugin.url || plugin.name || '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(plugin);
  }
  return merged;
}

/** 分类去重后按字母排序：分类条顺序稳定，不随来源变化。 */
function sortMarketCategories(categories) {
  return [...new Set(categories)].sort((left, right) => left.localeCompare(right));
}

/**
 * 把「同一时刻只跑一次」的异步任务收成一个共享 promise：并发调用复用同一次执行，
 * 结束后（成功或失败）释放，下一次调用重新执行。
 * 市场刷新会先删除再 clone 市场仓库目录，两个请求同时进来会互相踩（一个刚 clone
 * 出来的目录被另一个 rm 掉），所以必须单飞；这也是「刷新是后台任务」的前提——
 * 用户可以关掉面板再打开、或多个标签页同时点刷新，都不该让服务端打起来。
 */
export function createSingleFlight(task) {
  let inFlight = null;
  return function singleFlight(...args) {
    if (inFlight === null) {
      inFlight = Promise.resolve().then(() => task(...args)).finally(() => { inFlight = null; });
    }
    return inFlight;
  };
}

/**
 * Rebuild the local marketplace index from awesome-dsh-plugin's data/.
 * 官方来源已下线（见上方说明），索引里只有社区条目。
 * @returns {Promise<{count:number,categories:string[],indexedAt:string}>}
 */
export async function refreshMarketplace() {
  return refreshMarketplaceOnce();
}

/** 索引结构版本：3 = 官方来源下线后重建（旧索引会标 stale 并自动刷新）。 */
const MARKET_INDEX_VERSION = 3;

async function rebuildMarketplace() {
  const repoDir = await refreshMarketRepo();
  const pluginsDir = join(repoDir, 'data', 'plugins');
  const downloads = await readJsonIfExists(join(repoDir, 'data', 'downloads.json'));
  const stars = await readJsonIfExists(join(repoDir, 'data', 'stars.json'));
  const screenshots = await readJsonIfExists(join(repoDir, 'data', 'screenshots.json'));
  const addedDates = await readJsonIfExists(join(repoDir, 'data', 'added-dates.json'));

  let files = [];
  try { files = await fs.readdir(pluginsDir); } catch { files = []; }
  const community = [];
  for (const file of files) {
    if (!file.endsWith('.yml')) continue;
    const raw = await fs.readFile(join(pluginsDir, file), 'utf8');
    const parsed = parsePluginYml(raw);
    if (!parsed.url) continue;
    const url = parsed.url;
    community.push({
      id: file.replace(/\.yml$/, ''),
      url,
      name: parsed.name || url,
      author: (parsed.name || '').split('/')[0] || '',
      repo: (parsed.name || '').split('/')[1] || '',
      category: parsed.category || 'other',
      source: 'community',
      descriptionEn: parsed.description?.en || '',
      descriptionZh: parsed.description?.zh || '',
      downloads: downloads[url]?.downloads ?? 0,
      stars: stars[url]?.stars ?? 0,
      screenshot: screenshots[url] ?? null,
      addedDate: addedDates[url] ?? null
    });
  }

  const plugins = mergeMarketPlugins(community, []);
  const categories = sortMarketCategories(plugins.map(plugin => plugin.category));
  await fs.mkdir(marketRoot(), { recursive: true });
  const index = { version: MARKET_INDEX_VERSION, indexedAt: new Date().toISOString(), categories, plugins };
  const tmp = `${marketIndexFile()}.tmp-${process.pid}`;
  // 写失败/被杀同样会留下半截 market/index.json.tmp-<pid>，所以出错要自己收干净
  // （其它 tmp 命名走 writeTextAtomic 那一套的清理）。
  try {
    await fs.writeFile(tmp, JSON.stringify(index), 'utf8');
    await fs.rename(tmp, marketIndexFile());
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  return { count: plugins.length, categories, indexedAt: index.indexedAt };
}

/** 市场重建单飞实例（见 createSingleFlight）。 */
const refreshMarketplaceOnce = createSingleFlight(rebuildMarketplace);

export async function readMarketplace() {
  try {
    const index = JSON.parse(await fs.readFile(marketIndexFile(), 'utf8'));
    const tooOld = Date.now() - new Date(index.indexedAt).getTime() > CACHE_MAX_AGE_MS;
    // 旧索引（version < 3 还带官方来源）：让 UI 提示刷新一次，重建后只剩社区条目。
    const stale = tooOld || index.version !== MARKET_INDEX_VERSION;
    return { ok: true, stale, count: index.plugins.length, categories: index.categories, indexedAt: index.indexedAt, plugins: index.plugins };
  } catch {
    return { ok: false, error: '市场数据尚未下载，请先点击“刷新市场”。' };
  }
}

// ---------------------------------------------------------------------------
// 插件更新检测（已安装插件 → 来源 → 远端最新 → 是否需要更新）
//
// 与用户确认过的口径：
//   * npm 来源：只跟 registry 的 dist-tags 比；跨大版本会提示但标注。
//   * git 来源（`github:` 依赖、以及我们自己 clone 到 plugin-sources 的 `file:`）：
//     以"远端 package.json 的 version 变高"为准；只有 commit 变了而版本号没变时，
//     附注一句"远端有新提交"，不当作可更新（避免 README/CI 提交造成噪声）。
//   * 本地来源（用户手工放进 node_modules 的目录）与 bundled 插件不检测；
//     broken 的插件沿用现有的"清理/重装"提示。
//   * 预发布不参与：装的是正式版就只跟 latest 比。
// 结果缓存到 profile 下，默认 6 小时内不重复联网。
// ---------------------------------------------------------------------------

/** 克隆到 plugin-sources 时写入的来源标记（用于反推远端与已装 commit）。 */
const SOURCE_MARKER_NAME = '.dsh-source.json';
const UPDATES_CACHE_FILE = () => join(profilesWebDir(), '.plugin-updates.json');
const UPDATES_TTL_MS = 6 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 15000;
const PROBE_CONCURRENCY = 4;

/** 解析版本号：base 数字段 + 预发布标识（npm 语义，和启动器里的实现保持一致）。 */
export function parsePluginVersion(raw) {
  const value = String(raw ?? '').trim().replace(/^v(?=\d)/i, '');
  const withoutBuild = value.split('+')[0];
  const dash = withoutBuild.indexOf('-');
  const basePart = dash >= 0 ? withoutBuild.slice(0, dash) : withoutBuild;
  const prePart = dash >= 0 ? withoutBuild.slice(dash + 1) : '';
  const base = basePart.split('.').map(part => (/^\d+$/.test(part) ? Number(part) : 0));
  const pre = prePart ? prePart.split('.').filter(Boolean).map(part => part.toLowerCase()) : null;
  return { base: base.length > 0 ? base : [0], pre: pre && pre.length > 0 ? pre : null };
}

/**
 * 比较两个版本号（npm 语义：同 base 下预发布低于正式版，数字段按数值、字母段按字典序，
 * 前缀相同则标识更多的一方更高）。返回 -1 / 0 / 1。
 */
export function comparePluginVersions(left, right) {
  const a = parsePluginVersion(left);
  const b = parsePluginVersion(right);
  for (let i = 0; i < Math.max(a.base.length, b.base.length); i += 1) {
    const x = a.base[i] ?? 0;
    const y = b.base[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (!a.pre && !b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    if (i >= a.pre.length) return -1;
    if (i >= b.pre.length) return 1;
    const x = a.pre[i];
    const y = b.pre[i];
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
      continue;
    }
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** 主版本号，用于标注"跨大版本"。 */
export function pluginMajorVersion(raw) {
  return parsePluginVersion(raw).base[0] ?? 0;
}

/** pnpm-lock.yaml 里 `github:` / git 依赖解析出的 commit（没有就返回 null）。 */
export function parseLockCommit(lockText, spec) {
  const text = String(lockText ?? '');
  if (!text || !spec) return null;
  // 只有 git 形态的 spec 才有 commit；npm spec（`^1.2.3`）在 lock 里的下一条依赖
  // 可能正好是 git 依赖，窗口扫下去会取到别人的 sha。
  if (!/^(?:github:|git\+|git@|https?:)/i.test(spec)) return null;
  let index = text.indexOf(`specifier: ${spec}`);
  while (index >= 0) {
    const window = text.slice(index, index + 400);
    const tarball = window.match(/tar\.gz\/([0-9a-f]{40})/i);
    if (tarball) return tarball[1].toLowerCase();
    const resolution = window.match(/commit:\s*([0-9a-f]{40})/i);
    if (resolution) return resolution[1].toLowerCase();
    index = text.indexOf(`specifier: ${spec}`, index + 1);
  }
  return null;
}

/**
 * 把一个已安装插件归到某个来源。
 * @param {{name:string,spec:string|null,installedVersion:string|null,installedCommit?:string|null,marker?:object|null,marketNames?:Set<string>}} input
 * @returns {{name:string,spec:string|null,kind:'npm'|'git'|'local',remote:object|null,installedVersion:string|null,installedCommit:string|null}}
 */
export function classifyPluginSource(input) {
  const name = String(input?.name ?? '');
  const spec = typeof input?.spec === 'string' ? input.spec : null;
  const installedVersion = input?.installedVersion ?? null;
  const base = { name, spec, installedVersion, installedCommit: input?.installedCommit ?? null, remote: null };

  if (!spec) return { ...base, kind: 'npm', remote: { type: 'npm', package: name } };

  const fileMatch = spec.match(/^(?:file|link):(.+)$/);
  if (fileMatch) {
    const raw = fileMatch[1];
    // 绝对路径原样用，相对路径相对 profile 目录（跨平台判绝对，见 isAbsolutePath）。
    const dir = isAbsolutePath(raw) ? raw : join(profilesWebDir(), raw);
    const marker = input?.marker;
    if (marker?.author && marker?.repo) {
      return {
        ...base,
        installedCommit: marker.commit ?? base.installedCommit,
        kind: 'git',
        remote: {
          type: 'git',
          url: marker.url || `https://github.com/${marker.author}/${marker.repo}.git`,
          author: marker.author,
          repo: marker.repo,
          subdir: marker.subdir ?? null,
          dir
        }
      };
    }
    // 老版本 clone 出来的目录没有标记：只有在市场索引里能确认的候选才敢认（调用方
    // 还会先用 ls-remote 探测并写回标记）；按位置乱猜会把 `tt-a1i/xxx` 拆成
    // `tt/a1i-xxx`，指向一个不存在的仓库。
    const confirmed = sourceCandidates(dir, input?.marketNames)
      .find(candidate => input?.marketNames?.has(`${candidate.author}/${candidate.repo}`.toLowerCase()));
    if (confirmed) {
      return { ...base, kind: 'git', remote: { type: 'git', url: `https://github.com/${confirmed.author}/${confirmed.repo}.git`, ...confirmed, subdir: null, dir } };
    }
    return { ...base, kind: 'local' };
  }

  if (spec.startsWith('github:')) {
    const body = spec.slice('github:'.length);
    const hash = body.indexOf('#');
    const repoPart = (hash >= 0 ? body.slice(0, hash) : body).replace(/\.git$/, '');
    const [author, repo] = repoPart.split('/');
    if (author && repo) {
      return {
        ...base,
        kind: 'git',
        remote: {
          type: 'git',
          url: `https://github.com/${author}/${repo}.git`,
          author,
          repo,
          subdir: hash >= 0 ? body.slice(hash + 1) : null,
          dir: null
        }
      };
    }
  }

  const gitUrl = spec.match(/^(?:git\+)?(?:https?:\/\/|git@)github\.com[:/]([^/]+)\/([^/#]+)(?:\.git)?(?:#(.+))?$/i);
  if (gitUrl) {
    const [, author, repoPart, subdir] = gitUrl;
    // `…/repo.git` 的 `.git` 后缀要先剥掉，否则拼出来的 URL 会变成 `repo.git.git`。
    const repo = repoPart.replace(/\.git$/i, '');
    return {
      ...base,
      kind: 'git',
      remote: { type: 'git', url: `https://github.com/${author}/${repo}.git`, author, repo, subdir: subdir ?? null, dir: null }
    };
  }

  // npm 包名，可能带范围/标签（`^1.2.3`、`latest`、`1.2.3`）——都归到 registry 上的包。
  return { ...base, kind: 'npm', remote: { type: 'npm', package: name } };
}

/**
 * 从 plugin-sources 的 `<author>-<repo>` 目录名列出可能的远端候选，按可信度排序：
 * 市场索引里能查到的排前面，其余按 `-` 的切分顺序（`cloneToSources` 的命名规则是
 * `${author}-${repo}`，但 author 本身也可能含 `-`，所以只能给候选、由调用方探测确认）。
 * @returns {Array<{author:string,repo:string}>}
 */
export function sourceCandidates(dir, marketNames) {
  // 取最后一段目录名：路径分隔符要跨平台（Windows 是 '\'），
  // 只按 '/' 拆在 Windows 上拿不到目录名 → 候选全空 → 误判成 local。
  const base = String(dir ?? '').split(/[\\/]/).filter(Boolean).pop() ?? '';
  if (!base) return [];
  const parts = base.split('-');
  const matches = [];
  const rest = [];
  for (let i = 1; i < parts.length; i += 1) {
    const author = parts.slice(0, i).join('-');
    const repo = parts.slice(i).join('-');
    if (!author || !repo) continue;
    const entry = { author, repo };
    if (marketNames?.has(`${author}/${repo}`.toLowerCase())) matches.push(entry);
    else rest.push(entry);
  }
  return [...matches, ...rest];
}

/**
 * 从插件自己的 package.json 读真实上游：很多插件是"大仓库的子目录"（例如
 * `@tt-a1i/archify-dsh` 来自 `tt-a1i/archify` 的 `integrations/deepseek-harness`），
 * 靠 plugin-sources 的目录名根本推不出来，而 `repository.url` + `repository.directory`
 * 是权威信息。
 */
export async function readRepositoryHint(dir) {
  const pkg = await readJsonQuiet(join(dir, 'package.json'));
  const repository = pkg?.repository;
  const url = typeof repository === 'string' ? repository : repository?.url;
  const subdir = repository && typeof repository === 'object' && typeof repository.directory === 'string'
    ? repository.directory
    : null;
  const match = typeof url === 'string' ? url.match(/github\.com[:/]([^/]+)\/([^/#]+?)(?:\.git)?(?:#.*)?$/i) : null;
  if (!match) return null;
  return { author: match[1], repo: match[2], subdir };
}

/**
 * 没有来源标记的目录（本次改动之前装的）：按权威度依次探测候选，命中后把标记写回
 * 目录——之后检测就是精确的，也能拿到准确的 commit。
 * 顺序：package.json 的 repository → 市场索引确认的目录名 → 目录名切分候选。
 */
export async function discoverSourceMarker(dir, marketNames, probe) {
  const head = probe ?? (async url => {
    try {
      const { stdout } = await run('git', ['ls-remote', url, 'HEAD'], {
        timeout: 8000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/true' }
      });
      const sha = String(stdout).trim().split(/\s+/)[0]?.toLowerCase() ?? '';
      return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
    } catch { return null; }
  });
  const candidates = [];
  const hint = await readRepositoryHint(dir).catch(() => null);
  if (hint) candidates.push(hint);
  for (const candidate of sourceCandidates(dir, marketNames)) {
    if (!candidates.some(item => item.author === candidate.author && item.repo === candidate.repo)) candidates.push(candidate);
  }
  for (const candidate of candidates) {
    const url = `https://github.com/${candidate.author}/${candidate.repo}.git`;
    // eslint-disable-next-line no-await-in-loop -- 逐个确认，命中即停
    const commit = await head(url);
    if (!commit) continue;
    const marker = {
      author: candidate.author,
      repo: candidate.repo,
      subdir: candidate.subdir ?? null,
      url,
      commit,
      discoveredAt: new Date().toISOString()
    };
    await fs.writeFile(join(dir, SOURCE_MARKER_NAME), JSON.stringify(marker, null, 2), 'utf8').catch(() => {});
    return marker;
  }
  return null;
}

/**
 * 判定一个插件要不要更新。远端探测结果 `remote` 形如
 * `{version, commit, tags?}`，探测失败时给 `{error}`。
 * @returns {{status:'update-available'|'up-to-date'|'ahead'|'unknown'|'failed',latestVersion:string|null,channel:string|null,major:boolean,note:string|null,error:string|null}}
 */
export function decidePluginUpdate({ kind, installedVersion, installedCommit, remote }) {
  const unknown = (note, status = 'unknown') => ({ status, latestVersion: null, channel: null, major: false, note, error: null });
  // 本地来源先判定：它本来就没有远端，报"检测失败"会让用户以为出错了。
  if (kind === 'local') return unknown('未识别到可检测的远端来源（本地插件或私有仓库）');
  // git 远端不可达（私有仓库 / 已删除 / 改名）：判定不了，但也不该报成"检测失败"，
  // 面板上写清楚原因即可，技术细节留在 error 里供日志排查。
  if (remote?.unreachable) {
    return { status: 'unknown', latestVersion: null, channel: null, major: false, note: '无法访问远端仓库（可能是私有仓库或已删除）', error: String(remote.error) };
  }
  if (remote?.error) return { status: 'failed', latestVersion: null, channel: null, major: false, note: null, error: String(remote.error) };
  if (!remote?.version) return unknown('远端没有可用的版本号');
  const latestVersion = String(remote.version);
  const channel = typeof remote.channel === 'string' ? remote.channel : null;
  if (!installedVersion) {
    return { status: 'update-available', latestVersion, channel, major: false, note: '无法读取已安装版本', error: null };
  }
  const order = comparePluginVersions(installedVersion, latestVersion);
  if (order > 0) return { status: 'ahead', latestVersion, channel, major: false, note: '已安装版本比远端更高', error: null };
  // 预发布不参与：装的是正式版时，远端只有 rc/beta/alpha 就保持安静（用户确认的口径）。
  const installedIsPrerelease = parsePluginVersion(installedVersion).pre !== null;
  const latestIsPrerelease = parsePluginVersion(latestVersion).pre !== null;
  if (latestIsPrerelease && !installedIsPrerelease) {
    return { status: 'up-to-date', latestVersion, channel, major: false, note: `远端只有预发布版本 v${latestVersion}，暂不提示`, error: null };
  }
  const commitDiffers = Boolean(remote.commit && installedCommit && String(remote.commit).toLowerCase() !== String(installedCommit).toLowerCase());
  if (order === 0) {
    return { status: 'up-to-date', latestVersion, channel, major: false, note: commitDiffers ? '远端有新提交（版本号未变）' : null, error: null };
  }
  return {
    status: 'update-available',
    latestVersion,
    channel,
    major: pluginMajorVersion(installedVersion) !== pluginMajorVersion(latestVersion),
    note: commitDiffers ? '远端同时有新提交' : null,
    error: null
  };
}

/** 汇总面板/菜单要用的计数。已忽略的更新单独计数，不进 updateAvailable（角标/菜单据此归零）。 */
export function summarizeUpdateInventory(inventory) {
  const items = Array.isArray(inventory) ? inventory : [];
  const available = items.filter(item => item?.status === 'update-available');
  return {
    total: items.length,
    updateAvailable: available.filter(item => !item.ignored).length,
    ignored: available.filter(item => item.ignored).length,
    failed: items.filter(item => item?.status === 'failed').length,
    unknown: items.filter(item => item?.status === 'unknown').length
  };
}

// ---------------------------------------------------------------------------
// 「忽略这个版本」：用户不想被某个插件的某个版本反复提醒时的出口。
//
// 只忽略**一个版本**（name + latestVersion 精确匹配）：远端出了更高的版本就重新提醒，
// 所以忽略不会让插件永远停在旧版本上。记录写在 profile 下的
// `.plugin-updates-ignored.json`；检测缓存本身保持原样——忽略只在"读的时候打标"，
// 取消忽略立刻恢复显示，不需要再联网重测一轮（清理缓存会让角标先闪一下）。
// ---------------------------------------------------------------------------

const IGNORED_UPDATES_FILE = () => join(profilesWebDir(), '.plugin-updates-ignored.json');

/**
 * 已忽略的更新记录：`{ "<name>": { version, at } }`。
 * 手工改坏 / 半截写入都会被过滤掉（读不出 version 的记录直接丢），不能让它变成新的故障源。
 * @param {{file?:string}} [options] 单测可指定文件，避免写到真实 profile。
 */
export async function readIgnoredUpdates(options = {}) {
  const raw = await readJsonQuiet(options.file ?? IGNORED_UPDATES_FILE());
  const out = {};
  for (const [name, value] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    if (!name) continue;
    if (typeof value === 'string') {
      if (value) out[name] = { version: value, at: null };
      continue;
    }
    if (value && typeof value === 'object' && typeof value.version === 'string' && value.version) {
      out[name] = { version: value.version, at: typeof value.at === 'string' ? value.at : null };
    }
  }
  return out;
}

async function writeIgnoredUpdates(value, file) {
  await writeTextAtomic(file ?? IGNORED_UPDATES_FILE(), JSON.stringify(value, null, 2));
}

/** 这条检测结果是否被用户忽略：只有 name 与目的版本（latestVersion）都对齐才算。 */
export function isUpdateIgnored(entry, ignored) {
  if (!entry || entry.status !== 'update-available' || !entry.name || !entry.latestVersion) return false;
  const record = ignored?.[entry.name];
  return Boolean(record?.version) && String(record.version) === String(entry.latestVersion);
}

/** 给检测结果打上 `ignored` 标记（汇总、角标、面板、启动器菜单都读这一个字段）。 */
export function applyIgnoredUpdates(inventory, ignored) {
  return (Array.isArray(inventory) ? inventory : [])
    .map(entry => (isUpdateIgnored(entry, ignored) ? { ...entry, ignored: true } : entry));
}

/** 缓存里这个插件当前的目的版本：客户端没带版本号时靠它兜住，免得忽略变成一次静默空操作。 */
async function cachedLatestVersion(name, options = {}) {
  const cached = await readUpdateCache(options);
  const entry = (cached?.inventory ?? []).find(item => item.name === name);
  return entry?.latestVersion ?? null;
}

/**
 * 记录「忽略这些插件的这些版本」。
 * @param {Array<{name:string,version?:string|null}>} entries
 * @returns {Promise<{ok:boolean,ignored?:string[],failed?:string[],error?:string}>}
 */
export async function ignorePluginUpdates(entries, options = {}) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter(item => item && typeof item.name === 'string' && item.name);
  if (list.length === 0) return { ok: false, error: '缺少要忽略的插件' };
  const ignored = await readIgnoredUpdates(options);
  const at = new Date().toISOString();
  const done = [];
  const failed = [];
  for (const item of list) {
    const version = item.version ? String(item.version) : await cachedLatestVersion(item.name, options);
    if (!version) { failed.push(item.name); continue; }
    ignored[item.name] = { version, at };
    done.push(item.name);
  }
  if (done.length > 0) await writeIgnoredUpdates(ignored, options.file);
  return { ok: failed.length === 0, ignored: done, failed };
}

/** 取消忽略：记录不存在也算成功，界面不必区分"本来就忽略着"和"这次才取消"。 */
export async function unignorePluginUpdates(names, options = {}) {
  const list = (Array.isArray(names) ? names : [names]).filter(name => typeof name === 'string' && name);
  if (list.length === 0) return { ok: false, error: '缺少要取消忽略的插件' };
  const ignored = await readIgnoredUpdates(options);
  for (const name of list) delete ignored[name];
  await writeIgnoredUpdates(ignored, options.file);
  return { ok: true, unignored: list };
}

/** 并发上限内跑完一批探测，保证单个插件卡住不会拖死整轮检测。 */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index).catch(error => ({ error: String(error?.message || error) }));
    }
  });
  await Promise.all(runners);
  return results;
}

async function readJsonQuiet(path) {
  try { return JSON.parse(await fs.readFile(path, 'utf8')); } catch { return null; }
}

/**
 * 读缓存并**校验**：只保留结构完整的条目（name + status）。探测异常、手工改坏、
 * 半截写入都可能留下畸形条目，而面板与启动器都直接消费这份数据——历史上一条
 * `{error}` 就能让调用方读到 undefined。整份没有可用条目就当作"没有缓存"。
 * @param {{cacheFile?:string}} [options] 单测可指定文件，避免写到真实 profile。
 */
export async function readUpdateCache(options = {}) {
  const cached = await readJsonQuiet(options.cacheFile ?? UPDATES_CACHE_FILE());
  if (!cached || !Array.isArray(cached.inventory)) return null;
  const inventory = cached.inventory.filter(item => item && typeof item.name === 'string' && item.name && typeof item.status === 'string' && item.status);
  if (inventory.length === 0) return null;
  const checkedAt = typeof cached.checkedAt === 'string' && !Number.isNaN(Date.parse(cached.checkedAt)) ? cached.checkedAt : null;
  return { ...cached, checkedAt, inventory };
}

/** 写缓存（同样过滤畸形条目，避免把坏数据落盘后又被读回来）。 */
export async function writeUpdateCache(value, cacheFile) {
  const inventory = (Array.isArray(value?.inventory) ? value.inventory : [])
    .filter(item => item && typeof item.name === 'string' && item.name && typeof item.status === 'string' && item.status);
  const target = cacheFile ?? UPDATES_CACHE_FILE();
  await writeTextAtomic(target, JSON.stringify({ ...value, inventory }, null, 2));
}

/**
 * 丢掉缓存里属于**已卸载插件**的条目。
 *
 * 缓存是「检测那一刻」的已装插件快照，卸载不会回头改它；而 checkPluginUpdates 在
 * 缓存新鲜时原样返回，幽灵条目就会继续被 summarizeUpdateInventory 计入
 * 「可更新」——侧边栏角标和「全部更新 (n)」比实际多（用户实测：卸载旧插件后仍显示
 * 2，实际只剩 1 个需要更新）。只有用户安装且未损坏的插件才可能被检测（bundled /
 * broken 不参与，见 collectPluginSources），所以按这个口径裁剪。
 *
 * installed 传 null（已装列表读取失败）时**保守放行**：宁可多显示一条幽灵，也不能
 * 因为一次读盘失败把真实的更新提醒抹掉。
 * @param {Array<object>} inventory - 缓存里的原始检测结论。
 * @param {Array<object>|null} installed - listInstalledPlugins() 的结果；null 表示读失败。
 * @returns {{inventory:Array<object>, changed:boolean}} 裁剪后的条目与是否发生变化。
 */
export function pruneUninstalledUpdateEntries(inventory, installed) {
  const entries = Array.isArray(inventory) ? inventory : [];
  if (!Array.isArray(installed)) return { inventory: entries, changed: false };
  const detectable = new Set(installed
    .filter(item => item && item.name && !item.broken && item.source !== 'bundled')
    .map(item => item.name));
  const pruned = entries.filter(entry => entry && entry.name && detectable.has(entry.name));
  return { inventory: pruned, changed: pruned.length !== entries.length };
}

/**
 * 把裁剪幽灵条目后的检测结果写回缓存（原子写）。
 *
 * 只在缓存还是我们刚才读到的那一刻才写：后台刷新可能已经写入了更新的结论，旧数据
 * 不许覆盖它（否则刚装上的插件的检测结果会被悄悄回滚）。
 * @returns {Promise<boolean>} 是否真的写回。
 */
async function savePrunedUpdateCache(previous, inventory, cacheFile) {
  const target = cacheFile ?? UPDATES_CACHE_FILE();
  const latest = await readJsonQuiet(target);
  if (!latest || (latest.checkedAt ?? null) !== (previous.checkedAt ?? null)) return false;
  await writeUpdateCache({ ...previous, inventory }, target);
  return true;
}

/** npm 包的 dist-tags（走 pnpm shim，和安装链路同一个 registry/网络栈）。 */
export async function probeNpmDistTags(packageName, timeoutMs = PROBE_TIMEOUT_MS) {
  try {
    // pnpm 命令的位置要从 PATH 解析，不能自己拼 pnpm-bin/pnpm：
    //  - Windows 上 shim 叫 pnpm.cmd（cmd.exe 不认无扩展名的脚本）；
    //  - pnpm 已经在 PATH 上时压根不建 shim（自己拼路径必然 ENOENT）。
    // 这样 Windows 与 macOS 的 npm 版本探测都能真的跑起来。
    const pnpm = await resolvePnpmCli();
    if (!pnpm) return { error: 'pnpm 不在 PATH 上，无法查询 npm 版本' };
    const { stdout } = await run(pnpm.cli, ['view', packageName, 'dist-tags', '--json'], {
      timeout: timeoutMs,
      env: await pnpmEnvironment().then(env => ({ ...env, PATH: pnpm.path })),
    });
    const tags = JSON.parse(stdout);
    const latest = typeof tags?.latest === 'string' ? tags.latest : null;
    if (!latest) return { error: 'registry 没有 latest 标签' };
    return { version: latest, channel: 'latest', tags };
  } catch (error) {
    return { error: String(error?.message || error) };
  }
}

/** git 远端 HEAD：ls-remote 不需要 token，也不受 GitHub API 匿名限流影响。 */
export async function probeGitHead(remote, timeoutMs = PROBE_TIMEOUT_MS) {
  const url = remote?.url;
  if (!url) return { error: '缺少远端地址' };
  try {
    // GIT_TERMINAL_PROMPT=0：私有或不存在的仓库会要求输入用户名，关掉交互让它在
    // 超时前就失败（否则检测会卡在这里）。
    const { stdout } = await run('git', ['ls-remote', url, 'HEAD'], {
      timeout: timeoutMs,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/true' }
    });
    const sha = String(stdout).trim().split(/\s+/)[0]?.toLowerCase() ?? '';
    if (!/^[0-9a-f]{40}$/.test(sha)) return { error: '无法解析远端 HEAD' };
    const version = await fetchRemotePackageVersion(remote, sha, timeoutMs);
    if (version.error) return { commit: sha, error: version.error };
    return { version: version.version, commit: sha, channel: null };
  } catch (error) {
    return { error: String(error?.message || error), unreachable: true };
  }
}

/**
 * 一次 GET + JSON 解析，带超时。`decode` 用于把 API 的包装响应还原成实际文档；
 * `label` 只影响错误文案（不同调用方拉的不是 package.json，写死会说错）。
 * 超时/网络错误一律转成 error 字段（调用方据此决定要不要走兜底），
 * 非 2xx 额外带上 status —— 调用方要区分「404 = 确实没有」和「网络不可用」。
 */
async function readRemoteJSON(url, timeoutMs, doFetch, decode = payload => payload, label = '远端 package.json') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await doFetch(url, { signal: controller.signal, headers: { 'cache-control': 'no-cache' } });
    if (!response.ok) return { error: `${label} HTTP ${response.status}`, status: response.status };
    const value = decode(await response.json());
    if (!value) return { error: `${label} 无法解析` };
    return { value };
  } catch (error) {
    const message = error?.name === 'AbortError' || /aborted/i.test(String(error?.message ?? ''))
      ? `拉取${label} 超时（${Math.round(timeoutMs / 1000)} 秒）`
      : String(error?.message || error);
    return { error: message };
  } finally {
    clearTimeout(timer);
  }
}

/** api.github.com 的 contents 响应（base64）还原成文档。 */
function decodeAPIContent(payload) {
  if (!payload || payload.encoding !== 'base64' || typeof payload.content !== 'string') return null;
  try { return JSON.parse(Buffer.from(payload.content, 'base64').toString('utf8')); } catch { return null; }
}

/**
 * 读 GitHub 仓库某次提交里的一个 JSON 文件（默认 package.json）。
 *
 * 先走 raw.githubusercontent（不需要 token）；**实测国内网络对 raw 限速严重：
 * 14～60 秒且会中途断流**，15 秒超时正好卡在边缘——于是 git 来源的插件检测永远显示
 * 「失败」（点更新还会被回一句「没有检测到可更新的版本」），更新前的 peer 门禁也静默
 * 拿不到目标版本的声明。这一步失败时改用 api.github.com 兜一次：同一台机器上它
 * 0.75 秒就回。只在 raw 失败时才走 API——检测最多 6 小时一轮、git 插件数量有限，
 * 匿名限流（60/小时）够用，常规路径仍然不碰 API。
 * @param spec - `{ author, repo, subdir, commit, file }`。
 * @param deps - 测试注入：`{ fetch }` 替换网络调用。
 * @returns `{ value }`（解析后的文档）或 `{ error }`（raw 那一步的原因更好对号）。
 */
async function fetchRepoJSON(spec, timeoutMs = PROBE_TIMEOUT_MS, deps = {}) {
  const { author, repo, subdir, commit, file = 'package.json' } = spec ?? {};
  if (!author || !repo) return { error: '缺少仓库信息' };
  const path = subdir ? `${String(subdir).replace(/^\/+|\/+$/g, '')}/${file}` : file;
  const doFetch = deps.fetch ?? fetch;
  // raw 在国内网络限速严重，镜像表打开时把 raw 域映射到国内镜像（api 兜底不动）。
  const rawURL = mirrorMapURL(`https://raw.githubusercontent.com/${author}/${repo}/${commit}/${path}`, await activeMirrorTable(doFetch === fetch ? {} : { offline: true }));
  const raw = await readRemoteJSON(rawURL, timeoutMs, doFetch);
  if (!raw.error) return raw;
  const viaAPI = await readRemoteJSON(
    `https://api.github.com/repos/${author}/${repo}/contents/${path}?ref=${commit}`, timeoutMs, doFetch, decodeAPIContent
  );
  return viaAPI.error ? raw : viaAPI;
}

/** 远端 package.json 的 version（git 来源的更新检测用）。 */
export async function fetchRemotePackageVersion(remote, commit, timeoutMs = PROBE_TIMEOUT_MS, deps = {}) {
  const result = await fetchRepoJSON({ ...(remote ?? {}), commit }, timeoutMs, deps);
  if (result.error) return { error: result.error };
  const version = result.value?.version;
  return typeof version === 'string' && version ? { version } : { error: '远端 package.json 没有 version' };
}

/** profile 里所有可检测插件的来源清单（bundled / broken 不参与）。 */
export async function collectPluginSources() {
  const installed = await listInstalledPlugins();
  const manifest = await readProfileManifest();
  const dependencies = manifest?.dependencies ?? {};
  const lockText = await fs.readFile(join(profilesWebDir(), 'pnpm-lock.yaml'), 'utf8').catch(() => '');
  const market = await readJsonQuiet(marketIndexFile());
  const marketNames = new Set((market?.plugins ?? [])
    .map(entry => (entry?.author && entry?.repo ? `${entry.author}/${entry.repo}` : null))
    .filter(Boolean)
    .map(value => value.toLowerCase()));

  const sources = [];
  for (const item of installed) {
    if (item.broken || item.source === 'bundled') continue;
    const spec = Object.prototype.hasOwnProperty.call(dependencies, item.name) ? dependencies[item.name] : null;
    // file:/link: 指向的目录：绝对路径原样用，相对路径相对 profile 目录。
    // 判「绝对」要跨平台：POSIX 是以 '/' 开头，Windows 是 'C:\'（盘符）或
    // '\\' 开头（UNC）。只认 '/' 会把 Windows 的绝对路径当成相对路径，
    // 读不到 .dsh-source.json → 插件被误判成 local 来源。
    const markerDir = typeof spec === 'string' && /^(?:file|link):/.test(spec)
      ? (() => {
          const target = spec.replace(/^(?:file|link):/, '');
          if (isAbsolutePath(target)) return target;
          return join(profilesWebDir(), target);
        })()
      : null;
    let marker = markerDir ? await readJsonQuiet(join(markerDir, SOURCE_MARKER_NAME)) : null;
    if (!marker && markerDir) {
      // 老克隆（本次改动之前装的）：探测确认远端并写回标记，之后检测就是精确的。
      marker = await discoverSourceMarker(markerDir, marketNames).catch(() => null);
    }
    const installedCommit = spec ? parseLockCommit(lockText, spec) : null;
    sources.push(classifyPluginSource({
      name: item.name,
      spec,
      installedVersion: item.version,
      installedCommit,
      marker,
      marketNames
    }));
  }
  return sources;
}

/** 真正跑一轮检测（联网）。 */
export async function runUpdateCheck(sources, probe = {}) {
  const npmProbe = probe.npm ?? probeNpmDistTags;
  const gitProbe = probe.git ?? probeGitHead;
  const entries = await mapWithConcurrency(sources, PROBE_CONCURRENCY, async source => {
    let remote;
    try {
      remote = source.remote?.type === 'npm'
        ? await npmProbe(source.remote.package)
        : source.remote?.type === 'git'
          ? await gitProbe(source.remote)
          : { error: '没有远端来源' };
    } catch (error) {
      // 探测函数抛错（网络栈直接抛、注入的假 probe 抛）也要落到 decidePluginUpdate，
      // 否则这条没有 status，汇总里既不计 failed 也不计 unknown。
      remote = { error: String(error?.message || error) };
    }
    return {
      name: source.name,
      kind: source.kind,
      spec: source.spec,
      installedVersion: source.installedVersion,
      installedCommit: source.installedCommit,
      remote,
      ...decidePluginUpdate({
        kind: source.kind,
        installedVersion: source.installedVersion,
        installedCommit: source.installedCommit,
        remote
      })
    };
  });
  return entries;
}

let updateCheckInFlight = null;

// 更新进度：面板与启动器的进度窗口都读它（启动器轮询 /updates 时带上）。
let updateProgress = null;

function beginUpdateProgress(kind, names) {
  updateProgress = {
    active: true,
    kind,
    total: names.length,
    done: 0,
    current: null,
    step: '正在准备…',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    results: []
  };
  return updateProgress;
}

function stepUpdateProgress(current, step) {
  if (!updateProgress) return;
  updateProgress.current = current;
  updateProgress.step = step;
}

function recordUpdateProgress(result) {
  if (!updateProgress) return;
  updateProgress.done += 1;
  updateProgress.results.push(result);
}

function finishUpdateProgress() {
  if (!updateProgress) return;
  updateProgress.active = false;
  updateProgress.current = null;
  updateProgress.finishedAt = new Date().toISOString();
  updateProgress.step = '已完成';
}

/**
 * 更新成功后**修补**检测缓存里对应的条目，而不是删掉整份缓存。
 *
 * 以前这里删缓存，下一次 GET /updates 立刻返回空 inventory：面板上其它插件的
 * 「可更新」胶囊凭空消失、角标归零、按钮因为 count=0 全部变灰（用户实测：更新
 * 一个插件后剩下的更新都不见了，手动刷新才回来，回来按钮还是灰的）。其它插件的
 * 已装版本没变，缓存里它们的结论仍然有效，只需要把刚更新的那几条改成「已是最新」。
 * @param {{name:string,ok?:boolean,updatedTo?:string|null}[]} results
 * @returns {Promise<boolean>} 是否真的修补了缓存
 */
export async function patchUpdateCacheAfterUpdate(results, cacheFile) {
  const target = cacheFile ?? UPDATES_CACHE_FILE();
  const done = new Map((results || [])
    .filter(result => result && result.ok !== false && result.name)
    .map(result => [result.name, result.updatedTo || null]));
  if (done.size === 0) return false;
  const cached = await readJsonQuiet(target);
  const inventory = Array.isArray(cached?.inventory) ? cached.inventory : null;
  if (!inventory) return false;
  let changed = false;
  const next = inventory.map(entry => {
    if (!entry || !done.has(entry.name)) return entry;
    const version = done.get(entry.name) || entry.latestVersion || entry.installedVersion || null;
    changed = true;
    return {
      ...entry,
      status: 'up-to-date',
      installedVersion: version,
      latestVersion: version,
      major: false,
      note: null,
      error: null
    };
  });
  if (!changed) return false;
  await writeUpdateCache({ ...cached, inventory: next }, target);
  return true;
}

/** 当前更新进度（没有进行中的更新时是 null）。 */
export function readUpdateProgress() {
  return updateProgress;
}


/**
 * 缓存优先的检测入口（面板与启动器都走这里）。
 * - 缓存新鲜（< 6h）且未 force → 直接返回缓存，不联网；
 * - 否则返回当前缓存（可能为空）并**在后台**刷新，`refreshing: true` 表示还在跑。
 * 返回的 inventory 已经按「已忽略」打过标：缓存文件存的是原始检测结论，忽略是读时
 * 叠加的，所以取消忽略不需要联网重测。
 *
 * 读缓存时先裁掉已卸载插件的幽灵条目（见 pruneUninstalledUpdateEntries），并把裁剪
 * 结果写回缓存——否则卸载插件后角标会一直多算一条，直到下一轮联网检测（最多 6 小时）。
 */
export async function checkPluginUpdates({ force = false, probe = {}, cacheFile, ignoredFile } = {}) {
  let cached = await readUpdateCache({ cacheFile });
  if (cached && cached.inventory.length > 0) {
    const installed = await listInstalledPlugins().catch(() => null);
    const pruned = pruneUninstalledUpdateEntries(cached.inventory, installed);
    if (pruned.changed) {
      await savePrunedUpdateCache(cached, pruned.inventory, cacheFile).catch(() => {});
      cached = { ...cached, inventory: pruned.inventory };
    }
  }
  const fresh = cached && Date.now() - Date.parse(cached.checkedAt ?? 0) < UPDATES_TTL_MS;
  const needsRefresh = force || !fresh;

  if (needsRefresh && !updateCheckInFlight) {
    updateCheckInFlight = (async () => {
      try {
        const sources = await collectPluginSources();
        const inventory = await runUpdateCheck(sources, probe);
        const payload = { checkedAt: new Date().toISOString(), inventory };
        await writeUpdateCache(payload, cacheFile);
        return payload;
      } finally {
        updateCheckInFlight = null;
      }
    })().catch(() => null);
  }

  // 永不阻塞 HTTP 响应：首次检测也要几秒，而客户端（启动器只等 2 秒）会先断开，
  // 服务端再往已关闭的 socket 写响应会抛异常。统一"立刻返回当前缓存 + refreshing"，
  // 由调用方轮询。
  const current = cached ?? { checkedAt: null, inventory: [] };
  const inventory = applyIgnoredUpdates(current.inventory, await readIgnoredUpdates({ file: ignoredFile }));
  return {
    ...current,
    inventory,
    summary: summarizeUpdateInventory(inventory),
    refreshing: Boolean(needsRefresh && updateCheckInFlight),
    progress: updateProgress,
    lastBatch: lastBatchUpdate
  };
}

// ---------------------------------------------------------------------------
// 「这个版本改了什么」：从 GitHub Releases 或仓库里的 CHANGELOG 摘出目标版本的段落。
// 插件更新前最想知道的就是这个；上游多半有 release notes，没有就用 changelog 兜底，
// 都没有就如实说没有（并给出仓库链接让用户自己看）。
// ---------------------------------------------------------------------------

const RELEASE_NOTES_TTL_MS = 30 * 60 * 1000;
const RELEASE_NOTES_MAX_CHARS = 20000;
const RELEASE_NOTES_FILES = ['CHANGELOG.zh.md', 'CHANGELOG.md', 'CHANGES.md', 'RELEASES.md', 'HISTORY.md'];
const RELEASE_NOTES_REFS = ['main', 'master'];
const releaseNotesCache = new Map();

/** 从 package.json 的 repository/homepage 字段认出 GitHub owner/repo。 */
export function githubRepoFromUrl(value) {
  const raw = typeof value === 'string' ? value : value?.url;
  if (!raw) return null;
  const match = String(raw).match(/github\.com[:/]+([^/]+)\/([^/#?]+)/i);
  if (!match) return null;
  return { author: match[1], repo: match[2].replace(/\.git$/i, '') };
}

/**
 * 从 CHANGELOG 文本里摘出版本段落：找标题里带这个版本号的 heading，取到下一个
 * 同级或更高级 heading 为止。找不到返回 null。
 */
export function extractChangelogSection(text, version) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const wanted = String(version ?? '').trim().replace(/^v/i, '');
  if (!wanted) return null;
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const needle = new RegExp(`(^|[^0-9A-Za-z.])v?${escaped}([^0-9A-Za-z.]|$)`);
  const heading = /^(#{1,6})\s+(.*)$/;
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const match = heading.exec(lines[i]);
    if (!match) continue;
    if (needle.test(match[2])) { start = i; level = match[1].length; break; }
  }
  if (start < 0) return null;
  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const match = heading.exec(lines[i]);
    if (match && match[1].length <= level) break;
    body.push(lines[i]);
  }
  const section = body.join('\n').replace(/\n\s*-{3,}\s*$/g, '').trim();
  return section || null;
}

/** 读远端文本文件：raw 优先，被墙/超大时走 GitHub contents API（base64）。 */
async function readRemoteText(author, repo, ref, path, timeoutMs, doFetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const rawURL = mirrorMapURL(`https://raw.githubusercontent.com/${author}/${repo}/${ref}/${path}`, await activeMirrorTable(doFetch === fetch ? {} : { offline: true }));
    const raw = await doFetch(rawURL, {
      signal: controller.signal, headers: { 'cache-control': 'no-cache' }
    });
    if (raw.ok) return { text: await raw.text() };
    const api = await doFetch(`https://api.github.com/repos/${author}/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`, {
      signal: controller.signal, headers: { 'cache-control': 'no-cache' }
    });
    if (!api.ok) return { error: `HTTP ${api.status}` };
    const value = await api.json();
    const encoded = typeof value?.content === 'string' ? value.content.replace(/\s+/g, '') : '';
    if (!encoded) return { error: '远端文件内容为空' };
    return { text: Buffer.from(encoded, 'base64').toString('utf8') };
  } catch (error) {
    return { error: String(error?.message || error) };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchReleaseFromGitHub(repoRef, version, doFetch) {
  const tags = [`v${version}`, String(version)];
  for (const tag of tags) {
    const url = `https://api.github.com/repos/${repoRef.author}/${repoRef.repo}/releases/tags/${encodeURIComponent(tag)}`;
    const result = await readRemoteJSON(url, PROBE_TIMEOUT_MS, doFetch);
    if (result.error) continue;
    const release = result.value;
    const notes = typeof release?.body === 'string' ? release.body.trim() : '';
    if (!notes) continue;
    return {
      ok: true,
      kind: 'release',
      version: String(version),
      title: typeof release?.name === 'string' && release.name.trim() ? release.name.trim() : `v${version}`,
      notes: notes.slice(0, RELEASE_NOTES_MAX_CHARS),
      url: typeof release?.html_url === 'string' ? release.html_url : `https://github.com/${repoRef.author}/${repoRef.repo}/releases`
    };
  }
  return null;
}

async function fetchChangelogSection(repoRef, version, refs, doFetch) {
  for (const ref of refs) {
    for (const file of RELEASE_NOTES_FILES) {
      const result = await readRemoteText(repoRef.author, repoRef.repo, ref, file, PROBE_TIMEOUT_MS, doFetch);
      if (result.error) continue;
      const section = extractChangelogSection(result.text, version);
      if (!section) continue;
      return {
        ok: true,
        kind: 'changelog',
        version: String(version),
        title: `${file} · v${version}`,
        notes: section.slice(0, RELEASE_NOTES_MAX_CHARS),
        url: `https://github.com/${repoRef.author}/${repoRef.repo}/blob/${ref}/${file}`
      };
    }
  }
  return null;
}

/**
 * 查一个已安装插件某个版本的更新说明。
 * @param {string} name - 包名。
 * @param {string} version - 目标版本。
 * @returns {Promise<{ok:boolean,kind?:string,version?:string,title?:string,notes?:string,url?:string,error?:string}>}
 */
export async function fetchPluginReleaseNotes(name, version, deps = {}) {
  const safeName = String(name ?? '').trim();
  const safeVersion = String(version ?? '').trim().replace(/^v/i, '');
  if (!safeName || !safeVersion) return { ok: false, error: '缺少插件名或版本号' };
  const cacheKey = `${safeName}@${safeVersion}`;
  const hit = releaseNotesCache.get(cacheKey);
  if (hit && Date.now() - hit.at < RELEASE_NOTES_TTL_MS) return hit.value;

  const doFetch = deps.fetch ?? fetch;
  const sources = await collectPluginSources().catch(() => []);
  const source = sources.find(item => item.name === safeName) ?? null;
  const remote = source?.remote ?? {};
  let repoRef = remote.type === 'git' && remote.author && remote.repo
    ? { author: remote.author, repo: remote.repo }
    : null;
  if (!repoRef) {
    // npm 来源：装好的包 package.json 里通常有 repository 字段。
    const meta = await readJsonQuiet(join(profilesWebModules(), ...safeName.split('/'), 'package.json'));
    repoRef = githubRepoFromUrl(meta?.repository) ?? githubRepoFromUrl(meta?.homepage);
  }
  if (!repoRef) {
    const value = { ok: false, error: '这个插件的来源里没有 GitHub 仓库信息，看不到发布说明' };
    releaseNotesCache.set(cacheKey, { at: Date.now(), value });
    return value;
  }

  let value = await fetchReleaseFromGitHub(repoRef, safeVersion, doFetch).catch(() => null);
  if (!value) {
    const refs = [source?.installedCommit, ...RELEASE_NOTES_REFS].filter(item => typeof item === 'string' && item);
    value = await fetchChangelogSection(repoRef, safeVersion, [...new Set(refs)], doFetch).catch(() => null);
  }
  if (!value) {
    value = {
      ok: false,
      error: '上游没有发布说明（没有对应的 GitHub Release，也没在 CHANGELOG 里找到这个版本）',
      url: `https://github.com/${repoRef.author}/${repoRef.repo}`
    };
  }
  releaseNotesCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

// ---------------------------------------------------------------------------
// 插件源（多仓库源）管理
//
// 一个「源」= 一个含 index.json 的 Git 仓库，或一个直接给出索引 JSON 的 https
// 地址。索引格式（version 1）：
//   {
//     "version": 1,
//     "updatedAt": "2026-11-16T00:00:00.000Z",
//     "plugins": [{
//       "id": "dsh-tokenledger",
//       "name": "yumc/dsh-tokenledger",
//       "repo": "yumc/dsh-tokenledger",
//       "url": "https://github.com/yumc/dsh-tokenledger",
//       "category": "data",
//       "description": { "en": "…", "zh": "…" },
//       "stars": 540, "downloads": 165000,
//       "verified": true
//     }]
//   }
//
// 源清单存 `$DSH_HOME/plugin-manager/sources.json`（用户配置，原子写），每源的
// 索引缓存存 `$DSH_HOME/plugin-manager/sources-cache/<id>.json`。聚合顺序：
// 官方 npm 查询 → awesome-dsh-plugin（内置默认源）→ 用户启用的自定义源，
// 按 mergeMarketPlugins 的 url 去重。刷新是后台任务：受理后立刻返回，逐源
// 拉取（并发 4，单源失败不拖垮其它源），进度对象挂内存，读 /marketplace 或
// /sources/progress 可见。国内加速开关（dsh-china-mirror 插件）打开时，
// 本模块所有出站 URL 先过镜像表。
// ---------------------------------------------------------------------------

/** 用户源配置文件（与 disabled.json 同目录）。 */
const SOURCES_FILE = () => join(PLUGIN_MANAGER_DIR(), 'sources.json');
const SOURCES_CACHE_DIR = () => join(PLUGIN_MANAGER_DIR(), 'sources-cache');
const SOURCES_STATE_VERSION = 1;
/** 内置默认社区源：awesome-dsh-plugin 仓库（沿用既有市场清单格式）。 */
export const DEFAULT_SOURCE_ID = 'awesome-dsh';
/** 单源拉取超时与并发（与更新检测同一量级）。 */
const SOURCE_FETCH_TIMEOUT_MS = 20000;
const SOURCE_FETCH_CONCURRENCY = 4;
/** 源缓存有效期：过期只影响 stale 标记，不阻止读取（离线仍能看到上次索引）。 */
const SOURCE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// ---- 国内加速（dsh-china-mirror 插件）-----------------------------------

/** 内存镜像表缓存：读一次用 10 秒，避免每次网络调用都打一回本地路由。 */
let mirrorCache = { at: 0, table: null, enabled: false };
const MIRROR_CACHE_TTL_MS = 10 * 1000;
/** 本机 dsh 端口：启动器会注入 DSH_PORT；外部实例未注入时回落到 PORT/3080。 */
const dshLocalPort = () => Number(process.env.DSH_PORT || process.env.PORT) || 3080;

/**
 * 读国内加速状态（短缓存）。镜像插件不存在 / 路由 404 / 请求失败都按「关闭」
 * 处理——加速是加分项，任何故障都不能影响正常路径。
 * @param {{fetch?:Function}} deps - 测试注入。
 * @returns {Promise<{enabled:boolean,table:Array|null}>}
 */
export async function readMirrorStateCached(deps = {}) {
  const doFetch = deps.fetch ?? fetch;
  // 注入了 fetch（单测沙箱）时不走缓存：缓存是给生产路径省网络往返的，
  // 注入方每次都想要自己那份确定答案（曾经测试间串味：上一个用例缓存的
  // 「关闭」状态让下一个用例拿不到「开启」）。
  const injected = typeof deps.fetch === 'function';
  if (!injected && Date.now() - mirrorCache.at < MIRROR_CACHE_TTL_MS) return mirrorCache;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const response = await doFetch('http://127.0.0.1:' + dshLocalPort() + '/dsh-china-mirror/state', {
      signal: controller.signal, headers: { 'cache-control': 'no-cache' }
    });
    clearTimeout(timer);
    if (response.ok) {
      const state = await response.json();
      mirrorCache = { at: Date.now(), enabled: state?.enabled === true, table: Array.isArray(state?.table) ? state.table : null };
      return mirrorCache;
    }
  } catch { /* 插件不存在或未启动：按关闭处理 */ }
  mirrorCache = { at: Date.now(), enabled: false, table: null };
  return mirrorCache;
}

/** 测试用：直接重置镜像缓存。 */
export function resetMirrorCache() {
  mirrorCache = { at: 0, table: null, enabled: false };
}

/**
 * 当前镜像规则表（关闭时返回 null = 直连）。消费方拿到 null 不做任何替换。
 * @param {{fetch?:Function}} deps - 测试注入。
 */
export async function activeMirrorTable(deps = {}) {
  // 注入 fetch 的调用方是单测沙箱：不许碰网络（否则本机跑着 dsh 且开了国内加速时，
  // 镜像表会把 raw 域名改写，断言对不上）。生产路径永远用全局 fetch。
  if (deps.offline) return null;
  const state = await readMirrorStateCached(deps);
  return state.enabled && state.table ? state.table : null;
}

/**
 * 按镜像表映射 URL（表为 null 时原样返回）。映射是纯前缀替换，与镜像插件导出的
 * mapURL 同一语义——两个包是独立的编译目标，不互相 require，规则表本身由镜像
 * 插件下发，天然一致。
 * @param {string} url
 * @param {{match:string,replace:string}[]|null} table
 */
export function mirrorMapURL(url, table) {
  const value = url == null ? '' : String(url);
  if (!value || !table) return value;
  for (const rule of table) {
    if (rule.replace && value.startsWith(rule.replace)) return value;
  }
  for (const rule of table) {
    if (rule.match && value.startsWith(rule.match)) return rule.replace + value.slice(rule.match.length);
  }
  return value;
}

/**
 * 带镜像映射的一次 GET + JSON 解析（readRemoteJSON 的镜像感知版）。
 * 超时/网络错误转 error 字段，语义与 readRemoteJSON 相同。
 */
async function readRemoteJSONMirrored(url, timeoutMs, doFetch, decode = payload => payload) {
  const table = await activeMirrorTable(doFetch === fetch ? {} : { offline: true });
  return readRemoteJSON(mirrorMapURL(url, table), timeoutMs, doFetch, decode);
}

/**
 * pnpm/npm 子进程环境：国内加速打开时注入 registry，让 pnpm view/add 与安装链路
 * 天然走镜像。镜像关闭或插件不可用时原样返回。
 *
 * **两个前缀都要注入**：npm CLI 读 `npm_config_registry`，而 pnpm 11+ 只认自己的
 * `pnpm_config_*` 前缀（实测 `npm_config_registry=… pnpm config get registry`
 * 仍返回 registry.npmjs.org）——只注入 npm 的那个等于没加速，源码构建的
 * `pnpm install` 会直连 npmjs 直到 5 分钟超时。
 * @param {{fetch?:Function}} deps - 测试注入。
 * @returns {Promise<object>} 环境对象（调用方展开进 child env）。
 */
export async function pnpmEnvironment(deps = {}) {
  const table = await activeMirrorTable(deps);
  if (!table) return process.env;
  const rule = table.find(item => item.kind === 'registry' && item.match === 'https://registry.npmjs.org/');
  if (!rule) return process.env;
  return { ...process.env, npm_config_registry: rule.replace, pnpm_config_registry: rule.replace };
}

// ---- 源配置 CRUD ---------------------------------------------------------

/**
 * 读用户源配置。结构：{ version, sources: [{ id, kind, url, enabled, addedAt }] }。
 * kind: 'index'（https JSON 地址）| 'git'（github:owner/repo，读仓库根 index.json）。
 * 没有配置文件时返回只含内置默认源的清单（默认源与旧行为完全一致）。
 * @returns {Promise<{version:number,sources:Array}>}
 */
/** 读落盘的源条目（不含现拼的内置源）。读不到返回空数组。 */
async function readStoredSources() {
  try {
    const raw = JSON.parse(await fs.readFile(SOURCES_FILE(), 'utf8'));
    return Array.isArray(raw?.sources) ? raw.sources.filter(item => item && typeof item.id === 'string') : [];
  } catch {
    return [];
  }
}

export async function readSourcesConfig() {
  const builtin = { id: DEFAULT_SOURCE_ID, kind: 'git', url: 'github:awesome-dsh-plugin/awesome-dsh-plugin', enabled: true, builtin: true, addedAt: null };
  try {
    const raw = JSON.parse(await fs.readFile(SOURCES_FILE(), 'utf8'));
    const stored = Array.isArray(raw?.sources) ? raw.sources.filter(item => item && typeof item.id === 'string') : [];
    // 内置默认源可能被停用（离线场景用户想关掉社区源），这个状态要能持久化：
    // 落盘时它会带着 builtin:true 标记，读回来时**替换**掉现拼的那份，而不是追加
    // ——追加会让源列表翻倍（曾经的真 bug：加 2 个源读回来是 5 个）。
    const override = stored.find(item => item.id === DEFAULT_SOURCE_ID);
    const rest = stored.filter(item => item.id !== DEFAULT_SOURCE_ID);
    const head = override ? { ...builtin, enabled: override.enabled !== false } : builtin;
    return { version: SOURCES_STATE_VERSION, sources: [head, ...rest] };
  } catch {
    return { version: SOURCES_STATE_VERSION, sources: [builtin] };
  }
}

/**
 * 原子写源配置（tmp + rename，与 disabled.json 同一纪律）。
 *
 * 内置默认源只在被**显式停用**时落盘（只记 enabled，不重复记 builtin 定义），
 * 其余情况只写用户自定义源。否则读回来时又会拼一个 builtin → 源列表翻倍
 * （曾经的真 bug：加 2 个源读回来是 5 个）。
 */
async function writeSourcesConfig(config) {
  const path = SOURCES_FILE();
  const all = Array.isArray(config?.sources) ? config.sources : [];
  const builtin = all.find(item => item && item.id === DEFAULT_SOURCE_ID);
  const rest = all.filter(item => item && item.id !== DEFAULT_SOURCE_ID);
  const sources = builtin && builtin.enabled === false
    ? [{ id: DEFAULT_SOURCE_ID, enabled: false }, ...rest]
    : rest;
  await fs.mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify({ version: config?.version ?? SOURCES_STATE_VERSION, sources }, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, path);
}

/** 源 id 归一：git 源取 owner-repo，index 源取 URL 的稳定哈希。
 *
 * 只认 `github:owner/repo` 这种短写；长写（https://… / git@…）一律走 URL 哈希
 * —— addPluginSource 会先把地址归一成短写再算 id，所以线上路径是一致的。
 */
export function normalizeSourceId(kind, url) {
  if (kind === 'git') {
    const match = String(url || '').match(/github[:@]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)/);
    if (match) return `${match[1]}-${match[2]}`.toLowerCase();
  }
  let hash = 0;
  const text = String(url || '');
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  return 'src-' + Math.abs(hash).toString(36);
}

/**
 * 添加一个源。重复 URL 幂等返回 alreadyAdded。
 * @param {{kind:'git'|'index', url:string}} entry
 * @returns {Promise<{ok:boolean,source?:object,alreadyAdded?:boolean,error?:string}>}
 */
export async function addPluginSource(entry) {
  const kind = entry?.kind === 'git' ? 'git' : entry?.kind === 'index' ? 'index' : null;
  const url = String(entry?.url ?? '').trim();
  if (!kind) return { ok: false, error: 'kind 必须是 git 或 index' };
  if (!url) return { ok: false, error: '缺少源地址' };
  if (kind === 'index' && !/^https?:\/\//i.test(url)) return { ok: false, error: 'index 源必须是 http(s) 地址' };
  if (kind === 'git' && !/^github:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/i.test(url) && !/^https?:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(\.git)?$/i.test(url)) {
    return { ok: false, error: 'git 源地址格式：github:owner/repo 或 https://github.com/owner/repo' };
  }
  const config = await readSourcesConfig();
  const normalizedUrl = kind === 'git' ? url.replace(/^https?:\/\/github\.com\//i, 'github:').replace(/\.git$/i, '') : url;
  const existing = config.sources.find(item => item.url.toLowerCase() === normalizedUrl.toLowerCase());
  if (existing) return { ok: true, source: existing, alreadyAdded: true };
  const source = { id: normalizeSourceId(kind, normalizedUrl), kind, url: normalizedUrl, enabled: true, addedAt: new Date().toISOString() };
  await writeSourcesConfig({ version: SOURCES_STATE_VERSION, sources: [...config.sources.filter(item => item.id !== source.id), source] });
  return { ok: true, source };
}

/**
 * 删除一个用户源（内置默认源拒绝删除）。
 * 内置默认源被显式停用后，它的覆盖项还在配置里；这里把它删掉等于「恢复默认启用」，
 * 而不是删掉这个源本身（默认源不可删是产品约定）。
 */
export async function removePluginSource(id) {
  const config = await readSourcesConfig();
  if (id === DEFAULT_SOURCE_ID) {
    // 只有当它被显式停用过（落盘了覆盖项）时，这个调用才有意义：恢复默认启用。
    const stored = await readStoredSources();
    if (!stored.some(item => item.id === DEFAULT_SOURCE_ID)) return { ok: false, error: '内置默认源不能删除' };
    await writeSourcesConfig({ version: SOURCES_STATE_VERSION, sources: config.sources.map(item => (item.id === DEFAULT_SOURCE_ID ? { ...item, enabled: true } : item)) });
    return { ok: true, removed: id, restored: true };
  }
  const before = config.sources.length;
  const next = config.sources.filter(item => item.id !== id);
  if (next.length === before) return { ok: false, error: '没有这个源' };
  await writeSourcesConfig({ version: SOURCES_STATE_VERSION, sources: next });
  await fs.rm(join(SOURCES_CACHE_DIR(), `${id}.json`), { force: true }).catch(() => {});
  return { ok: true, removed: id };
}
/** 启用/停用一个源（默认源同样可以停用——离线场景用户可能想关掉社区源）。 */
export async function setPluginSourceEnabled(id, enabled) {
  const config = await readSourcesConfig();
  const source = config.sources.find(item => item.id === id);
  if (!source) return { ok: false, error: '没有这个源' };
  source.enabled = enabled === true;
  await writeSourcesConfig({ version: SOURCES_STATE_VERSION, sources: config.sources });
  return { ok: true, source };
}

// ---- 源索引拉取与缓存 ----------------------------------------------------

/** git 源（github:owner/repo）→ 原始索引 JSON 地址（走 raw，镜像感知）。 */
function sourceIndexURLs(source) {
  if (source.kind === 'index') return [source.url];
  const match = String(source.url).match(/github:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/i);
  if (!match) return [];
  const [, owner, repo] = match;
  return [
    `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/index.json`,
    `https://raw.githubusercontent.com/${owner}/${repo}/main/index.json`,
    `https://raw.githubusercontent.com/${owner}/${repo}/master/index.json`,
  ];
}

/**
 * 把源索引的一个条目归一成市场插件条目（与社区条目的字段同构）。
 * 非法条目（缺 name）返回 null，不拖垮整源。
 */
export function sourceEntryToPlugin(entry, sourceId) {
  if (!entry || typeof entry !== 'object') return null;
  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  if (!name) return null;
  const repo = typeof entry.repo === 'string' && entry.repo.trim() ? entry.repo.trim() : name;
  const description = entry.description && typeof entry.description === 'object' ? entry.description : {};
  const category = typeof entry.category === 'string' && entry.category.trim() ? entry.category.trim() : 'other';
  return {
    id: typeof entry.id === 'string' && entry.id ? `${sourceId}:${entry.id}` : `${sourceId}:${name}`,
    url: typeof entry.url === 'string' && entry.url ? entry.url : name,
    name,
    repo,
    author: repo.includes('/') ? repo.split('/')[0] : sourceId,
    category,
    source: sourceId,
    descriptionEn: typeof description.en === 'string' ? description.en : '',
    descriptionZh: typeof description.zh === 'string' ? description.zh : '',
    downloads: Number(entry.downloads) || 0,
    stars: Number(entry.stars) || 0,
    verified: entry.verified === true,
    screenshot: typeof entry.screenshot === 'string' ? entry.screenshot : null,
    addedDate: typeof entry.updatedAt === 'string' ? entry.updatedAt : null,
    version: typeof entry.version === 'string' ? entry.version : null,
  };
}

/** 校验一个 index.json 文档的结构；返回 plugins 数组或 null。 */
export function parseSourceIndex(document) {
  if (!document || typeof document !== 'object') return null;
  const plugins = Array.isArray(document.plugins) ? document.plugins : null;
  if (!plugins) return null;
  return plugins;
}

/** 拉一个源的最新索引（联网，镜像感知；全部地址失败返回 { error }）。 */
export async function fetchSourceIndex(source, deps = {}) {
  const doFetch = deps.fetch ?? fetch;
  const urls = sourceIndexURLs(source);
  if (urls.length === 0) return { error: '无法从源地址推出索引位置' };
  let lastError = '源没有可用的索引地址';
  for (const url of urls) {
    const result = await readRemoteJSONMirrored(url, SOURCE_FETCH_TIMEOUT_MS, doFetch);
    if (!result.error) {
      const plugins = parseSourceIndex(result.value);
      if (plugins) return { plugins, fetchedAt: new Date().toISOString() };
      lastError = '索引里没有 plugins 数组';
      continue;
    }
    lastError = result.error;
  }
  return { error: lastError };
}

/** 每源缓存路径。 */
function sourceCacheFile(id) {
  return join(SOURCES_CACHE_DIR(), `${id}.json`);
}

/** 读一个源的缓存索引（损坏/缺失返回 null）。 */
export async function readSourceCache(id) {
  try {
    const raw = JSON.parse(await fs.readFile(sourceCacheFile(id), 'utf8'));
    return Array.isArray(raw?.plugins) ? raw : null;
  } catch { return null; }
}

/** 写一个源的缓存索引（原子写；失败不抛——缓存是加分项）。 */
async function writeSourceCache(id, payload) {
  try {
    await fs.mkdir(SOURCES_CACHE_DIR(), { recursive: true });
    const tmp = `${sourceCacheFile(id)}.tmp-${process.pid}`;
    await fs.writeFile(tmp, JSON.stringify(payload), 'utf8');
    await fs.rename(tmp, sourceCacheFile(id));
  } catch { /* 缓存写失败不影响主流程 */ }
}

// ---- 聚合与异步刷新 ------------------------------------------------------

/** 刷新进度对象（内存）：/sources/progress 读它；形态与 updateProgress 对齐。 */
let sourceRefreshProgress = null;

/** 当前的源刷新进度（没有进行中的刷新时是 null）。 */
export function readSourceRefreshProgress() {
  return sourceRefreshProgress;
}

/**
 * 聚合全部启用源的缓存（不发网络）：官方 npm 查询的缓存走市场主索引，
 * 这里只聚合 git/index 源。条目带 sourceId 供 UI 区分来源。
 */
export async function aggregateCachedSources() {
  const config = await readSourcesConfig();
  const aggregated = [];
  const perSource = [];
  for (const source of config.sources) {
    if (source.id === DEFAULT_SOURCE_ID) continue; // 默认源走市场主索引
    if (source.enabled === false) { perSource.push({ id: source.id, enabled: false, state: 'disabled', count: 0 }); continue; }
    const cache = await readSourceCache(source.id);
    if (!cache) { perSource.push({ id: source.id, enabled: true, state: 'empty', count: 0 }); continue; }
    const stale = Date.now() - Date.parse(cache.fetchedAt ?? 0) > SOURCE_CACHE_MAX_AGE_MS;
    const plugins = (cache.plugins ?? []).map(entry => sourceEntryToPlugin(entry, source.id)).filter(Boolean);
    aggregated.push(...plugins);
    perSource.push({ id: source.id, enabled: true, state: stale ? 'stale' : 'ok', count: plugins.length, fetchedAt: cache.fetchedAt });
  }
  return { plugins: aggregated, perSource };
}

/**
 * 后台刷新全部启用源：受理后逐源拉取（并发 4），单源失败记录 error 不拖垮其它源；
 * 默认源（awesome-dsh-plugin）沿用 refreshMarketplace 的仓库重建。进度对象全程可读，
 * 结束时写 finishedAt。这是「刷新市场」按钮的异步受理路径。
 *
 * @param {object} [deps] - { fetch, refreshMarketplace }：测试注入点。
 *   默认源要 clone 整个仓库，单测里必须替换掉，否则测试会发真实网络请求并挂住。
 * @returns {Promise<{sources:number,plugins:number,errors:string[]}>} 刷新汇总。
 */
export async function refreshPluginSources(deps = {}) {
  const config = await readSourcesConfig();
  const enabled = config.sources.filter(item => item.enabled !== false);
  const refreshMarketplace = deps.refreshMarketplace ?? refreshMarketplaceOnce;
  sourceRefreshProgress = {
    active: true,
    total: enabled.length,
    done: 0,
    current: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    results: [],
  };
  const errors = [];
  let pluginCount = 0;
  try {
    await mapWithConcurrency(enabled, SOURCE_FETCH_CONCURRENCY, async source => {
      sourceRefreshProgress.current = source.id;
      if (source.id === DEFAULT_SOURCE_ID) {
        // 内置默认源：主索引重建（clone awesome-dsh-plugin），沿用旧逻辑。
        try {
          const summary = await refreshMarketplace();
          sourceRefreshProgress.results.push({ id: source.id, ok: true, count: summary.count });
          pluginCount += summary.count;
        } catch (error) {
          errors.push(`${source.id}: ${String(error?.message || error)}`);
          sourceRefreshProgress.results.push({ id: source.id, ok: false, error: String(error?.message || error) });
        }
        sourceRefreshProgress.done += 1;
        return;
      }
      const result = await fetchSourceIndex(source, deps).catch(error => ({ error: String(error?.message || error) }));
      if (result.error) {
        errors.push(`${source.id}: ${result.error}`);
        sourceRefreshProgress.results.push({ id: source.id, ok: false, error: result.error });
      } else {
        await writeSourceCache(source.id, { fetchedAt: result.fetchedAt, plugins: result.plugins });
        const plugins = result.plugins.map(entry => sourceEntryToPlugin(entry, source.id)).filter(Boolean);
        sourceRefreshProgress.results.push({ id: source.id, ok: true, count: plugins.length });
        pluginCount += plugins.length;
      }
      sourceRefreshProgress.done += 1;
    });
  } finally {
    sourceRefreshProgress.active = false;
    sourceRefreshProgress.current = null;
    sourceRefreshProgress.finishedAt = new Date().toISOString();
    invalidateMarketIndexCache();
  }
  return { sources: enabled.length, plugins: pluginCount, errors };
}

/** 市场索引的内存缓存：11k 插件时整包 9.6MB，每次请求都重新解析磁盘 JSON
 *  会明显卡面板；3 秒 TTL 足够覆盖一次打开面板的多个请求，刷新结束时主动失效。
 *  缓存**按 DSH_HOME 分键**：换了 home（多 profile / 单测临时目录）必须重新读，
 *  否则会拿到上一个 home 的索引（曾经导致单测串味、分类计数对不上）。 */
let marketIndexCache = { at: 0, value: null, home: null };
function invalidateMarketIndexCache() {
  marketIndexCache = { at: 0, value: null, home: null };
}

async function marketplaceIndexCached() {
  const home = dshHome();
  if (marketIndexCache.value && marketIndexCache.home === home && Date.now() - marketIndexCache.at < 3000) {
    return marketIndexCache.value;
  }
  const value = await readMarketplaceAggregated();
  marketIndexCache = { at: Date.now(), value, home };
  return value;
}

const MARKET_PAGE_SIZE = 60;
const MARKET_PAGE_MAX = 200;
/** 发现页首屏的分区数量与每区卡片数（3 列 × 2 整行）。 */
const MARKET_SECTION_CATEGORIES = 3;
const MARKET_SECTION_CARDS = 6;
const MARKET_FEATURED_POOL_SIZE = 20;
const MARKET_FEATURED_COUNT = 5;

/**
 * 分类归并（v3.1）：社区清单有 30+ 个英文分类，用户明确「不需要这么多分类」。
 * 服务端把原始 category 折成 6 个中文组，分类条/分区/筛选全部按组走；
 * 原始分类仍保留在每条插件上（详情页用）。
 */
export const MARKET_GROUPS = [
  { id: 'ui', label: '界面', categories: ['ui', 'panel', 'theme', 'market'] },
  { id: 'session', label: '会话', categories: ['session', 'memory', 'notify'] },
  { id: 'tools', label: '工具', categories: ['tools', 'tool', 'dev', 'cli', 'skill', 'search'] },
  { id: 'auto', label: '自动化', categories: ['workflow', 'auto', 'mcp', 'agent', 'gateway', 'prompt'] },
  { id: 'data', label: '数据', categories: ['data', 'storage', 'usage', 'model'] },
  { id: 'other', label: '其他', categories: [] },
];
const GROUP_BY_CATEGORY = new Map();
for (const group of MARKET_GROUPS) for (const category of group.categories) GROUP_BY_CATEGORY.set(category, group.id);

/**
 * 规范化分类：社区清单是 PR 提交的，个别条目把模板注释写进了 category
 * （如 "tools # see the category list below / 见下方分类列表 2"、"official 9"）。
 * 这类不是真分类，只接受「纯英文短词」，其余一律归 other——分类条不会出现脏胶囊。
 */
export function normalizeCategory(value) {
  const raw = String(value || '').trim().toLowerCase();
  return /^[a-z][a-z0-9_-]{0,19}$/.test(raw) ? raw : 'other';
}

/** 原始分类 → 组 id（未命中的归 other）。 */
export function marketGroupOf(category) {
  return GROUP_BY_CATEGORY.get(normalizeCategory(category)) || 'other';
}

/** 组 id → 展示名。 */
export function marketGroupLabel(id) {
  return (MARKET_GROUPS.find(group => group.id === id) || {}).label || '其他';
}

/**
 * 原始分类 → 中文名（分类条胶囊与分区标题用）。
 *
 * 客户端原来只有一份同名表放在 client.js 里，两边各写一份必然会漂移
 * （曾经「分区标题」就对不上：服务端拿 group id 去查组名，原始分类
 * 只能落到「其他」）。名字统一由服务端产出，客户端只消费。
 */
const MARKET_CATEGORY_LABELS = {
  official: '官方', ui: '界面', panel: '界面', theme: '主题', market: '市场',
  session: '会话', memory: '记忆', notify: '通知',
  tools: '工具', tool: '工具', dev: '开发', cli: '命令行', skill: '技能', search: '搜索',
  workflow: '工作流', auto: '自动化', mcp: 'MCP', agent: '智能体', gateway: '网关', prompt: '提示词',
  data: '数据', storage: '存储', usage: '用量', model: '模型',
  browser: '浏览器', docs: '文档', vision: '视觉', git: 'Git', voice: '语音',
  identity: '身份', security: '安全', remote: '远程', fun: '娱乐', wsl: 'WSL', agi: 'AGI',
  image: '图像', web: '网页', plugin: '插件', other: '其他',
};

/** 原始分类 → 中文名（未知分类回落到分类 id 本身，不显示英文之外的东西）。 */
export function marketCategoryLabel(id) {
  const key = normalizeCategory(id);
  return MARKET_CATEGORY_LABELS[key] || key;
}

/**
 * 推荐位按上海时区的自然日轮换头部候选，同一天结果稳定，跨天一定会换。
 * 轮换而不是随机：刷新面板、换筛选条件后仍能复现同一份当日推荐。
 */
export function dailyMarketFeatured(plugins, now = new Date(), timeZone = 'Asia/Shanghai') {
  const candidates = (Array.isArray(plugins) ? plugins : [])
    .filter(plugin => plugin)
    .sort((left, right) => (right.downloads || 0) - (left.downloads || 0))
    .slice(0, MARKET_FEATURED_POOL_SIZE);
  if (candidates.length === 0) return [];

  const [year, month, day] = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now).split('-').map(Number);
  const dayNumber = Date.UTC(year, month - 1, day) / 86_400_000;
  const offset = dayNumber % candidates.length;
  return candidates
    .slice(offset)
    .concat(candidates.slice(0, offset))
    .slice(0, MARKET_FEATURED_COUNT);
}

/**
 * 分页 + 搜索/分类/排序的市场查询（面板的发现页走这里）。
 *
 * 背景：社区清单 1.1 万个插件时 `/marketplace` 整包 9.6MB，webview 每次打开面板
 * 都要下载并解析一遍，表现为长时间「加载中…」。改为服务端筛选与分页：
 * 客户端只拿当前页（默认 60 条）＋ 分类计数 ＋ 两张榜，搜索/切分类/换排序都重新
 * 查一次（服务端有 3 秒索引缓存，代价很小）。
 *
 * 兼容：返回体仍带 `plugins`（当前页）与 `categories`（原样分类名数组），
 * 旧客户端不传参数时等价于「第一页、全部、按星标」——字段名保持一致。
 * @param {{q?:string,category?:string,sort?:string,limit?:number,offset?:number}} params
 */
export async function queryMarketplace(params = {}) {
  const index = await marketplaceIndexCached();
  const all = Array.isArray(index.plugins) ? index.plugins : [];
  const q = String(params.q || '').trim().toLowerCase();
  const category = typeof params.category === 'string' && params.category ? params.category : 'all';
  // 分类条按「组」筛选（ui/session/tools/auto/data/other），原始 category 仍可单独用。
  const group = typeof params.group === 'string' && params.group ? params.group : 'all';
  const source = typeof params.source === 'string' && params.source ? params.source : 'all';
  const sort = params.sort === 'downloads' ? 'downloads'
    : params.sort === 'newest' ? 'newest'
    : params.sort === 'preference' ? 'preference'
    : params.sort === 'reverse' ? 'reverse'
    : 'stars';
  const limit = Math.min(Math.max(Number(params.limit) || MARKET_PAGE_SIZE, 1), MARKET_PAGE_MAX);
  const offset = Math.max(Number(params.offset) || 0, 0);
  // 推荐流专用：读画像 → 每个插件算一个分数。preference 顺口味、reverse 逆口味，
  // 普通搜索/榜单的排序完全不受口味影响（用户在「已安装」页看到的顺序不该变）。
  const preferences = sort === 'preference' || sort === 'reverse' ? await readMarketPreferences() : null;
  // tasteScores 始终是「顺口味」分（客户端用来显示偏好匹配度）；
  // orderScores 是本次排序真正用的分（reverse 模式下是反向分）。
  const tasteScores = preferences
    ? new Map(all.filter(plugin => plugin && plugin.id).map(plugin => [plugin.id, scoreMarketPlugin(plugin, preferences)]))
    : null;
  const orderScores = preferences
    ? (sort === 'reverse'
        ? new Map(all.filter(plugin => plugin && plugin.id).map(plugin => [plugin.id, reverseMarketPluginScore(plugin, preferences)]))
        : tasteScores)
    : null;
  // 「不感兴趣」是强负信号：推荐流里直接不再出现这条插件，避免用户反复点。
  const dislikedIds = preferences ? new Set(Object.keys(preferences.dislikedIds)) : null;

  const match = (plugin) => {
    if (!plugin) return false;
    if (dislikedIds && dislikedIds.has(plugin.id)) return false;
    if (category !== 'all' && normalizeCategory(plugin.category) !== category) return false;
    if (group !== 'all' && marketGroupOf(plugin.category) !== group) return false;
    // 来源筛选：community（awesome-dsh 默认源）| 自定义源 id。官方来源已下线。
    if (source !== 'all' && plugin.source !== source) return false;
    if (!q) return true;
    /* 模糊匹配：q 按空白拆成多个词（如「终端 导出」），每个词分别命中即可。
       q 已在上方统一 toLowerCase，字段也 join 成小写串，大小写不敏感。 */
    const haystack = [plugin.name, plugin.repo, plugin.author, plugin.descriptionEn, plugin.descriptionZh]
      .filter(Boolean).join(' ').toLowerCase();
    return q.split(/\s+/).every((term) => haystack.includes(term));
  };
  const filtered = all.filter(match);
  const byStars = (a, b) => (b.stars || 0) - (a.stars || 0);
  const byDownloads = (a, b) => (b.downloads || 0) - (a.downloads || 0);
  const sortedCompare = sort === 'downloads' ? byDownloads
    : sort === 'newest' ? (a, b) => String(b.addedDate || '').localeCompare(String(a.addedDate || ''))
    : sort === 'preference' || sort === 'reverse' ? (a, b) => (orderScores.get(b.id) || 0) - (orderScores.get(a.id) || 0)
    : byStars;
  const sorted = filtered.slice().sort(sortedCompare);

  const counts = new Map();
  /* 榜单/推荐位/分类计数的口径：结构性筛选（来源/分类）跟随；纯搜索保持市场全量
     （搜索结果列表已经展示命中项，榜单是市场整体概况，不该被搜索词清空）。 */
  const scoped = source !== 'all' || category !== 'all' || group !== 'all' ? filtered : all;
  for (const plugin of scoped) {
    const id = normalizeCategory(plugin.category);
    counts.set(id, (counts.get(id) || 0) + 1);
  }

  const topDownloads = scoped.slice().sort(byDownloads).slice(0, 5);
  const topStars = scoped.slice().sort(byStars).slice(0, 5);
  const featured = dailyMarketFeatured(scoped);

  // 分类分区：只在不筛选分类、不搜索时算（发现页的首屏）；按数量取前 3 个分类，
  // 每类给当前排序下的前 6 个——一屏两整行，客户端直接按 sections 渲染。
  //
  // 这里的 id 是**原始分类**（不是分组 id）：分区头「查看全部 N 个」点进去后
  // 客户端按 category= 精确筛选该分类，N 必须等于点进去看到的数量。
  // 早前这里放的是分组 id，客户端却又按 group= 传原始分类名，
  // 两边口径错位 → 「工作流」这类只存在于原始分类里的条目点进去是 0 个。
  const sections = category === 'all' && group === 'all' && !q
    ? [...counts]
        .filter(([id]) => id && id !== 'other')
        .sort((a, b) => b[1] - a[1])
        .slice(0, MARKET_SECTION_CATEGORIES)
        .map(([id, count]) => ({
          category: id,
          label: marketCategoryLabel(id),
          count,
          plugins: scoped.filter(plugin => plugin && normalizeCategory(plugin.category) === id).sort(sortedCompare).slice(0, MARKET_SECTION_CARDS),
        }))
    : [];

  return {
    ok: index.ok !== false,
    stale: Boolean(index.stale),
    indexedAt: index.indexedAt ?? null,
    total: filtered.length,
    allTotal: all.length,
    counts: [...counts].map(([id, count]) => ({ name: id, count, label: marketCategoryLabel(id) })).sort((a, b) => b.count - a.count),
    categories: Array.isArray(index.categories) ? index.categories : [],
    plugins: sorted.slice(offset, offset + limit).map(plugin => (
      preferences ? { ...plugin, preferenceScore: tasteScores.get(plugin.id) || 0 } : plugin
    )),
    sections,
    featured,
    topDownloads,
    topStars,
    sources: Array.isArray(index.sources) ? index.sources : [],
    sourceRefresh: index.sourceRefresh ?? null,
    ...(preferences ? { preferences } : {}),
  };
}

/**
 * 市场读接口（聚合版）：官方 + 默认源走市场主索引，自定义源走各自缓存，
 * mergeMarketPlugins 去重合并。兼容旧响应字段（plugins/categories/count/stale）。
 * 条目上的 star/下载量会先叠加本地补查缓存（见下方「市场条目的实时统计」）：
 * 快照里缺数据的条目，补查过一次之后列表页就能直接显示真实值。
 */
export async function readMarketplaceAggregated() {
  const base = await readMarketplace();
  const extra = await aggregateCachedSources();
  // 官方来源已下线：旧索引里遗留的 official 条目在读取时挡掉，界面立刻干净，
  // 不必等索引重建（重建后它们本来也不会再写进来）。
  const withoutOfficial = list => (Array.isArray(list) ? list : []).filter(item => item && item.source !== 'official');
  const merged = mergeMarketPlugins(withoutOfficial(base.plugins), withoutOfficial(extra.plugins));
  const statsEntries = (await readLiveStatsCache()).entries;
  const plugins = applyLiveStats(merged, statsEntries);
  const categories = sortMarketCategories([
    ...(base.categories ?? []).filter(item => item !== 'official'),
    ...new Set(withoutOfficial(extra.plugins).map(item => item.category)),
  ]);
  const stale = Boolean(base.stale) || extra.perSource.some(item => item.state === 'stale');
  return {
    ...base,
    ok: base.ok !== false,
    count: plugins.length,
    categories,
    plugins,
    stale,
    sources: extra.perSource,
    sourceRefresh: sourceRefreshProgress,
  };
}

// ---------------------------------------------------------------------------
// 市场条目的实时统计（star / npm 下载量）
//
// 社区清单里的 stars / downloads 是上游定期抓取的**快照**：上游抓取一旦滞后，
// 新收录的条目在快照里根本没有对应的键，客户端只能显示 0——用户看到的是
// 「没人用」，真实原因是「没采到」。这里按需补查：用户打开详情时查一次，结果
// 落盘缓存，之后的列表/详情直接叠加缓存值。三个约束决定了实现形态：
//   * 绝不批量查全量（上万条）：只查调用方点名的少数条目，一次最多 LIVE_STATS_MAX；
//   * GitHub 匿名接口每小时只有 60 次：star 缓存 6 小时、失败负缓存 15 分钟，
//     否则连点几个详情就把整机 IP 的配额打光；
//   * 任一来源失败都只降级、不报错：拿不到就继续用快照值，面板照常可用。
// ---------------------------------------------------------------------------

const LIVE_STATS_FILE = () => join(PLUGIN_MANAGER_DIR(), 'stats-cache.json');
/* v2：下载量口径从 npm「近 30 天」改为「近 7 天」（界面一直标的是 /周）。
   旧的 v1 缓存里存的是月下载量，读到时直接当空，避免继续显示错数字。 */
const LIVE_STATS_VERSION = 2;
/** 一次补查最多多少条：详情只查 1 条，批量留余量但守住请求预算。 */
export const LIVE_STATS_MAX = 20;
const LIVE_STATS_CONCURRENCY = 4;
const LIVE_STATS_TIMEOUT_MS = 6000;
/** star 6 小时：GitHub 匿名配额太紧，刷新太勤会把整机 IP 打黑。 */
const LIVE_STATS_STARS_TTL_MS = 6 * 60 * 60 * 1000;
/** 下载量 12 小时：npm 统计本身一天才更新一次。 */
const LIVE_STATS_DOWNLOADS_TTL_MS = 12 * 60 * 60 * 1000;
/** 失败负缓存 15 分钟：网络抖动/限流期间不反复重试。 */
const LIVE_STATS_ERROR_TTL_MS = 15 * 60 * 1000;

/**
 * 补查请求里的 urls 参数：逗号分隔字符串或数组，去重、丢掉非 http 地址、
 * 截断到 LIVE_STATS_MAX（超出部分静默丢弃，避免一次请求打几十个上游接口）。
 */
export function parseLiveStatsURLs(value) {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(',');
  const seen = new Set();
  const urls = [];
  for (const item of raw) {
    const url = String(item ?? '').trim();
    if (!url || seen.has(url)) continue;
    if (!/^https?:\/\//i.test(url)) continue;
    seen.add(url);
    urls.push(url);
    if (urls.length >= LIVE_STATS_MAX) break;
  }
  return urls;
}

/** npm 包名候选：先无 scope 的仓库名（最常见），再 @作者/仓库。 */
export function npmNameCandidates(author, repo) {
  const names = [];
  if (repo) names.push(String(repo).toLowerCase());
  if (author && repo) names.push(`@${String(author).toLowerCase()}/${String(repo).toLowerCase()}`);
  return names;
}

/** 值够不够新：没有 checkedAt 一律算过期（第一次必然要查）。 */
function statsFresh(at, ttl, now) {
  const time = Date.parse(at ?? '');
  return Number.isFinite(time) && now - time < ttl;
}

/** 缓存条目里能对外用的部分（缺值就是 null，客户端会回落到快照值）。 */
function pickStats(entry) {
  return {
    stars: Number.isFinite(entry?.stars) ? entry.stars : null,
    downloads: Number.isFinite(entry?.downloads) ? entry.downloads : null,
    npm: typeof entry?.npm === 'string' ? entry.npm : null,
  };
}

/**
 * 把补查结果叠加到市场条目：只覆盖「确实查到的」数值，缺失/失败保持快照值。
 * 纯函数，列表查询与测试都直接用。
 */
export function applyLiveStats(plugins, entries) {
  if (!Array.isArray(plugins) || !entries) return plugins;
  return plugins.map(plugin => {
    const entry = plugin?.url ? entries[plugin.url] : null;
    if (!entry) return plugin;
    const next = { ...plugin };
    if (Number.isFinite(entry.stars)) next.stars = entry.stars;
    if (Number.isFinite(entry.downloads)) next.downloads = entry.downloads;
    return next;
  });
}

/** 补查缓存的内存副本：与市场索引同样 3 秒 TTL，避免每次查询都读盘解析。 */
let liveStatsMemory = { at: 0, value: null, file: null };

/** 写盘后失效：下次读拿到新文件。 */
export function invalidateLiveStatsCache() {
  liveStatsMemory = { at: 0, value: null, file: null };
}

/** 读补查缓存（结构坏了当空，别让一个坏文件拖垮整个市场页）。 */
async function readLiveStatsCache(file = LIVE_STATS_FILE()) {
  if (liveStatsMemory.value && liveStatsMemory.file === file && Date.now() - liveStatsMemory.at < 3000) {
    return liveStatsMemory.value;
  }
    const raw = await readJsonQuiet(file);
    const entries = raw && raw.version === LIVE_STATS_VERSION
      && typeof raw.entries === 'object' && raw.entries ? raw.entries : {};
  const value = { entries };
  liveStatsMemory = { at: Date.now(), value, file };
  return value;
}

/** 落盘（原子写；失败吞掉——补查缓存只是加速项，不该影响本次返回）。 */
async function writeLiveStatsCache(entries, file) {
  try {
    await writeTextAtomic(file, JSON.stringify({ version: LIVE_STATS_VERSION, entries }));
  } catch { /* 缓存写失败不影响主流程 */ }
  invalidateLiveStatsCache();
}

/** npm 近 7 天下载量（界面统一标 /周）；候选名逐个试，404 说明该名字没有包，换下一个。 */
async function fetchNpmDownloads(candidates, timeoutMs, doFetch) {
  for (const name of candidates) {
    // scope 前缀的 @ 保持原样（npm 的接口就是 `/<@scope>/<name>`，编码成 %40 反而不稳）。
    const encoded = name.split('/').map(part => encodeURIComponent(part).replace(/%40/gi, '@')).join('/');
    const url = `https://api.npmjs.org/downloads/point/last-week/${encoded}`;
    const result = await readRemoteJSON(url, timeoutMs, doFetch, payload => payload, 'npm 下载量');
    if (result.error) {
      // 404 是「这个包名不存在」的确定结论：继续试下一个候选名。
      if (result.status === 404) continue;
      return { error: result.error };
    }
    const downloads = Number(result.value?.downloads);
    if (!Number.isSafeInteger(downloads) || downloads < 0) return { error: 'npm 下载量响应异常' };
    return { downloads, npm: name };
  }
  // 所有候选都 404：确认没有 npm 包（也要缓存，不然每次详情都重试两遍）。
  return { downloads: null, npm: null };
}

/** GitHub 仓库 star（匿名 REST；403 基本都是限流）。 */
async function fetchGithubStars(author, repo, timeoutMs, doFetch) {
  const url = `https://api.github.com/repos/${encodeURIComponent(author)}/${encodeURIComponent(repo)}`;
  const result = await readRemoteJSON(url, timeoutMs, doFetch, payload => payload, 'GitHub 仓库信息');
  if (result.error) {
    return { error: result.status === 403 ? 'GitHub 接口限流（匿名配额已用完）' : result.error };
  }
  const stars = Number(result.value?.stargazers_count);
  if (!Number.isSafeInteger(stars) || stars < 0) return { error: 'GitHub 仓库信息缺少 star 数' };
  return { stars };
}

/**
 * 按需补查若干条目的 star / npm 下载量。
 *
 * 返回 `{ stats: { [url]: { stars, downloads, npm } }, errors: [] }`；命中缓存且未
 * 过期时完全不发网络请求。任何单条失败只进 errors，不影响其它条目。
 * @param {string|string[]} urls - 条目 GitHub 地址（逗号分隔亦可）。
 * @param {{fetch?:Function, file?:string}} [deps] - 测试注入点。
 */
export async function loadPluginLiveStats(urls, deps = {}) {
  const list = parseLiveStatsURLs(urls);
  const doFetch = deps.fetch ?? fetch;
  const file = deps.file ?? LIVE_STATS_FILE();
  // downloadsOnly：只刷 npm 周下载量，不碰 GitHub（列表页一次最多 20 条，
  // 全量模式会消耗匿名 star 配额；界面上的 /周 数字只需要 npm 这一路）。
  const downloadsOnly = deps.downloadsOnly === true;
  const cached = await readLiveStatsCache(file);
  const entries = { ...cached.entries };
  const now = Date.now();
  const stats = {};
  const errors = [];
  const pending = [];
  for (const url of list) {
    const repoRef = githubRepoFromUrl(url);
    if (!repoRef) { errors.push(`${url}: 不是 GitHub 仓库地址`); continue; }
    const entry = entries[url] ?? {};
    stats[url] = pickStats(entry);
    // 刚失败过就整条跳过：star 与下载量同源（都靠网络），一起退避。
    if (statsFresh(entry.errorAt, LIVE_STATS_ERROR_TTL_MS, now)) continue;
    const needStars = !downloadsOnly && !statsFresh(entry.starsAt, LIVE_STATS_STARS_TTL_MS, now);
    const needDownloads = !statsFresh(entry.downloadsAt, LIVE_STATS_DOWNLOADS_TTL_MS, now);
    if (!needStars && !needDownloads) continue;
    pending.push({ url, repoRef, entry, needStars, needDownloads });
  }

  let changed = false;
  await mapWithConcurrency(pending, LIVE_STATS_CONCURRENCY, async task => {
    const updates = {};
    const failures = [];
    if (task.needStars) {
      const fetched = await fetchGithubStars(task.repoRef.author, task.repoRef.repo, LIVE_STATS_TIMEOUT_MS, doFetch);
      if (fetched.error) failures.push(`star：${fetched.error}`);
      else { updates.stars = fetched.stars; updates.starsAt = new Date().toISOString(); }
    }
    if (task.needDownloads) {
      const fetched = await fetchNpmDownloads(npmNameCandidates(task.repoRef.author, task.repoRef.repo), LIVE_STATS_TIMEOUT_MS, doFetch);
      if (fetched.error) failures.push(`下载量：${fetched.error}`);
      else {
        updates.downloads = fetched.downloads;
        updates.npm = fetched.npm;
        updates.downloadsAt = new Date().toISOString();
      }
    }
    if (failures.length) {
      updates.errorAt = new Date().toISOString();
      updates.error = failures.join('；');
      errors.push(`${task.url}: ${updates.error}`);
    }
    entries[task.url] = { ...task.entry, ...updates };
    stats[task.url] = pickStats(entries[task.url]);
    changed = true;
  });
  if (changed) await writeLiveStatsCache(entries, file);
  return { stats, errors };
}


// ---------------------------------------------------------------------------
// 描述找插件（模型检索）
//
// 用户用自然语言描述想要的插件 → 服务端先在本地索引里做关键词预筛（最多 40 条
// 候选），再把**这 40 条**交给模型挑 top5。上下文注入严格受控：
//   * 候选上限 40 条，每条描述截断 100 字，单条一行（约 120 字）；
//   * 用户描述上限 500 字；
//   * 整个 prompt 超过 12000 字符直接拒绝，不把索引灌进模型；
//   * 模型只输出 JSON（编号 + 一句话理由），不生成插件信息本身。
// 没有模型 / 模型失败时降级为关键词排序 top5，并如实标注 fallback。
// ---------------------------------------------------------------------------

const AI_SEARCH_MAX_CANDIDATES = 60;
const AI_SEARCH_MAX_DESC = 100;
const AI_SEARCH_MAX_QUERY = 500;
const AI_SEARCH_MAX_PROMPT = 12000;
const AI_SEARCH_LIMIT = 5;
/** 结果太少时用同分类热门补到这个数量（补位条目带「供参考」理由，不冒充模型判断）。 */
const AI_SEARCH_MIN_RESULTS = 3;
// 记忆里已验证的模型先单独试，但最多等这么久；超时就把其它模型也并发起来。
// 实测同一个模型在 22 秒和 60 秒之间浮动，死等会白耗 40 秒。
const AI_SEARCH_HEDGE_MS = 20000;

/** 等 ms 毫秒（用于给直连模型设对冲窗口）。 */
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 把一个 token 拆成匹配用的变体：CJK 长 token 额外给出一组重叠双字
 * （侧边栏管理 → 侧边/边栏/管理），因为中文没有空格，整词匹配会漏掉
 * 「描述里只有『侧边栏』」的插件；英文/数字 token 原样保留。
 */
export function keywordVariants(token) {
  const value = String(token || '');
  if (value.length < 2) return [];
  const variants = [value];
  if (/\p{Script=Han}/u.test(value) && value.length >= 3) {
    for (let i = 0; i + 2 <= value.length; i++) variants.push(value.slice(i, i + 2));
  }
  return variants;
}

/** 关键词预筛：名称/仓库命中权重高，描述与分类次之；只保留有命中的条目。 */
export function rankPluginsByKeywords(plugins, query) {
  const text = String(query || '').trim().toLowerCase();
  if (!text) return [];
  const tokens = text.split(/[^\p{L}\p{N}]+/u).filter(token => token.length >= 2);
  if (tokens.length === 0) return [];

  /**
   * 每个 token 的匹配组：整词 + CJK 双字变体。
   * 评分按「token 级最佳命中」算，而不是把所有变体命中数累加——累加会让
   * 「侧边栏管理」这种四字查询里没命中「管理」的相关插件（描述只写
   * 「侧边栏完整工作台」的 DSH-better-sidebar 就是）被未命中变体稀释掉分。
   * 同时是 OR 语义：命中任意一个 token 就进候选，只是排名靠后。
   */
  const groups = tokens.map(token => ({
    token,
    variants: keywordVariants(token),
    weight: token.length >= 3 ? 1.4 : 1,
  }));

  const scored = [];
  for (const plugin of Array.isArray(plugins) ? plugins : []) {
    if (!plugin) continue;
    const nameRepo = `${String(plugin.repo || '').toLowerCase()} ${String(plugin.name || '').toLowerCase()}`;
    const description = `${plugin.descriptionEn || ''} ${plugin.descriptionZh || ''}`.toLowerCase();
    const category = String(plugin.category || '').toLowerCase();

    let score = 0;
    let matchedTokens = 0;
    for (const group of groups) {
      let best = 0;
      for (const variant of group.variants) {
        const factor = variant === group.token ? 1 : 0.55;
        if (nameRepo.includes(variant)) best = Math.max(best, 5 * factor);
        else if (description.includes(variant)) best = Math.max(best, 3 * factor);
        else if (category.includes(variant)) best = Math.max(best, 1.5 * factor);
      }
      if (best > 0) {
        matchedTokens += 1;
        score += best * group.weight;
      }
    }
    if (matchedTokens > 0) {
      score *= 1 + (matchedTokens - 1) * 0.5;
      scored.push({ plugin, score, matchedTokens });
    }
  }
  scored.sort((a, b) => b.matchedTokens - a.matchedTokens
    || b.score - a.score
    || (b.plugin.stars || 0) - (a.plugin.stars || 0)
    || (b.plugin.downloads || 0) - (a.plugin.downloads || 0));
  return scored.map(item => item.plugin);
}

/** 候选 → prompt（每行一条，描述截断，总长度受控）。 */
export function buildPluginSearchPrompt(query, candidates) {
  const rows = candidates.map((plugin, index) => {
    const description = String(plugin.descriptionZh || plugin.descriptionEn || '').replace(/\s+/g, ' ').slice(0, AI_SEARCH_MAX_DESC);
    const downloads = Number(plugin.downloads) || 0;
    const stars = Number(plugin.stars) || 0;
    return `[${index + 1}] ${plugin.repo || plugin.name} | 分类：${plugin.category || 'other'} | ${description || '（无描述）'} | 周下载 ${downloads}，星标 ${stars}`;
  });
  // listwise rerank 提示词，结构对齐 LlamaIndex LLMRerank 的
  // DEFAULT_CHOICE_SELECT_PROMPT（业界最常用的 listwise 精排模板）：
  //   编号列表 → 相关性定义 → 「没有相关就给 0」的退出口 → 逐行打分格式 → 示例。
  // 与通用 RAG rerank 的差异只有两点：① 打 0-10 分而不是只挑 5 个，
  // 让模型必须先判断再排序；② 附一句 20 字理由，UI 直接展示给用户。
  const prompt = [
    '你是一个插件检索精排器。下面给出用户需求和一批候选插件（已按粗排顺序编号），',
    '请逐个判断每个插件与用户需求的相关程度，然后按相关度从高到低给出最相关的前 5 个。',
    '',
    '相关性定义（重要）：',
    '- 用户需求常是「想达到的效果」，插件描述常是「提供的能力」，两者措辞不同但语义相同也算相关。',
    '  例：「侧边栏管理」与「侧栏面板管理」「sidebar manager」「侧边栏会话置顶/折叠」都是同一件事。',
    '- 一个插件只要覆盖需求的一部分，就属于相关（分数 4-7）；完全覆盖则高分（8-10）。',
    '- 插件名/分类出现相关词可加分，但不要只凭名字判断。',
    '- 下载量与星标只作参考，不相关的高下载插件不能入选。',
    '- 完全无关的插件给 0 分，不要为了凑数而给分。',
    '',
    '候选插件（每行格式：[编号] 名称 | 分类 | 描述 | 周下载，星标）：',
    ...rows,
    '',
    `用户需求：${String(query).slice(0, AI_SEARCH_MAX_QUERY)}`,
    '',
    '请按下面的格式逐行输出（每个候选一行，按相关度降序；只输出相关度大于 0 的行）：',
    'answer_num: <编号>, answer_relevance: <0-10 的数字>, why: <20 字以内的中文理由>',
    '',
    '示例：',
    '用户需求：把会话导出成 markdown',
    '候选：[1] a/b | 分类：session | 会话回放时间线 | 周下载 100，星标 5',
    '候选：[2] c/d | 分类：session | 导出会话为 Markdown 与 HTML | 周下载 80，星标 3',
    '输出：',
    'answer_num: 2, answer_relevance: 9, why: 直接导出会话为 Markdown 和 HTML，完全匹配',
    '',
    '现在开始输出，不要任何解释或标题：',
  ].join('\n');
  return prompt;
}

/**
 * 从模型输出里取出 picks。容错：```json 围栏、前后废话、`picks` 是数字数组、
 * 键名写成 index/n/num、以及模型直接报名称而不是编号（按候选名/仓库名反查）。
 * @param {string} text - 模型输出。
 * @param {number} candidateCount - 候选条数（编号 1..n）。
 * @param {{name?:string,repo?:string}[]} [candidates] - 供名称反查。
 */
/**
 * 解析模型的精排输出。同时支持两种格式（模型两种都可能给）：
 *   1) listwise 行格式（LlamaIndex LLMRerank 风格）：
 *        answer_num: 3, answer_relevance: 9, why: 直接导出会话
 *   2) JSON：{"picks":[{"i":3,"why":"…"}]} / 数字数组 / 名称指名
 * 统一按相关度降序、去重、越界丢弃，最多 5 条。
 * @param {string} text - 模型原始输出。
 * @param {number} candidateCount - 候选条数（编号 1..n）。
 * @param {{name?:string,repo?:string}[]} [candidates] - 供名称反查。
 */
export function parseSearchPicks(text, candidateCount, candidates = []) {
  const raw = String(text || '');
  const nameIndex = new Map();
  for (let i = 0; i < candidates.length; i++) {
    const plugin = candidates[i] || {};
    for (const key of [plugin.name, plugin.repo]) {
      if (typeof key === 'string' && key) nameIndex.set(key.toLowerCase(), i + 1);
    }
  }
  const normalizeIndex = (value) => {
    if (typeof value === 'number') return value;
    const trimmed = String(value ?? '').trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const byName = nameIndex.get(trimmed.toLowerCase());
    return byName === undefined ? null : byName;
  };
  const collect = [];
  const push = (index, score, why) => {
    const n = normalizeIndex(index);
    if (!Number.isInteger(n) || n < 1 || n > candidateCount) return;
    collect.push({ index: n - 1, score: Number.isFinite(score) ? score : 1, why: String(why || '').trim().slice(0, 120) });
  };

  // 1) 行格式：answer_num: 3, answer_relevance: 9, why: …
  const lineRe = /answer_num\s*[:：]\s*(\d+)\s*[,，]?\s*answer_relevance\s*[:：]\s*([\d.]+)(?:\s*[,，]?\s*why\s*[:：]\s*(.+))?/gi;
  let m;
  while ((m = lineRe.exec(raw))) push(m[1], Number(m[2]), m[3]);
  // 宽松兜底：只有 answer_num 没有 relevance 的行
  if (collect.length === 0) {
    const looseRe = /answer_num\s*[:：]\s*(\d+)(?:[^\n]*?why\s*[:：]\s*([^\n]+))?/gi;
    while ((m = looseRe.exec(raw))) push(m[1], 1, m[2]);
  }

  // 2) JSON 格式：{"picks":[…]} 或裸数组 [1,2]（模型有时直接给编号数组）。
  if (collect.length === 0) {
    // 裸数组没有 '{'，早前只用 indexOf('{') 找边界 → 数组分支永远进不去，
    // 下面 typeof pick === 'number' 那条路成了死代码。这里按两种形状各试一次。
    const attempts = [];
    const begin = raw.indexOf('{');
    const finish = raw.lastIndexOf('}');
    if (begin >= 0 && finish > begin) attempts.push(raw.slice(begin, finish + 1));
    const arrayBegin = raw.indexOf('[');
    const arrayFinish = raw.lastIndexOf(']');
    if (arrayBegin >= 0 && arrayFinish > arrayBegin) attempts.push(raw.slice(arrayBegin, arrayFinish + 1));
    for (const text of attempts) {
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { parsed = null; }
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.picks) ? parsed.picks : [];
      for (const pick of list) {
        if (typeof pick === 'number' || typeof pick === 'string') { push(pick, 1, ''); continue; }
        if (!pick || typeof pick !== 'object') continue;
        const index = pick.i ?? pick.index ?? pick.n ?? pick.num ?? pick.id ?? pick.name ?? pick.repo;
        push(index, Number(pick.score ?? pick.relevance ?? 1), pick.why ?? pick.reason ?? '');
      }
      if (collect.length > 0) break;
    }
  }

  if (collect.length === 0) return [];
  // 按相关度降序，同分保持模型给的先后顺序；同一插件只留最高分那条。
  collect.sort((a, b) => b.score - a.score || a.index - b.index);
  const seen = new Set();
  const out = [];
  for (const item of collect) {
    if (seen.has(item.index)) continue;
    seen.add(item.index);
    out.push({ index: item.index, why: item.why, score: item.score });
    if (out.length >= AI_SEARCH_LIMIT) break;
  }
  return out;
}

/**
 * 候选路由（有序）：`free` 型号优先，其次便宜型号（flash/mini/lite…），最后其余。
 * 之所以要多条：用户机器上可能既有免费路由又有余额不足的付费路由（实测 402
 * ACCOUNT_QUOTA），必须能换一条再试，而不是直接降级。
 */
/**
 * 上次检索成功的模型：存 $DSH_HOME/plugin-manager/search-route.json。
 * 检索一次要并发试几个模型（余额不足/限频/超时），记住成功的那个能让
 * 第二次检索直接用它，不必再从第一条开始试——这是「第二次不该重头测」。
 */
const SEARCH_ROUTE_FILE = () => join(PLUGIN_MANAGER_DIR(), 'search-route.json');

/**
 * 读「已验证可用」的检索模型，按耗时升序（快的在前）。
 * 记录里带 ms（该模型上次成功耗时），所以第二次检索可以先用最快的那个，
 * 而不是碰巧先成功的那个——实测本机 autoclaw-cn 要 41-46 秒，
 * workbuddy-ai 只要 19 秒，不记耗时会一直用慢的。
 * @returns {Promise<{provider:string,model:string,ms:number}[]>}
 */
export async function readPreferredSearchRoutes() {
  try {
    const raw = JSON.parse(await fs.readFile(SEARCH_ROUTE_FILE(), 'utf8'));
    const list = Array.isArray(raw?.routes) ? raw.routes : [];
    const normalized = list
      .filter(item => item && typeof item.provider === 'string' && typeof item.model === 'string')
      .map(item => ({ provider: item.provider, model: item.model, ms: Number(item.ms) || Number.MAX_SAFE_INTEGER }));
    // 兼容 v1 单条格式（{ provider, model, at }）：没有耗时，按最慢排，
    // 这样升级后第一次检索还能直接命中，不至于又从头竞速一遍。
    if (normalized.length === 0 && raw && typeof raw.provider === 'string' && typeof raw.model === 'string') {
      normalized.push({ provider: raw.provider, model: raw.model, ms: Number.MAX_SAFE_INTEGER });
    }
    return normalized.sort((a, b) => a.ms - b.ms);
  } catch { return []; }
}

/** 兼容旧接口：返回最快的那条。 */
export async function readPreferredSearchRoute() {
  const list = await readPreferredSearchRoutes();
  return list.length > 0 ? list[0] : null;
}

/**
 * 记录一次成功：把 (provider, model) 的耗时写进列表，最多保留 6 条。
 * 同一模型保留**最快的一次**——耗时是模型/网络抖动的，记最后一次会让
 * 一次 60 秒的抖动把 22 秒的模型挤到后面（实测确实发生过）。
 * 原子写；失败不影响检索。
 * @param {{provider:string,model:string}} route
 * @param {number} [ms] - 本次成功耗时（毫秒）。
 */
export async function writePreferredSearchRoute(route, ms) {
  if (!route || !route.provider || !route.model) return false;
  try {
    const existing = await readPreferredSearchRoutes();
    const duration = Number(ms) > 0 ? Number(ms) : Number.MAX_SAFE_INTEGER;
    const previous = existing.find(item => item.provider === route.provider && item.model === route.model);
    const best = previous ? Math.min(previous.ms, duration) : duration;
    const next = existing
      .filter(item => !(item.provider === route.provider && item.model === route.model));
    next.push({ provider: route.provider, model: route.model, ms: best });
    next.sort((a, b) => a.ms - b.ms);
    const path = SEARCH_ROUTE_FILE();
    await fs.mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    await fs.writeFile(tmp, JSON.stringify({ version: 2, routes: next.slice(0, 6), at: new Date().toISOString() }, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, path);
    return true;
  } catch { return false; }
}

/**
 * 推荐流口味画像：存 $DSH_HOME/plugin-manager/preferences.json。
 * 只存本机，不上云。键是六组语义分类 id（marketGroupOf 产出）或插件 id / 作者名，
 * 值是累计权重（正=喜欢，负权重也用正数存，方向由键名表达）。写入口按「增量」
 * 语义处理：客户端传 { likedCategories: { ui: +1 } } 就在现有值上 +1，减到 ≤0 删除。
 * 这样两个面板同时点喜欢也不会互相覆盖。
 */
const PREFERENCES_FILE = () => join(PLUGIN_MANAGER_DIR(), 'preferences.json');
const PREFERENCE_WEIGHT_KEYS = ['likedCategories', 'dislikedCategories', 'likedAuthors', 'dislikedAuthors', 'likedIds', 'dislikedIds'];
const PREFERENCE_WEIGHT_MAX = 999;

export function emptyMarketPreferences() {
  return Object.fromEntries(PREFERENCE_WEIGHT_KEYS.map(key => [key, {}]));
}

export async function readMarketPreferences() {
  try {
    const raw = JSON.parse(await fs.readFile(PREFERENCES_FILE(), 'utf8'));
    const prefs = emptyMarketPreferences();
    for (const key of PREFERENCE_WEIGHT_KEYS) {
      const value = raw?.[key];
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      for (const [id, weight] of Object.entries(value)) {
        const parsed = Number(weight);
        if (typeof id !== 'string' || !id || !Number.isFinite(parsed) || parsed <= 0) continue;
        prefs[key][id.slice(0, 200)] = Math.min(parsed, PREFERENCE_WEIGHT_MAX);
      }
    }
    return prefs;
  } catch { return emptyMarketPreferences(); }
}

export async function writeMarketPreferences(patch, { replace = false } = {}) {
  const next = replace ? emptyMarketPreferences() : await readMarketPreferences();
  if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
    for (const key of PREFERENCE_WEIGHT_KEYS) {
      const value = patch[key];
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      for (const [rawId, rawDelta] of Object.entries(value)) {
        const id = String(rawId || '').slice(0, 200);
        const delta = Number(rawDelta);
        if (!id || !Number.isFinite(delta)) continue;
        const weight = (next[key][id] || 0) + delta;
        if (weight <= 0) delete next[key][id];
        else next[key][id] = Math.min(weight, PREFERENCE_WEIGHT_MAX);
      }
    }
  }
  const path = PREFERENCES_FILE();
  await fs.mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, path);
  return next;
}

/**
 * 推荐打分：口味画像（六组/作者/具体插件）+ 热度基线。
 * 线性可解释，负信号比正信号重（不想看的东西再出现比漏掉好内容更伤体验）。
 * 只在 sort=preference 时参与排序；普通榜单/搜索仍然按热度排。
 */
/** 口味画像的加权分（不含热度基线）。 */
function preferenceBoostOf(plugin, preferences) {
  const group = marketGroupOf(plugin.category);
  let value = 0;
  value += (preferences?.likedCategories?.[group] || 0) * 4;
  value -= (preferences?.dislikedCategories?.[group] || 0) * 7;
  value += (preferences?.likedAuthors?.[plugin.author] || 0) * 3;
  value -= (preferences?.dislikedAuthors?.[plugin.author] || 0) * 6;
  if (preferences?.likedIds?.[plugin.id]) value += 12;
  if (preferences?.dislikedIds?.[plugin.id]) value -= 30;
  return value;
}

/** 与口味无关的热度基线（星标 / 周下载），保证任何排序下都不把冷门垃圾顶上来。 */
function heatScoreOf(plugin) {
  let value = 0;
  value += Math.min((plugin.stars || 0) / 1200, 2.5);
  value += Math.min((plugin.downloads || 0) / 5000, 1.5);
  return value;
}

/** 顺口味打分：喜欢加权、热度兜底。 */
export function scoreMarketPlugin(plugin, preferences) {
  if (!plugin) return 0;
  return preferenceBoostOf(plugin, preferences) + heatScoreOf(plugin);
}

/**
 * 逆口味打分：「换一批」用。把口味权重取反（平时喜欢的排后面），热度仍然加分，
 * 避免反向批次全是没人用的冷门插件；「不感兴趣」的插件依旧在 query 层被剔除。
 */
export function reverseMarketPluginScore(plugin, preferences) {
  if (!plugin) return 0;
  return heatScoreOf(plugin) - preferenceBoostOf(plugin, preferences);
}

export async function resolveSearchRoutes(llm, max = 6) {
  const providers = typeof llm?.listProviders === 'function' ? llm.listProviders() : [];
  const routes = [];
  for (const provider of providers || []) {
    const models = await Promise.resolve(llm.listModels(provider.id)).catch(() => []);
    for (const model of Array.isArray(models) ? models : []) {
      const modalities = model.inputModalities;
      if (Array.isArray(modalities) && !modalities.includes('text')) continue;
      routes.push({ provider: provider.id, model: model.id, name: model.name || '' });
    }
  }
  /**
   * 排序目标：先挑**最快**的模型，而不是「名字带 free」的。
   * 实测 group/* 这类路由组模型是推理模型，思考要 20-40 秒（44-52 秒才出结果），
   * 而具体的 flash 型号（loomy/GLM-5.3-Flash、autoclaw-cn/zai_glm-5.3-flash）
   * 几秒就能出。因此：具体 flash 型号 > 其他具体型号 > 路由组（group/* / auto/*）。
   */
  const rank = (route) => {
    const id = String(route.model || '').toLowerCase();
    const isGroup = /^(group|auto)\//.test(id);
    const isFlash = /flash|mini|lite|small|haiku|turbo/.test(id);
    if (!isGroup && isFlash) return 0;   // 具体快模型，首选
    if (!isGroup) return 1;              // 其他具体模型
    if (isFlash) return 2;               // 路由组但名字是 flash
    return 3;                            // 其余路由组
  };
  const ordered = routes
    .map((route, index) => ({ route, index }))
    .sort((a, b) => rank(a.route) - rank(b.route) || a.index - b.index)
    .map(item => item.route);
  // 已验证可用的模型按「上次成功耗时」升序排到最前：第二次检索直接用最快的，
  // 不必再从头试错。未验证过的模型按 rank 排在后面。
  const preferred = await readPreferredSearchRoutes();
  if (preferred.length > 0) {
    const known = [];
    for (const item of preferred) {
      const hit = ordered.findIndex(route => route.provider === item.provider && route.model === item.model);
      if (hit >= 0) known.push(...ordered.splice(hit, 1));
    }
    ordered.unshift(...known);
  }
  return ordered.slice(0, max);
}

/** 单路由调用：返回 { text } 或 { error }（含终态 error finish 的原因）。 */
async function streamSearchCompletion(llm, route, prompt, signal, onChunk) {
  // 推理型模型（如 group/free）会把 maxTokens 全花在思考上，正文 0 字符。
  // 但**不能对所有模型硬写 reasoningEffort**——不支持该参数的模型会直接报错
  // （实测 4 个路由里 3 个报 "does not support reasoning effort low"）。
  // 用 configure 回调读模型元数据，只在它真的声明了 efforts 时才选最低档。
  const call = await llm.prepareCall(
    { provider: route.provider, model: route.model, maxTokens: 3000 },
    signal,
    (controls, model) => {
      const efforts = model && model.reasoning && Array.isArray(model.reasoning.efforts)
        ? model.reasoning.efforts
        : [];
      const lowest = efforts.length > 0 && efforts[0] && efforts[0].id ? efforts[0].id : undefined;
      return lowest === undefined
        ? { ...controls, maxTokens: 3000 }
        : { ...controls, reasoningEffort: lowest, maxTokens: 3000 };
    },
  );
  let text = '';
  let finish = null;
  for await (const chunk of call.stream({
    ...call.config,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    system: '你是插件检索排序器，按指定行格式输出，不要输出任何解释文字。',
    maxTokens: 3000,
    signal,
  })) {
    if (!chunk || typeof chunk.type !== 'string') continue;
    if (chunk.type === 'finish') finish = chunk;
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      text += chunk.text;
      if (typeof onChunk === 'function') onChunk(chunk.text, text);
    }
    if (text.length > 4000) break;
  }
  if (finish && finish.reason && finish.reason.kind === 'error') {
    const failure = finish.reason.failure || {};
    return { error: String(failure.message || '模型调用失败'), finish };
  }
  // 0 字符且 finish 是 max-tokens：推理把额度吃光了（推理模型常见）。
  // 交给调用方换下一条路由，而不是当成「模型认为没有相关插件」。
  if (text.length === 0) {
    const kind = finish && finish.reason && finish.reason.kind ? finish.reason.kind : 'empty';
    return { error: `模型没有返回正文（finish=${kind}）`, finish, empty: true };
  }
  return { text, finish };
}

function toSearchItem(plugin, reason) {
  return {
    id: plugin.id,
    name: plugin.name,
    repo: plugin.repo,
    url: plugin.url,
    author: plugin.author || '',
    source: plugin.source || 'community',
    category: plugin.category,
    group: marketGroupOf(plugin.category),
    description: plugin.descriptionZh || plugin.descriptionEn || '',
    downloads: Number(plugin.downloads) || 0,
    stars: Number(plugin.stars) || 0,
    version: plugin.version || null,
    reason: reason || '',
  };
}

/** 把候选映射成接口返回的条目。 */
function searchItems(candidates, picks, fallback) {
  const chosen = fallback
    ? candidates.slice(0, AI_SEARCH_LIMIT).map((plugin, index) => ({ index, why: '' }))
    : picks;
  return chosen.map(pick => {
    const plugin = candidates[pick.index];
    if (!plugin) return null;
    return toSearchItem(plugin, pick.why);
  }).filter(Boolean);
}

/**
 * 结果不足 3 条时补位：先同分类热门，再全库热门。
 * 补位条目理由明确写「供参考」，不伪装成模型挑出来的强相关结果。
 */
function supplementSearchItems(items, all) {
  if (items.length >= AI_SEARCH_MIN_RESULTS) return items;
  const chosen = new Set(items.map(item => item.id));
  const extras = [];
  const group = items[0]?.group;
  const byHeat = list => list.slice().sort((a, b) => (b.stars || 0) - (a.stars || 0) || (b.downloads || 0) - (a.downloads || 0));
  const add = (list, reason) => {
    for (const plugin of byHeat(list)) {
      if (!plugin || chosen.has(plugin.id)) continue;
      chosen.add(plugin.id);
      extras.push(toSearchItem(plugin, reason));
      if (items.length + extras.length >= AI_SEARCH_MIN_RESULTS) return;
    }
  };
  if (group) add(all.filter(plugin => plugin && marketGroupOf(plugin.category) === group), '同分类热门，供参考');
  if (items.length + extras.length < AI_SEARCH_MIN_RESULTS) add(all, '社区热门，供参考');
  return [...items, ...extras].slice(0, AI_SEARCH_LIMIT);
}

/** 组装检索结果：模型/关键词挑出的条目 + 不足 3 条时的补位，并如实记录两条数量。 */
function buildSearchPayload(candidates, all, picks, fallback, meta = {}) {
  const picked = searchItems(candidates, picks, fallback);
  const items = supplementSearchItems(picked, all);
  return { items, picked: picked.length, supplemented: items.length - picked.length, ...meta };
}

/**
 * 描述找插件。llm 为宿主 ctx.llm（没有就纯关键词降级）。
 * @param {{query:string, llm?:object, timeoutMs?:number, deps?:object}} options
 */
export async function searchPluginsByDescription(options = {}) {
  const query = String(options.query || '').trim();
  if (!query) return { ok: false, error: '请描述你想要的插件' };
  if (query.length > AI_SEARCH_MAX_QUERY) return { ok: false, error: `描述太长（上限 ${AI_SEARCH_MAX_QUERY} 字）` };
  const index = await marketplaceIndexCached();
  const all = Array.isArray(index.plugins) ? index.plugins : [];
  const keywordHits = rankPluginsByKeywords(all, query);
  const ranked = (keywordHits.length > 0 ? keywordHits : all.slice().sort((a, b) => (b.stars || 0) - (a.stars || 0)))
    .slice(0, AI_SEARCH_MAX_CANDIDATES);
  if (ranked.length === 0) {
    return { ok: true, items: [], candidates: 0, fallback: true, note: '插件库为空，先同步插件源试试' };
  }
  const prompt = buildPluginSearchPrompt(query, ranked);
  if (prompt.length > AI_SEARCH_MAX_PROMPT) {
    return { ok: false, error: '候选上下文超出上限，请把描述写得更具体一点' };
  }
  const llm = options.llm;
  if (!llm) {
    return { ok: true, ...buildSearchPayload(ranked, all, [], true), candidates: ranked.length, promptChars: prompt.length, fallback: true, note: '未找到可用模型，按关键词匹配给出结果' };
  }
  const routes = await resolveSearchRoutes(llm).catch(() => []);
  if (routes.length === 0) {
    return { ok: true, ...buildSearchPayload(ranked, all, [], true), candidates: ranked.length, promptChars: prompt.length, fallback: true, note: '没有已配置的模型，按关键词匹配给出结果' };
  }
  let lastError = '';
  let debugInfo = options.debug ? { routes } : {};
  for (const [ri, route] of routes.entries()) {
    const controller = new AbortController();
    // 分级超时：前面的快模型 25 秒不出正文就换下一个（它们通常 3-8 秒出结果）；
    // 最后一条路由用长超时兜底（推理模型首个正文 token 可能要 20-40 秒）。
    const isLast = ri === routes.length - 1;
    const budget = isLast ? (Number(options.timeoutMs) || 75000) : Math.min(25000, Number(options.timeoutMs) || 25000);
    const timer = setTimeout(() => controller.abort(), budget);
    try {
      const outcome = await streamSearchCompletion(llm, route, prompt, controller.signal);
      if (outcome.error) {
        // 硬错误（余额不足 / 路由不可用）：换下一条路由，别把它当成「没有相关插件」。
        lastError = outcome.error;
        if (options.debug) debugInfo = { ...debugInfo, lastRouteError: { route, error: outcome.error } };
        continue;
      }
      const picks = parseSearchPicks(outcome.text, ranked.length, ranked);
      if (options.debug) debugInfo = { ...debugInfo, rawText: outcome.text.slice(0, 800), rawLength: outcome.text.length, picks };
      if (picks.length === 0) {
        return { ok: true, ...buildSearchPayload(ranked, all, [], true), candidates: ranked.length, promptChars: prompt.length, fallback: true, note: '模型没有挑出相关插件，按关键词匹配给出结果', ...debugInfo };
      }
      return { ok: true, ...buildSearchPayload(ranked, all, picks, false), candidates: ranked.length, promptChars: prompt.length, model: route, fallback: false, ...debugInfo };
    } catch (error) {
      lastError = String(error?.message || error);
      if (options.debug) debugInfo = { ...debugInfo, lastRouteError: { route, error: lastError } };
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    ok: true, ...buildSearchPayload(ranked, all, [], true), candidates: ranked.length, promptChars: prompt.length, fallback: true,
    note: `模型检索失败（${lastError || '所有路由都不可用'}），按关键词匹配给出结果`, ...debugInfo,
  };
}

/**
 * 流式版描述检索：把每个阶段通过 onEvent(step, data) 推给调用方。
 *
 * 流程（与用户要求一致）：拼接提示词 → 调系统配置的模型判断 → 模型给 top5；
 * 模型未配置 / 不可用 / 超时 / 输出解析失败时，走本地关键词匹配兜底。
 * 每一步都发事件，UI 可以实时打印「正在做什么 + 模型关键输出」。
 *
 * @param {{query:string, llm?:object, timeoutMs?:number, onEvent?:Function}} options
 */
export async function searchPluginsByDescriptionStream(options = {}) {
  const emit = (step, data = {}) => {
    if (typeof options.onEvent === 'function') options.onEvent(step, data);
  };
  const query = String(options.query || '').trim();
  if (!query) return { ok: false, error: '请描述你想要的插件' };
  if (query.length > AI_SEARCH_MAX_QUERY) return { ok: false, error: `描述太长（上限 ${AI_SEARCH_MAX_QUERY} 字）` };

  emit('start', { query });
  const index = await marketplaceIndexCached();
  const all = Array.isArray(index.plugins) ? index.plugins : [];
  emit('index', { total: all.length });

  // 关键词预筛：把候选范围压到 <=40 条，控制注入模型的上下文。
  // 关键词一条都没命中时，不能让模型面对空候选——退化成「最热门的 40 个」，
  // 由模型来判断（用户描述和插件措辞不同时，关键词匹配经常全落空）。
  const keywordHits = rankPluginsByKeywords(all, query);
  const ranked = (keywordHits.length > 0 ? keywordHits : all.slice().sort((a, b) => (b.stars || 0) - (a.stars || 0)))
    .slice(0, AI_SEARCH_MAX_CANDIDATES);
  emit('candidates', {
    count: ranked.length,
    names: ranked.slice(0, 6).map(plugin => plugin.repo || plugin.name),
    truncated: keywordHits.length > AI_SEARCH_MAX_CANDIDATES,
    keywordHits: keywordHits.length,
  });
  if (ranked.length === 0) {
    const result = { ok: true, items: [], candidates: 0, fallback: true, note: '插件库为空，先同步插件源试试' };
    emit('done', result);
    return result;
  }

  const prompt = buildPluginSearchPrompt(query, ranked);
  emit('prompt', { chars: prompt.length, limit: AI_SEARCH_MAX_PROMPT, preview: prompt.slice(0, 160) });
  if (prompt.length > AI_SEARCH_MAX_PROMPT) {
    const result = { ok: false, error: '候选上下文超出上限，请把描述写得更具体一点' };
    emit('done', result);
    return result;
  }

  const llm = options.llm;
  const routes = llm ? await resolveSearchRoutes(llm).catch(() => []) : [];
  if (routes.length === 0) {
    emit('fallback', { reason: llm ? '没有已配置的模型' : '没有模型服务' });
    const result = { ok: true, ...buildSearchPayload(ranked, all, [], true), candidates: ranked.length, promptChars: prompt.length, fallback: true, note: '没有已配置的模型，按关键词匹配给出结果' };
    emit('done', result);
    return result;
  }
  emit('routes', { count: routes.length, models: routes.map(route => `${route.provider}/${route.model}`) });

  /**
   * 并发竞速：把前几条路由同时发出，谁先给出可用结果就用谁。
   *
   * 实测本机 6 个路由里 5 个因环境原因失败（余额不足 / 429 限频 / 空回复 /
   * 推理超时），串行重试累计 104 秒。并发后总耗时 ≈ 最慢的那个成功路由，
   * 而不是所有失败路由之和。
   * 逐条失败仍会 emit 事件（UI 能看见），只是不再阻塞等待。
   */
  const RACE_WIDTH = Math.min(3, routes.length);
  let settled = false;
  let lastError = '';

  const attempt = async (route, ri) => {
    emit('model-try', { index: ri + 1, total: routes.length, model: `${route.provider}/${route.model}` });
    const attemptStarted = Date.now();
    const controller = new AbortController();
    // 推理型路由（group/*、GLM）首个正文 token 可能要 20-40 秒；快模型 25 秒足够。
    const isReasoning = /glm|group\/|auto\/|qwen3/i.test(String(route.model || ''));
    const budget = isReasoning ? 60000 : 25000;
    const timer = setTimeout(() => controller.abort(), budget);
    try {
      let firstChunk = true;
      const outcome = await streamSearchCompletion(llm, route, prompt, controller.signal, (delta, full) => {
        if (firstChunk) { emit('model-first-token', { model: `${route.provider}/${route.model}` }); firstChunk = false; }
        emit('model-delta', { text: delta, length: full.length });
      });
      if (outcome.error) {
        emit('model-error', { model: `${route.provider}/${route.model}`, error: outcome.error });
        return null;
      }
      emit('model-output', {
        chars: outcome.text.length,
        raw: outcome.text.slice(0, 300),
        finish: outcome.finish && outcome.finish.reason ? outcome.finish.reason.kind : null,
      });
      const picks = parseSearchPicks(outcome.text, ranked.length, ranked);
      emit('parsed', { picks: picks.map(pick => ({ name: ranked[pick.index] && (ranked[pick.index].repo || ranked[pick.index].name), why: pick.why })) });
      if (picks.length === 0) return null;
      return { route, picks, ms: Date.now() - attemptStarted };
    } catch (error) {
      emit('model-error', { model: `${route.provider}/${route.model}`, error: String(error?.message || error) });
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  // 有「上次成功的模型」时先单独试它：命中就立刻返回，省掉其它模型的调用。
  // 但不能死等——实测同一个模型在 22 秒和 60 秒之间浮动，死等会白耗 40 秒。
  // 所以给它一个 AI_SEARCH_HEDGE_MS 的对冲窗口：窗口内返回就用它，
  // 超时就把其它模型并发起来，谁先给出可用结果用谁。
  let winner = null;
  const running = new Set();
  const queue = [];
  const spawn = entry => {
    const task = attempt(entry.route, entry.index)
      .then(result => {
        if (result && !settled) { settled = true; winner = result; }
      })
      .catch(() => {})
      .finally(() => {
        running.delete(task);
        if (!settled) fillSlots();
      });
    running.add(task);
  };
  const fillSlots = () => {
    while (!settled && running.size < RACE_WIDTH) {
      const next = queue.shift();
      if (!next) break;
      spawn(next);
    }
  };

  const preferred = await readPreferredSearchRoutes();
  const direct = preferred
    .map(item => ({ item, index: routes.findIndex(route => route.provider === item.provider && route.model === item.model) }))
    .find(entry => entry.index >= 0);
  for (const [index, route] of routes.entries()) {
    if (direct && index === direct.index) continue;
    queue.push({ route, index });
  }

  if (direct) {
    emit('preferred-hit', { model: `${direct.item.provider}/${direct.item.model}`, ms: direct.item.ms });
    spawn({ route: routes[direct.index], index: direct.index });
    await Promise.race([Promise.race([...running]), sleep(AI_SEARCH_HEDGE_MS)]);
    if (!settled && running.size > 0) {
      emit('preferred-miss', {
        model: 'slow',
        note: `已验证模型 ${Math.round(AI_SEARCH_HEDGE_MS / 1000)} 秒还没返回，同时并发其它模型`,
      });
    }
  }

  // 前 RACE_WIDTH 条并发，其余留给后续补位（某条失败后立刻补上下一条）。
  fillSlots();
  while (running.size > 0 && !settled) {
    await Promise.race([...running]);
  }

  if (winner) {
    // 记住这个模型 + 本次耗时：下次检索按耗时升序优先用最快的已验证模型，
    // 而不是碰巧先成功的那个（本机 autoclaw-cn 要 41-46 秒，workbuddy-ai 只要 19 秒）。
    await writePreferredSearchRoute(winner.route, winner.ms);
    emit('preferred', { model: `${winner.route.provider}/${winner.route.model}`, ms: winner.ms });
    const result = { ok: true, ...buildSearchPayload(ranked, all, winner.picks, false), candidates: ranked.length, promptChars: prompt.length, model: winner.route, fallback: false };
    emit('done', result);
    return result;
  }
  lastError = '所有模型都不可用';

  emit('fallback', { reason: lastError || '所有路由都不可用' });
  const result = {
    ok: true, ...buildSearchPayload(ranked, all, [], true), candidates: ranked.length, promptChars: prompt.length, fallback: true,
    note: `模型检索失败（${lastError || '所有路由都不可用'}），按关键词匹配给出结果`,
  };
  emit('done', result);
  return result;
}

function json(response, status, value) {
  response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

/**
 * 批量更新在跑时，其它会写 profile 的操作（安装/卸载/清理/单条更新）一律拒绝：
 * 它们和更新都会调用 pnpm 改同一个 profile，并发会互相踩出坏状态。
 * @returns {boolean} 已经回了 409 就返回 true，调用方直接收尾。
 */
function rejectWhileBatchRunning(response) {
  if (!isBatchUpdateRunning()) return false;
  json(response, 409, { error: '批量更新进行中，请等它结束后再试' });
  return true;
}

async function body(request) {
  const chunks = []; for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

/**
 * 忽略请求体归一成 `[{name, version}]`，三种写法都认：
 * 单条 `{name, version}`、批量 `{items:[{name, version}]}`、只给名字 `{names:[…]}`
 * （缺版本号时服务端从检测缓存里补，避免忽略变成一次静默空操作）。
 */
export function ignoreEntriesFromBody(value) {
  const entries = [];
  const push = (name, version) => {
    if (typeof name === 'string' && name) entries.push({ name, version: version ? String(version) : null });
  };
  for (const item of Array.isArray(value?.items) ? value.items : []) push(item?.name, item?.version);
  push(value?.name, value?.version);
  for (const name of Array.isArray(value?.names) ? value.names : []) push(name, null);
  return entries;
}

export const name = 'dsh-plugin-manager';

/** 宿主模型服务：可选注入（未配置任何 provider 时保持 null，检索降级为关键词）。 */
let hostLlm = null;

export function apply(ctx) {
  ctx.inject(['llm'], host => {
    hostLlm = host.llm || null;
  });
  ctx.inject(['webServer'], host => {
    host.effect(() => {
      const disposers = [
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/installed', handler: async (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
          try {
            const [items, coreLayers] = await Promise.all([listInstalledPlugins(), listInstalledCoreLayers()]);
            json(res, 200, { items, coreLayers });
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        // 每个已安装插件是否被用户停用、能否停用、以及停用会禁掉哪些行 id。
        // `?refresh=1` 强制重新跑一次 dump-config（面板打开时用默认缓存即可）。
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/disabled', handler: async (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
          try {
            const url = new URL(req.url || '/', 'http://127.0.0.1');
            const payload = await describeDisabledPlugins({ force: url.searchParams.get('refresh') === '1' });
            json(res, 200, payload);
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        // 停用/启用：只改启动器下次启动读的 --patch 覆盖，不写 profile 文件。
        // 服务端是最后一道闸（UI 置灰只是提示），不可停用的 bundle 在这里再次拒绝。
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/set-disabled', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          try {
            const value = await body(req);
            if (typeof value?.disabled !== 'boolean') { json(res, 400, { error: '缺少 disabled 布尔值' }); return; }
            const result = await setPluginDisabled(value.bundle, value.disabled);
            json(res, result.ok ? 200 : 400, result);
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/marketplace', handler: async (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
          // 聚合版：官方 + 默认源（主索引）+ 用户自定义源（各自缓存）合并去重。
          try { json(res, 200, await readMarketplaceAggregated()); } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        // 分页查询：q / category / sort / limit / offset。发现页走这里（11k 插件时
        // 整包 9.6MB 不可接受）；不带参数时等价于第一页。
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/marketplace/query', handler: async (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
          try {
            const url = new URL(req.url || '/', 'http://127.0.0.1');
            json(res, 200, await queryMarketplace({
              q: url.searchParams.get('q') || '',
              category: url.searchParams.get('category') || 'all',
              group: url.searchParams.get('group') || 'all',
              source: url.searchParams.get('source') || 'all',
              sort: url.searchParams.get('sort') || 'stars',
              limit: url.searchParams.get('limit'),
              offset: url.searchParams.get('offset'),
            }));
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        // 推荐流口味画像：GET 读当前画像；POST save 按「增量」写入（两个面板同时点不互相覆盖）。
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/preferences', handler: async (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
          try { json(res, 200, { preferences: await readMarketPreferences() }); }
          catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/preferences/save', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          try {
            const value = await body(req);
            const preferences = await writeMarketPreferences(value);
            json(res, 200, { preferences });
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        // 一键清空口味画像，回到纯热度基线。replace=true 走覆盖写而不是增量。
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/preferences/reset', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          try {
            const preferences = await writeMarketPreferences({}, { replace: true });
            json(res, 200, { preferences });
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        // 按需补查条目统计：社区清单里的 star/下载量是快照，新条目常常根本没采到
        // （显示 0）。详情浮窗打开时带 ?urls= 查这一条，服务端查到后落盘缓存，
        // 之后列表查询会直接叠加缓存值。失败只降级不报错。
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/marketplace/stats', handler: async (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
          try {
            const url = new URL(req.url || '/', 'http://127.0.0.1');
            json(res, 200, await loadPluginLiveStats(url.searchParams.get('urls') || '', {
              downloadsOnly: url.searchParams.get('downloads') === '1',
            }));
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/refresh', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          // 异步受理：刷新可能几分钟（逐源拉取），先回 202，进度走 /sources/progress；
          // 已有刷新在跑时幂等返回（不重复起）。
          if (readSourceRefreshProgress()?.active) { json(res, 202, { ok: true, alreadyRunning: true }); return; }
          json(res, 202, { ok: true, accepted: true });
          void refreshPluginSources().catch(() => {});
        }}),
        // 源刷新进度（形态与 /updates 的 progress 对齐）：轮询到 active=false 即结束。
        // 描述找插件：本地关键词预筛 ≤40 条候选 → 模型挑 top5（无模型时关键词降级）。
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/ai-search', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          try {
            const value = await body(req);
            const result = await searchPluginsByDescription({ query: value?.query, llm: hostLlm, debug: value?.debug === true });
            json(res, result.ok ? 200 : 400, result);
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        // 流式版：NDJSON（每行一个事件），UI 实时打印检索步骤与模型输出。
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/ai-search/stream', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          try {
            const value = await body(req);
            res.writeHead(200, {
              'cache-control': 'no-cache, no-transform',
              'content-type': 'application/x-ndjson; charset=utf-8',
              'x-accel-buffering': 'no',
            });
            const send = (step, data) => {
              try { res.write(JSON.stringify({ step, data, at: Date.now() }) + '\n'); } catch { /* 客户端断开 */ }
            };
            await searchPluginsByDescriptionStream({ query: value?.query, llm: hostLlm, timeoutMs: Number(value?.timeoutMs) || 75000, onEvent: send });
            res.end();
          } catch (error) {
            try { res.write(JSON.stringify({ step: 'error', data: { error: String(error?.message || error) } }) + '\n'); res.end(); } catch { /* 已断开 */ }
          }
        }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/sources/progress', handler: async (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
          json(res, 200, { progress: readSourceRefreshProgress() });
        }}),
        // 源清单：含内置默认源与用户自定义源（带每源缓存状态）。
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/sources', handler: async (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
          try {
            const config = await readSourcesConfig();
            const extra = await aggregateCachedSources();
            const states = new Map(extra.perSource.map(item => [item.id, item]));
            json(res, 200, {
              ok: true,
              sources: config.sources.map(source => ({ ...source, cache: states.get(source.id) ?? null })),
            });
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/sources/add', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          try {
            const value = await body(req);
            const result = await addPluginSource({ kind: value?.kind, url: value?.url });
            json(res, result.ok ? 200 : 400, result);
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/sources/remove', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          try {
            const value = await body(req);
            if (!value?.id) { json(res, 400, { error: '缺少源 id' }); return; }
            const result = await removePluginSource(value.id);
            json(res, result.ok ? 200 : 400, result);
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/sources/set-enabled', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          try {
            const value = await body(req);
            if (!value?.id || typeof value?.enabled !== 'boolean') { json(res, 400, { error: '缺少源 id 或 enabled' }); return; }
            const result = await setPluginSourceEnabled(value.id, value.enabled);
            json(res, result.ok ? 200 : 400, result);
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        // 国内加速开关透传：读镜像插件的状态（失败按关闭）；写开关转发给镜像插件。
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/china-mirror', handler: async (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
          try {
            resetMirrorCache();
            const state = await readMirrorStateCached();
            json(res, 200, { ok: true, enabled: state.enabled, table: state.table, pluginPresent: state.table !== null });
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/china-mirror/set', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          try {
            const value = await body(req);
            if (typeof value?.enabled !== 'boolean') { json(res, 400, { error: '缺少 enabled 布尔值' }); return; }
            const result = await fetch('http://127.0.0.1:' + dshLocalPort() + '/dsh-china-mirror/enabled', {
              method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: value.enabled })
            }).then(r => r.json()).catch(() => null);
            if (!result || result.error) {
              json(res, 502, { error: result?.error || '镜像插件不可用（未安装或未启动）' });
              return;
            }
            resetMirrorCache();
            json(res, 200, { ok: true, enabled: result.enabled === true, table: result.table ?? null });
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/install', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          if (rejectWhileBatchRunning(res)) return;
          try {
            const value = await body(req);
            if (!value || (!value.url && !value.name)) { json(res, 400, { error: '缺少插件标识' }); return; }
            json(res, 200, await installPlugin({ url: value.url, name: value.name }));
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        // 版本钉死被 dsh 拒绝后的官方逃生通道：用户在界面上确认过风险才会走到这里。
        // 豁免只对「这个插件的这个版本 + 当前 dsh 版本」生效，之后重试安装即可。
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/allow-version', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          if (rejectWhileBatchRunning(res)) return;
          try {
            const value = await body(req);
            if (!value?.name || !value?.version || !value?.dshVersion) { json(res, 400, { error: '缺少 name/version/dshVersion' }); return; }
            json(res, 200, await allowPluginVersion({ name: value.name, version: value.version, dshVersion: value.dshVersion }));
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
                host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/uninstall', handler: async (req, res) => {
                if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
                if (rejectWhileBatchRunning(res)) return;
                try {
                  const value = await body(req);
                  if (!value?.name) { json(res, 400, { error: '缺少插件名' }); return; }
                  json(res, 200, await uninstallPlugin(value.name));
                } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
              }}),
                host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/update', handler: async (req, res) => {
                if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
                try {
                  const value = await body(req);
                  if (!value?.name) { json(res, 400, { error: '缺少插件名' }); return; }
                  // 批量更新正在跑时不让单条更新插进来：两者都写同一个 profile，并发会互相踩。
                  if (rejectWhileBatchRunning(res)) return;
                  // dev-linked 插件的显式动作由前端二选一传入（pull-local / switch-release）。
                  const mode = value.mode === 'pull-local' || value.mode === 'switch-release' ? value.mode : undefined;
                  json(res, 200, await updatePlugin(value.name, { mode }));
                } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
              }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/updates', handler: async (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
          res.on('error', () => {});
          try {
            const url = new URL(req.url || '/', 'http://127.0.0.1');
            const payload = await checkPluginUpdates({ force: url.searchParams.get('refresh') === '1' });
            try { json(res, 200, payload); } catch { /* 客户端可能已断开（刷新要几秒） */ }
          } catch (error) { try { json(res, 500, { error: String(error?.message || error) }); } catch { /* 同上 */ } }
        }}),
        // 「这个版本改了什么」：面板行内的「更新内容」入口调它。
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/release-notes', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          try {
            const value = await body(req);
            const name = typeof value?.name === 'string' ? value.name.trim() : '';
            const version = typeof value?.version === 'string' ? value.version.trim() : '';
            if (!name || !version) { json(res, 400, { error: '缺少插件名或版本号' }); return; }
            json(res, 200, await fetchPluginReleaseNotes(name, version));
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/ignore', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          try {
            const entries = ignoreEntriesFromBody(await body(req));
            if (entries.length === 0) { json(res, 400, { error: '缺少要忽略的插件' }); return; }
            json(res, 200, await ignorePluginUpdates(entries));
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/unignore', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          try {
            const value = await body(req);
            const names = Array.isArray(value?.names) ? value.names : [value?.name];
            const list = names.filter(name => typeof name === 'string' && name);
            if (list.length === 0) { json(res, 400, { error: '缺少要取消忽略的插件' }); return; }
            json(res, 200, await unignorePluginUpdates(list));
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/update-many', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          res.on('error', () => {});
          try {
            const value = await body(req);
            const names = Array.isArray(value?.names) ? value.names.filter(item => typeof item === 'string' && item) : [];
            if (names.length === 0) { json(res, 400, { error: '缺少要更新的插件' }); return; }
            // 两个批次并发会互相覆盖进度、并发写同一个 profile（界面卡在「更新中…」）。
            if (isBatchUpdateRunning()) {
              json(res, 409, { error: '已有批量更新正在进行，请等它结束后再试' });
              return;
            }
            // 批量更新可能跑几分钟：先回已受理，进度由客户端刷新列表/检测结果体现。
            json(res, 202, { ok: true, accepted: names.length, names });
            void updatePlugins(names).catch(() => {});
          } catch (error) { try { json(res, 500, { error: String(error?.message || error) }); } catch { /* 客户端已断开 */ } }
        }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/uninstall-many', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          if (rejectWhileBatchRunning(res)) return;
          try {
            const value = await body(req);
            const names = Array.isArray(value?.names) ? value.names.filter(name => typeof name === 'string' && name) : [];
            if (names.length === 0) { json(res, 400, { error: '缺少要卸载的插件' }); return; }
            json(res, 200, await uninstallPlugins(names));
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/cleanup', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          if (rejectWhileBatchRunning(res)) return;
          try {
            const value = await body(req);
            if (!value?.name) { json(res, 400, { error: '缺少插件名' }); return; }
            json(res, 200, await cleanupBrokenPlugin(value.name));
          } catch (error) { json(res, 500, { error: String(error?.message || error) }); }
        }}),
        // 前端在卸载插件后调用：先回 200，再优雅退出 dsh 进程。启动器（DHL）
        // 监听到 dsh 以 exit 0 退出时会自动拉起新进程，侧边栏 slot 随之刷新。
        host.webServer.register({ kind: 'exact', path: '/dsh-plugin-manager/restart', handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
          json(res, 200, { ok: true, restarting: true });
          setTimeout(() => { process.exit(0); }, 150);
        }})
      ];
      return () => disposers.forEach(dispose => dispose());
    }, 'dsh-plugin-manager: routes');
  });
}
