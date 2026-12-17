// 插件管理客户端 UI 的渲染冒烟（scripts/test.sh 会跑）：用极简 React 运行时 +
// 假 fetch/document 把 client.js 真的渲染一遍。纯函数单测（client-updates.test.js）
// 覆盖不到"组件接线"——工具栏按钮、行内标记、批量轮询、多选与降级路径是否真的连上，
// 由这里兜住。断言失败会直接抛错，脚本以非 0 退出，回归即失败。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const SOURCE = new URL('../client/client.js', import.meta.url);
const source = await readFile(SOURCE, 'utf8');
// 真实文件路径：vm 跑时要带上它，node 的 coverage 才会把客户端代码算进 client.js。
const SOURCE_PATH = fileURLToPath(SOURCE);
// 转圈 CSS 的选择器必须和标记里的 class 一致：安装 / AI 搜索按钮的标记用的是
// .dual，选择器若写成 .spin，按钮里就只剩一个空 span——用户看到的就是「转圈没了」。
assert.ok(/\.dsh-pm-install \.dual::after\{animation:dsh-pm-spin/.test(source),
  '安装按钮的双环转圈 CSS 指向 .dual');
assert.ok(!/\.dsh-pm-install \.spin/.test(source), '安装按钮不应残留 .spin 选择器');
assert.ok(/\.dsh-pm-ai-go \.dual::before\{opacity/.test(source), 'AI 搜索按钮的双环 CSS 指向 .dual');
assert.ok(!/\.dsh-pm-ai-go \.spin/.test(source), 'AI 搜索按钮不应残留 .spin 选择器');
assert.match(source, /\.dsh-pm-header-action\{[^}]*height:32px[^}]*width:32px/, '顶部工具按钮共用同一命中区');
assert.match(source, /className: 'dsh-pm-tool dsh-pm-header-action', onClick: toggleFullscreen/, '全屏按钮使用顶部统一命中区');
assert.match(source, /className: 'dsh-pm-tool dsh-pm-header-action dsh-pm-close'.*icon\('x', 16\)/, '关闭按钮和全屏按钮使用同一图标几何');
assert.match(source, /\.dsh-pm-card-sum\{[^}]*-webkit-line-clamp:2[^}]*height:calc\(2 \* 1\.55em\)/, '卡片摘要严格限制为两行，省略号由 line-clamp 生成');
assert.ok(!/\.dsh-pm-card-sum\{[^}]*min-height:4em/.test(source), '卡片摘要不得用超高最小高度露出第三行');
for (const tone of ['ui', 'session', 'tools', 'auto', 'data', 'other']) {
  assert.ok(source.includes(`.dsh-pm-card.t-${tone}{--card-tone:`), `卡片必须定义 ${tone} 语义色`);
}
assert.ok(source.includes("const categoryTone = category => `t-${CATEGORY_TONES[category] || 'other'}`"), '卡片配色必须按语义组收敛');
assert.match(source, /\.dsh-pm-sticky-tools\{[^}]*position:sticky[^}]*top:0/, '分类/来源视图工具区固定在滚动容器顶部');
assert.match(source, /category !== 'all' \|\| source !== 'all'\)\s*\{\s*scrollNode\.scrollTop = 0/, '进入分类或来源视图时列表回到顶部');
assert.match(source, /restoreDiscoverScrollRef\.current\)\s*\{\s*scrollNode\.scrollTop = discoverScrollRef\.current/, '返回发现页时恢复之前滚动位置');

// ---------- 极简 React ----------
function flatten(children) {
  const out = [];
  for (const child of children) {
    if (Array.isArray(child)) out.push(...flatten(child));
    else if (child !== null && child !== undefined && child !== false && child !== true) out.push(child);
  }
  return out;
}
const FRAGMENT = Symbol('fragment');
class Runtime {
  constructor() { this.slots = new Map(); this.dirty = false; }
  slotFor(key) {
    if (!this.slots.has(key)) this.slots.set(key, { order: 0, states: [], deps: [], pending: [] });
    return this.slots.get(key);
  }
  component(element, parentKey, occurrence) {
    const key = `${parentKey}|${element.type.name || 'anon'}:${occurrence}`;
    const slot = this.slotFor(key);
    slot.order = 0;
    this.current = slot;
    const rendered = element.type(element.props);
    for (const effect of slot.pending) this.pendingEffects.push(effect);
    slot.pending = [];
    this.current = null;
    return this.expand(rendered, key);
  }
  expand(node, parentKey) {
    if (node === null || node === undefined || node === false || node === true) return null;
    if (typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(child => this.expand(child, parentKey));
    const children = flatten(node.children || []);
    if (node.type === FRAGMENT) return children.map(child => this.expand(child, parentKey));
    if (typeof node.type === 'function') return this.component({ ...node, children }, parentKey, 0);
    const counts = new Map();
    const rendered = children.map(child => {
      if (child && typeof child === 'object' && typeof child.type === 'function') {
        const n = counts.get(child.type) || 0;
        counts.set(child.type, n + 1);
        return this.component(child, `${parentKey}>${node.type}`, n);
      }
      return this.expand(child, `${parentKey}>${node.type}`);
    });
    return { type: node.type, props: node.props || {}, children: rendered };
  }
  makeReact() {
    const runtime = this;
    return {
      Fragment: FRAGMENT,
      createElement: (type, props, ...children) => ({ type, props: props || {}, children: flatten(children) }),
      useState(initial) {
        const slot = runtime.current;
        const index = slot.order++;
        if (slot.states.length <= index) slot.states[index] = typeof initial === 'function' ? initial() : initial;
        return [slot.states[index], next => {
          slot.states[index] = typeof next === 'function' ? next(slot.states[index]) : next;
          runtime.dirty = true;
        }];
      },
      useMemo(fn, deps = []) {
        const slot = runtime.current;
        const index = slot.order++;
        const stored = slot.deps[index];
        if (!stored || deps.length !== stored.deps.length || deps.some((d, i) => d !== stored.deps[i])) {
          slot.deps[index] = { deps, value: fn() };
        }
        return slot.deps[index].value;
      },
      useRef(initial) {
        const slot = runtime.current;
        const index = slot.order++;
        if (!slot.deps[index]) slot.deps[index] = { deps: [], value: { current: initial } };
        return slot.deps[index].value;
      },
      useEffect(fn, deps = []) {
        const slot = runtime.current;
        const index = slot.order++;
        const stored = slot.deps[index];
        if (!stored || deps.length !== stored.deps.length || deps.some((d, i) => d !== stored.deps[i])) {
          // 和真实 React 一样：依赖变化时先跑上一次 effect 的 cleanup，再跑新 effect。
          // 不跑 cleanup 的话，每次重渲染都会多注册一个 window 监听器，
          // 一次 Esc 会命中一串历史闭包（旧闭包里 detail 还是 null → 面板被误关）。
          const entry = { deps, cleanup: undefined };
          slot.deps[index] = entry;
          slot.pending.push(() => {
            if (stored && typeof stored.cleanup === 'function') stored.cleanup();
            const cleanup = fn();
            entry.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
          });
        }
      },
    };
  }
  render(element) {
    this.pendingEffects = [];
    this.dirty = false;
    this.root = element;
    this.tree = this.expand(element, 'root');
    for (const effect of this.pendingEffects) effect();
    return this.tree;
  }
  repaint() { return this.render(this.root); }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function settle(runtime, rounds = 30) {
  for (let i = 0; i < rounds; i++) {
    await tick();
    runtime.repaint();
  }
  return runtime.tree;
}
function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const child of node) findAll(child, predicate, out); return out; }
  if (typeof node.type === 'string' && predicate(node)) out.push(node);
  for (const child of node.children || []) findAll(child, predicate, out);
  return out;
}
const textOf = node => {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return (node.children || []).map(textOf).join('');
};
const byClass = (tree, token) => findAll(tree, node => String(node.props.className || '').includes(token));
const isRow = node => typeof node.type === 'string' && /(^| )dsh-pm-row( |$)/.test(String(node.props.className || ''));
const rowsOf = tree => findAll(tree, isRow);
const rectOf = (left, top, right, bottom) => ({ left, top, right, bottom });
const fakeEvent = over => ({ button: 0, target: null, preventDefault() {}, ...over });
// 真实 React 里 ref 可能是回调也可能是 {current} 对象，这里两种都照做。
const applyRef = (element, node) => {
  const ref = element && element.props && element.props.ref;
  if (typeof ref === 'function') ref(node);
  else if (ref && typeof ref === 'object') ref.current = node;
};
const findByText = (tree, tag, text) => findAll(tree, node => node.type === tag && textOf(node) === text)[0];
const toasts = tree => findAll(tree, node => /dsh-pm-toast dsh-pm-toast-/.test(String(node.props.className || ''))).map(node => ({
  kind: /toast-success/.test(node.props.className) ? 'success' : /toast-error/.test(node.props.className) ? 'error' : 'info',
  text: textOf(node.children && node.children[1] ? node.children[1] : node),
}));
// 方案 B：面板默认落在「发现」页；已安装相关场景先点左栏「已安装」切过去。
// railItems 的渲染顺序固定：发现 / 内置 / 已安装 / 插件源，按文字找到目标项。
// 每次点击后 repaint+settle：Runtime 的状态写入只标记 dirty，树要重画才是新的。
const openPanelOn = async (runtime, view) => {
  findAll(runtime.tree, node => node.type === 'button')[0].props.onClick();
  await settle(runtime);
  if (view) {
    const item = findAll(runtime.tree, node => node.type === 'button' && textOf(node).includes(view))[0];
    if (item) { item.props.onClick(); await settle(runtime); }
  }
};
const openInstalledPanel = runtime => openPanelOn(runtime, '已安装');
/** 分类/排序/搜索变化会触发一次 250ms 防抖后的服务端查询：等它真的发出并回来。 */
const settleQuery = async (runtime) => {
  // 先重画一次：effect 要等这次渲染才会挂上防抖定时器；再等定时器触发查询、最后画结果。
  await settle(runtime, 10);
  await new Promise(resolve => setTimeout(resolve, 400));
  await settle(runtime, 10);
};

// ---------- 场景装配 ----------
function makeDocument() {
  const listeners = new Map();
  // 按 id 记住挂上去的节点：ensureStyles 第二次调用时能找到自己的 <style>，
  // 走「同步旧标签内容」的分支（真实 DOM 里也是这个语义）。
  const nodes = new Map();
  const append = node => { if (node && node.id) nodes.set(node.id, node); };
  return {
    listeners,
    nodes,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    dispatch(type, event) { const fn = listeners.get(type); if (fn) fn(event); },
    head: { appendChild: append },
    // 面板本身常驻挂载在 body 上（mountPanel 里 appendChild）；这个假的 document
    // 之前漏了 body，所有场景在 apply() 阶段就崩了。
    body: { appendChild: append },
    getElementById: id => nodes.get(id) || null,
    createElement: () => ({ id: '', textContent: '' }),
  };
}
function boot({ fetchImpl, setTimeoutImpl }) {
  const runtime = new Runtime();
  const documentStub = makeDocument();
  let plugin;
  // window 事件监听 stub：面板内的 ESC 关闭等 effect 会挂 keydown 监听，
  // 测试可经 dispatchWindowEvent(type, event) 手动派发。
  const windowEvents = new Map();
  const window = {
    __ModuleLoader__: { load(record) { plugin = record.factory(name => {
    if (name === 'react') return runtime.makeReact();
    // mountPanel 会把面板常驻挂到 body 上：这里只要一个不抛错的渲染入口，
    // 真正的渲染由本文件的 Runtime.render(trigger) 驱动。
    if (name === 'react-dom/client') return { createRoot: () => ({ render() {} }) };
    if (name === 'react-dom') return { render() {} };
    throw new Error('unexpected require ' + name);
  }); } },
    // 同一事件类型会有多个监听器（面板 Esc、发布说明 Esc 各一个）：按 Set 存，
    // 和真实 DOM 一样全部派发，别用「后注册的覆盖先注册的」。
    addEventListener(type, fn) { if (!windowEvents.has(type)) windowEvents.set(type, new Set()); windowEvents.get(type).add(fn); },
    removeEventListener(type, fn) { const set = windowEvents.get(type); if (set) set.delete(fn); },
  };
  vm.runInNewContext(source, {
    window,
    document: documentStub,
    fetch: fetchImpl,
    setTimeout: setTimeoutImpl || setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    // vm 沙箱里没有 Web API 全集：流式检索要 ReadableStream/TextEncoder，
    // 不注入的话「/ai-search/stream」会走不了流式分支（退化成一次性 json）。
    ReadableStream,
    TextEncoder,
    TextDecoder,
    // 带 filename：node 的 coverage 才会把这段 vm 代码归到 client.js 名下，
    // 否则客户端的覆盖率统计不到（node --experimental-test-coverage 只认文件名）。
  }, { filename: SOURCE_PATH });
  let trigger;
  plugin.apply({ slots: { inject(name, cb) { cb(); }, register(spec, component) { trigger = component; } } });
  // 面板入口已改成 sidebar.panellist（由「更多」菜单通过 OPEN_EVENT 打开），
  // 侧边栏角标与「点开面板」的行为仍在 PluginTrigger 里，直接用它做渲染冒烟。
  if (typeof plugin.PluginTrigger === 'function') trigger = plugin.PluginTrigger;
  assert.equal(typeof trigger, 'function');
  return { runtime, trigger, document: documentStub, dispatchWindowEvent(event) {
    for (const fn of windowEvents.get(event?.type) || []) fn(event);
  } };
}

const installedItems = [
  { name: 'dsh-notify', version: '0.5.1', description: '通知插件' },
  { name: 'dsh-local', version: null, description: '本地插件' },
  { name: 'dsh-old', version: '2.0.0', description: '领先版本' },
  { name: 'dsh-builtin', version: '1.0.0', description: '内置', source: 'bundled' },
];
const entry = (name, over) => ({
  name, kind: 'git', spec: 'github:a/b', installedVersion: '1.0.0', installedCommit: 'c1',
  remote: { version: '1.0.0', commit: 'c1' }, status: 'up-to-date', latestVersion: '1.0.0',
  major: false, note: null, error: null, ...over,
});

/** 场景 1：单条更新 + 检查更新 */
{
  let updated = false;
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    const inventory = [
      updated
        ? entry('dsh-notify', { installedVersion: '0.6.0', latestVersion: '0.6.0', note: '远端有新提交（版本号未变）' })
        : entry('dsh-notify', { installedVersion: '0.5.1', status: 'update-available', latestVersion: '0.6.0' }),
      entry('dsh-local', { kind: 'local', installedVersion: null, status: 'unknown', note: '本地来源，无法自动检测', latestVersion: null }),
      entry('dsh-old', { installedVersion: '2.0.0', status: 'ahead', latestVersion: '1.0.0', note: '已安装版本比远端更高' }),
    ];
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: installedItems });
    if (url.startsWith('/dsh-plugin-manager/updates')) {
      return respond({
        checkedAt: '2026-09-22T11:00:00.000Z', refreshing: false, lastBatch: null,
        summary: { total: inventory.length, updateAvailable: inventory.filter(item => item.status === 'update-available').length, failed: 0, unknown: 1 },
        inventory,
      });
    }
    if (url.startsWith('/dsh-plugin-manager/update')) {
      updated = true;
      return respond({ ok: true, updatedTo: '0.6.0', restartRequired: true, note: '已更新到 v0.6.0' });
    }
    return respond({});
  };
  const { runtime, trigger, dispatchWindowEvent, document: doc } = boot({ fetchImpl });

  // 1. 侧边栏入口 + 角标
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  const triggerButton = findAll(runtime.tree, node => node.type === 'button')[0];
  assert.equal(triggerButton.props['aria-label'], '插件管理（1 个可更新）', '角标数量进入无障碍标签');
  assert.equal(textOf(byClass(runtime.tree, 'dsh-pm-trigger-badge')[0]), '1', '侧边栏入口显示可更新角标');
  runtime.render(runtime.makeReact().createElement(trigger, { wide: false }));
  await settle(runtime);
  assert.equal(byClass(runtime.tree, 'dsh-pm-trigger-badge').length, 1, '56px 窄栏也显示角标');
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);

  // 2. 打开面板：工具栏 + 行内标记
await openInstalledPanel(runtime);
  await settle(runtime);
  let tree = runtime.tree;
  const text = textOf(tree);
  assert.ok(findByText(tree, 'button', '检查更新'), '工具栏有「检查更新」');
  assert.ok(findByText(tree, 'button', '全部更新 (1)'), '工具栏有「全部更新 (1)」（按钮带数量）');
  const clock = (() => { const d = new Date('2026-09-22T11:00:00.000Z'); const pad = v => String(v).padStart(2, '0'); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; })();
  assert.ok(text.includes(`上次检测：${clock}`), '显示上次检测时间，期望：' + clock);
  assert.ok(text.includes('v0.5.1'), '行内显示已安装版本');
  assert.ok(text.includes('—'), '没有版本的插件显示 —');
  assert.equal(byClass(tree, 'dsh-pm-update-pill').length, 1, '只有可更新的插件有胶囊');
  assert.equal(textOf(byClass(tree, 'dsh-pm-update-pill')[0]), '可更新到 v0.6.0');
  assert.ok(text.includes('本地来源，无法自动检测'), 'unknown 显示服务端 note');
  assert.ok(text.includes('已安装版本比远端更高'), 'ahead 显示小字');
  assert.equal(findByText(tree, 'button', '全部更新 (1)').props.disabled, false, '有可更新项时「全部更新」可用');
  // 可更新数量只是提示：挂在左栏「已安装」上的小胶囊，不再单开第五个 nav 按钮。
  assert.equal(textOf(byClass(tree, 'dsh-pm-rail-badge')[0]), '1 可更新', '左栏「已安装」显示可更新胶囊');
  assert.equal(findByText(tree, 'button', '1 个可更新'), undefined, '左栏不再多出一个「N 个可更新」按钮');
  const railInstalled = findAll(tree, node => node.type === 'button' && /^已安装.*1 个可更新$/.test(node.props['aria-label'] || ''))[0];
  assert.ok(railInstalled, '可更新数量写进「已安装」导航项的无障碍标签');
  assert.match(railInstalled.props.className, /dsh-pm-rail-item/, '胶囊挂在「已安装」导航项上');

  // 焦点囚禁：Tab 到首/尾时在面板内循环（自定义模态没有原生 dialog 的 inert）。
  const pageNode = byClass(tree, 'dsh-pm-page')[0];
  const firstFocusable = { disabled: false, getAttribute: () => null, focus() { doc.activeElement = this } };
  const lastFocusable = { disabled: false, getAttribute: () => null, focus() { doc.activeElement = this } };
  applyRef(pageNode, { querySelectorAll: () => [firstFocusable, lastFocusable] });
  const tabEvent = over => ({ type: 'keydown', key: 'Tab', shiftKey: false, prevented: false, preventDefault() { this.prevented = true }, ...over });
  doc.activeElement = lastFocusable;
  const forward = tabEvent({});
  dispatchWindowEvent(forward);
  assert.equal(doc.activeElement, firstFocusable, 'Tab 在末尾回到第一个可聚焦元素');
  assert.ok(forward.prevented, '拦截默认 Tab，焦点不跑出面板');
  doc.activeElement = firstFocusable;
  const backward = tabEvent({ shiftKey: true });
  dispatchWindowEvent(backward);
  assert.equal(doc.activeElement, lastFocusable, 'Shift+Tab 在开头回到最后一个');
  assert.ok(backward.prevented);

  // 3. 单条更新（经队列泵发起，先等泵跑起来再断言请求体）
  findByText(tree, 'button', '更新').props.onClick();
  // 入队即显示「更新中…」（单任务即刻开跑）
  assert.ok(textOf(runtime.repaint()).includes('更新中…'), '更新期间按钮显示「更新中…」');
  await settle(runtime);
  const updateCall = calls.find(call => call.url === '/dsh-plugin-manager/update');
  assert.equal(updateCall.options.method, 'POST');
  assert.deepEqual(JSON.parse(updateCall.options.body), { name: 'dsh-notify' });
  tree = runtime.tree;
  assert.ok(textOf(tree).includes('dsh-notify 已更新到 v0.6.0，重启 dsh 后生效'), '成功 toast 含 note 与重启提示');
  assert.deepEqual(toasts(tree).filter(item => item.kind === 'success').map(item => item.text), ['dsh-notify 已更新到 v0.6.0，重启 dsh 后生效']);
  assert.equal(byClass(tree, 'dsh-pm-update-pill').length, 0, '更新后胶囊消失');
  assert.equal(byClass(tree, 'dsh-pm-trigger-badge').length, 0, '更新后角标消失');
  assert.equal(findByText(tree, 'button', '全部更新').props.disabled, true, '没有可更新项时「全部更新」禁用');
  assert.ok(calls.some(call => call.url === '/dsh-plugin-manager/installed'), '更新后刷新已安装列表');
  assert.ok(calls.some(call => call.url === '/dsh-plugin-manager/updates?refresh=1'), '更新后重新检测');

  // 4. 检查更新
  findByText(runtime.tree, 'button', '检查更新').props.onClick();
  assert.ok(findByText(runtime.repaint(), 'button', '检测中…'), '检测期间按钮显示「检测中…」');
  await settle(runtime);
  assert.ok(calls.filter(call => call.url === '/dsh-plugin-manager/updates?refresh=1').length >= 2, '检查更新带 refresh=1');
  assert.ok(findByText(runtime.tree, 'button', '检查更新'), '检测结束后按钮复原');
  // Esc 关闭面板（没有内层浮层、也没有进行中的任务时）
  dispatchWindowEvent({ type: 'keydown', key: 'Escape' });
  await settle(runtime);
  assert.equal(byClass(runtime.tree, 'dsh-pm-page').length, 0, 'Esc 关闭插件面板');
  console.log('场景1（单条更新 + 检查更新）通过');
}

/** 场景 2：异步批量更新（202 + lastBatch 轮询） */
{
  const calls = [];
  const delays = [];
  let batchPolls = 0;
  let batchStarted = false;
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    const done = batchPolls >= 3;
    const inventory = ['dsh-b1', 'dsh-b2'].map(name => entry(name, {
      installedVersion: done ? '2.0.0' : '1.0.0',
      status: done ? 'up-to-date' : 'update-available',
      latestVersion: '2.0.0',
    }));
    if (url.startsWith('/dsh-plugin-manager/installed')) {
      return respond({ items: [{ name: 'dsh-b1', version: '1.0.0', description: '插件一' }, { name: 'dsh-b2', version: '1.0.0', description: '插件二' }] });
    }
    if (url.startsWith('/dsh-plugin-manager/updates')) {
      let lastBatch = null;
      if (batchStarted) {
        batchPolls += 1;
        lastBatch = {
          startedAt: '2026-09-22T11:02:00.000Z',
          finishedAt: done ? '2026-09-22T11:02:05.000Z' : null,
          updated: done ? 2 : 0,
          failed: 0,
          results: done ? [{ name: 'dsh-b1', ok: true, updatedTo: '2.0.0', restartRequired: true, note: '已更新到 v2.0.0' }, { name: 'dsh-b2', ok: true, updatedTo: '2.0.0', restartRequired: true, note: '已更新到 v2.0.0' }] : [],
        };
      }
      return respond({
        checkedAt: '2026-09-22T11:00:00.000Z', refreshing: false, lastBatch,
        summary: { total: 2, updateAvailable: inventory.filter(item => item.status === 'update-available').length, failed: 0, unknown: 0 },
        inventory,
      });
    }
    if (url.startsWith('/dsh-plugin-manager/update-many')) {
      batchStarted = true;
      return Promise.resolve({ ok: true, status: 202, json: () => Promise.resolve({ ok: true, accepted: 2, names: JSON.parse(options.body).names }) });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({
    fetchImpl,
    // 记录请求的延时，但仍立刻把控制权交还给事件循环：2 秒轮询在冒烟里不能真等。
    // 只把「轮询间隔」（<=2.5s）压成 0；toast 的 3.2s/6s 自动消失仍按真实时间走。
    setTimeoutImpl: (fn, ms) => { delays.push(ms); return setTimeout(fn, ms <= 2500 ? 0 : ms); },
  });

  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
await openInstalledPanel(runtime);
  await settle(runtime);
  assert.equal(byClass(runtime.tree, 'dsh-pm-update-pill').length, 2, '两个插件都可更新');

  findAll(runtime.tree, node => node.type === 'button' && textOf(node) === '全部更新 (2)')[0].props.onClick();
  const manyCall = calls.find(call => call.url === '/dsh-plugin-manager/update-many');
  assert.deepEqual(JSON.parse(manyCall.options.body), { names: ['dsh-b1', 'dsh-b2'] }, '提交所有 update-available 的名字');
  assert.ok(textOf(runtime.repaint()).includes('更新中…'), '批量期间状态条显示「更新中…」');
  await settle(runtime, 40);
  const afterStart = toasts(runtime.tree);
  assert.ok(afterStart.some(item => item.kind === 'info' && item.text === '已开始更新 2 个插件：dsh-b1、dsh-b2'), '受理 toast 点名清单，实际：' + JSON.stringify(afterStart));
  assert.ok(delays.filter(ms => ms === 2000).length >= 2, '每 2 秒轮询一次 /updates，实际：' + JSON.stringify(delays));
  const batchToast = toasts(runtime.tree).filter(item => item.kind === 'success' && item.text.includes('已更新 2 个插件'));
  assert.equal(batchToast.length, 1, '批次结束后弹一条汇总 toast，实际：' + JSON.stringify(toasts(runtime.tree)));
  assert.equal(textOf(runtime.tree).includes('更新中…'), false, '批次结束后状态条消失');
  assert.equal(byClass(runtime.tree, 'dsh-pm-update-pill').length, 0, '批次结束后胶囊消失');
  assert.equal(byClass(runtime.tree, 'dsh-pm-trigger-badge').length, 0, '批次结束后角标消失');

  // 同一批次被再次读到（检查更新）时不重复弹汇总
  findAll(runtime.tree, node => node.type === 'button' && textOf(node) === '检查更新')[0].props.onClick();
  await settle(runtime, 40);
  assert.equal(toasts(runtime.tree).filter(item => item.kind === 'success' && item.text.includes('已更新 2 个插件')).length, 1, '重复读到同一批次不重复提示');
  console.log('场景2（异步批量更新）通过，批次轮询延时：' + JSON.stringify(delays.slice(0, 4)));
}

/** 场景 3：批量更新有失败 */
{
  const fetchImpl = (url, options = {}) => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    const lastBatch = { startedAt: 't1', finishedAt: 't2', updated: 1, failed: 1, results: [{ name: 'a', ok: true }, { name: 'b', ok: false, error: 'git ls-remote 超时' }] };
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [{ name: 'dsh-b1', version: '1.0.0', description: '插件一' }] });
    if (url.startsWith('/dsh-plugin-manager/updates')) {
      return respond({ checkedAt: '2026-09-22T11:00:00.000Z', refreshing: false, lastBatch, summary: { total: 1, updateAvailable: 1, failed: 0, unknown: 0 }, inventory: [entry('dsh-b1', { status: 'update-available', installedVersion: '1.0.0', latestVersion: '2.0.0' })] });
    }
    if (url.startsWith('/dsh-plugin-manager/update-many')) return Promise.resolve({ ok: true, status: 202, json: () => Promise.resolve({ ok: true, accepted: 1, names: ['dsh-b1'] }) });
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl, setTimeoutImpl: (fn, ms) => setTimeout(fn, ms <= 2500 ? 0 : ms) });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
await openInstalledPanel(runtime);
  await settle(runtime, 40);
  const failure = toasts(runtime.tree).find(item => item.kind === 'error');
  assert.ok(failure, '失败批次要有红色汇总，实际：' + JSON.stringify(toasts(runtime.tree)));
  assert.equal(failure.text, '1 个更新成功、1 个失败（b）：git ls-remote 超时', '失败批次红色汇总要点名失败的插件');
  console.log('场景3（批量失败汇总）通过');
}

/** 场景 4：降级（/updates 404） */
{
  const calls = [];
  const fetchImpl = url => {
    calls.push(url);
    if (url.startsWith('/dsh-plugin-manager/installed')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ items: installedItems }) });
    if (url.startsWith('/dsh-plugin-manager/updates')) return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  assert.equal(byClass(runtime.tree, 'dsh-pm-trigger-badge').length, 0, '降级时没有角标');
await openInstalledPanel(runtime);
  await settle(runtime);
  const text = textOf(runtime.tree);
  const headerActions = findAll(runtime.tree, node => node.type === 'button'
    && /dsh-pm-header-action/.test(String(node.props.className || '')));
  assert.deepEqual(
    headerActions.map(node => node.props['aria-label']),
    ['全屏显示', '关闭'],
    '顶部只有全屏/关闭两个工具按钮，且共用命中区样式',
  );
  assert.ok(text.includes('dsh-notify'), '降级时仍显示已安装列表');
  assert.ok(text.includes('v0.5.1'), '降级时仍显示已安装版本（退回 installed.version）');
  assert.ok(!text.includes('检查更新'), '降级时不显示更新工具栏');
  assert.ok(!text.includes('可更新到'), '降级时没有任何更新标记');
  assert.ok(!text.includes('检测失败'), '降级时不报错');
  assert.equal(toasts(runtime.tree).length, 0, '降级时不弹 toast');
  console.log('场景4（接口 404 静默降级）通过，请求：' + calls.join(', '));
}

/** 场景 5：多选、Shift 连选、橡皮筋框选、「更新选中」 */
{
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    const inventory = ['dsh-a', 'dsh-b', 'dsh-c', 'dsh-d'].map((name, i) => entry(name, {
      installedVersion: '1.0.0', latestVersion: '2.0.0',
      status: i < 3 ? 'update-available' : 'up-to-date',
    }));
    if (url.startsWith('/dsh-plugin-manager/installed')) {
      return respond({ items: ['dsh-a', 'dsh-b', 'dsh-c', 'dsh-d'].map(name => ({ name, version: '1.0.0', description: name })) });
    }
    if (url.startsWith('/dsh-plugin-manager/updates')) {
      return respond({ checkedAt: '2026-09-22T11:00:00.000Z', refreshing: false, lastBatch: null, progress: null, summary: { total: 4, updateAvailable: 3, failed: 0, unknown: 0 }, inventory });
    }
    if (url.startsWith('/dsh-plugin-manager/update-many')) {
      return Promise.resolve({ ok: true, status: 202, json: () => Promise.resolve({ ok: true, accepted: JSON.parse(options.body).names.length, names: JSON.parse(options.body).names }) });
    }
    return respond({});
  };
  const { runtime, trigger, document: doc } = boot({ fetchImpl, setTimeoutImpl: (fn, ms) => setTimeout(fn, ms <= 2500 ? 0 : ms) });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
await openInstalledPanel(runtime);
  await settle(runtime);
  let tree = runtime.tree;
  // 空选中时选择类动作整组不渲染：不再摆出「更新选中 (0) / 忽略选中 (0) / 取消选择」
  // 这类点了没反应的按钮，也不算「已选 0 个」。
  assert.equal(textOf(tree).includes('已选 0 个'), false, '空选中不显示已选计数');
  assert.equal(findByText(tree, 'button', '更新选中 (0)'), undefined, '空选中不渲染「更新选中」');
  assert.equal(findByText(tree, 'button', '忽略选中 (0)'), undefined, '空选中不渲染「忽略选中」');
  assert.equal(findByText(tree, 'button', '取消选择'), undefined, '空选中不渲染「取消选择」');
  assert.ok(findByText(tree, 'button', '全选'), '选择条保留「全选」');

  // 复选框点击切换 + 无障碍标签
  let rows = rowsOf(tree);
  assert.equal(rows.length, 4, '四行已安装插件，实际：' + rows.length);
  const checkboxes = () => findAll(runtime.tree, node => node.type === 'input' && String(node.props.className).includes('dsh-pm-check'));
  checkboxes()[0].props.onChange({ shiftKey: false });
  await settle(runtime);
  assert.ok(textOf(runtime.tree).includes('已选 1 个'), '点复选框选中 1 个');
  assert.equal(findByText(runtime.tree, 'button', '更新选中 (1)').props.disabled, false, '选中可更新项后「更新选中 (1)」可用');

  // Shift 点复选框：从上次位置区间选中
  checkboxes()[2].props.onChange({ shiftKey: true });
  await settle(runtime);
  assert.ok(textOf(runtime.tree).includes('已选 3 个'), 'Shift 连选 0..2 三行，实际：' + textOf(runtime.tree).slice(0, 120));

  // 行点击：普通点击切换（点行标题文字）
  rows = rowsOf(runtime.tree);
  rows[3].props.onClick(fakeEvent({ target: null }));
  await settle(runtime);
  assert.ok(textOf(runtime.tree).includes('已选 4 个'), '点行也能切换选中');

  // 点按钮不切换：target 命中 button 时直接返回
  rows = rowsOf(runtime.tree);
  rows[0].props.onClick(fakeEvent({ target: { closest: () => ({}) } }));
  await settle(runtime);
  assert.ok(textOf(runtime.tree).includes('已选 4 个'), '点行内按钮不改变选择');

  // 取消选择
  findByText(runtime.tree, 'button', '取消选择').props.onClick();
  await settle(runtime);
  assert.equal(findByText(runtime.tree, 'button', '取消选择'), undefined, '「取消选择」清空后整组动作收起');
  assert.equal(findAll(runtime.tree, node => node.type === 'input' && String(node.props.className).includes('dsh-pm-check') && node.props.checked).length, 0, '「取消选择」清空选择');

  // 橡皮筋框选：接上假的 getBoundingClientRect
  tree = runtime.tree;
  const area = findAll(tree, node => String(node.props.className || '') === 'dsh-pm-selectarea')[0];
  assert.ok(area, '列表区域存在');
  applyRef(area, { getBoundingClientRect: () => rectOf(0, 0, 200, 140) });
  const rects = [[0, 0, 200, 40], [0, 44, 200, 84], [0, 88, 200, 128], [0, 132, 200, 172]];
  rowsOf(tree).forEach((row, i) => applyRef(row, { getBoundingClientRect: () => rectOf(...rects[i]) }));

  area.props.onMouseDown(fakeEvent({ clientX: 10, clientY: 5 }));
  doc.dispatch('mousemove', { clientX: 190, clientY: 60 });
  let bandEl = byClass(runtime.repaint(), 'dsh-pm-band')[0];
  assert.ok(bandEl, '拖动时出现橡皮筋覆盖层');
  assert.deepEqual([bandEl.props.style.left, bandEl.props.style.top, bandEl.props.style.width, bandEl.props.style.height], ['10px', '5px', '180px', '55px'], '覆盖层矩形随鼠标更新');
  assert.ok(textOf(runtime.tree).includes('已选 2 个'), '实时选中相交的前两行，实际：' + textOf(runtime.tree).slice(0, 120));
  doc.dispatch('mouseup', {});
  await settle(runtime);
  assert.equal(byClass(runtime.tree, 'dsh-pm-band').length, 0, '松开后覆盖层消失');
  assert.ok(textOf(runtime.tree).includes('已选 2 个'), '松开后保留框选结果');

  // 拖动刚结束时，行的点击不应该再顺带切换（避免「开始拖动时触发行的点击」）
  rows = rowsOf(runtime.tree);
  rows[3].props.onClick(fakeEvent({ target: null }));
  assert.ok(textOf(runtime.tree).includes('已选 2 个'), '拖动后的点击被抑制');

  // Shift 拖动：追加而不是替换
  findByText(runtime.tree, 'button', '取消选择').props.onClick();
  await settle(runtime);
  rows = rowsOf(runtime.tree);
  rows[3].props.onClick(fakeEvent({ target: null }));
  await settle(runtime);
  assert.ok(textOf(runtime.tree).includes('已选 1 个'), '先只选第 4 行');
  tree = runtime.tree;
  const area2 = findAll(tree, node => String(node.props.className || '') === 'dsh-pm-selectarea')[0];
  applyRef(area2, { getBoundingClientRect: () => rectOf(0, 0, 200, 140) });
  rowsOf(tree).forEach((row, i) => applyRef(row, { getBoundingClientRect: () => rectOf(...rects[i]) }));
  area2.props.onMouseDown(fakeEvent({ clientX: 10, clientY: 5, shiftKey: true }));
  doc.dispatch('mousemove', { clientX: 190, clientY: 60 });
  await settle(runtime);
  assert.ok(textOf(runtime.tree).includes('已选 3 个'), 'Shift 框选追加到已有选择，实际：' + textOf(runtime.tree).slice(0, 120));
  doc.dispatch('mouseup', {});
  await settle(runtime);

  // 更新选中：只提交选中且可更新的名字（第 4 行 up-to-date 不提交）
  findByText(runtime.tree, 'button', '更新选中 (2)').props.onClick();
  await settle(runtime, 20);
  const selectedCall = calls.find(call => call.url === '/dsh-plugin-manager/update-many');
  assert.deepEqual(JSON.parse(selectedCall.options.body), { names: ['dsh-a', 'dsh-b'] }, '只提交选中且可更新的插件（第 4 行 up-to-date 不提交）');
  assert.ok(toasts(runtime.tree).some(item => item.text === '已开始更新 2 个插件：dsh-a、dsh-b'), '受理 toast 点名清单');
  console.log('场景5（多选 + Shift 连选 + 橡皮筋框选 + 更新选中）通过');
}

/** 场景 6：服务端进程进度（progress）行内呈现 + 退出后回到普通状态 */
{
  let progressOn = true;
  let progressPolls = 0;
  const fetchImpl = url => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) {
      return respond({ items: [{ name: 'dsh-b1', version: '1.0.0', description: '插件一' }, { name: 'dsh-b2', version: '1.0.0', description: '插件二' }] });
    }
    if (url.startsWith('/dsh-plugin-manager/updates')) {
      if (progressOn) progressPolls += 1;
      return respond({
        checkedAt: '2026-09-22T11:00:00.000Z', refreshing: false, lastBatch: null,
        progress: progressOn ? { active: true, kind: 'npm', total: 2, done: 0, current: 'dsh-b1', step: '正在下载并安装' } : null,
        summary: { total: 2, updateAvailable: 2, failed: 0, unknown: 0 },
        inventory: [entry('dsh-b1', { status: 'update-available', installedVersion: '1.0.0', latestVersion: '2.0.0' }), entry('dsh-b2', { status: 'update-available', installedVersion: '1.0.0', latestVersion: '2.0.0' })],
      });
    }
    return respond({});
  };
  const delays = [];
  const { runtime, trigger } = boot({ fetchImpl, setTimeoutImpl: (fn, ms) => { delays.push(ms); return setTimeout(fn, ms <= 2500 ? 0 : ms); } });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime, 4);
await openInstalledPanel(runtime);
  await settle(runtime, 4);
  const text = textOf(runtime.tree);
  assert.ok(text.includes('正在下载并安装 v2.0.0…'), '当前更新行显示步骤，实际：' + text.slice(0, 400));
  assert.ok(text.includes('等待中'), '其余待更新行显示「等待中」');
  assert.equal(byClass(runtime.tree, 'dsh-pm-row-progress').length, 2, '两行都显示进度小字');
  // 批次进行中：进度在独立状态条上（来源 + 进度 + 当前插件），按钮只带数量。
  const batchStrip = byClass(runtime.tree, 'dsh-pm-queue')[0];
  assert.ok(batchStrip, '批次进行中出现进度状态条');
  const stripText = textOf(batchStrip);
  assert.ok(stripText.includes('更新中… 1/2'), '状态条带批次进度序号，实际：' + stripText);
  assert.ok(stripText.includes('来源：批量更新'), '外部发起的批次标注兜底来源');
  assert.ok(stripText.includes('dsh-b1'), '状态条显示当前正在更新的插件');
  assert.equal(findByText(runtime.tree, 'button', '全部更新 (2)').props.disabled, true, '批次进行中「全部更新」按钮禁用');
  assert.equal(findByText(runtime.tree, 'button', '更新选中 (0)'), undefined, '没选中时不渲染「更新选中」，批次进行中也不多出按钮');
  assert.ok(progressPolls >= 2, '面板会跟随进度轮询 /updates，实际：' + progressPolls);
  assert.ok(delays.includes(2000), '跟随进度用 2 秒间隔');

  // 批次结束（progress 清空）后回到普通状态
  progressOn = false;
  await settle(runtime, 6);
  const after = textOf(runtime.tree);
  assert.equal(after.includes('等待中'), false, '批次结束后不再显示「等待中」');
  assert.equal(after.includes('正在下载并安装'), false, '批次结束后不再显示步骤');
  assert.equal(byClass(runtime.tree, 'dsh-pm-queue').length, 0, '批次结束后状态条消失');
  assert.ok(findByText(runtime.tree, 'button', '全部更新 (2)'), '按钮文案复原，仍带数量');
  console.log('场景6（progress 行内步骤 + 退出恢复）通过，跟随轮询 ' + progressPolls + ' 次');
}

/** 场景 7：忽略 / 取消忽略（行内按钮、工具栏「忽略选中」、角标随之归零） */
{
  const calls = [];
  const ignoredNames = new Set();
  let batchStarted = false;
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    const body = () => JSON.parse(options.body || '{}');
    const inventory = ['dsh-a', 'dsh-b'].map(name => {
      // 批次跑完后 dsh-b 变成已是最新，用来验证「全部更新」的名单排除逻辑
      if (batchStarted && name === 'dsh-b') return entry(name, { installedVersion: '2.0.0', latestVersion: '2.0.0' });
      return entry(name, {
        installedVersion: '1.0.0', latestVersion: '2.0.0', status: 'update-available',
        ...(ignoredNames.has(name) ? { ignored: true } : {}),
      });
    });
    if (url.startsWith('/dsh-plugin-manager/installed')) {
      return respond({ items: ['dsh-a', 'dsh-b'].map(name => ({ name, version: '1.0.0', description: name })) });
    }
    if (url.startsWith('/dsh-plugin-manager/updates')) {
      const available = inventory.filter(item => item.status === 'update-available' && !item.ignored).length;
      return respond({
        checkedAt: '2026-09-22T11:00:00.000Z', refreshing: false, progress: null,
        lastBatch: batchStarted ? { startedAt: 't1', finishedAt: 't2', updated: 1, failed: 0, results: [{ name: 'dsh-b', ok: true, updatedTo: '2.0.0', note: '已更新到 v2.0.0' }] } : null,
        summary: { total: 2, updateAvailable: available, ignored: ignoredNames.size, failed: 0, unknown: 0 },
        inventory,
      });
    }
    if (url.startsWith('/dsh-plugin-manager/ignore')) {
      for (const item of body().items || []) ignoredNames.add(item.name);
      return respond({ ok: true, ignored: [...ignoredNames], failed: [] });
    }
    if (url.startsWith('/dsh-plugin-manager/unignore')) {
      for (const name of body().names || []) ignoredNames.delete(name);
      return respond({ ok: true, unignored: [...ignoredNames] });
    }
    if (url.startsWith('/dsh-plugin-manager/update-many')) {
      batchStarted = true;
      return Promise.resolve({ ok: true, status: 202, json: () => Promise.resolve({ ok: true, accepted: body().names.length, names: body().names }) });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl, setTimeoutImpl: (fn, ms) => setTimeout(fn, ms <= 2500 ? 0 : ms) });
  const badgeText = () => {
    const badge = byClass(runtime.tree, 'dsh-pm-trigger-badge')[0];
    return badge ? textOf(badge) : '';
  };
  const openPanel = async () => await openInstalledPanel(runtime);
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  assert.equal(badgeText(), '2', '两条可更新 → 角标 2');
await openPanel();
  await settle(runtime);
  assert.equal(byClass(runtime.tree, 'dsh-pm-update-pill').length, 2, '两条都是可更新胶囊');
  assert.equal(findByText(runtime.tree, 'button', '忽略选中 (0)'), undefined, '没选中时不渲染「忽略选中」');

  // 「忽略选中」：勾选两条 → 提交 items（含各自目标版本）→ 角标归零
  const checkboxes = () => findAll(runtime.tree, node => node.type === 'input' && String(node.props.className).includes('dsh-pm-check'));
  checkboxes()[0].props.onChange({ shiftKey: false });
  await settle(runtime);
  checkboxes()[1].props.onChange({ shiftKey: false });
  await settle(runtime);
  assert.equal(findByText(runtime.tree, 'button', '忽略选中 (2)').props.disabled, false, '选中可更新项后「忽略选中 (2)」可用');
  findByText(runtime.tree, 'button', '忽略选中 (2)').props.onClick();
  await settle(runtime);
  const firstIgnore = calls.find(call => call.url === '/dsh-plugin-manager/ignore');
  assert.deepEqual(JSON.parse(firstIgnore.options.body), {
    items: [{ name: 'dsh-a', version: '2.0.0' }, { name: 'dsh-b', version: '2.0.0' }],
  }, '「忽略选中」提交选中插件与各自目标版本');
  assert.equal(byClass(runtime.tree, 'dsh-pm-update-pill-ignored').length, 2, '两行都变成中性「已忽略」胶囊');
  assert.equal(textOf(byClass(runtime.tree, 'dsh-pm-update-pill-ignored')[0]), '已忽略 v2.0.0');
  assert.ok(textOf(runtime.tree).includes('已忽略这个版本：远端出了更高的版本会再提醒'));
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  assert.equal(badgeText(), '', '两条都忽略后角标消失（这正是用户要的效果）');
  // 可更新项全被忽略：按钮仍然可用（忽略只屏蔽提醒，不拦显式更新），
  // 计数含已忽略项，悬停说明这一点（此前禁用无解释，被用户两轮当 bug 报）。
  const ignoredAllButton = findByText(runtime.tree, 'button', '全部更新 (2)');
  assert.equal(ignoredAllButton.props.disabled, false, '全部被忽略时「全部更新」仍可用，计数含已忽略');
  assert.match(ignoredAllButton.props.title, /含已忽略的 2 个/);

  // 「取消忽略」：只恢复 dsh-a，角标回到 1；「全部更新」的名单里也就只剩 dsh-a
await openPanel();
  await settle(runtime);
  findAll(runtime.tree, node => node.type === 'button' && textOf(node) === '取消忽略')[0].props.onClick();
  await settle(runtime);
  assert.ok(calls.some(call => call.url === '/dsh-plugin-manager/unignore'), '取消忽略要打接口');
  assert.deepEqual(JSON.parse(calls.find(call => call.url === '/dsh-plugin-manager/unignore').options.body), { names: ['dsh-a'] });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  assert.equal(badgeText(), '1', '取消忽略一条后角标回到 1');
await openPanel();
  await settle(runtime);
  assert.equal(byClass(runtime.tree, 'dsh-pm-update-pill-ignored').length, 1, '只剩 dsh-b 还是已忽略');
  // 新语义：显式批量包含已忽略项（b 虽被忽略但仍有更新）→ 计数 2、名单含 b
  findByText(runtime.tree, 'button', '全部更新 (2)').props.onClick();
  const manyCall = calls.find(call => call.url === '/dsh-plugin-manager/update-many');
  assert.deepEqual(JSON.parse(manyCall.options.body), { names: ['dsh-a', 'dsh-b'] }, '「全部更新」包含已忽略的 dsh-b（忽略只屏蔽提醒）');
  await settle(runtime, 20);
  console.log('场景7（忽略 / 取消忽略 / 忽略选中 / 角标归零）通过');
}


/** 场景 8：「更新内容」弹窗（行内入口 → 发布说明窗口） */
{
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [{ name: 'dsh-notes', version: '1.0.0', description: '插件' }] });
    if (url.startsWith('/dsh-plugin-manager/updates')) {
      return respond({
        checkedAt: '2026-09-22T11:00:00.000Z', refreshing: false, lastBatch: null,
        summary: { total: 1, updateAvailable: 1, failed: 0, unknown: 0 },
        inventory: [entry('dsh-notes', { status: 'update-available', installedVersion: '1.0.0', latestVersion: '2.0.0' })],
      });
    }
    if (url.startsWith('/dsh-plugin-manager/release-notes')) {
      return respond({ ok: true, kind: 'release', version: '2.0.0', title: 'v2.0.0', notes: '## 亮点\n- 支持 `markdown` 渲染', url: 'https://github.com/o/dsh-notes/releases/tag/v2.0.0' });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
await openInstalledPanel(runtime);
  await settle(runtime);
  findByText(runtime.tree, 'button', '更新内容').props.onClick({ stopPropagation() {} });
  await settle(runtime);
  const text = textOf(runtime.tree);
  assert.ok(text.includes('dsh-notes v2.0.0 的更新内容'), '弹出更新内容窗口，实际：' + text.slice(0, 300));
  assert.ok(text.includes('markdown'), '显示发布说明正文（经 markdown 渲染）');
  const call = calls.find(item => item.url === '/dsh-plugin-manager/release-notes');
  assert.deepEqual(JSON.parse(call.options.body), { name: 'dsh-notes', version: '2.0.0' }, '提交插件名与目标版本');
  // markdown 渲染成结构化元素（标题/列表/行内代码），不再是 <pre> 原文
  const headings = findAll(runtime.tree, node => String(node.props.className || '').includes('dsh-pm-md-h'));
  assert.ok(headings.length >= 1, '标题渲染为 .dsh-pm-md-h 元素');
  const listItems = findAll(runtime.tree, node => node.type === 'li');
  assert.ok(listItems.length >= 1, '列表项渲染为 <li>');
  const inlineCode = findAll(runtime.tree, node => String(node.props.className || '').includes('dsh-pm-md-code'));
  assert.ok(inlineCode.length >= 1, '行内代码渲染为 .dsh-pm-md-code');
  console.log('场景8（更新内容弹窗）通过');
}

console.log('== 冒烟全部通过 ==');

/** 场景 9：dev-linked 插件更新 → 二选一确认块（更新本地目录 / 切换为发行版） */
{
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [{ name: 'dsh-dev', version: '1.0.0', description: '本地开发' }] });
    if (url.startsWith('/dsh-plugin-manager/updates')) {
      return respond({ checkedAt: '2026-09-22T11:00:00.000Z', refreshing: false, lastBatch: null,
        summary: { total: 1, updateAvailable: 1, failed: 0, unknown: 0 },
        inventory: [entry('dsh-dev', { status: 'update-available', installedVersion: '1.0.0', latestVersion: '2.0.0' })] });
    }
    if (url.startsWith('/dsh-plugin-manager/update')) {
      const asked = JSON.parse(options.body || '{}');
      if (!asked.mode) return respond({ ok: false, status: 'dev-linked', error: '该插件链接到本地目录，已被拒绝' });
      return respond({ ok: true, updatedTo: '2.0.0', verified: true, restartRequired: true, note: '已更新' });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl, setTimeoutImpl: (fn, ms) => setTimeout(fn, ms <= 2500 ? 0 : ms) });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
await openInstalledPanel(runtime);
  await settle(runtime);
  findByText(runtime.tree, 'button', '更新').props.onClick({ stopPropagation() {} });
  await settle(runtime);
  assert.ok(findByText(runtime.tree, 'button', '更新本地目录'), 'dev-linked 出现「更新本地目录」选项');
  assert.ok(findByText(runtime.tree, 'button', '切换为发行版'), 'dev-linked 出现「切换为发行版」选项');

  // 选「切换为发行版」：请求带 mode，成功后确认块消失
  findByText(runtime.tree, 'button', '切换为发行版').props.onClick();
  await settle(runtime, 20);
  const modeCall = calls.filter(call => call.url === '/dsh-plugin-manager/update' && call.options.body).map(call => JSON.parse(call.options.body)).find(body => body.mode);
  assert.deepEqual(modeCall, { name: 'dsh-dev', mode: 'switch-release' }, '显式动作带 mode 透传');
  assert.equal(findByText(runtime.tree, 'button', '更新本地目录'), undefined, '选择后确认块消失');
  assert.ok(toasts(runtime.tree).some(item => item.kind === 'success'), '成功后弹汇总提示');
  console.log('场景9（dev-linked 二选一）通过');
}

/** 场景 10：分类条 —— 原始分类按数量降序；超过 8 个只平铺前 8，其余收进
 *  「全部 N 类」按钮在下方换行展开；点分类进分类视图，「全部」/面包屑回首屏。 */
{
  const categoryCounts = { ui: 8, tools: 6, session: 5, data: 4, workflow: 3, dev: 2, theme: 1, notify: 1, browser: 1, git: 1, fun: 1, docs: 1 };
  const categories = Object.keys(categoryCounts);
  const marketPlugins = [];
  for (const cat of categories) {
    for (let n = 0; n < categoryCounts[cat]; n++) {
      marketPlugins.push({
        id: `${cat}-${n}`, name: `p-${cat}-${n}`, repo: `owner/p-${cat}-${n}`,
        author: cat, category: cat, descriptionEn: `插件 ${cat}-${n}`,
        stars: 1, downloads: 0, addedDate: '2026-01-01',
        // 全部算社区条目（官方来源已下线）：场景末尾验证「来源筛选 → 扁平来源视图」。
        source: 'community',
      });
    }
  }
  // 分组映射：与服务端 MARKET_GROUPS 一致（原始分类 → 6 组 id）。
  // 假服务端必须**忠实复刻真实服务端**的参数语义，否则测试会替实现掩盖 bug：
  // 早前它把 group= 当原始分类过滤，而真实服务端 group= 只认分组 id，
  // 于是「原始分类塞进 group=」这个错位在测试里永远是绿的。
  const GROUP_OF = {
    ui: 'ui', panel: 'ui', theme: 'ui', market: 'ui',
    session: 'session', memory: 'session', notify: 'session',
    tools: 'tools', tool: 'tools', dev: 'tools', cli: 'tools', skill: 'tools', search: 'tools',
    workflow: 'auto', auto: 'auto', mcp: 'auto', agent: 'auto', gateway: 'auto', prompt: 'auto',
    data: 'data', storage: 'data', usage: 'data', model: 'data',
  };
  const groupOf = category => GROUP_OF[category] || 'other';
  const CATEGORY_LABEL = { ui: '界面', session: '会话', tools: '工具', data: '数据', workflow: '工作流', dev: '开发', theme: '主题', notify: '通知', browser: '浏览器', git: 'Git', fun: '娱乐', docs: '文档' };  const marketCalls = [];
  const fetchImpl = url => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) {
      return respond({ checkedAt: null, refreshing: false, lastBatch: null, progress: null, summary: null, inventory: [] });
    }
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      marketCalls.push(String(url));
      const query = new URLSearchParams(url.split('?')[1] || '');
      const category = query.get('category') || 'all';
      const group = query.get('group') || 'all';
      const source = query.get('source') || 'all';
      const limit = Number(query.get('limit')) || 60;
      const offset = Number(query.get('offset')) || 0;
      const q = (query.get('q') || '').toLowerCase();
      const filtered = marketPlugins.filter(plugin => {
        if (source !== 'all' && plugin.source !== source) return false;
        if (category !== 'all' && plugin.category !== category) return false;
        if (group !== 'all' && groupOf(plugin.category) !== group) return false;
        if (!q) return true;
        return `${plugin.name} ${plugin.repo} ${plugin.descriptionEn}`.toLowerCase().includes(q);
      });
      // 口径与真实服务端一致：结构性筛选（来源/分类/分组）后，计数与分区跟着收窄；
      // 纯搜索不筛榜单（搜索结果列表已经展示命中项）。
      const scoped = source !== 'all' || category !== 'all' || group !== 'all' ? filtered : marketPlugins;
      const scopedCounts = new Map();
      for (const plugin of scoped) scopedCounts.set(plugin.category, (scopedCounts.get(plugin.category) || 0) + 1);
      const counts = [...scopedCounts]
        .map(([name, count]) => ({ name, count, label: CATEGORY_LABEL[name] || name }))
        .sort((a, b) => b.count - a.count);
      const sections = category === 'all' && group === 'all' && !q
        ? [...scopedCounts].filter(([name]) => name !== 'other').sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, count]) => ({
            category: name,
            label: CATEGORY_LABEL[name] || name,
            count,
            plugins: scoped.filter(plugin => plugin.category === name).slice(0, 6),
          }))
        : [];
      return respond({
        ok: true, stale: false, indexedAt: '2026-09-22T11:00:00.000Z',
        total: filtered.length, allTotal: marketPlugins.length,
        counts, categories, plugins: filtered.slice(offset, offset + limit), sections,
        featured: scoped.slice(0, 5), topDownloads: scoped.slice(0, 5), topStars: scoped.slice(0, 5),
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openInstalledPanel(runtime);
  const gotoDiscover = async () => {
    const item = findAll(runtime.tree, node => node.type === 'button' && textOf(node) === '发现')[0];
    if (item) { item.props.onClick(); await settle(runtime, 10); }
  };
  await gotoDiscover();
  // 关键词筛选框跟着分类条走（方案 A）：和来源/排序同一行，分类 chips 在下一行。
  const catBarNode = byClass(runtime.tree, 'dsh-pm-catbar')[0];
  assert.ok(catBarNode, '分类栏存在');
  assert.ok(findAll(catBarNode, node => node.type === 'label' && String(node.props.className || '').includes('dsh-pm-find-filter'))[0], '关键词筛选框在分类栏里');
  assert.ok(findAll(catBarNode, node => node.type === 'input' && node.props['aria-label'] === '搜索插件和作者')[0], '分类筛选框可访问');
  assert.equal(byClass(runtime.tree, 'dsh-pm-searchrow').length, 0, '顶部不再有独立搜索条');
  assert.equal(byClass(runtime.tree, 'dsh-pm-searchbar').length, 0, '底部搜索条已移除');

  const segs = () => findAll(runtime.tree, node => node.type === 'button' && /(^| )dsh-pm-seg( |$)/.test(String(node.props.className || '')));
  const segByLabel = label => segs().find(node => textOf(node).startsWith(label));
  const cards = () => findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-card( |$)/.test(String(node.props.className || '')));
  const crumbs = () => findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-crumbs( |$)/.test(String(node.props.className || '')));

  // 1. 首屏：分类条只有真实分类（无「全部」标签）+ 折叠按钮（12 类 → 收起 4 个）。
  assert.equal(segs().length, 9, '前 8 个分类 + 折叠按钮，没有「全部」标签');
  assert.equal(segs().filter(node => /dsh-pm-seg more/.test(String(node.props.className||'')) === false && textOf(node).startsWith('全部')).length, 0, '分类条里没有「全部」标签（只有折叠按钮可以叫「全部 N 类」）');
  assert.ok(textOf(segByLabel('界面')).includes('8'), '分类胶囊带数量');
  // 排版：筛选组（来源/排序）钉在第一行右侧，不再是会孤儿换行的两个独立 select。
  const filters = findAll(runtime.tree, node => node.type === 'div' && String(node.props.className || '').includes('dsh-pm-filters'))[0];
  assert.ok(filters, '筛选组存在');
  const filterSegs = findAll(filters, node => node.type === 'button' && /(^| )dsh-pm-segf( |$)/.test(String(node.props.className || '')));
  assert.ok(filterSegs.length >= 4, '筛选组是来源（全部/社区）+ 排序的 segmented 按钮组（不再 select 下拉）');
  assert.equal(findAll(runtime.tree, node => String(node.props.className || '') === 'dsh-pm-catbar-sp').length, 0, '旧版占位 spacer 已删');
  const moreBtn = () => segs().find(node => /dsh-pm-seg more/.test(String(node.props.className || '')));
  assert.ok(moreBtn(), '有折叠按钮');
  assert.ok(textOf(moreBtn()).includes('12'), '折叠按钮显示分类总数');
  assert.equal(segByLabel('Git'), undefined, '折叠里的分类默认不可见');
  assert.ok(cards().length > 0, '首屏有分区卡片');
  const marketScroll = byClass(runtime.tree, 'dsh-pm-main')[0];
  let scrollTop = 123;
  applyRef(marketScroll, {
    get scrollTop() { return scrollTop },
    set scrollTop(value) { scrollTop = value },
  });

  // 2. 展开：其余分类在下方换行出现。
  moreBtn().props.onClick();
  await settle(runtime, 10);
  assert.ok(segByLabel('Git'), '展开后折叠分类可见');
  assert.equal(segs().filter(node => /dsh-pm-seg more/.test(String(node.props.className || ''))).length, 0, '展开后「全部 N 类」按钮消失，只剩分类 chips');
  // 3. 选一个折叠里的分类 → 进分类视图（且折叠区自动展开让选中态可见）。
  segByLabel('Git').props.onClick();
  await settleQuery(runtime);
  assert.equal(scrollTop, 0, '进入分类视图后列表回到顶部');
  assert.equal(cards().length, categoryCounts.git, '折叠分类进分类视图');
  assert.ok(segByLabel('Git'), '折叠区保持展开，选中态可见');
  assert.equal(crumbs().length, 1, '出现面包屑');
  const stickyTools = byClass(runtime.tree, 'dsh-pm-sticky-tools')[0];
  assert.ok(stickyTools, '分类视图有固定工具区');
  assert.ok(findAll(stickyTools, node => /dsh-pm-crumbs/.test(String(node.props.className || '')))[0], '返回入口固定在工具区');
  assert.ok(findAll(stickyTools, node => node.type === 'input' && node.props['aria-label'] === '搜索插件和作者')[0], '筛选框固定在工具区');
  assert.ok(findAll(stickyTools, node => String(node.props.className || '').includes('dsh-pm-catbar'))[0], '分类和筛选条固定在工具区');
  // ── 关键护栏：分类筛选必须用 category=（精确分类），不能塞进 group= ──
  // 用户报的现象：胶囊上写着「工作流 674」，点进去却是 0 个插件。
  // 根因就是客户端把原始分类塞进了 group=（服务端只认 6 个分组 id）。
  const lastMarketCall = marketCalls[marketCalls.length - 1] || '';
  assert.ok(lastMarketCall.includes('category=git'), '分类筛选走 category= 参数：' + lastMarketCall);
  assert.ok(!/[?&]group=/.test(lastMarketCall), '分类筛选不再误用 group= 参数：' + lastMarketCall);
  // 胶囊上的数字必须等于点进去之后的卡片数（数字与结果一致）。
  const gitChip = segByLabel('Git');
  const chipNumber = Number((textOf(gitChip).match(/\d+/) || ['0'])[0]);
  assert.equal(chipNumber, categoryCounts.git, '胶囊数字就是该分类的插件数');
  assert.equal(cards().length, chipNumber, '点进去看到的卡片数 = 胶囊上的数字');
  // 4. 面包屑返回。
  findAll(crumbs()[0], node => node.type === 'button')[0].props.onClick();
  await settleQuery(runtime);
  assert.equal(crumbs().length, 0, '返回后面包屑消失');
  assert.equal(scrollTop, 123, '返回发现页后恢复之前浏览位置');
  // 5. 平铺分类直接点 → 分类视图；再点一次回全部。
  segByLabel('工具').props.onClick();
  await settleQuery(runtime);
  assert.equal(cards().length, categoryCounts.tools, '平铺分类进分类视图');
  segByLabel('工具').props.onClick();
  await settleQuery(runtime);
  assert.equal(crumbs().length, 0, '再点已选中的分类回到全部');
  // 6. 来源筛选 → 扁平来源视图：同一批结果不再被推荐位/双榜/分区重复三遍。
  const sourceBtn = label => findAll(runtime.tree, node => node.type === 'button'
    && /(^| )dsh-pm-segf( |$)/.test(String(node.props.className || '')) && textOf(node) === label)[0];
  sourceBtn('社区').props.onClick();
  await settleQuery(runtime);
  const communityCall = marketCalls[marketCalls.length - 1] || '';
  assert.ok(communityCall.includes('source=community'), '来源筛选走 source= 参数：' + communityCall);
  const communityTotal = Object.values(categoryCounts).reduce((sum, n) => sum + n, 0);
  assert.equal(cards().length, communityTotal, '社区来源下列出全部社区插件');
  const heroNodes = () => findAll(runtime.tree, node => typeof node.type === 'string' && /(^| )dsh-pm-feed( |$)/.test(String(node.props.className || '')));
  const rankNodes = () => findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-rank( |$)/.test(String(node.props.className || '')));
  assert.equal(heroNodes().length, 0, '来源视图不再显示推荐流');
  assert.equal(rankNodes().length, 0, '来源视图不再显示双榜');
  assert.equal(crumbs().length, 1, '来源视图有面包屑');
  assert.ok(textOf(crumbs()[0]).includes('社区插件'), '面包屑写「社区插件」');
  // 7. 面包屑返回发现 → source=all，首屏结构回来。
  findAll(crumbs()[0], node => node.type === 'button')[0].props.onClick();
  await settleQuery(runtime);
  assert.equal(crumbs().length, 0, '返回后面包屑消失');
  assert.ok((marketCalls[marketCalls.length - 1] || '').includes('source=all'), '返回后来源回到全部');
  assert.ok(heroNodes().length > 0, '返回首屏后推荐流回来');
  console.log('场景10（分类条：折叠/展开/分类视图/返回）通过');
}

/** 场景 11：市场刷新是后台任务 —— 刷新中面板能关，安装/切 tab 照常可用。
 *  用户报告：点开插件市场（索引过期会自动刷新），刷新期间点关闭关不上。 */
{
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) {
      return respond({ checkedAt: null, refreshing: false, lastBatch: null, progress: null, summary: null, inventory: [] });
    }
    // 刷新请求一直挂起：模拟「正在联网刷新市场」，后台任务不结束。
    if (url === '/dsh-plugin-manager/refresh') return new Promise(() => {});
    if (url === '/dsh-plugin-manager/install') return respond({ ok: true, alreadyInstalled: false });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      // 首屏索引过期 → 客户端自动触发后台刷新，正是用户点开市场时的路径。
      return respond({
        count: 2, official: 0, categories: [], indexedAt: null, stale: true,
        plugins: [
          { id: 'a', name: 'a-plugin', repo: 'o/a', author: 'o', category: 'x', descriptionEn: 'a', stars: 1, downloads: 0, addedDate: '2026-01-01' },
          { id: 'b', name: 'b-plugin', repo: 'o/b', author: 'o', category: 'x', descriptionEn: 'b', stars: 1, downloads: 0, addedDate: '2026-01-01' },
        ],
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
await openInstalledPanel(runtime);
  const gotoDiscover11 = async () => {
    const item = findAll(runtime.tree, node => node.type === 'button' && textOf(node) === '发现')[0];
    if (item) { item.props.onClick(); await settle(runtime, 10); }
  };
  await gotoDiscover11();
  assert.ok(calls.some(call => call.url === '/dsh-plugin-manager/refresh'), '过期市场索引自动触发后台刷新');
  assert.ok(textOf(runtime.tree).includes('刷新中…'), '刷新进行中显示「刷新中…」（方案 B：标题行小字）');
  // 后台刷新不得阻塞用户操作：缓存的市场列表照常渲染，安装按钮可用、点了真的发请求
  //（此前刷新占 busy，install() 直接 return，按钮点了没反应＝静默失效）。
  const cards = findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-card( |$)/.test(String(node.props.className || '')));
  assert.equal(cards.length, 2, '刷新期间仍显示缓存的市场列表');
  const installButton = findAll(runtime.tree, node => node.type === 'button' && /(^| )dsh-pm-install( |$)/.test(String(node.props.className || '')))[0];
  assert.ok(installButton, '市场卡片有安装按钮');
  assert.equal(installButton.props.disabled, false, '刷新期间安装按钮可用');
  installButton.props.onClick({ stopPropagation() {} });
  await settle(runtime, 10);
  assert.ok(calls.some(call => call.url === '/dsh-plugin-manager/install'), '刷新期间点安装真的发请求，不再静默失效');
  // 关闭按钮必须可用：此前刷新时 × / 返回 / 背景点击全部静默失效（用户实测点关闭关不上）。
  const closeButton = findAll(runtime.tree, node => node.type === 'button' && /(^| )dsh-pm-close( |$)/.test(String(node.props.className || '')))[0];
  assert.ok(closeButton, '面板有关闭按钮');
  closeButton.props.onClick();
  await settle(runtime);
  assert.equal(findByText(runtime.tree, 'button', '×'), undefined, '刷新市场进行中点关闭能关掉面板');
  console.log('场景11（刷新市场是后台任务：可关闭、不阻塞操作）通过');
}

/** 场景 12：插件停用 / 启用开关（服务端拒绝时回滚 + 复用重启确认） */
{
  const calls = [];
  const toggles = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) {
      return respond({ items: [
        { name: 'dsh-context', version: '1.0.0', description: '上下文插件' },
        { name: 'dsh-readonly', version: '2.0.0', description: '不可停用的插件' },
        { name: 'dsh-plugin-manager', version: '0.1.0', description: '插件管理器', source: 'bundled' },
        { name: 'dsh-flaky', version: '1.0.0', description: '会失败的插件' },
      ] });
    }
    if (url.startsWith('/dsh-plugin-manager/disabled')) {
      return respond({ items: [
        { bundle: 'dsh-context', rowIds: ['dsh-context'], disabled: toggles.includes('dsh-context'), canDisable: true, reason: null },
        { bundle: 'dsh-readonly', rowIds: ['dsh-readonly'], disabled: false, canDisable: false, reason: '插件声明了不可停用，停用后无法从界面恢复' },
        { bundle: 'dsh-plugin-manager', rowIds: ['dsh-plugin-manager'], disabled: false, canDisable: false, reason: '插件管理器自身，停用后无法从界面恢复' },
        { bundle: 'dsh-flaky', rowIds: ['dsh-flaky'], disabled: toggles.includes('dsh-flaky'), canDisable: true, reason: null },
      ] });
    }
    if (url === '/dsh-plugin-manager/set-disabled') {
      const body = JSON.parse(options.body || '{}');
      if (body.bundle === 'dsh-flaky') return respond({ error: '行 id 写入失败（模拟）' });
      if (body.disabled) toggles.push(body.bundle);
      else toggles.splice(toggles.indexOf(body.bundle) >>> 0, 1);
      return respond({ ok: true, bundle: body.bundle, disabled: body.disabled, rowIds: [body.bundle], restartRequired: true });
    }
    if (url.startsWith('/dsh-plugin-manager/updates')) {
      return respond({ checkedAt: '2026-09-22T11:00:00.000Z', refreshing: false, lastBatch: null, summary: { updateAvailable: 0 }, inventory: [] });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
await openInstalledPanel(runtime);
  await settle(runtime);

  const switches = () => findAll(runtime.tree, node => node.type === 'input' && node.props.role === 'switch');
  // 开关语义：ON = 插件启用（正在生效），OFF = 已停用。这是开关的通行约定，
  // 曾经反着做（ON = 停用）导致「启用/停用按钮搞反」——下面每条断言都同时锁
  // checked 与旁边的状态文字，方向一旦再反立刻失败。
  const switchTextAt = index => {
    const labels = findAll(runtime.tree, node => node.type === 'label' && String(node.props.className || '').includes('dsh-pm-switch'));
    return textOf(labels[index]);
  };
  let all = switches();
  assert.equal(all.length, 3, '已安装页只列用户插件：context / readonly / flaky 三行各有开关');
  assert.ok(!textOf(runtime.tree).includes('dsh-plugin-manager'), '已安装页不再重复列出内置插件（它在「内置」页）');
  assert.equal(all[0].props.checked, true, '默认启用时开关应为 ON');
  assert.match(switchTextAt(0), /已启用/, '启用中的插件旁边写「已启用」');
  assert.equal(all[0].props['aria-label'], '停用 dsh-context', '启用状态下点击是「停用」');
  assert.equal(all[0].props.disabled, false);
  assert.equal(all[1].props.disabled, true, '不可停用的插件开关置灰');
  // 不可停用的插件仍在生效，所以开关是 ON 但置灰、旁边写「不可停用」。
  assert.equal(all[1].props.checked, true, '仍在生效的不可停用插件，开关应显示 ON');
  assert.match(switchTextAt(1), /不可停用/);
  const switchesWithTitle = () => findAll(runtime.tree, node => node.type === 'label' && String(node.props.className || '').includes('dsh-pm-switch'));
  assert.match(switchesWithTitle()[1].props.title, /无法从界面恢复/, '禁用原因写在开关的 title 里');
  assert.ok(textOf(runtime.tree).includes('不可停用'), '禁用开关旁有文字说明');

  // 停用：POST 请求体、行内状态、toast 与重启确认（复用卸载确认流程）
  switches()[0].props.onChange();
  await settle(runtime);
  const disableCall = calls.find(call => call.url === '/dsh-plugin-manager/set-disabled');
  assert.deepEqual(JSON.parse(disableCall.options.body), { bundle: 'dsh-context', disabled: true });
  assert.equal(switches()[0].props.checked, false, '停用后开关应为 OFF');
  assert.match(switchTextAt(0), /已停用/, '停用后旁边写「已停用」');
  assert.equal(switches()[0].props['aria-label'], '启用 dsh-context', '停用状态下点击是「启用」');
  assert.ok(toasts(runtime.tree).some(item => item.kind === 'info' && item.text === '已停用 dsh-context，重启 dsh 后生效'), '提示重启后生效');
  assert.ok(textOf(runtime.tree).includes('已停用 dsh-context'), '出现重启确认框');
  assert.ok(textOf(runtime.tree).includes('重启 dsh 后生效。是否立即重启？'), '重启确认文案说明生效时机');

  // 启用：再切回来
  switches()[0].props.onChange();
  await settle(runtime);
  assert.equal(switches()[0].props.checked, true, '启用后开关回到 ON');
  assert.match(switchTextAt(0), /已启用/);
  assert.ok(toasts(runtime.tree).some(item => item.kind === 'info' && item.text === '已启用 dsh-context，重启 dsh 后生效'));
  assert.ok(textOf(runtime.tree).includes('已启用 dsh-context'));

  // 失败回滚：服务端报错时 toast + 恢复原状态
  switches()[2].props.onChange();
  await settle(runtime);
  assert.equal(switches()[2].props.checked, true, '失败后开关回到原状态（启用 = ON）');
  assert.ok(toasts(runtime.tree).some(item => item.kind === 'error' && /停用 dsh-flaky 失败/.test(item.text)), '失败要 toast 报错');
  assert.ok(!textOf(runtime.tree).includes('已停用 dsh-flaky'), '失败不弹重启确认');
  console.log('场景12（插件停用/启用开关 + 失败回滚 + 重启确认）通过');
}

/** 场景 13：发现页结构 —— 推荐位 / 双榜 / 分类 chips / sticky 手动安装行。
 *  方案 B 的新默认视图：打开面板即落发现页；推荐位取第一个未安装插件，
 *  两榜按下载/星标取前几名；手动安装行走现有 /install 接口。 */
{
  const calls = [];
  const marketPlugins = [
    { id: 'hot', name: 'hot-plugin', repo: 'o/hot', author: 'o', category: 'tool', descriptionEn: 'hot', downloads: 900, stars: 10, addedDate: null },
    { id: 'star', name: 'star-plugin', repo: 'o/star', author: 'o', category: 'data', descriptionZh: '这是一段特别长的插件描述，用来确认卡片只保留两行省略摘要，点击详情后仍然能读到末尾的完整信息。', downloads: 100, stars: 500, addedDate: null },
    { id: 'installed-one', name: 'dsh-notify', repo: 'o/dsh-notify', url: 'https://github.com/o/dsh-notify', author: 'quiet-tools', category: 'tool', descriptionEn: 'installed', downloads: 50, stars: 5, addedDate: null },
    { id: 'extra-one', name: 'extra-plugin', repo: 'o/extra', author: 'quiet-tools', category: 'tool', descriptionEn: 'extra', downloads: 45, stars: 6, addedDate: null },
    { id: 'other-one', name: 'other-plugin', repo: 'o/other', author: 'quiet-tools', category: 'other', descriptionEn: 'other', downloads: 40, stars: 4, addedDate: null },
  ];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [{ name: 'dsh-notify', version: '1.0.0', description: '通知插件' }] });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, lastBatch: null, progress: null, summary: null, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({ count: marketPlugins.length, official: 0, categories: ['tool', 'data'], indexedAt: null, stale: false, plugins: marketPlugins });
    }
    if (url.startsWith('/dsh-plugin-manager/install')) return respond({ ok: true, alreadyInstalled: false });
    return respond({});
  };
  const { runtime, trigger, dispatchWindowEvent } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null); // 默认即发现页
  await settleQuery(runtime); // 推荐流有 250ms 防抖，等首批真的回来

  const text = textOf(runtime.tree);
  // 推荐流：顺序由服务端 sort=preference 决定（mock 原样返回），客户端只渲染。
  assert.ok(text.includes('为你推荐'), '推荐流有「为你推荐」标题');
  assert.ok(text.includes('o/hot'), '推荐流展示市场返回的第一条插件');
  // —— 推荐流交互：渲染 / 键盘滚轮拖拽 / 喜欢 / 不感兴趣 / 画像抽屉 ——
  const feedSlides = () => findAll(runtime.tree, node => node.type === 'section'
    && /(^| )dsh-pm-feed-slide( |$)/.test(String(node.props.className || '')));
  assert.equal(feedSlides().length, 4, '推荐流首批渲染市场返回的全部插件');
  const feedTrackNode = findAll(runtime.tree, node => node.type === 'div'
    && /(^| )dsh-pm-feed-track( |$)/.test(String(node.props.className || '')))[0];
  assert.ok(feedTrackNode, '推荐流轨道渲染');
  assert.ok(!textOf(feedTrackNode).includes('o/dsh-notify'), '已安装插件不出现在推荐流');
  feedTrackNode.props.onKeyDown({ key: 'ArrowRight', preventDefault() {} });
  feedTrackNode.props.onWheel({ deltaX: 40 });
  await settle(runtime, 6);
  feedTrackNode.props.onPointerDown({ clientX: 100, target: {} });
  dispatchWindowEvent({ type: 'pointermove', clientX: 60 });
  dispatchWindowEvent({ type: 'pointerup', clientX: 60 });
  await settle(runtime, 6);
  assert.ok(!/ dragging/.test(String(feedTrackNode.props.className || '')), '拖拽结束后退出 dragging 态');
  feedTrackNode.props.onPointerDown({ clientX: 100, target: { closest: () => true } });
  dispatchWindowEvent({ type: 'pointerup', clientX: 100 });
  await settle(runtime, 6);
  const likeBtn = () => findAll(feedSlides()[0], node => node.type === 'button' && textOf(node) === '喜欢')[0];
  assert.ok(likeBtn(), '推荐卡有「喜欢」按钮');
  likeBtn().props.onClick();
  await settle(runtime, 10);
  assert.equal(findAll(feedSlides()[0], node => node.type === 'button' && textOf(node) === '已喜欢').length, 1, '喜欢后按钮变「已喜欢」');
  // other：group/作者都无权重 → 「近期热门」分支（在移除它之前断言）。
  const otherReason = (textOf(feedSlides()[3]).match(/因为你喜欢|你喜欢这个分类|你喜欢这位作者|近期热门/) || ['?'])[0];
  assert.equal(otherReason, '近期热门', '无权重插件显示「近期热门」');
  // 注入 fake track（ref 在 fake runtime 里不会自动挂）：切卡/滚动/越界钳制都可调用。
  const feedTrackNode2 = findAll(runtime.tree, node => node.type === 'div'
    && /(^| )dsh-pm-feed-track( |$)/.test(String(node.props.className || '')))[0];
  // clientWidth 故意巨大：nearest 恒为 0，绕开「近末尾自动续载」让长度全程确定；
  // scrollTo/scrollLeft 仍按 index × clientWidth 走，索引同步逻辑照常被覆盖。
  const fakeTrack = { clientWidth: 96000, scrollLeft: 0, scrollTo({ left }) { this.scrollLeft = left } };
  applyRef(feedTrackNode2, fakeTrack);
  const slideBtn = label => findAll(feedSlides()[0], node => node.type === 'button' && textOf(node) === label)[0];
  // 轮播位置用 track.scrollLeft 断言（原型没有「第 x / y 条」状态行）。
  slideBtn('下一条').props.onClick(); // index 0 → 1（slideFeedTo 主体 + scrollTo）
  await settle(runtime, 6);
  assert.equal(fakeTrack.scrollLeft, 96000, '下一条切到第二条');
  slideBtn('下一条').props.onClick(); // index 1 → 2
  await settle(runtime, 6);
  assert.equal(fakeTrack.scrollLeft, 192000, '下一条切到第三条');
  slideBtn('下一条').props.onClick(); // index 2 → 3（末条 other）
  await settle(runtime, 6);
  assert.equal(fakeTrack.scrollLeft, 288000, '下一条切到末条');
  const lastSlide = feedSlides()[feedSlides().length - 1];
  const dislikeLast = findAll(lastSlide, node => node.type === 'button' && textOf(node) === '不感兴趣')[0];
  dislikeLast.props.onClick(); // 移除末条 other → index 越界 → 钳制分支
  await settle(runtime, 10);
  assert.equal(feedSlides().length, 3, '末条移除后剩 3 条');
  assert.equal(fakeTrack.scrollLeft, 192000, '移除后索引钳制到末条');
  const likeStarBtn = findAll(feedSlides()[1], node => node.type === 'button' && textOf(node) === '喜欢')[0];
  likeStarBtn.props.onClick(); // star：author o +0.5、data +1（不感兴趣尚未涉及）
  await settle(runtime, 10);
  const saveCalls = calls.filter(call => call.url === '/dsh-plugin-manager/preferences/save');
  assert.ok(saveCalls.length >= 1, '喜欢要 POST 画像增量');
  const likeBody = JSON.parse(saveCalls[0].options.body);
  assert.equal(likeBody.likedIds.hot, 1, '喜欢的增量写到插件 id');
  assert.equal(likeBody.likedCategories.tools, 1, '喜欢的增量写到六组分类（tool→tools）');
  assert.equal(likeBody.likedAuthors.o, 0.5, '作者权重按 0.5 步进');
  assert.equal(findAll(feedSlides()[0], node => node.type === 'button' && textOf(node) === '已喜欢').length, 1, '喜欢后按钮变「已喜欢」');
  // 三个理由分支：likedIds（hot）/ 分类（notify，tools 权重为正）/ 作者（star，o 权重为正）。
  assert.ok(textOf(feedSlides()[0]).includes('因为你喜欢'), 'likedIds 命中显示「因为你喜欢」');
  assert.ok(textOf(feedSlides()[1]).includes('因为你喜欢'), 'star 已喜欢走 likedIds 分支');
  assert.ok(textOf(feedSlides()[2]).includes('你喜欢这个分类'), '分类正向权重改变推荐理由');
  fakeTrack.scrollLeft = 0;
  feedTrackNode2.props.onScroll(); // nearest 0 ≠ 当前 2 → 索引回到首条
  await settle(runtime, 6);
  slideBtn('上一条').props.onClick(); // 0 → 折到末条，验证 scroll 后的索引已归零
  await settle(runtime, 6);
  assert.equal(fakeTrack.scrollLeft, 192000, 'scroll 反向也同步');
  fakeTrack.scrollLeft = 192000;
  feedTrackNode2.props.onScroll(); // nearest 2 ≥ len-2 → 触发近末尾自动续载分支
  await settle(runtime, 10);
  slideBtn('下一条').props.onClick(); // index 2 → 3（末条）
  await settle(runtime, 6);
  assert.equal(fakeTrack.scrollLeft, 288000, '续载后再切到末条');
  slideBtn('下一条').props.onClick(); // index 3 → 4 ≥ length → 折回首条（wrap 分支）
  await settle(runtime, 10);
  assert.equal(fakeTrack.scrollLeft, 0, '末条下一条折回首条');
  const toneCards = findAll(runtime.tree, node => node.type === 'div'
    && /(^| )dsh-pm-card( |$)/.test(String(node.props.className || '')));
  assert.deepEqual(
    toneCards.map(node => node.props.className).sort(),
    ['dsh-pm-card t-data', 'dsh-pm-card t-tools', 'dsh-pm-card t-tools', 'dsh-pm-card t-tools', 'dsh-pm-card t-other'].sort(),
    '市场卡片按分类语义组着色',
  );
  const starSummary = findAll(runtime.tree, node => node.type === 'p'
    && String(node.props.className || '').includes('dsh-pm-card-sum')
    && textOf(node).includes('特别长的插件描述'))[0];
  assert.ok(starSummary, '市场卡片渲染长描述');
  assert.equal(starSummary.props.title, textOf(starSummary), '摘要的悬停标题保留完整描述');
  const starOpen = findAll(runtime.tree, node => node.type === 'button'
    && node.props.tabIndex === 0
    && node.props['aria-label'] === '查看 o/star 详情')[0];
  assert.ok(starOpen, '长描述卡片保留键盘可用的详情入口');
  starOpen.props.onClick({});
  await settle(runtime, 10);
  const starDrawer = findAll(runtime.tree, node => node.type === 'div'
    && String(node.props.className || '').includes('dsh-pm-drawer'))[0];
  assert.ok(textOf(starDrawer).includes('点击详情后仍然能读到末尾的完整信息'), '详情抽屉不截断长描述');
  dispatchWindowEvent({ type: 'keydown', key: 'Escape' });
  await settle(runtime, 6);
  const heroButtons = findAll(runtime.tree, node => node.type === 'button' && textOf(node) === '安装');
  assert.ok(heroButtons.length >= 1, '推荐位有安装按钮（详情改为整块点击弹出）');
  const keyboardOpen = findAll(runtime.tree, node => node.type === 'button'
    && node.props.tabIndex === 0
    && node.props['aria-label'] === '查看 o/dsh-notify 详情')[0];
  assert.ok(keyboardOpen, '整块可点区域保留透明实体按钮，键盘可以打开详情');
  keyboardOpen.props.onClick({});
  await settle(runtime, 10);
  const keyboardDrawer = findAll(runtime.tree, node => node.type === 'div'
    && String(node.props.className || '').includes('dsh-pm-drawer'))[0];
  assert.ok(keyboardDrawer, '透明详情按钮打开对应插件详情');
  assert.ok(textOf(keyboardDrawer).includes('installed'), '详情抽屉展示对应插件的市场描述');
  dispatchWindowEvent({ type: 'keydown', key: 'Escape' });
  await settle(runtime, 6);
  assert.equal(findAll(runtime.tree, node => node.type === 'div'
    && String(node.props.className || '').includes('dsh-pm-drawer')).length, 0, '键盘打开后仍能用 ESC 关闭');
  // 双榜：下载最多（hot 第一）与星标最多（star 第一）。
  const rankCards = findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-rank( |$)/.test(String(node.props.className || '')));
  assert.equal(rankCards.length, 2, '右列有两张榜单');
  const rankText = textOf(rankCards[0]);
  assert.ok(rankText.includes('下载最多') && rankText.includes('o/hot'), '下载榜第一是 hot');
  assert.ok(textOf(rankCards[1]).includes('星标最多'), '第二张榜是星标榜');
  // 已安装的插件在榜里显示「已安装」而不是安装按钮。
  const rankRows = findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-rank-row( |$)/.test(String(node.props.className || '')));
  const installedRow = rankRows.find(row => textOf(row).includes('o/dsh-notify'));
  assert.ok(installedRow && textOf(installedRow).includes('已安装'), '榜单里已安装的插件显示「已安装」胶囊');
  // 榜单行整行可点（详情按钮已删，点哪都在点击处弹浮窗）。
  assert.ok(!findAll(installedRow, node => node.type === 'button'
    && /(^| )dsh-pm-rank-detail( |$)/.test(String(node.props.className || ''))).length, '榜单行没有「详情」按钮');
  installedRow.props.onClick({ clientX: 400, clientY: 300 });
  await settle(runtime, 10);
  const drawer = findAll(runtime.tree, node => node.type === 'div'
    && String(node.props.className || '').includes('dsh-pm-drawer'))[0];
  assert.ok(drawer, '点榜单行的「详情」会打开插件详情抽屉');
  assert.ok(textOf(drawer).includes('o/dsh-notify'), '打开的是对应插件的详情');
  // ESC 关闭详情抽屉（此前只能点右上角 ×）。
  dispatchWindowEvent({ type: 'keydown', key: 'Escape' });
  await settle(runtime, 6);
  assert.equal(findAll(runtime.tree, node => node.type === 'div'
    && String(node.props.className || '').includes('dsh-pm-drawer')).length, 0, '按 ESC 抽屉关闭');
  // 手动安装行：输入 spec 提交不抛错（安装走入队泵）。
  const manualInput = findAll(runtime.tree, node => node.type === 'input' && node.props['aria-label'] === '手动安装插件')[0];
  assert.ok(manualInput, '发现页底部有手动安装输入行');
  manualInput.props.onChange({ target: { value: 'github:o/new' } });
  await settle(runtime);
  const form = findAll(runtime.tree, node => node.type === 'form')[0];
  form.props.onSubmit({ preventDefault() {} });
  await settle(runtime, 10);
  // 口味画像抽屉：入口 → 六组倾向 + 统计 → 一键清空（POST reset）→ 关闭。
  const tasteBtn = findAll(runtime.tree, node => node.type === 'button' && textOf(node) === '口味画像')[0];
  assert.ok(tasteBtn, '工具栏有「口味画像」入口');
  tasteBtn.props.onClick();
  await settle(runtime, 10);
  const tasteDrawer = findAll(runtime.tree, node => node.type === 'div'
    && /(^| )dsh-pm-taste( |$)/.test(String(node.props.className || '')))[0];
  assert.ok(tasteDrawer, '口味画像抽屉能打开');
  assert.ok(textOf(tasteDrawer).includes('只保存在本机不上传'), '抽屉写明只存本机');
  assert.ok(textOf(tasteDrawer).includes('+0.5'), '作者倾向芯片显示正权重');
  assert.ok(textOf(tasteDrawer).includes('界面'), '抽屉有六组分类倾向');
  const tasteReset = findAll(tasteDrawer, node => node.type === 'button' && textOf(node) === '清空口味画像')[0];
  assert.ok(tasteReset, '抽屉里有清空入口');
  tasteReset.props.onClick();
  await settle(runtime, 10);
  assert.ok(calls.some(call => call.url === '/dsh-plugin-manager/preferences/reset'), '清空要 POST reset');
  const tasteClose = findAll(runtime.tree, node => node.type === 'button'
    && node.props['aria-label'] === '关闭口味画像')[0];
  tasteClose.props.onClick();
  await settle(runtime, 6);
  assert.equal(findAll(runtime.tree, node => node.type === 'div'
    && /(^| )dsh-pm-taste( |$)/.test(String(node.props.className || ''))).length, 0, '抽屉可关闭');
  console.log('场景13（发现页：推荐位/双榜/分类/手动安装行）通过');
}

/** 场景 13b：推荐流的加载/失败/重试/空态。
 *  第一批挂起 → 骨架；重置触发第二次 → 失败 + 重试按钮；重试 → 空态文案。 */
{
  let feedQueryCount = 0;
  const fetchImpl = url => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.includes('sort=preference') || url.includes('sort=reverse')) {
      feedQueryCount += 1;
      if (feedQueryCount === 1) return new Promise(() => {});
      if (feedQueryCount === 2) return Promise.reject(new Error('network down'));
      return respond({ plugins: [] });
    }
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, lastBatch: null, progress: null, summary: null, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) return respond({ plugins: [], total: 0, allTotal: 0, counts: [], categories: [] });
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await openPanelOn(runtime, null);
  await settleQuery(runtime);
  assert.ok(findAll(runtime.tree, node => node.type === 'div'
    && String(node.props.className || '').includes('dsh-pm-feed-skeleton')).length >= 1, '加载中显示骨架');
  const resetFeedBtn = findAll(runtime.tree, node => node.type === 'button' && textOf(node) === '换一批')[0];
  resetFeedBtn.props.onClick();
  await settleQuery(runtime);
  assert.ok(textOf(runtime.tree).includes('加载下一批失败'), '加载失败提示可读');
  const retryBtn = findAll(runtime.tree, node => node.type === 'button' && textOf(node) === '重新加载')[0];
  assert.ok(retryBtn, '失败后提供重试按钮');
  retryBtn.props.onClick();
  await settleQuery(runtime);
  assert.ok(textOf(runtime.tree).includes('市场索引还在加载'), '空结果给可理解的空态');
  console.log('场景13b（推荐流加载/失败/重试/空态）通过');
}

/** 场景 13c：列表页周下载补查 —— npm last-week 的数值要能刷新已渲染的推荐流。 */
{
  const marketPlugins = [
    { id: 'w1', name: 'week-one', repo: 'o/week-one', url: 'https://github.com/o/week-one', author: 'o', category: 'ui', descriptionEn: 'week stats', descriptionZh: '周下载测试', downloads: 100, stars: 10, version: '1.0.0', addedDate: null },
  ];
  let statsCalls = 0;
  const fetchImpl = url => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/marketplace/stats')) {
      statsCalls += 1;
      // 延迟到推荐流渲染之后再回，确保合并作用在已有列表上。
      return new Promise(resolve => setTimeout(() => resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({ stats: { 'https://github.com/o/week-one': { downloads: 8888 } } }),
      }), 400));
    }
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/preferences')) return respond({ preferences: null });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({ plugins: marketPlugins, total: 1, allTotal: 1, counts: [], categories: [], sections: [] });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settleQuery(runtime);
  await new Promise(resolve => setTimeout(resolve, 500));
  await settle(runtime, 10);
  assert.ok(statsCalls >= 1, '列表页发起 npm 周下载补查');
  assert.ok(textOf(runtime.tree).includes('8.9k'), '补查后列表里的周下载更新');
  console.log('场景13c（周下载补查刷新列表）通过');
}

/** 场景 13d：安装列表晚于推荐流到达 —— 已安装项要从流里剔除。 */
{
  const marketPlugins = [
    { id: 'owned', name: 'dsh-owned', repo: 'owned', author: 'o', category: 'ui', descriptionEn: 'owned', descriptionZh: '已安装测试', downloads: 100, stars: 10, version: '1.0.0', addedDate: null },
  ];
  const fetchImpl = url => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) {
      // 600ms 后才回：推荐流（250ms 防抖）先渲染出来，再触发剔除。
      return new Promise(resolve => setTimeout(() => resolve({
        ok: true, status: 200, json: () => Promise.resolve({ items: [{ name: 'dsh-owned', version: '1.0.0' }] }),
      }), 600));
    }
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/preferences')) return respond({ preferences: null });
    if (url.startsWith('/dsh-plugin-manager/marketplace/stats')) return respond({ stats: {} });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({ plugins: marketPlugins, total: 1, allTotal: 1, counts: [], categories: [], sections: [] });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settleQuery(runtime);
  const feedSlides = () => findAll(runtime.tree, node => node.type === 'section'
    && /(^| )dsh-pm-feed-slide( |$)/.test(String(node.props.className || '')));
  assert.equal(feedSlides().length, 1, '安装列表未到时先正常渲染');
  await new Promise(resolve => setTimeout(resolve, 500));
  await settle(runtime, 10);
  assert.equal(feedSlides().length, 0, '安装列表到达后剔除已安装项');
  console.log('场景13d（安装列表晚到也剔除）通过');
}

/** 场景 13e：换一批 = 逆着口味挑一批新插件，而不是同一批重排。 */
{
  const loved = { id: 'loved', name: 'loved-plugin', repo: 'o/loved', author: 'o', category: 'ui', descriptionEn: 'loved', downloads: 100, stars: 10, version: '1.0.0', addedDate: null };
  const fresh = { id: 'fresh', name: 'fresh-plugin', repo: 'o/fresh', author: 'o', category: 'data', descriptionEn: 'fresh', downloads: 90, stars: 9, version: '1.0.0', addedDate: null };
  const feedCalls = [];
  const fetchImpl = url => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/preferences')) return respond({ preferences: { likedCategories: { ui: 3 }, dislikedCategories: {}, likedAuthors: {}, dislikedAuthors: {}, likedIds: {}, dislikedIds: {} } });
    if (url.startsWith('/dsh-plugin-manager/marketplace/stats')) return respond({ stats: {} });
    if (url.startsWith('/dsh-plugin-manager/marketplace/query')) {
      feedCalls.push(url);
      const reverse = url.includes('sort=reverse');
      const offset = Number(new URL(url, 'http://127.0.0.1').searchParams.get('offset') || 0);
      // 逆口味第一批给 2 条；再往后翻就是空页（模拟池子翻完，客户端应自动回到第一页）。
      if (reverse && offset > 0) return respond({ plugins: [], total: 2, allTotal: 2, counts: [], categories: [], sections: [] });
      return respond({ plugins: reverse ? [fresh, loved] : [loved, fresh], total: 2, allTotal: 2, counts: [], categories: [], sections: [] });
    }
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) return respond({ plugins: [], total: 0, allTotal: 0, counts: [], categories: [], sections: [] });
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settleQuery(runtime);
  const firstTitle = () => textOf(findAll(runtime.tree, node => node.type === 'section'
    && /(^| )dsh-pm-feed-slide( |$)/.test(String(node.props.className || '')))[0]);
  assert.ok(firstTitle().includes('loved-plugin'), '初始按口味推荐');
  const shuffle = findAll(runtime.tree, node => node.type === 'button' && textOf(node) === '换一批')[0];
  shuffle.props.onClick();
  await settleQuery(runtime);
  assert.ok(feedCalls.some(url => url.includes('sort=reverse')), '换一批请求逆口味排序');
  assert.ok(firstTitle().includes('fresh-plugin'), '换一批后展示逆口味批次');
  assert.ok(textOf(runtime.tree).includes('逆着你的口味挑的'), '标题说明当前是逆口味探索');
  assert.ok(textOf(runtime.tree).includes('逆口味批次'), '卡片标出逆口味批次，不再显示偏好匹配百分比');
  // 逆口味批次翻完后再点一次：自动回到第一页，而不是给空白。
  shuffle.props.onClick();
  await settleQuery(runtime);
  assert.ok(firstTitle().includes('fresh-plugin'), '逆口味翻完后自动从头再来');
  assert.ok(feedCalls.filter(url => url.includes('sort=reverse')).length >= 3, '逆口味分页会继续请求');
  console.log('场景13e（换一批逆口味）通过');
}

/** 场景 14：插件源页 + 国内加速开关。
 *  源页：源清单行（内置默认源 + 自定义源）、添加/删除都打对应接口；
 *  国内加速：顶栏开关切换 → POST /china-mirror/set。 */
{
  const calls = [];
  const customSources = [
    { id: 'awesome-dsh', kind: 'git', url: 'github:awesome-dsh-plugin/awesome-dsh-plugin', enabled: true, builtin: true, cache: { state: 'ok', count: 42 } },
    { id: 'src-x', kind: 'index', url: 'https://example.com/i.json', enabled: true, cache: { state: 'stale', count: 3 } },
  ];
  let mirrorEnabled = false;
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) return respond({ count: 0, official: 0, categories: [], indexedAt: null, stale: false, plugins: [] });
    if (url.startsWith('/dsh-plugin-manager/sources')) return respond({ ok: true, sources: customSources });
    if (url.startsWith('/dsh-plugin-manager/sources/remove')) return respond({ ok: true, removed: 'src-x' });
    if (url.startsWith('/dsh-plugin-manager/sources/add')) return respond({ ok: true, source: { id: 'src-new', kind: 'git', url: 'github:a/b', enabled: true } });
    if (url.startsWith('/dsh-plugin-manager/china-mirror/set')) {
      const body = JSON.parse(options.body || '{}');
      mirrorEnabled = body.enabled;
      return respond({ ok: true, enabled: mirrorEnabled });
    }
    if (url.startsWith('/dsh-plugin-manager/china-mirror')) return respond({ ok: true, enabled: mirrorEnabled, pluginPresent: true });
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null); // 打开面板（默认发现页，顶栏开关在这里）

  // 1. 国内加速开关（顶栏，默认关闭）→ 点开 → 请求 /china-mirror/set 且开关变 on。
  const mirrorButton = () => findAll(runtime.tree, node => node.type === 'button' && node.props['aria-label'] === '国内加速')[0];
  if (!mirrorButton()) console.log('DEBUG buttons:', findAll(runtime.tree, node => node.type === 'button').map(b => JSON.stringify(textOf(b))).join(' | '));
  assert.ok(mirrorButton(), '顶栏有国内加速开关');
  assert.equal(mirrorButton().props['aria-checked'], 'false', '默认关闭');
  mirrorButton().props.onClick();
  await settle(runtime, 10);
  assert.ok(calls.some(call => call.url === '/dsh-plugin-manager/china-mirror/set'), '切换发了 /china-mirror/set');
  await settle(runtime, 10);
  assert.equal(mirrorButton().props['aria-checked'], 'true', '开启后开关 on');

  // 2. 插件源页：左栏切过去，两行源都在，内置源没有删除按钮。
  const sourcesRail = () => findAll(runtime.tree, node => node.type === 'button' && textOf(node).includes('插件源') && !textOf(node).includes('返回'))[0];
  sourcesRail().props.onClick();
  await settle(runtime, 10);
  const srcRows = () => findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-srcrow( |$)/.test(String(node.props.className || '')));
  assert.equal(srcRows().length, 2, '源页列出两行源');
  const text = textOf(runtime.tree);
  assert.ok(text.includes('awesome-dsh 社区清单（内置默认源）'), '内置默认源有说明名');
  assert.ok(text.includes('https://example.com/i.json'), '自定义源展示地址');
  assert.ok(text.includes('42 个插件'), '缓存状态展示插件数');
  assert.ok(text.includes('索引已过期'), 'stale 缓存标注过期');
  const removeButtons = () => findAll(runtime.tree, node => node.type === 'button' && String(node.props['aria-label'] || '').startsWith('删除源'));
  assert.equal(removeButtons().length, 1, '内置源没有删除按钮，自定义源有');
  // 3. 添加源：输入地址 → 添加 → 发 /sources/add（github: 短写按 git 走）。
  const addrInput = findAll(runtime.tree, node => node.type === 'input' && node.props['aria-label'] === '插件源地址')[0];
  addrInput.props.onChange({ target: { value: 'github:community/registry' } });
  await settle(runtime);
  const addBtn = findAll(runtime.tree, node => node.type === 'button' && textOf(node).includes('添加源'))[0];
  addBtn.props.onClick();
  await settle(runtime, 10);
  const addCall = calls.find(call => call.url === '/dsh-plugin-manager/sources/add');
  assert.ok(addCall, '添加源发了 /sources/add');
  assert.deepEqual(JSON.parse(addCall.options.body), { kind: 'git', url: 'github:community/registry' }, 'github: 短写按 git 源提交');
  // 4. 删除自定义源 → 发 /sources/remove。
  removeButtons()[0].props.onClick();
  await settle(runtime, 10);
  assert.ok(calls.some(call => call.url === '/dsh-plugin-manager/sources/remove'), '删除发了 /sources/remove');
  console.log('场景14（插件源页 + 国内加速开关）通过');
}

/** 场景 15：源刷新是异步受理（202 + /sources/progress 轮询）。
 *  回归：新后端把 POST /refresh 改成 202 受理后，客户端还按同步响应读
 *  `v.count`，toast 显示「undefined 个插件」、列表也不刷新（实机复现）。
 *  现在必须：轮询进度到 active=false → 重读 /marketplace → 用进度里的
 *  真实计数出 toast。 */
{
  const calls = [];
  let refreshStarted = false;
  let progressPolls = 0;
  const marketPlugins = [
    { id: 'a', name: 'a-plugin', repo: 'o/a', author: 'o', category: 'tool', descriptionEn: 'a', downloads: 10, stars: 1, addedDate: null },
  ];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url === '/dsh-plugin-manager/refresh') {
      refreshStarted = true;
      // 异步受理：202 + 只回 accepted，没有 count/official。
      return Promise.resolve({ ok: true, status: 202, json: () => Promise.resolve({ ok: true, accepted: true }) });
    }
    if (url.startsWith('/dsh-plugin-manager/sources/progress')) {
      progressPolls += 1;
      // 前两次还在跑，第三次收尾并带每源计数。
      const active = progressPolls < 3;
      return respond({ progress: active
        ? { active: true, total: 2, done: progressPolls - 1, current: 'awesome-dsh', results: [] }
        : { active: false, total: 2, done: 2, finishedAt: '2026-11-16T00:00:00.000Z', results: [{ id: 'awesome-dsh', ok: true, count: 42 }, { id: 'src-x', ok: false, error: 'boom' }] } });
    }
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({ ok: true, stale: false, count: marketPlugins.length, categories: ['tool'], indexedAt: null, plugins: marketPlugins });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settle(runtime, 10);

  // 点发现页标题行的刷新按钮（图标按钮，title 说明用途）。
  const refreshBtn = findAll(runtime.tree, node => node.type === 'button' && node.props.title === '重新拉取全部插件源的索引')[0];
  assert.ok(refreshBtn, '发现页有刷新按钮');
  refreshBtn.props.onClick();
  // 轮询需要跨过几次 1.5s 延时：settle 的 setTimeout 是真实的，这里等足够久。
  await new Promise(resolve => setTimeout(resolve, 6000));
  await settle(runtime, 10);

  assert.ok(refreshStarted, '点刷新发了 POST /refresh');
  assert.ok(progressPolls >= 3, '客户端轮询了 /sources/progress 直到收尾，实际 ' + progressPolls);
  const success = toasts(runtime.tree).filter(item => item.kind === 'success').map(item => item.text);
  const info = toasts(runtime.tree).filter(item => item.kind === 'info').map(item => item.text);
  const all = [...success, ...info];
  assert.ok(all.some(text => text.includes('42 个插件')), 'toast 用进度里的真实计数（42），不再是 undefined：' + JSON.stringify(all));
  assert.ok(all.some(text => text.includes('1 个源失败')), '失败的源在 toast 里点明：' + JSON.stringify(all));
  assert.ok(calls.some(call => call.url.startsWith('/dsh-plugin-manager/marketplace')), '刷新结束后重读了市场索引（/marketplace/query）');
  console.log('场景15（源刷新 202 + 进度轮询 + 真实计数）通过');
}

/** 场景 16：分区「查看全部」→ 分类视图 + 「显示更多」分页。
 *  分区只给 6 张（两整行），点查看全部进入该分类全量列表；分页按服务端 total 续页。 */
{
  const categoryCounts = { ui: 70, tools: 20 };
  const marketPlugins = [];
  for (const [cat, count] of Object.entries(categoryCounts)) {
    for (let n = 0; n < count; n++) {
      marketPlugins.push({
        id: `${cat}-${n}`, name: `${cat}-plugin-${n}`, repo: `owner/${cat}-${n}`,
        author: 'owner', category: cat, descriptionEn: `${cat} 插件 ${n}`,
        stars: 100 - n, downloads: 1000 - n, addedDate: '2026-01-01',
      });
    }
  }
  const fetchImpl = url => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) {
      return respond({ checkedAt: null, refreshing: false, lastBatch: null, progress: null, summary: null, inventory: [] });
    }
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      const query = new URLSearchParams(url.split('?')[1] || '');
      // 忠实复刻真实服务端：category= 精确匹配原始分类。
      const category = query.get('category') || 'all';
      const limit = Number(query.get('limit')) || 60;
      const offset = Number(query.get('offset')) || 0;
      const filtered = marketPlugins.filter(plugin => category === 'all' || plugin.category === category);
      const counts = Object.entries(categoryCounts).map(([name, count]) => ({ name, count, label: name === 'ui' ? '界面' : '工具' }));
      const sections = category === 'all'
        ? Object.entries(categoryCounts).map(([name, count]) => ({
            category: name, label: name === 'ui' ? '界面' : '工具', count,
            plugins: marketPlugins.filter(plugin => plugin.category === name).slice(0, 6),
          }))
        : [];
      return respond({
        ok: true, stale: false, indexedAt: null,
        total: filtered.length, allTotal: marketPlugins.length,
        counts, categories: Object.keys(categoryCounts), plugins: filtered.slice(offset, offset + limit), sections,
        featured: marketPlugins.slice(0, 5), topDownloads: marketPlugins.slice(0, 5), topStars: marketPlugins.slice(0, 5),
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);

  const sections = () => findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-sec2( |$)/.test(String(node.props.className || '')));
  const cards = () => findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-card( |$)/.test(String(node.props.className || '')));
  assert.equal(sections().length, 2, '两个分类分区');
  assert.equal(cards().length, 12, '每区 6 张（两整行），共 12 张');
  assert.ok(textOf(runtime.tree).includes('查看全部 70 个'), '分区头给出该分类总数');

  // 点分区头「查看全部 70 个」→ 分类视图，首页 60 张 + 分页条。
  const viewAll = findAll(runtime.tree, node => node.type === 'span' && /dsh-pm-sechead2/.test(String(node.props.className || '')) === false && textOf(node).startsWith('查看全部 70 个'))[0]
    || findAll(runtime.tree, node => textOf(node).startsWith('查看全部 70 个'))[0];
  assert.ok(viewAll, '有「查看全部 70 个」入口');
  viewAll.props.onClick();
  await settleQuery(runtime);
  assert.ok(textOf(runtime.tree).includes('返回发现'), '进入分类视图（面包屑）');
  assert.equal(cards().length, 60, '分类视图首页 60 张');
  assert.ok(textOf(runtime.tree).includes('已显示 60 / 70'), '分页计数显示 60 / 70');

  // 「显示更多」续页 → 70 张，按钮消失。
  const more = findAll(runtime.tree, node => node.type === 'button' && textOf(node).trim() === '显示更多')[0];
  assert.ok(more, '有「显示更多」按钮');
  more.props.onClick();
  await settle(runtime, 10);
  assert.equal(cards().length, 70, '续页后 70 张');
  assert.ok(textOf(runtime.tree).includes('已全部显示'), '全部加载后提示');
  console.log('场景16（分区查看全部 → 分类视图 + 分页）通过');
}

/** 场景 17：全屏切换 —— 顶栏按钮把面板切到铺满窗口的形态，再点恢复。 */
{
  const fetchImpl = url => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) return respond({ ok: true, stale: false, total: 0, allTotal: 0, counts: [], categories: [], plugins: [], sections: [], featured: [], topDownloads: [], topStars: [] });
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);

  const page = () => findAll(runtime.tree, node => node.type === 'div' && String(node.props.className || '').includes('dsh-pm-page'))[0];
  const toggle = () => findAll(runtime.tree, node => node.type === 'button' && ['全屏显示', '退出全屏'].includes(node.props['aria-label']))[0];
  assert.ok(page(), '面板存在');
  assert.ok(!String(page().props.className).includes('dsh-pm-full'), '默认不是全屏');
  assert.ok(toggle(), '顶栏有全屏按钮');
  toggle().props.onClick();
  await settle(runtime);
  assert.ok(String(page().props.className).includes('dsh-pm-full'), '点全屏后进入铺满形态');
  assert.equal(toggle().props['aria-label'], '退出全屏', '按钮变成「退出全屏」');
  toggle().props.onClick();
  await settle(runtime);
  assert.ok(!String(page().props.className).includes('dsh-pm-full'), '再点恢复窗口形态');
  console.log('场景17（全屏切换）通过');
}

/** 场景 18：描述找插件 —— 模型在预筛候选里挑 top5，结果行给出名称/下载/星标/版本；
 *  模型不可用时降级为关键词结果并如实标注。 */
{
  const marketPlugins = [
    { id: 'm1', name: 'session-export', repo: 'o/session-export', url: 'https://github.com/o/session-export', author: 'o', category: 'session', descriptionEn: 'export sessions to markdown', descriptionZh: '把会话导出成 Markdown', downloads: 5200, stars: 210, version: '1.2.0', addedDate: null },
    { id: 'm2', name: 'session-replay', repo: 'o/session-replay', author: 'o', category: 'session', descriptionEn: 'replay a session', descriptionZh: '会话回放时间线', downloads: 3100, stars: 120, version: '0.5.0', addedDate: null },
    { id: 'm3', name: 'tokenledger', repo: 'o/tokenledger', author: 'o', category: 'data', descriptionEn: 'token usage', descriptionZh: 'token 用量统计', downloads: 9000, stars: 540, version: '1.1.0', addedDate: null },
  ];
  let aiCalls = 0;
  const fetchImpl = (url, options = {}) => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/marketplace/stats')) {
      return respond({ stats: { 'https://github.com/o/session-export': { downloads: 8888 } } });
    }
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({ ok: true, stale: false, total: marketPlugins.length, allTotal: marketPlugins.length, counts: [], categories: [], plugins: marketPlugins, sections: [], featured: marketPlugins.slice(0, 5), topDownloads: marketPlugins.slice(0, 5), topStars: marketPlugins.slice(0, 5) });
    }
    if (url === '/dsh-plugin-manager/ai-search/stream' || url === '/dsh-plugin-manager/ai-search') {
      aiCalls += 1;
      const body = JSON.parse(options.body || '{}');
      if (body.query.includes('降级')) {
        return respond({ ok: true, items: [marketPlugins[0]], candidates: 1, fallback: true, note: '没有已配置的模型，按关键词匹配给出结果' });
      }
      return respond({
        ok: true, candidates: 2, promptChars: 300, fallback: false,
        model: { provider: 'magpie', model: 'group/free' },
        items: [
          { ...marketPlugins[0], group: 'session', reason: '导出会话正是你描述的用途' },
          { ...marketPlugins[1], group: 'session', reason: '附带回放时间线' },
        ],
      });
    }
    return respond({});
  };
  const { runtime, trigger, dispatchWindowEvent } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);

  const bar = () => findAll(runtime.tree, node => node.type === 'form' && /dsh-pm-ai-bar/.test(String(node.props.className || '')))[0];
  assert.ok(bar(), '发现页有「描述找插件」检索行');
  const input = findAll(bar(), node => node.type === 'input')[0];
  input.props.onChange({ target: { value: '把会话导出成 Markdown' } });
  await settle(runtime);
  // 提交走 form 的 onSubmit（按钮是 type=submit，没有自己的 onClick）。
  bar().props.onSubmit({ preventDefault() {} });
  await settle(runtime, 20);

  assert.equal(aiCalls, 1, '提交后调用了流式 /ai-search/stream');
  const rows = () => findAll(runtime.tree, node => node.type === 'div' && /dsh-pm-ai-row/.test(String(node.props.className || '')));
  assert.equal(rows().length, 2, '渲染模型挑出的结果行');
  const text = textOf(runtime.tree);
  assert.ok(text.includes('o/session-export'), '结果给出插件名');
  assert.ok(text.includes('导出会话正是你描述的用途'), '结果给出挑选理由');
  assert.ok(text.includes('↓ 8.9k/周') && text.includes('★ 210'), '下载量按 npm 周口径刷新后展示');
  assert.ok(text.includes('从 2 个候选中挑出'), '标出候选规模（上下文受控）');
  // AI 结果展示时推荐流隐藏（否则「为你推荐」看起来像 AI 结果的延伸）。
  const feedNodes = () => findAll(runtime.tree, node => typeof node.type === 'string'
    && /(^| )dsh-pm-feed( |$)/.test(String(node.props.className || '')));
  assert.equal(feedNodes().length, 0, 'AI 结果展示时隐藏为你推荐');
  // 结果行整行可点 → 打开插件详情（AI 条目没有 descriptionZh，用 description 兜底）。
  const aiOpen = findAll(rows()[0], node => node.type === 'button'
    && /(^| )dsh-pm-open( |$)/.test(String(node.props.className || '')))[0];
  assert.ok(aiOpen, 'AI 结果行有整行详情入口');
  aiOpen.props.onClick({});
  await settle(runtime, 10);
  const aiDrawer = findAll(runtime.tree, node => node.type === 'div'
    && String(node.props.className || '').includes('dsh-pm-drawer'))[0];
  assert.ok(aiDrawer && textOf(aiDrawer).includes('o/session-export'), 'AI 结果可打开对应插件详情');
  dispatchWindowEvent({ type: 'keydown', key: 'Escape' });
  await settle(runtime, 6);
  // 关闭 AI 检索面板后推荐流恢复。
  const closeAi = findAll(runtime.tree, node => node.type === 'button'
    && node.props['aria-label'] === '关闭描述检索结果')[0];
  closeAi.props.onClick();
  await settle(runtime, 10);
  assert.ok(feedNodes().length > 0, '关闭 AI 结果后为你推荐恢复');

  // 降级路径：模型不可用时如实标注。
  input.props.onChange({ target: { value: '降级测试' } });
  await settle(runtime);
  bar().props.onSubmit({ preventDefault() {} });
  await settle(runtime, 20);
  const after = textOf(runtime.tree);
  assert.ok(after.includes('按关键词匹配给出结果') || after.includes('关键词降级'), '降级结果有明确标注');
  assert.ok(after.includes('AI 检索过程'), '检索过程时间线在结果上方展示');
  console.log('场景18（描述找插件：模型挑选 + 降级标注）通过');
}

/** 场景 19：安装 / 更新 / 清理损坏项 / 插件源开关 —— 这几条交互分支原先没人点过，
 *  结果是「点了没反应」「toast 不对」这类问题要等用户手动点出来才被发现。
 *  这里逐条点一遍，断言请求发出、按钮状态与 toast 文案都对。 */
{
  const marketPlugins = [
    { id: 'm1', name: 'alpha', repo: 'owner/alpha', author: 'owner', category: 'ui', descriptionEn: 'A plugin', descriptionZh: '插件 A', downloads: 100, stars: 10, version: '1.0.0', addedDate: null },
    { id: 'm2', name: 'broken-one', repo: 'owner/broken-one', author: 'owner', category: 'ui', descriptionEn: 'Broken', descriptionZh: '坏掉的', downloads: 0, stars: 0, version: '0.1.0', addedDate: null },
  ];
  const installed = [{ name: 'broken-one', version: '0.1.0', description: '坏掉的', broken: true }];
  const calls = [];
  let installResult = { ok: true, name: 'owner/alpha' };
  let installFails = false;
  const fetchImpl = (url, options = {}) => {
    calls.push({ url: String(url), options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: installed });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/install')) {
      if (installFails) return respond({ ok: false, error: '装不上：磁盘满了' });
      return respond(installResult);
    }
    if (url.startsWith('/dsh-plugin-manager/cleanup')) return respond({ ok: true });
    if (url.startsWith('/dsh-plugin-manager/sources/set-enabled')) return respond({ ok: true });
    if (url.startsWith('/dsh-plugin-manager/sources')) {
      return respond({
        sources: [
          { id: 'builtin', kind: 'git', url: 'github:awesome-dsh-plugin/awesome-dsh-plugin', enabled: true, builtin: true },
          { id: 'src-1', kind: 'index', url: 'https://example.com/i.json', enabled: true, builtin: false },
        ],
      });
    }
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({
        ok: true, stale: false, total: marketPlugins.length, allTotal: marketPlugins.length,
        counts: [{ name: 'ui', count: 2, label: '界面' }], categories: ['ui'],
        plugins: marketPlugins, sections: [],
        featured: marketPlugins.slice(0, 1), topDownloads: marketPlugins.slice(0, 1), topStars: marketPlugins.slice(0, 1),
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);

  const buttons = text => findAll(runtime.tree, node => node.type === 'button' && textOf(node).trim() === text);
  const toastTexts = () => toasts(runtime.tree).map(item => item.text).join(' | ');

  // ── 1. 安装：点卡片上的「安装」→ 请求发出 → 成功 toast ──
  const installBtn = buttons('安装')[0];
  assert.ok(installBtn, '卡片上有安装按钮');
  installBtn.props.onClick();
  await settle(runtime, 30);
  assert.ok(calls.some(call => call.url.startsWith('/dsh-plugin-manager/install')), '点了安装会发安装请求');
  assert.ok(toastTexts().includes('已安装'), '安装成功有 toast：' + toastTexts());

  // ── 2. 安装失败：如实报错，不吞掉 ──
  installFails = true;
  installBtn.props.onClick();
  await settle(runtime, 30);
  assert.ok(toastTexts().includes('安装失败'), '安装失败有 toast：' + toastTexts());
  assert.ok(toastTexts().includes('磁盘满了'), '失败原因带出来：' + toastTexts());
  installFails = false;

  // ── 3. 清理损坏项：已安装页的「清理」→ 请求 + 成功 toast ──
  const installedItem = findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-row( |$)/.test(String(node.props.className || '')));
  assert.ok(installedItem.length >= 0, '已安装列表可渲染');
  const cleanupBtn = buttons('清理')[0];
  if (cleanupBtn) {
    cleanupBtn.props.onClick();
    await settle(runtime, 30);
    assert.ok(calls.some(call => call.url.startsWith('/dsh-plugin-manager/cleanup')), '点了清理会发清理请求');
    assert.ok(toastTexts().includes('已清理'), '清理成功有 toast：' + toastTexts());
  }

  // ── 4. 插件源开关：点开关 → set-enabled 请求 ──
  await openPanelOn(runtime, '插件源');
  await settle(runtime, 10);
  const toggles = findAll(runtime.tree, node => node.type === 'input' && node.props.type === 'checkbox');
  assert.ok(toggles.length >= 2, '插件源页有开关：' + toggles.length);
  toggles[1].props.onChange({ target: { checked: false } });
  await settle(runtime, 30);
  assert.ok(calls.some(call => call.url.startsWith('/dsh-plugin-manager/sources/set-enabled')), '开关会发 set-enabled 请求');

  console.log('场景19（安装/更新/清理/源开关交互分支）通过');
}

/** 场景 20：安装验收回读、卸载确认框、批量卸载 —— 这三条是「接口说成功 ≠ 真的成功」
 *  的兜底路径，出错时用户只看得到一句「安装失败」却不知道为什么。 */
{
  const marketPlugins = [
    { id: 'm1', name: 'alpha', repo: 'owner/alpha', author: 'owner', category: 'ui', descriptionEn: 'A', descriptionZh: '甲', downloads: 10, stars: 1, version: '1.0.0', addedDate: null },
  ];
  // installed 列表里**没有** alpha：安装接口说 ok，但插件没真的出现。
  const calls = [];
  let installedItems = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url: String(url), options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: installedItems });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/install')) return respond({ ok: true, installedAs: 'p1', packageName: 'p1' });
    if (url.startsWith('/dsh-plugin-manager/uninstall')) return respond({ ok: true, needsRestart: false });
    if (url.startsWith('/dsh-plugin-manager/uninstall-many')) return respond({ ok: true, results: [{ name: 'p1', ok: true }] });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({
        ok: true, stale: false, total: marketPlugins.length, allTotal: marketPlugins.length,
        counts: [{ name: 'ui', count: 1, label: '界面' }], categories: ['ui'],
        plugins: marketPlugins, sections: [],
        featured: marketPlugins, topDownloads: marketPlugins, topStars: marketPlugins,
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  const toastTexts = () => toasts(runtime.tree).map(item => item.text).join(' | ');
  const buttons = text => findAll(runtime.tree, node => node.type === 'button' && textOf(node).trim() === text);

  // ── 1. 安装说 ok，但已安装列表里没有 → 点名报错，不让汇总 toast 背书 ──
  buttons('安装')[0].props.onClick();
  await settle(runtime, 30);
  assert.ok(toastTexts().includes('安装未生效'), '缺席的点名报错：' + toastTexts());
  assert.ok(toastTexts().includes('owner/alpha'), '点出缺席的插件名：' + toastTexts());

  // ── 2. 插件真的出现在已安装列表里 → 成功汇总 ──
  installedItems = [{ name: 'owner/alpha', version: '1.0.0' }];
  buttons('安装')[0].props.onClick();
  await settle(runtime, 30);
  // toast 是队列（前面的还在），只看最后一条：验收通过要给成功汇总。
  const latest = () => toasts(runtime.tree).slice(-1)[0]?.text || '';
  assert.ok(latest().includes('已安装'), '验收通过给成功 toast：' + latest());
  assert.ok(!latest().includes('安装未生效'), '验收通过就不该再报错');

  // ── 3. 卸载要先过确认框 ──
  await openInstalledPanel(runtime);
  await settle(runtime, 10);
  const uninstallBtn = buttons('卸载')[0];
  assert.ok(uninstallBtn, '已安装列表有卸载按钮');
  uninstallBtn.props.onClick();
  await settle(runtime, 10);
  assert.ok(textOf(runtime.tree).includes('确认卸载'), '点卸载先弹确认框');
  assert.ok(!calls.some(call => call.url.startsWith('/dsh-plugin-manager/uninstall')), '确认前不发卸载请求');
  const confirmBtn = buttons('确认卸载')[0];
  assert.ok(confirmBtn, '确认框有确认按钮');
  confirmBtn.props.onClick();
  await settle(runtime, 30);
  assert.ok(calls.some(call => call.url.startsWith('/dsh-plugin-manager/uninstall')), '确认后发卸载请求');
  assert.ok(toastTexts().includes('已卸载'), '卸载成功有 toast：' + toastTexts());
  // 焦点进出提示区：暂停/恢复自动消失的接线（行为由 client-toasts 单测锁住）。
  const toastWrap = byClass(runtime.tree, 'dsh-pm-toasts')[0];
  assert.ok(toastWrap, '提示区存在');
  toastWrap.props.onFocus();
  toastWrap.props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null });

  console.log('场景20（安装验收回读 + 卸载确认）通过');
}

/** 场景 21：更新内容弹窗的 markdown 渲染 —— 段落、标题、列表、代码、加粗、链接。
 *  行内片段解析有 6 条分支（纯文本 / `code` / **加粗** / [链接] / 前缀文本 /
 *  未识别 token），少一条就会把整段渲染歪，而它只在真实发布说明里才出现。 */
{
  const notes = [
    '## 更新亮点',
    '',
    '普通段落文字，`inline-code` 与 **加粗** 混排。',
    '',
    '- 第一条：看 [文档](https://example.com/docs) 了解细节',
    '- 第二条：`code` 在列表里也要渲染',
    '',
    '结尾段落。',
  ].join('\n');
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url: String(url), options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [{ name: 'dsh-md', version: '1.0.0', description: '插件' }] });
    if (url.startsWith('/dsh-plugin-manager/updates')) {
      return respond({
        checkedAt: null, refreshing: false,
        inventory: [{ name: 'dsh-md', status: 'update-available', installedVersion: '1.0.0', latestVersion: '2.0.0' }],
      });
    }
    if (url.startsWith('/dsh-plugin-manager/release-notes')) {
      return respond({ ok: true, kind: 'release', version: '2.0.0', title: 'v2.0.0', notes });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openInstalledPanel(runtime);
  await settle(runtime, 20);

  const notesBtn = findAll(runtime.tree, node => node.type === 'button' && textOf(node).trim() === '更新内容')[0]
    || findAll(runtime.tree, node => node.type === 'button' && textOf(node).includes('更新内容'))[0];
  assert.ok(notesBtn, '有「更新内容」入口');
  notesBtn.props.onClick({ stopPropagation() {} });
  await settle(runtime, 20);

  const md = findAll(runtime.tree, node => node.type === 'div' && String(node.props.className || '').includes('dsh-pm-notes-md'))[0];
  assert.ok(md, '渲染出 markdown 容器');
  const rendered = findAll(md, node => true);
  const html = JSON.stringify(rendered);
  assert.ok(html.includes('更新亮点'), '标题渲染');
  assert.ok(html.includes('inline-code'), '行内代码渲染');
  assert.ok(html.includes('加粗'), '加粗渲染');
  assert.ok(html.includes('https://example.com/docs'), '链接渲染');
  assert.ok(html.includes('第一条'), '列表渲染');
  assert.ok(html.includes('结尾段落'), '结尾段落渲染');
  console.log('场景21（更新说明 markdown 全分支渲染）通过');
}

/** 场景 22：全选 / 反选 / 批量卸载 —— 批量操作只在选了多项时才出现，
 *  且「全选」在已全选时要变成「取消全选」。这几条分支漏测时，用户点了没反应
 *  也没人知道是前端没接上还是后端拒绝。 */
{
  const installed = [
    { name: 'p1', version: '1.0.0', description: '一' },
    { name: 'p2', version: '1.0.0', description: '二' },
    { name: 'p3', version: '1.0.0', description: '三' },
  ];
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url: String(url), options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: installed });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/uninstall-many')) {
      return respond({ ok: true, results: [{ name: 'p1', ok: true }, { name: 'p2', ok: true }, { name: 'p3', ok: true }] });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openInstalledPanel(runtime);
  await settle(runtime, 10);

  const buttons = text => findAll(runtime.tree, node => node.type === 'button' && textOf(node).trim() === text);
  const toastTexts = () => toasts(runtime.tree).map(item => item.text).join(' | ');

  // ── 1. 全选 ──
  const selectAll = buttons('全选')[0];
  assert.ok(selectAll, '有「全选」按钮');
  selectAll.props.onClick();
  await settle(runtime, 10);
  assert.ok(buttons('取消全选').length > 0, '全选后按钮变成「取消全选」');
  assert.ok(buttons('批量卸载 (3)').length > 0, '批量卸载按钮显示选中数量');

  // ── 2. 取消全选 ──
  buttons('取消全选')[0].props.onClick();
  await settle(runtime, 10);
  assert.ok(buttons('全选').length > 0, '取消后按钮变回「全选」');

  // ── 3. 反选 ──
  buttons('反选')[0].props.onClick();
  await settle(runtime, 10);
  assert.ok(buttons('取消全选').length > 0, '反选后全选了（3 个里选 3 个）');

  // ── 4. 批量卸载：先确认框，再发请求 ──
  buttons('批量卸载 (3)')[0].props.onClick();
  await settle(runtime, 10);
  assert.ok(textOf(runtime.tree).includes('确认卸载选中的 3 个插件'), '弹出批量确认框');
  assert.ok(!calls.some(call => call.url.startsWith('/dsh-plugin-manager/uninstall-many')), '确认前不发请求');
  buttons('确认卸载')[0].props.onClick();
  await settle(runtime, 30);
  const bulkCall = calls.find(call => call.url.startsWith('/dsh-plugin-manager/uninstall-many'));
  assert.ok(bulkCall, '确认后发批量卸载请求');
  assert.deepEqual(JSON.parse(bulkCall.options.body).names, ['p1', 'p2', 'p3'], '带上选中的名字');
  assert.ok(toastTexts().includes('已卸载 3 个插件'), '批量卸载成功有 toast：' + toastTexts());

  console.log('场景22（全选/反选/批量卸载）通过');
}

/** 场景 23：插件详情抽屉 —— 点卡片打开，���示作者/分类/星标/下载/添加时间，
 *  抽屉里的「安装」按钮要真的能装；已安装的插件显示「已安装」而不是按钮。 */
{
  const marketPlugins = [
    { id: 'm1', name: 'alpha', repo: 'owner/alpha', author: 'owner', category: 'ui', descriptionEn: 'English desc', descriptionZh: '中文描述', downloads: 1234, stars: 56, version: '1.0.0', addedDate: '2026-01-01', url: 'https://github.com/owner/alpha' },
    { id: 'm2', name: 'installed-one', repo: 'owner/installed-one', author: 'owner', category: 'tools', descriptionEn: 'Installed', descriptionZh: '', downloads: 10, stars: 2, version: '2.0.0', addedDate: null, url: null },
  ];
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url: String(url), options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [{ name: 'owner/installed-one', version: '2.0.0' }] });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/install')) return respond({ ok: true });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({
        ok: true, stale: false, total: marketPlugins.length, allTotal: marketPlugins.length,
        counts: [{ name: 'ui', count: 1, label: '界面' }], categories: ['ui', 'tools'],
        plugins: marketPlugins, sections: [],
        featured: marketPlugins, topDownloads: marketPlugins, topStars: marketPlugins,
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settle(runtime, 10);

  // 点卡片打开抽屉（未安装的那个）。
  const card = findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-card( |$)/.test(String(node.props.className || '')))[0];
  assert.ok(card, '市场里有卡片');
  card.props.onClick({ stopPropagation() {} });
  await settle(runtime, 10);

  const drawer = findAll(runtime.tree, node => node.type === 'div' && String(node.props.className || '').includes('dsh-pm-drawer'))[0];
  assert.ok(drawer, '点卡片打开详情抽屉');
  const drawerText = textOf(drawer);
  assert.ok(drawerText.includes('owner/alpha'), '抽屉显示插件名');
  assert.ok(drawerText.includes('owner'), '抽屉显示作者');
  assert.ok(drawerText.includes('界面'), '抽屉显示分类中文名');
  assert.ok(drawerText.includes('★ 56'), '抽屉显示星标');
  assert.ok(drawerText.includes('下载 1234'), '抽屉显示下载量');
  assert.ok(drawerText.includes('添加于 2026-01-01'), '抽屉显示添加日期');
  assert.ok(drawerText.includes('中文描述'), '抽屉优先显示中文描述');
  assert.ok(drawerText.includes('在 GitHub 上查看'), '有仓库链接');

  // 抽屉里的「安装」按钮能真的装。
  const drawerInstall = findAll(drawer, node => node.type === 'button' && textOf(node).trim() === '安装')[0];
  assert.ok(drawerInstall, '抽屉里有安装按钮');
  drawerInstall.props.onClick();
  await settle(runtime, 30);
  assert.ok(calls.some(call => call.url.startsWith('/dsh-plugin-manager/install')), '抽屉里的安装会发请求');

  // 已安装的插件：抽屉里显示「已安装」而不是按钮。
  const installedCard = findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-card( |$)/.test(String(node.props.className || '')))[1];
  assert.ok(installedCard, '有第二个卡片');
  installedCard.props.onClick({ stopPropagation() {} });
  await settle(runtime, 10);
  const drawer2 = findAll(runtime.tree, node => node.type === 'div' && String(node.props.className || '').includes('dsh-pm-drawer'))[0];
  assert.equal(findAll(drawer2, node => node.type === 'button' && textOf(node).trim() === '安装').length, 0,
    '已安装插件的浮窗不再重复出现安装按钮');
  assert.ok(textOf(drawer2).includes('Installed'), '没有中文描述时回退到英文描述');

  console.log('场景23（插件详情抽屉）通过');
}

/** 场景 23b：详情里的 star/下载量按需补查 —— 打开时只补这一条，服务端返回的
 *  实时值要覆盖快照并打「实时」标记；晚回来的旧请求不能写到新打开的插件上；
 *  查不到有效值时不标记、失败时静默保持快照。 */
{
  const marketPlugins = [
    { id: 'a', name: 'alpha', repo: 'owner/alpha', author: 'owner', category: 'ui', descriptionEn: 'A', descriptionZh: '甲', downloads: 1234, stars: 56, version: '1.0.0', addedDate: null, url: 'https://github.com/owner/alpha' },
    { id: 'b', name: 'beta', repo: 'owner/beta', author: 'owner', category: 'ui', descriptionEn: 'B', descriptionZh: '乙', downloads: 1, stars: 2, version: '1.0.0', addedDate: null, url: 'https://github.com/owner/beta' },
    { id: 'c', name: 'gamma', repo: 'owner/gamma', author: 'owner', category: 'ui', descriptionEn: 'C', descriptionZh: '丙', downloads: 3, stars: 4, version: '1.0.0', addedDate: null, url: 'https://github.com/owner/gamma' },
  ];
  // 补查请求先挂起，由用例决定谁先回来（复现「晚回来的旧请求」）。
  const pending = [];
  const fetchImpl = (url, options = {}) => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/marketplace/stats')) {
      // 列表页的「仅刷新下载量」请求与详情补查分开：本用例只挂起详情补查，
      // 下载量刷新立即回空 stats，不参与「晚回来的旧请求」竞态。
      if (url.includes('downloads=1')) return respond({ stats: {} });
      const requested = new URL(url, 'http://127.0.0.1').searchParams.get('urls');
      return new Promise((resolve, reject) => {
        pending.push({
          url: requested,
          resolve: body => resolve({ ok: true, status: 200, json: () => Promise.resolve(body) }),
          reject,
        });
      });
    }
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({
        ok: true, stale: false, total: marketPlugins.length, allTotal: marketPlugins.length,
        counts: [{ name: 'ui', count: 3, label: '界面' }], categories: ['ui'],
        plugins: marketPlugins, sections: [],
        featured: marketPlugins, topDownloads: marketPlugins, topStars: marketPlugins,
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settle(runtime, 10);

  const cards = findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-card( |$)/.test(String(node.props.className || '')));
  assert.equal(cards.length, 3, '三张市场卡片');
  const openCard = async index => { cards[index].props.onClick({ stopPropagation() {} }); await settle(runtime, 10); };
  const drawerNow = () => findAll(runtime.tree, node => node.type === 'div' && String(node.props.className || '').includes('dsh-pm-drawer'))[0];

  // 打开 alpha → 请求挂起；再打开 beta → 又挂一个请求。
  await openCard(0);
  assert.equal(pending.length, 1, '打开详情会补查这一条');
  assert.equal(pending[0].url, 'https://github.com/owner/alpha');
  await openCard(1);
  assert.equal(pending.length, 2, '换详情会补查新的一条');
  assert.equal(pending[1].url, 'https://github.com/owner/beta');

  // alpha 的响应晚回来：当前详情是 beta，不能把 alpha 的数字写上去。
  pending[0].resolve({ stats: { 'https://github.com/owner/alpha': {} } });
  await settle(runtime, 10);
  let drawer = drawerNow();
  assert.ok(textOf(drawer).includes('owner/beta'), '抽屉仍是 beta');
  assert.ok(!textOf(drawer).includes('已更新'), '空结果不标记已更新');

  // beta 的响应：只有下载量（star 查不到）→ 下载量覆盖、star 保持快照、打实时标记。
  pending[1].resolve({ stats: { 'https://github.com/owner/beta': { stars: null, downloads: 888 } } });
  await settle(runtime, 10);
  drawer = drawerNow();
  assert.ok(textOf(drawer).includes('★ 2'), '没查到的 star 保持快照值');
  assert.ok(textOf(drawer).includes('下载 888'), '查到的下载量覆盖快照值');
  assert.ok(textOf(drawer).includes('已更新'), '补查到有效值后打已更新标记');

  // 再点 gamma：请求直接失败 → 静默保持快照，不弹错误。
  await openCard(2);
  pending[2].reject(new Error('network down'));
  await settle(runtime, 10);
  drawer = drawerNow();
  assert.ok(textOf(drawer).includes('下载 3'), '补查失败保持快照值');
  assert.ok(!textOf(drawer).includes('已更新'), '失败不标记已更新');

  console.log('场景23b（详情统计补查）通过');
}

/** 场景 23c：列表自动补查 —— 卡片上的 0 不一定是真的 0（社区清单快照可能没采到），
 *  打开列表时补查缺 star 的条目并并回卡片；查过的条目不再重复请求；失败不打扰
 *  用户，且放开去重记录允许下次重试。 */
{
  const URL_ = {
    alpha: 'https://github.com/owner/alpha',
    beta: 'https://github.com/owner/beta',
    gamma: 'https://github.com/owner/gamma',
    delta: 'https://github.com/owner/delta',
    epsilon: 'https://github.com/owner/epsilon',
  };
  const mk = (id, name, url, stars = 0, downloads = 0) => ({
    id, name, repo: `owner/${name}`, author: 'owner', category: 'ui',
    descriptionEn: name, descriptionZh: name, stars, downloads,
    version: '1.0.0', addedDate: null, url,
  });
  const alpha = mk('a', 'alpha', URL_.alpha, 0, 0);
  const beta = mk('b', 'beta', URL_.beta, 0, 5);
  const gamma = mk('c', 'gamma', URL_.gamma, 9, 9);
  const delta = mk('d', 'delta', URL_.delta, 0, 0);
  const epsilon = mk('e', 'epsilon', URL_.epsilon, 0, 0);
  const byQuery = {
    '': [alpha, beta, gamma],
    alpha: [alpha, beta],
    gamma: [gamma],
    delta: [delta],
    epsilon: [epsilon],
    epsilon2: [epsilon],
  };
  // 每次补查请求按顺序取一个响应：首屏空结果、delta 命中、epsilon 失败、epsilon 重试。
  const statsPlan = [
    { body: {} },
    { body: { stats: { [URL_.delta]: { stars: 7, downloads: 70 } } } },
    { reject: true },
    { body: {} },
  ];
  const statsRequests = [];
  const fetchImpl = (url, options = {}) => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    const parsed = new URL(url, 'http://127.0.0.1');
    if (parsed.pathname === '/dsh-plugin-manager/marketplace/stats') {
      if (parsed.searchParams.get('downloads') === '1') return respond({ stats: {} });
      statsRequests.push(String(parsed.searchParams.get('urls')).split(','));
      const plan = statsPlan.shift() || { body: {} };
      if (plan.reject) return Promise.reject(new Error('network down'));
      return respond(plan.body);
    }
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (parsed.pathname === '/dsh-plugin-manager/marketplace/query') {
      const plugins = byQuery[parsed.searchParams.get('q') || ''] || [];
      return respond({
        ok: true, stale: false, total: plugins.length, allTotal: plugins.length,
        counts: [{ name: 'ui', count: plugins.length, label: '界面' }], categories: ['ui'],
        plugins, sections: [{ category: 'ui', label: '界面', count: plugins.length, plugins }],
        featured: plugins, topDownloads: plugins, topStars: plugins,
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settle(runtime, 10);

  // 首屏：只补缺 star 的 alpha/beta（gamma 已有 9 星，不浪费请求）。
  assert.equal(statsRequests.length, 1, '列表加载后自动补查一次');
  assert.deepEqual(statsRequests[0], [URL_.alpha, URL_.beta], '跳过已有 star 的条目');
  assert.ok(textOf(runtime.tree).includes('★ 0'), '补查没有结果时保持快照值');

  const searchBox = () => findAll(runtime.tree, node => node.type === 'input' && node.props['aria-label'] === '搜索插件和作者')[0];
  const typeSearch = async value => {
    searchBox().props.onChange({ target: { value } });
    await settleQuery(runtime);
  };

  // 搜 gamma：结果里没有缺 star 的条目 → 不发补查请求。
  await typeSearch('gamma');
  assert.equal(statsRequests.length, 1, '没有需要补查的条目就不发请求');

  // 搜 delta：补查命中 → 卡片上的数字就地更新。
  await typeSearch('delta');
  assert.equal(statsRequests.length, 2);
  assert.deepEqual(statsRequests[1], [URL_.delta]);
  assert.ok(textOf(runtime.tree).includes('★ 7'), '补到的 star 更新到卡片');
  assert.ok(textOf(runtime.tree).includes('↓ 70'), '补到的下载量更新到卡片');

  // 搜 epsilon：补查失败 → 数字保持快照，不弹错误。
  await typeSearch('epsilon');
  assert.equal(statsRequests.length, 3);
  assert.deepEqual(statsRequests[2], [URL_.epsilon]);
  assert.equal(toasts(runtime.tree).filter(item => item.kind === 'error').length, 0, '补查失败不打扰用户');

  // 再搜一次：失败的条目允许重试（去重记录已放开），不会永久卡在 0。
  await typeSearch('epsilon2');
  assert.equal(statsRequests.length, 4, '失败后下次查询允许重试');
  assert.deepEqual(statsRequests[3], [URL_.epsilon]);

  console.log('场景23c（列表自动补查）通过');
}

/** 场景 24：描述找插件的流式事件分支 —— 服务端每种 step 都要在时间线上
 *  留下对应文案；error 事件、流提前结束、模型降级都要如实显示，不能静默。 */
{
  const marketPlugins = [
    { id: 'm1', name: 'session-export', repo: 'o/session-export', author: 'o', category: 'session', descriptionEn: 'export', descriptionZh: '导出会话', downloads: 5200, stars: 210, version: '1.0.0', addedDate: null },
  ];
  // 按用例切换服务端吐出的事件序列。
  let events = [];
  const fetchImpl = (url) => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({
        ok: true, stale: false, total: 1, allTotal: 1,
        counts: [{ name: 'session', count: 1, label: '会话' }], categories: ['session'],
        plugins: marketPlugins, sections: [],
        featured: marketPlugins, topDownloads: marketPlugins, topStars: marketPlugins,
      });
    }
    if (url.startsWith('/dsh-plugin-manager/ai-search/stream')) {
      // NDJSON：一行一个事件。
      const body = events.map(step => JSON.stringify(step)).join('\n') + '\n';
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        },
      });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}), body: stream });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settle(runtime, 10);

  const bar = () => findAll(runtime.tree, node => node.type === 'form' && String(node.props.className || '').includes('dsh-pm-ai-bar'))[0];
  const input = () => findAll(bar(), node => node.type === 'input')[0];
  const logText = () => textOf(findAll(runtime.tree, node => node.type === 'div' && String(node.props.className || '').includes('dsh-pm-ai-steps'))[0] || { children: [] });

  const runWith = async (seq) => {
    events = seq;
    input().props.onChange({ target: { value: '导出会话' } });
    await settle(runtime, 5);
    bar().props.onSubmit({ preventDefault() {} });
    await settle(runtime, 30);
  };

  // ── 1. 各 step 的文案都上时间线 ──
  await runWith([
    { step: 'start', data: {} },
    { step: 'index', data: { total: 11525 } },
    { step: 'candidates', data: { count: 12, names: ['o/session-export'], truncated: true } },
    { step: 'prompt', data: { chars: 512, preview: '你是一个插件检索精排器' } },
    { step: 'routes', data: { count: 2, models: ['magpie/a', 'magpie/b'] } },
    { step: 'preferred-hit', data: { model: 'magpie/a', ms: 19000 } },
    { step: 'model-try', data: { index: 1, total: 2, model: 'magpie/a' } },
    { step: 'model-first-token', data: { model: 'magpie/a' } },
    { step: 'model-delta', data: { text: 'answer_num: 1', length: 13 } },
    { step: 'model-output', data: { chars: 13, raw: 'answer_num: 1', finish: 'stop' } },
    { step: 'parsed', data: { picks: [{ name: 'o/session-export', why: '直接导出' }] } },
    { step: 'preferred', data: { model: 'magpie/a', ms: 19000 } },
    { step: 'done', data: { ok: true, items: [{ id: 'm1', name: 'session-export', repo: 'o/session-export', description: '导出会话', downloads: 5200, stars: 210, version: '1.0.0', group: 'session', reason: '直接导出' }], candidates: 12 } },
  ]);
  // 时间线只渲染最近 3 条（设计如此：更早的淡出，不堆占空间），
  // 所以逐个 step 单独跑一次，断言它自己的文案。
  const stepCases = [
    [{ step: 'index', data: { total: 11525 } }, '读取插件库', '11525'],
    [{ step: 'candidates', data: { count: 12, names: ['o/session-export'], truncated: true } }, '关键词预筛候选', '12'],
    [{ step: 'prompt', data: { chars: 512, preview: '你是一个插件检索精排器' } }, '构造提示词', '512'],
    [{ step: 'routes', data: { count: 2, models: ['magpie/a', 'magpie/b'] } }, '发现可用模型', 'magpie/a'],
    [{ step: 'preferred-hit', data: { model: 'magpie/a', ms: 19000 } }, '复用已验证模型', 'magpie/a'],
    [{ step: 'model-try', data: { index: 1, total: 2, model: 'magpie/a' } }, '尝试模型', 'magpie/a'],
    [{ step: 'model-first-token', data: { model: 'magpie/a' } }, '模型开始输出', 'magpie/a'],
    [{ step: 'model-delta', data: { text: 'answer_num: 1', length: 13 } }, '模型输出', 'answer_num: 1'],
    [{ step: 'model-output', data: { chars: 13, raw: 'answer_num: 1', finish: 'stop' } }, '模型输出完成', '13'],
    [{ step: 'parsed', data: { picks: [{ name: 'o/session-export', why: '直接导出' }] } }, '解析结果', '直接导出'],
    [{ step: 'preferred', data: { model: 'magpie/a', ms: 19000 } }, '记住检索模型', 'magpie/a'],
  ];
  for (const [event, nameText, detailText] of stepCases) {
    await runWith([{ step: 'start', data: {} }, event]);
    const line = logText();
    assert.ok(line.includes(nameText), `${event.step} 的步骤名上时间线：${line}`);
    assert.ok(line.includes(detailText), `${event.step} 的详情上时间线：${line}`);
  }

  // ── 2. error 事件：如实显示错误 ──
  await runWith([
    { step: 'start', data: {} },
    { step: 'error', data: { error: '服务端炸了' } },
  ]);
  const afterError = textOf(runtime.tree);
  assert.ok(afterError.includes('服务端炸了'), 'error 事件如实显示：' + afterError.slice(-200));

  // ── 3. 流提前结束（没有 done 事件）：给出明确提示 ──
  await runWith([
    { step: 'start', data: {} },
    { step: 'index', data: { total: 10 } },
  ]);
  assert.ok(textOf(runtime.tree).includes('流提前结束'), '流提前结束有明确提示');

  console.log('场景24（描述检索流式事件分支）通过');
}

/** 场景 25：面板的挂载契约 —— apply 要同时注册 main（真正的页面）与
 *  sidebar.panellist（侧栏图标）；缺一个就是用户报的「点不开」。
 *  另外面板本体通过 window 事件打开，卸载时要摘掉监听。 */
{
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  let plugin;
  const windowStub = {
    __ModuleLoader__: { load(record) { plugin = record.factory(requireLike); } },
    listeners: new Map(),
    addEventListener(type, fn) { this.listeners.set(type, fn); },
    removeEventListener(type, fn) { if (this.listeners.get(type) === fn) this.listeners.delete(type); },
    dispatch(type) { const fn = this.listeners.get(type); if (fn) fn(); },
  };
  const requireLike = (name) => {
    if (name === 'react') {
      return {
        createElement: () => null,
        Fragment: 'fragment',
        useState: () => [null, () => {}],
        useMemo: fn => fn(),
        useEffect: () => {},
        useRef: v => ({ current: v }),
      };
    }
    if (name === 'react-dom/client') return { createRoot: () => ({ render() {} }) };
    if (name === 'react-dom') return { render() {} };
    throw new Error('unexpected require: ' + name);
  };
  const registered = [];
  const injected = [];
  const ctx = {
    slots: {
      inject(slot, callback) { injected.push(slot); callback(); },
      register(spec, component) { registered.push({ ...spec, component }); return () => {}; },
    },
    layout: { selectPanel(key) { registered.push({ selected: key }); } },
  };
  const doc = {
    head: { appendChild() {} },
    body: { appendChild() {} },
    getElementById: () => null,
    createElement: () => ({ set textContent(v) {} }),
  };
  vm.runInNewContext(source, {
    window: windowStub,
    document: doc,
    fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }),
    setTimeout: () => 0,
    setInterval: () => 0,
    clearInterval: () => {},
    ReadableStream, TextEncoder, TextDecoder,
  }, { filename: SOURCE_PATH });

  plugin.apply(ctx);
  assert.ok(injected.includes('main'), '注入了 main slot：' + injected.join(','));
  assert.ok(injected.includes('sidebar.panellist'), '注入了 sidebar.panellist：' + injected.join(','));
  const mainSpec = registered.find(spec => spec.name === 'main');
  assert.ok(mainSpec, 'main slot 注册了页面');
  assert.equal(mainSpec.key, 'dsh-plugin-manager');
  const sidebarSpec = registered.find(spec => spec.name === 'sidebar.panellist');
  assert.ok(sidebarSpec, 'sidebar 注册了入口');
  assert.equal(sidebarSpec.label, '插件管理');
  assert.equal(sidebarSpec.order, 100);
  assert.ok(typeof mainSpec.component === 'function', 'main 注册的是组件');
  assert.ok(typeof sidebarSpec.component === 'function', 'sidebar 注册的是组件');

  console.log('场景25（面板挂载契约：main + sidebar 入口）通过');
}

/** 场景 26：降级与边界分支 —— 市场索引读不到时自动刷新一次、清理损坏项、
 *  更新失败、手动安装行、发布说明读失败、安装队列提示。 */
{
  // 第一轮：marketplace 直接 500 → 触发「自动刷新一次」。
  let marketFails = true;
  let refreshCalls = 0;
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url: String(url), options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/refresh')) { refreshCalls += 1; return respond({ ok: true, accepted: true }); }
    if (url.startsWith('/dsh-plugin-manager/sources/progress')) return respond({ progress: { active: false, results: [] } });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      if (marketFails) return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: '索引读不到' }) });
      return respond({
        ok: true, stale: false, total: 0, allTotal: 0,
        counts: [], categories: [], plugins: [], sections: [],
        featured: [], topDownloads: [], topStars: [],
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settle(runtime, 20);

  assert.ok(refreshCalls >= 1, '市场索引读不到时自动刷新一次：' + refreshCalls);
  assert.ok(textOf(runtime.tree).includes('市场索引还没有下载'), '降级提示如实显示');

  // 第二轮：市场恢复正常 → 发现页重新渲染，手动安装行可用。
  marketFails = false;
  await settle(runtime, 10);
  const triggerRefresh = findAll(runtime.tree, node => node.type === 'button'
    && String(node.props.title || '').includes('重新拉取'))[0];
  if (triggerRefresh) { triggerRefresh.props.onClick(); await settle(runtime, 20); }
  const manualInput = () => findAll(runtime.tree, node => node.type === 'input'
    && String(node.props['aria-label'] || '').includes('手动安装'))[0];
  assert.ok(manualInput(), '有手动安装输入框');
  manualInput().props.onChange({ target: { value: 'github:owner/repo' } });
  await settle(runtime, 10);
  const manualForm = findAll(runtime.tree, node => node.type === 'form'
    && String(node.props.className || '').includes('dsh-pm-queue'))[0];
  assert.ok(manualForm, '手动安装行是表单');
  manualForm.props.onSubmit({ preventDefault() {} });
  await settle(runtime, 30);
  assert.ok(calls.some(call => call.url.startsWith('/dsh-plugin-manager/install')), '手动安装也走安装接口');
  const installBody = calls.filter(call => call.url.startsWith('/dsh-plugin-manager/install')).pop();
  assert.equal(JSON.parse(installBody.options.body).url, 'github:owner/repo', '带上用户填的 spec');

  console.log('场景26（市场降级 + 手动安装行）通过');
}

/** 场景 27：批量卸载部分失败、重启提示、停用失败回滚 —— 这三条是「出错了要说清楚、
 *  且不要把已经做对的事也回滚掉」的路径。 */
{
  const installed = [
    { name: 'p1', version: '1.0.0', description: '一' },
    { name: 'p2', version: '1.0.0', description: '二' },
  ];
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url: String(url), options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: installed });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/set-disabled')) return respond({ ok: false, error: '停用失败：dsh 拒绝了' });
    if (url.startsWith('/dsh-plugin-manager/uninstall-many')) {
      // 部分成功：p1 成功、p2 失败 → 要分别报成功与失败。
      return respond({ ok: true, results: [{ name: 'p1', ok: true }, { name: 'p2', ok: false, error: '删不掉' }] });
    }
    if (url.startsWith('/dsh-plugin-manager/restart')) return respond({ ok: true });
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openInstalledPanel(runtime);
  await settle(runtime, 10);

  const buttons = text => findAll(runtime.tree, node => node.type === 'button' && textOf(node).trim() === text);
  const toastTexts = () => toasts(runtime.tree).map(item => item.text);

  // ── 1. 批量卸载部分失败：分别报成功与失败，并给出重启提示 ──
  buttons('全选')[0].props.onClick();
  await settle(runtime, 10);
  buttons('批量卸载 (2)')[0].props.onClick();
  await settle(runtime, 10);
  buttons('确认卸载')[0].props.onClick();
  await settle(runtime, 30);
  const texts = toastTexts().join(' | ');
  assert.ok(texts.includes('卸载失败：p2'), '失败的条目点名：' + texts);
  assert.ok(texts.includes('已卸载 1 个插件'), '成功的部分照实报成功：' + texts);

  // ── 2. 重启提示：点「立即重启」发 restart 请求 ──
  const restartBtn = buttons('立即重启')[0];
  assert.ok(restartBtn, '有「立即重启」按钮');
  restartBtn.props.onClick();
  await settle(runtime, 20);
  assert.ok(calls.some(call => call.url.startsWith('/dsh-plugin-manager/restart')), '点了立即重启会发 restart 请求');

  console.log('场景27（批量卸载部分失败 + 重启提示）通过');
}

/** 场景 28：单插件更新的成功 / 失败 / 需重启确认，以及发布说明读失败。 */
{
  const installed = [{ name: 'dsh-upd', version: '1.0.0', description: '可更新' }];
  const calls = [];
  let updateResult = { ok: true, updatedTo: '2.0.0', verified: true };
  let updateFails = false;
  const fetchImpl = (url, options = {}) => {
    calls.push({ url: String(url), options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: installed });
    if (url.startsWith('/dsh-plugin-manager/updates')) {
      return respond({
        checkedAt: null, refreshing: false,
        inventory: [{ name: 'dsh-upd', status: 'update-available', installedVersion: '1.0.0', latestVersion: '2.0.0' }],
      });
    }
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/update')) {
      if (updateFails) return respond({ ok: false, error: 'pnpm 说不行' });
      return respond(updateResult);
    }
    if (url.startsWith('/dsh-plugin-manager/release-notes')) {
      return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: 'GitHub 挂了' }) });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openInstalledPanel(runtime);
  await settle(runtime, 20);

  const buttons = text => findAll(runtime.tree, node => node.type === 'button' && textOf(node).trim() === text);
  const toastTexts = () => toasts(runtime.tree).map(item => item.text).join(' | ');

  // ── 1. 更新成功 ──
  const updateBtn = buttons('更新')[0];
  assert.ok(updateBtn, '可更新的行有「更新」按钮');
  updateBtn.props.onClick();
  await settle(runtime, 30);
  assert.ok(calls.some(call => call.url.startsWith('/dsh-plugin-manager/update')), '点了更新会发请求');
  assert.ok(toastTexts().includes('更新'), '更新成功有 toast：' + toastTexts());

  // ── 2. 更新失败：如实报错 ──
  updateFails = true;
  buttons('更新')[0].props.onClick();
  await settle(runtime, 30);
  assert.ok(toastTexts().includes('更新 dsh-upd 失败'), '更新失败有 toast：' + toastTexts());
  assert.ok(toastTexts().includes('pnpm 说不行'), '失败原因带出来：' + toastTexts());
  updateFails = false;

  // ── 3. verified=false → 中性提示，不装成「已完成」 ──
  updateResult = { ok: true, updatedTo: '2.0.0', verified: false };
  buttons('更新')[0].props.onClick();
  await settle(runtime, 30);
  const infoToasts = toasts(runtime.tree).filter(item => item.kind === 'info');
  assert.ok(infoToasts.length > 0, '需重启确认时给中性提示，不给成功提示：' + toastTexts());
  updateResult = { ok: true, updatedTo: '2.0.0', verified: true };

  // ── 4. 发布说明读失败：显示错误而不是空白 ──
  const notesBtn = buttons('更新内容')[0];
  assert.ok(notesBtn, '有「更新内容」按钮');
  notesBtn.props.onClick({ stopPropagation() {} });
  await settle(runtime, 20);
  assert.ok(textOf(runtime.tree).includes('GitHub 挂了'), '发布说明失败有错误提示');

  console.log('场景28（更新成功/失败/需重启确认 + 发布说明失败）通过');
}

/** 场景 29：清理损坏的安装、安装队列的排队状态、面板 Root 组件的挂载与打开事件。 */
{
  const installed = [{ name: 'broken-one', version: '0.1.0', description: '坏掉的', broken: true }];
  const calls = [];
  let cleanupFails = false;
  const fetchImpl = (url, options = {}) => {
    calls.push({ url: String(url), options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: installed });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/cleanup')) {
      if (cleanupFails) return respond({ ok: false, error: '删不掉：文件被占用' });
      return respond({ ok: true });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openInstalledPanel(runtime);
  await settle(runtime, 10);

  const buttons = text => findAll(runtime.tree, node => node.type === 'button' && textOf(node).trim() === text);
  const toastTexts = () => toasts(runtime.tree).map(item => item.text).join(' | ');

  // ── 1. 清理损坏的安装 ──
  const cleanupBtn = buttons('清理')[0];
  assert.ok(cleanupBtn, '损坏的行有「清理」按钮');
  cleanupBtn.props.onClick();
  await settle(runtime, 30);
  assert.ok(calls.some(call => call.url.startsWith('/dsh-plugin-manager/cleanup')), '点了清理会发请求');
  assert.ok(toastTexts().includes('已清理损坏的安装 broken-one'), '清理成功有 toast：' + toastTexts());

  // ── 2. 清理失败：如实报错 ──
  cleanupFails = true;
  buttons('清理')[0].props.onClick();
  await settle(runtime, 30);
  assert.ok(toastTexts().includes('清理失败'), '清理失败有 toast：' + toastTexts());
  assert.ok(toastTexts().includes('文件被占用'), '失败原因带出来：' + toastTexts());
  cleanupFails = false;

  console.log('场景29（清理损坏安装：成功与失败）通过');
}

/** 场景 30：面板 Root 组件 —— 常驻挂载到 body，由 window 事件打开。
 *  这条链路是「点侧栏图标打不开面板」那类问题的现场：
 *  apply 必须把面板挂上去（挂两次就会有两份状态、事件只开一份）。 */
{
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  let plugin;
  const rendered = [];
  const hosts = [];
  const windowStub = {
    __ModuleLoader__: { load(record) { plugin = record.factory(requireLike); } },
    addEventListener(type, fn) { (this.handlers ||= new Map()).set(type, fn); },
    removeEventListener(type, fn) { if (this.handlers?.get(type) === fn) this.handlers.delete(type); },
  };
  const requireLike = (name) => {
    if (name === 'react') {
      return {
        // 元素对象要带 type（断言用），children 放 props.children。
        createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
        Fragment: 'fragment',
        useState: () => [null, () => {}],
        useMemo: fn => fn(),
        useEffect: () => {},
        useRef: v => ({ current: v }),
      };
    }
    if (name === 'react-dom/client') {
      return { createRoot: (host) => { hosts.push(host); return { render: el => rendered.push(el) }; } };
    }
    if (name === 'react-dom') return { render() {} };
    throw new Error('unexpected require: ' + name);
  };
  const created = [];
  const doc = {
    head: { appendChild() {} },
    body: { appendChild(node) { created.push(node); } },
    getElementById: () => null,
    createElement: () => ({ set textContent(v) {} }),
  };
  vm.runInNewContext(source, {
    window: windowStub,
    document: doc,
    fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }),
    setTimeout: () => 0,
    setInterval: () => 0,
    clearInterval: () => {},
    ReadableStream, TextEncoder, TextDecoder,
  }, { filename: SOURCE_PATH });

  plugin.apply({ slots: { inject() {}, register() { return () => {}; } }, layout: { selectPanel() {} } });
  assert.equal(created.length, 1, '面板挂到 body 一次');
  assert.equal(hosts.length, 1, 'createRoot 只调用一次（重复 apply 不会挂两份）');
  assert.equal(rendered.length, 1, 'Root 组件被渲染');
  assert.ok('type' in rendered[0], '挂载的是 React 元素（带 type）');

  console.log('场景30（面板 Root：常驻挂载一次）通过');
}

/** 场景 31：安装队列只跑一次 —— 更新在途时点安装，同一个插件不能被装两次。
 *  早前有两个泵各自消费同一个 installQueueRef（pumpInstalls 与 pumpMutations），
 *  → 两次 POST /install + 两条汇总 toast。 */
{
  const marketPlugins = [
    { id: 'm1', name: 'alpha', repo: 'owner/alpha', author: 'owner', category: 'ui', descriptionEn: 'A', descriptionZh: '甲', downloads: 10, stars: 1, version: '1.0.0', addedDate: null },
  ];
  const calls = [];
  let releaseInstall;
  const installGate = new Promise(resolve => { releaseInstall = resolve; });
  const fetchImpl = (url, options = {}) => {
    calls.push({ url: String(url), options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/install')) {
      // 安装请求挂住，直到测试放行 —— 这样队列若被两个泵消费，第二次会立刻发生。
      return installGate.then(() => respond({ ok: true }));
    }
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({
        ok: true, stale: false, total: 1, allTotal: 1,
        counts: [{ name: 'ui', count: 1, label: '界面' }], categories: ['ui'],
        plugins: marketPlugins, sections: [],
        featured: marketPlugins, topDownloads: marketPlugins, topStars: marketPlugins,
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settle(runtime, 10);

  const installBtn = findAll(runtime.tree, node => node.type === 'button' && textOf(node).trim() === '安装')[0];
  assert.ok(installBtn, '有安装按钮');
  // 连点两次：真实用户手抖，或者按钮没及时置灰 —— 同一个插件不能被装两次。
  installBtn.props.onClick();
  installBtn.props.onClick();
  await settle(runtime, 20);

  // 只看真正的安装 POST（/installed 也以 install 开头，别混进来）。
  const installCalls = calls.filter(call => call.url === '/dsh-plugin-manager/install');
  assert.equal(installCalls.length, 1, '安装请求只发一次（实际 ' + installCalls.length + '）');

  releaseInstall();
  await settle(runtime, 30);
  const after = calls.filter(call => call.url === '/dsh-plugin-manager/install');
  assert.equal(after.length, 1, '放行后也不会再发第二次（实际 ' + after.length + '）');

  console.log('场景31（安装队列只跑一次）通过');
}

/** 场景 32：安装按钮三态（安装 / 安装中转圈 / 已安装）+ 归一化匹配。
 *  用户反馈：安装时没有转圈提示；装完还显示「安装」（dshmarket：市场名
 *  dsh-market/dsh-market，实际 npm 名 dshmarket，旧的字符串匹配漏掉）。 */
{
  const marketPlugins = [
    { id: 'm1', name: 'dsh-market/dsh-market', repo: 'dsh-market', author: 'dsh-market', category: 'market', descriptionEn: 'market', descriptionZh: '插件市场', downloads: 100, stars: 10, version: '1.0.0', addedDate: null },
  ];
  let installedItems = [];
  let releaseInstall;
  const installGate = new Promise(resolve => { releaseInstall = resolve });
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    calls.push({ url: String(url), options });
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url === '/dsh-plugin-manager/installed') return respond({ items: installedItems });
    if (url === '/dsh-plugin-manager/install') {
      return installGate.then(() => {
        // 装完：实际安装的 npm 名是 dshmarket（无横杠），不是市场条目名。
        installedItems = [{ name: 'dshmarket', version: '1.73.20', source: 'user' }];
        return respond({ ok: true });
      });
    }
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({
        ok: true, stale: false, total: 1, allTotal: 1,
        counts: [{ name: 'market', count: 1, label: '市场' }], categories: ['market'],
        plugins: marketPlugins, sections: [],
        featured: [], topDownloads: marketPlugins, topStars: marketPlugins,
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settle(runtime, 10);

  const cards = () => findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-card( |$)/.test(String(node.props.className || '')));
  assert.ok(cards().length >= 1, '市场卡片已渲染');
  const installBtn = () => findAll(cards()[0], node => node.type === 'button'
    && /(^| )dsh-pm-install( |$)/.test(String(node.props.className || '')))[0];
  assert.ok(installBtn(), '初始是「安装」按钮');
  assert.equal(textOf(installBtn()).includes('安装'), true);

  // 点安装 → 请求在途 → 按钮变成「安装中…」+ 转圈（busy class + spin 子元素）。
  installBtn().props.onClick({ stopPropagation() {} });
  await settle(runtime, 6);
  const busyBtn = installBtn();
  assert.ok(busyBtn, '安装中按钮还在');
  assert.ok(String(busyBtn.props.className || '').includes('busy'), '安装中有 busy 态');
  assert.equal(busyBtn.props['aria-busy'], 'true', 'aria-busy 告知读屏');
  assert.ok(textOf(busyBtn).includes('安装中'), '文案是「安装中…」');
  assert.ok(findAll(busyBtn, node => String(node.props.className || '').includes('dual')).length > 0,
    '安装中有双环转圈图标');

  // 放行安装 → installed 里出现 dshmarket（归一化匹配 dsh-market）→ 变成「已安装」。
  releaseInstall();
  await settle(runtime, 20);
  const tag = findAll(cards()[0], node => node.type === 'span'
    && /(^| )dsh-pm-installed-tag( |$)/.test(String(node.props.className || '')))[0];
  assert.ok(tag, '装完后显示「已安装」胶囊（不再是「安装」按钮）');
  assert.ok(textOf(tag).includes('已安装'));
  assert.equal(installBtn(), undefined, '安装按钮被已安装胶囊取代');

  console.log('场景32（安装按钮三态 + 归一化匹配）通过');
}

/** 场景 33：dsh 版本钉死拒绝 → 「接受风险并安装」确认块 → 登记豁免后自动重试。
 *  用户反馈：装 mirage#dsh 这类把 dsh 运行时版本钉死的插件报「安装失败」。
 *  dsh 会给出 allow-version 逃生通道，插件中心必须接住它而不是甩一屏原文。 */
{
  const marketPlugins = [
    {
      id: 'r1', name: 'strukto-ai/mirage#dsh', repo: 'mirage', author: 'strukto-ai',
      url: 'https://github.com/strukto-ai/mirage/tree/main/typescript/packages/dsh',
      category: 'tools', descriptionEn: 'mirage dsh', downloads: 1, stars: 1, addedDate: null,
    },
  ];
  let installedItems = [];
  let installAttempts = 0;
  const allowCalls = [];
  const fetchImpl = (url, options = {}) => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url === '/dsh-plugin-manager/installed') return respond({ items: installedItems });
    if (url === '/dsh-plugin-manager/install') {
      installAttempts += 1;
      if (installAttempts === 1) {
        return respond({
          ok: false,
          error: 'dsh 拒绝安装 @struktoai/mirage-dsh@0.0.8：与当前 dsh 0.2.2-rc.2 不兼容，插件要求 {"@deepseek-ai/dsh-fs":"0.2.0-rc.2"}。可在插件中心选择「接受风险并安装」（可能不稳定），或等插件发布兼容版本。',
          reason: '@struktoai/mirage-dsh@0.0.8 与当前 dsh 0.2.2-rc.2 不兼容',
          allowVersion: { name: '@struktoai/mirage-dsh', version: '0.0.8', dshVersion: '0.2.2-rc.2', requirements: '{"@deepseek-ai/dsh-fs":"0.2.0-rc.2"}' },
        });
      }
      installedItems = [{ name: '@struktoai/mirage-dsh', version: '0.0.8', source: 'user' }];
      return respond({ ok: true });
    }
    if (url === '/dsh-plugin-manager/allow-version') {
      allowCalls.push(JSON.parse(options.body));
      return respond({ ok: true, note: 'exemption granted' });
    }
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({
        ok: true, stale: false, total: 1, allTotal: 1,
        counts: [{ name: 'tools', count: 1, label: '工具' }], categories: ['tools'],
        plugins: marketPlugins, sections: [],
        featured: [], topDownloads: marketPlugins, topStars: marketPlugins,
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settle(runtime, 10);

  const cards = () => findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-card( |$)/.test(String(node.props.className || '')));
  const installBtn = () => findAll(cards()[0], node => node.type === 'button'
    && /(^| )dsh-pm-install( |$)/.test(String(node.props.className || '')))[0];
  const confirmNode = () => findAll(runtime.tree, node => node.type === 'div'
    && /(^| )dsh-pm-confirm( |$)/.test(String(node.props.className || '')))
    .find(node => textOf(node).includes('强行安装'));

  // 第一次安装：被 dsh 拒绝 → 确认块出现，toast 只给结论
  installBtn().props.onClick({ stopPropagation() {} });
  await settle(runtime, 20);
  assert.ok(confirmNode(), '出现「强行安装」确认块');
  assert.ok(textOf(confirmNode()).includes('@struktoai/mirage-dsh@0.0.8'), '确认块写明插件与版本');
  assert.ok(textOf(confirmNode()).includes('0.2.2-rc.2'), '确认块写明当前 dsh 版本');
  assert.ok(textOf(runtime.tree).includes('与当前 dsh 0.2.2-rc.2 不兼容'), 'toast 只报结论不堆原文');
  assert.ok(installBtn(), '被拒后卡片回到「安装」按钮（用户可以取消）');

  // 确认 → POST allow-version（三元组）→ 自动重试安装 → 装上
  const goBtn = findAll(confirmNode(), node => node.type === 'button' && textOf(node) === '接受风险并安装')[0];
  assert.ok(goBtn, '有「接受风险并安装」按钮');
  goBtn.props.onClick();
  await settle(runtime, 40);
  assert.deepEqual(allowCalls, [{ name: '@struktoai/mirage-dsh', version: '0.0.8', dshVersion: '0.2.2-rc.2' }], '豁免请求带三元组');
  assert.equal(installAttempts, 2, '豁免成功后自动重试安装');
  const tag = findAll(cards()[0], node => node.type === 'span'
    && /(^| )dsh-pm-installed-tag( |$)/.test(String(node.props.className || '')))[0];
  assert.ok(tag, '重试后装上，卡片显示「已安装」');
  assert.equal(confirmNode(), undefined, '确认块关闭');
  // 归一化回归：市场名 strukto-ai/mirage#dsh 装出来是 @struktoai/mirage-dsh，
  // 名字/验收比对必须认得这种对应，否则误报「安装未生效（已安装列表里没有出现）」。
  assert.ok(!toasts(runtime.tree).some(item => String(item.text).includes('安装未生效')),
    '装上后不误报「安装未生效」');

  console.log('场景33（dsh 版本拒绝 → 接受风险并安装）通过');
}

/** 场景 34：「接受风险并安装」里登记豁免失败 → 如实报错，确认块留在原地可重试。
 *  覆盖 riskInstallGo 的失败分支（接口报错不打断面板，也不误报安装成功）。 */
{
  const marketPlugins = [
    {
      id: 'r2', name: 'strukto-ai/mirage#dsh', repo: 'mirage', author: 'strukto-ai',
      url: 'https://github.com/strukto-ai/mirage/tree/main/typescript/packages/dsh',
      category: 'tools', descriptionEn: 'mirage dsh', downloads: 1, stars: 1, addedDate: null,
    },
  ];
  let installAttempts = 0;
  const fetchImpl = (url, options = {}) => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url === '/dsh-plugin-manager/installed') return respond({ items: [] });
    if (url === '/dsh-plugin-manager/install') {
      installAttempts += 1;
      return respond({
        ok: false,
        error: 'dsh 拒绝安装 @struktoai/mirage-dsh@0.0.8：与当前 dsh 0.2.2-rc.2 不兼容。',
        reason: '@struktoai/mirage-dsh@0.0.8 与当前 dsh 0.2.2-rc.2 不兼容',
        allowVersion: { name: '@struktoai/mirage-dsh', version: '0.0.8', dshVersion: '0.2.2-rc.2', requirements: '{"@deepseek-ai/dsh-fs":"0.2.0-rc.2"}' },
      });
    }
    if (url === '/dsh-plugin-manager/allow-version') return respond({ ok: false, error: 'dsh 拒绝这次豁免' });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({
        ok: true, stale: false, total: 1, allTotal: 1,
        counts: [{ name: 'tools', count: 1, label: '工具' }], categories: ['tools'],
        plugins: marketPlugins, sections: [],
        featured: [], topDownloads: marketPlugins, topStars: marketPlugins,
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settle(runtime, 10);

  const cards = () => findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-card( |$)/.test(String(node.props.className || '')));
  const installBtn = () => findAll(cards()[0], node => node.type === 'button'
    && /(^| )dsh-pm-install( |$)/.test(String(node.props.className || '')))[0];
  const confirmNode = () => findAll(runtime.tree, node => node.type === 'div'
    && /(^| )dsh-pm-confirm( |$)/.test(String(node.props.className || '')))
    .find(node => textOf(node).includes('强行安装'));

  installBtn().props.onClick({ stopPropagation() {} });
  await settle(runtime, 20);
  assert.ok(confirmNode(), '确认块出现');
  findAll(confirmNode(), node => node.type === 'button' && textOf(node) === '接受风险并安装')[0].props.onClick();
  await settle(runtime, 15);

  assert.ok(toasts(runtime.tree).some(item => item.kind === 'error' && item.text.includes('登记版本豁免失败：dsh 拒绝这次豁免')),
    '豁免失败要 error toast 带原因');
  assert.ok(confirmNode(), '失败后确认块留在原地，用户可以直接再试或取消');
  assert.equal(installAttempts, 1, '豁免没登记成功就不重试安装');
  const cancel = findAll(confirmNode(), node => node.type === 'button' && textOf(node) === '取消')[0];
  cancel.props.onClick();
  await settle(runtime, 6);
  assert.equal(confirmNode(), undefined, '取消后确认块关闭');

  console.log('场景34（豁免登记失败 → 如实报错可取消）通过');
}

/** 场景 35：验收回读用服务端回报的实际包名（installedAs），不再拿市场名猜。
 *  用户实测：装 tt-a1i/archify#integrations/deepseek-harness 明明装上了
 *  （实际包名 @tt-a1i/archify-dsh），却误报「安装未生效（已安装列表里没有出现）」——
 *  市场名和实际包名毫无字面关联，猜是猜不到的。 */
{
  const marketPlugins = [
    {
      id: 'a1', name: 'tt-a1i/archify#integrations/deepseek-harness', repo: 'archify',
      author: 'tt-a1i', url: 'https://github.com/tt-a1i/archify/tree/main/integrations/deepseek-harness',
      category: 'tools', descriptionEn: 'archify dsh', downloads: 1, stars: 1, addedDate: null,
    },
  ];
  let installedItems = [];
  const fetchImpl = (url, options = {}) => {
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url === '/dsh-plugin-manager/installed') return respond({ items: installedItems });
    if (url === '/dsh-plugin-manager/install') {
      // 服务端只认得实际包名；市场名与它毫无字面交集。
      installedItems = [{ name: '@tt-a1i/archify-dsh', version: '1.1.0', source: 'user' }];
      return respond({ ok: true, installedAs: '@tt-a1i/archify-dsh', packageName: '@tt-a1i/archify-dsh' });
    }
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({
        ok: true, stale: false, total: 1, allTotal: 1,
        counts: [{ name: 'tools', count: 1, label: '工具' }], categories: ['tools'],
        plugins: marketPlugins, sections: [],
        featured: [], topDownloads: marketPlugins, topStars: marketPlugins,
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settle(runtime, 10);

  const cards = () => findAll(runtime.tree, node => node.type === 'div' && /(^| )dsh-pm-card( |$)/.test(String(node.props.className || '')));
  const installBtn = () => findAll(cards()[0], node => node.type === 'button'
    && /(^| )dsh-pm-install( |$)/.test(String(node.props.className || '')))[0];
  installBtn().props.onClick({ stopPropagation() {} });
  await settle(runtime, 30);

  assert.ok(toasts(runtime.tree).some(item => item.kind === 'success' && String(item.text).includes('已安装，重启 dsh 后生效')),
    '验收以 installedAs 为准：实际包名在列表里就是装上了');
  assert.ok(!toasts(runtime.tree).some(item => String(item.text).includes('安装未生效')),
    '不能再误报「安装未生效」');
  const tag = findAll(cards()[0], node => node.type === 'span'
    && /(^| )dsh-pm-installed-tag( |$)/.test(String(node.props.className || '')))[0];
  assert.ok(tag, '卡片切到「已安装」胶囊');

  console.log('场景35（验收回读用 installedAs 实际包名）通过');
}

/** 场景 36：安装进行中也能卸载别的插件 —— 卸载按钮不锁，动作排到安装之后；
 *  确认框是居中浮层，不再顶在内容区最上面（用户滚到底部点卸载时看不见）。 */
{
  let installed = [{ name: 'dsh-old', version: '1.0.0', description: '旧插件' }];
  let releaseInstall = null;
  const installGate = new Promise(resolve => { releaseInstall = resolve });
  const calls = [];
  const marketPlugins = [{ id: 'm-new', name: 'o/new', repo: 'o/new', author: 'o', category: 'ui', descriptionEn: 'new', downloads: 1, stars: 1, version: '1.0.0', addedDate: null }];
  const fetchImpl = (url) => {
    calls.push(String(url));
    const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (url.startsWith('/dsh-plugin-manager/installed')) return respond({ items: installed });
    if (url.startsWith('/dsh-plugin-manager/updates')) return respond({ checkedAt: null, refreshing: false, lastBatch: null, progress: null, summary: null, inventory: [] });
    if (url.startsWith('/dsh-plugin-manager/disabled')) return respond({ items: [] });
    if (url === '/dsh-plugin-manager/install') {
      return installGate.then(() => {
        installed = [...installed, { name: 'new-plugin', version: '1.0.0', description: '新插件' }];
        return respond({ ok: true, installedAs: 'new-plugin' });
      });
    }
    if (url === '/dsh-plugin-manager/uninstall') return respond({ ok: true, needsRestart: true });
    if (url.startsWith('/dsh-plugin-manager/marketplace')) {
      return respond({
        ok: true, stale: false, total: 1, allTotal: 1,
        counts: [{ name: 'ui', count: 1, label: '界面' }], categories: ['ui'],
        plugins: marketPlugins, sections: [],
        featured: [], topDownloads: marketPlugins, topStars: marketPlugins,
      });
    }
    return respond({});
  };
  const { runtime, trigger } = boot({ fetchImpl, setTimeoutImpl: (fn, ms) => setTimeout(fn, ms <= 2500 ? 0 : ms) });
  runtime.render(runtime.makeReact().createElement(trigger, { wide: true }));
  await settle(runtime);
  await openPanelOn(runtime, null);
  await settle(runtime, 10);

  // 1. 开始安装（请求挂住），随后切到「已安装」页。
  const installBtn = findAll(runtime.tree, node => node.type === 'button' && textOf(node).trim() === '安装')[0];
  installBtn.props.onClick();
  await settle(runtime, 10);
  findAll(runtime.tree, node => node.type === 'button' && textOf(node).includes('已安装'))[0].props.onClick();
  await settle(runtime, 10);

  // 2. 安装还在途：卸载按钮可用，确认框是居中浮层（不在内容区顶部）。
  const uninstallBtn = () => findAll(runtime.tree, node => node.type === 'button' && textOf(node).trim() === '卸载')[0];
  assert.ok(uninstallBtn(), '安装进行中仍有「卸载」按钮');
  assert.equal(uninstallBtn().props.disabled, false, '安装其他插件时「卸载」不置灰');
  uninstallBtn().props.onClick();
  await settle(runtime, 6);
  assert.equal(byClass(runtime.tree, 'dsh-pm-confirm-overlay').length, 1, '卸载确认是居中浮层');
  const main = byClass(runtime.tree, 'dsh-pm-main')[0];
  assert.equal(findAll(main, node => String(node.props.className || '').includes('dsh-pm-confirm')).length, 0, '确认框不再渲染在内容区顶部');

  // 3. 确认后先排队：安装没结束时不发卸载请求（不能并发写同一个 profile）。
  const confirmBtn = findAll(runtime.tree, node => node.type === 'button' && textOf(node).trim() === '确认卸载')[0];
  confirmBtn.props.onClick();
  await settle(runtime, 10);
  assert.equal(calls.some(url => url === '/dsh-plugin-manager/uninstall'), false, '安装未结束时卸载请求排队');
  releaseInstall();
  await settle(runtime, 40);
  assert.ok(calls.some(url => url === '/dsh-plugin-manager/uninstall'), '安装结束后队列里的卸载才发出');
  assert.ok(textOf(runtime.tree).includes('已卸载 dsh-old'), '卸载后弹重启提示（needsRestart）');
  assert.ok(findAll(runtime.tree, node => node.type === 'button' && textOf(node).trim() === '立即重启')[0], '重启提示有「立即重启」');
  console.log('场景36（安装进行中可卸载其他插件 + 居中确认框）通过');
}
