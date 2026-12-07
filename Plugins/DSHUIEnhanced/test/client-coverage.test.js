import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { Runtime, findAll, textOf } from '../../DSHArchiveManager/test/helpers/react-runtime.js';

const sourceURL = new URL('../client/client.js', import.meta.url);
const source = await readFile(sourceURL, 'utf8');
const key = 'dsh-ui-enhanced.appearance';
const photo = 'data:image/png;base64,AA==';
const jpeg = 'data:image/jpeg;base64,AA==';

function mount({
  saved = null, pinned = [], pluginItems = [], pluginError = '', manager,
  sessionItems = { ids: [], byId: {} }, skills, badPins = false, writeFails = false, hasBody = true,
  optionalServices = true, hasSkillsManager = false, sidebarState = null, badSidebarState = false,
  createSession, navigationSignal = new AbortController().signal, conversation,
  barePanels = false, missingCorePanels = false, unavailablePanels = [],
  throwingPanels = [],
  companyLabel = '公司协作',
} = {}) {
  const runtime = new Runtime();
  const react = runtime.makeReact();
  react.isValidElement = node => Boolean(node && typeof node === 'object' && node.type && node.props);
  react.cloneElement = (node, props, ...children) => ({
    ...node,
    props: { ...node.props, ...props, ...(children.length ? { children: children[0] } : {}) },
    children: children.length ? children : node.children,
  });
  const cleanups = [];
  const originalEffect = react.useEffect;
  const railEffects = new Map();
  react.useEffect = (setup, deps) => {
    const slot = runtime.current;
    const index = slot.order;
    if (!railEffects.has(slot)) railEffects.set(slot, new Map());
    const effects = railEffects.get(slot);
    originalEffect(() => {
      effects.get(index)?.();
      effects.set(index, setup());
    }, deps);
  };
  cleanups.push(() => railEffects.forEach(effects => effects.forEach(cleanup => cleanup?.())));
  const links = new Set();
  const images = [];
  const canvases = [];
  const selectors = new Map();
  const observers = new Set();
  let observerPending = false;
  let syncPanels;
  class FixedOverlay {
    constructor(buttons) { this.buttons = buttons; this.textContent = buttons.map(b => b.textContent).join(''); }
    querySelectorAll() { return this.buttons; }
  }
  const properties = new Map();
  const dataset = {};
  const rootDataset = {};
  const rootProperties = new Map();
  let plugin;
  let railElement = null;
  let railHost = null;
  const components = new Map();
  const settingsSections = new Map();
  const slotSubscriptions = new Map();
  const injected = [];
  const missingServices = new Set();
  let skillsManagerPresent = hasSkillsManager;
  let notifications = 0;
  let writeError = writeFails;
  let corruptPins = badPins;
  let sidebarSaved = sidebarState;
  let activePanelId = null;
  let subscribed = false;
  let savedPins = pinned;
  const iconProps = [];
  const serviceCalls = [];
  const layout = {
    toggleSidebar: () => serviceCalls.push('toggle'),
    beginNavigation: () => navigationSignal,
    selectPanel: id => {
      if (throwingPanels.includes(id)) throw new Error(`main key 未注册：${id}`);
      activePanelId = id;
      serviceCalls.push(`panel:${id}`);
    },
    hasMainPanel: id => !unavailablePanels.includes(id),
    panelInfo: { subscribe: () => () => {}, getSnapshot: () => ({ activePanelId }) },
  };
  const remoteService = { mcpManager: manager, skills };
  const sessionService = {
    create: createSession,
    list: { subscribe: () => () => {}, getSnapshot: () => sessionItems },
    binding: id => sessionItems.ids.includes(id) ? {} : undefined,
  };
  const workspaceService = { openSession: id => serviceCalls.push(`session:${id}`) };
  const getContext = name => {
    if (name === 'layout') return layout;
    if (missingServices.has(name)) return undefined;
    if (!optionalServices) throw new Error(`optional service requested during activation: ${name}`);
    if (name === 'remote') return remoteService;
    if (name === 'sessions') return sessionService;
    if (name === 'uiWorkspace') return workspaceService;
    if (name === 'conversation') return conversation;
    throw new Error(`unexpected service ${name}`);
  };
  const domListeners = new Map();
  let body = hasBody ? { children: [], appendChild(node) { this.children.push(node); }, querySelector: selector => selectors.get(selector), dataset, style: {
    removeProperty: name => properties.delete(name),
    setProperty: (name, value) => properties.set(name, value),
  } } : null;
  react.useSyncExternalStore = (subscribe, snapshot) => {
    if (!subscribed) {
      cleanups.push(subscribe(() => { notifications++; }));
      subscribed = true;
    }
    return snapshot();
  };
  const window = {
    setTimeout: (callback, ms) => setTimeout(callback, ms === 4000 ? 10 : 0),
    clearTimeout,
    createImageBitmap: file => new Promise((resolve, reject) => images.push({ file, resolve, reject })),
    fetch: async url => {
      assert.equal(url, '/dsh-plugin-manager/installed');
      return { ok: !pluginError, json: async () => ({ items: pluginItems, error: pluginError }) };
    },
    localStorage: {
      getItem: name => name === key ? saved
        : name === 'dsh-ui-enhanced.pinned-plugins' ? (corruptPins ? '{invalid' : JSON.stringify(savedPins))
        : name === 'dsh-ui-enhanced.sidebar-state' ? (badSidebarState ? '{invalid' : sidebarSaved)
        : null,
      setItem(name, value) {
        assert.ok([key, 'dsh-ui-enhanced.pinned-plugins', 'dsh-ui-enhanced.sidebar-state'].includes(name));
        if (writeError) throw new Error('quota');
        if (name === key) saved = value;
        else if (name === 'dsh-ui-enhanced.sidebar-state') {
          sidebarSaved = value;
        } else {
          corruptPins = false;
          savedPins = JSON.parse(value);
        }
      },
    },
    Event: class {
      constructor(type) { this.type = type; }
    },
    addEventListener(type, listener) {
      const listeners = domListeners.get(type) ?? new Set();
      listeners.add(listener);
      domListeners.set(type, listeners);
    },
    removeEventListener(type, listener) {
      domListeners.get(type)?.delete(listener);
    },
    dispatchEvent(event) {
      domListeners.get(event.type)?.forEach(listener => listener(event));
      return true;
    },
    __ModuleLoader__: {
      load({ id, factory }) {
        assert.equal(id, 'dsh-ui-enhanced');
        plugin = factory(name => {
          if (name === 'react') return react;
          if (name === 'react-dom/client') return {
            createRoot(host) {
              assert.equal(host, railHost);
              return {
                render(element) { railElement = element; },
                unmount() { railElement = null; },
              };
            },
          };
          throw new Error(`unexpected module ${name}`);
        });
      },
    },
  };
  const document = {
    documentElement: { dataset: rootDataset, style: {
      removeProperty: name => rootProperties.delete(name),
      setProperty: (name, value) => rootProperties.set(name, value),
    } },
    createElement(tag) {
      if (tag === 'link') return { remove() { links.delete(this); } };
      if (tag === 'span') {
        let text = '';
        return {
          className: '',
          dataset: {},
          innerHTML: '',
          getBoundingClientRect: () => ({ width: 26, height: 26, left: 290, right: 316 }),
          get textContent() { return text; },
          set textContent(value) {
            text = value;
            observerPending = true;
          },
          children: [],
          appendChild(node) { node.parentElement = this; this.children.push(node); },
          remove() { this.parentElement?.children?.splice(this.parentElement.children.indexOf(this), 1); },
        };
      }
      if (['button', 'section', 'p'].includes(tag)) {
        const attributes = new Map();
        const listeners = new Map();
        return {
          type: '',
          className: '',
          dataset: {},
          title: '',
          innerHTML: '',
          getBoundingClientRect: () => ({ width: 26, height: 26, left: 294, right: 320 }),
          addEventListener(type, listener) { listeners.set(type, listener); },
          click(event) { return listeners.get('click')?.(event); },
          appendChild(node) { node.remove(); node.parentElement = this; this.child = node; },
          removeChild(node) { node.parentElement = null; delete this.child; },
          remove() { this.parentElement?.removeChild(this); },
          getAttribute(name) { return attributes.get(name) ?? null; },
          setAttribute(name, value) { attributes.set(name, String(value)); },
          querySelector(selector) {
            if (!this.details) {
              let self;
              const summary = {
                child: undefined,
                appendChild(node) { node.remove(); node.parentElement = this; this.child = node; },
                removeChild(node) { node.parentElement = null; delete this.child; },
                querySelector(name) { return name === '.dsh-ui-task-chevron' ? self.chevron : null; },
              };
              const details = {
                open: true,
                summary,
                chevron: {
                  innerHTML: '',
                  dataset: {},
                  getBoundingClientRect: () => ({ width: 26, height: 26, left: 290, right: 316 }),
                },
                listeners: new Map(),
                addEventListener(type, listener) { details.listeners.set(type, listener); },
                querySelector(name) { return name === '.dsh-ui-task-chevron' ? details.chevron : null; },
              };
              self = details;
              this.details = details;
              this.summary = summary;
            }
            if (selector === '.dsh-ui-sidebar-task-header') return this.summary;
            if (selector === '.dsh-ui-task-chevron') return this.details.chevron;
            if (selector !== 'details') return null;
            return this.details;
          },
        };
      }
      if (tag === 'div') {
        railHost = {
          id: '',
          remove() { if (body) body.children = body.children.filter(child => child !== this); },
        };
        return railHost;
      }
      assert.equal(tag, 'canvas');
      const canvas = {
        getContext: type => { assert.equal(type, '2d'); return { fillRect() {}, drawImage() {} }; },
        toDataURL: (type, quality) => {
          assert.equal(type, 'image/jpeg');
          assert.equal(quality, .76);
          return canvas.image ?? jpeg;
        },
      };
      canvases.push(canvas);
      return canvas;
    },
    head: { appendChild: link => links.add(link) },
    addEventListener(type, listener) {
      const listeners = domListeners.get(type) ?? new Set();
      listeners.add(listener);
      domListeners.set(type, listeners);
    },
    removeEventListener(type, listener) {
      domListeners.get(type)?.delete(listener);
    },
    getElementById: id => id === 'dsh-ui-enhanced-rail-root' ? railHost : null,
    querySelectorAll: selector => selectors.get(selector) ?? [],
    querySelector: selector => selectors.get(selector),
  };
  Object.defineProperty(document, 'body', { get: () => body });
  vm.runInNewContext(source, {
    window,
    document,
    AbortController,
    HTMLElement: FixedOverlay,
    getComputedStyle: () => ({ position: 'fixed' }),
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { observers.add(this.callback); }
      disconnect() { observers.delete(this.callback); }
    },
  }, { filename: fileURLToPath(sourceURL) });

  assert.deepEqual([...plugin.inject], ['slots', 'layout']);
  plugin.apply({
    effect: setup => cleanups.push(setup()),
    get: getContext,
    locale: { resolveText: value => (value && typeof value === 'object' ? value.zh ?? value.en : undefined) },
    slots: {
      inject(slot, setup) {
        injected.push(slot);
        const dispose = setup();
        if (typeof dispose === 'function') cleanups.push(dispose);
        return dispose;
      },
      register(spec, render) {
        assert.match(spec.id, /^dsh-ui-/);
        components.set(spec.name, { spec, render });
        if (spec.name === 'settings.section') settingsSections.set(spec.id, { spec, render });
        slotSubscriptions.get(spec.name)?.forEach(callback => callback());
        return () => {
          components.delete(spec.name);
          if (spec.name === 'settings.section') settingsSections.delete(spec.id);
        };
      },
      subscribe(name, callback) {
        if (name === 'sidebar.panellist') syncPanels = callback;
        const listeners = slotSubscriptions.get(name) ?? new Set();
        listeners.add(callback);
        slotSubscriptions.set(name, listeners);
        return () => listeners.delete(callback);
      },
      entriesOfSlot(name) {
        if (name === 'sidebar.panellist') {
          const entries = [
            { options: { id: 'plugins', label: '插件' } },
            {
              options: { id: 'dsh-archive-manager', label: '归档管理', order: 300 },
              component: () => react.createElement('svg', { 'data-plugin-icon': 'archive' }),
            },
            { options: { id: 'dsh-plugin-manager', label: '插件管理' } },
            {
              options: { id: 'context', label: { zh: '上下文洞察', en: 'Context Insight' }, order: 20 },
              ...(barePanels ? {} : { component: () => react.createElement('svg', { 'data-plugin-icon': 'context' }) }),
            },
            {
              options: { id: 'company', label: companyLabel, order: 40 },
              component: props => {
                iconProps.push(props);
                return react.createElement('svg', { 'data-plugin-icon': 'company' });
              },
            },
            { options: { id: 'dsh-approvals', label: '待审批' } },
            { options: { id: 'schedules', label: () => '计划任务' } },
          ];
          return missingCorePanels
            ? entries.filter(entry => entry.options.id !== 'context' && entry.options.id !== 'company')
            : entries;
        }
        if (name !== 'settings.section') return [];
        return [
          ...[...settingsSections.values()].map(section => ({ options: section.spec })),
          ...(skillsManagerPresent ? [{ options: { id: 'skills-manager' } }] : []),
        ];
      },
    },
  });
  runtime.render(react.createElement(components.get('settings.general.item').render));
  const find = predicate => findAll(runtime.repaint(), predicate);
  const button = label => find(node => node.type === 'button' && (node.props['aria-label'] === label || textOf(node) === label))[0];
  const click = label => button(label).props.onClick();
  const fileInput = find(node => node.type === 'input' && node.props.type === 'file')[0];
  const upload = file => {
    const currentTarget = { files: file ? [file] : [], value: 'chosen' };
    const result = fileInput.props.onChange({ currentTarget });
    assert.equal(currentTarget.value, '');
    return result;
  };
  const chooseFilter = value => click(value);
  const renderComponent = (component, props = {}) =>
    runtime.render(react.createElement(component.render, props));
  const renderRail = () => runtime.render(railElement);
  return {
    links, images, canvases, selectors, dataset, rootDataset, properties, find, button, click, upload, chooseFilter,
    failWrite: () => { writeError = true; },
    syncPanels: () => syncPanels(),
    mutate: () => [...observers].forEach(callback => callback()),
    flushMutations() {
      for (let round = 0; observerPending && round < 5; round++) {
        observerPending = false;
        this.mutate();
      }
      assert.equal(observerPending, false, 'Sidebar mutations should settle without scheduling another delivery');
    },
    dispatch: (type, event) => domListeners.get(type)?.forEach(callback => callback(event)),
    showOverlay: buttons => { body.children = [new FixedOverlay(buttons)]; },
    events: domListeners,
    get saved() { return saved; },
    get notifications() { return notifications; },
    get injected() { return injected; },
    get components() { return components; },
    get settingsSections() { return settingsSections; },
    renderComponent,
    renderRail,
    get iconProps() { return iconProps; },
    get serviceCalls() { return serviceCalls; },
    get body() { return body; },
    get pins() { return savedPins; },
    get sidebarSaved() { return sidebarSaved; },
    setSkillsManager(present) {
      skillsManagerPresent = present;
      slotSubscriptions.get('settings.section')?.forEach(callback => callback());
    },
    setMissingService(name, missing = true) {
      if (missing) missingServices.add(name);
      else missingServices.delete(name);
    },
    text: () => textOf(runtime.repaint()),
    ready() {
      body = { children: [], dataset, style: {
        removeProperty: name => properties.delete(name),
        setProperty: (name, value) => properties.set(name, value),
      }, appendChild(node) { this.children.push(node); } };
      domListeners.get('DOMContentLoaded').forEach(listener => listener());
    },
    dispose: () => cleanups.reverse().forEach(cleanup => cleanup()),
  };
}

test('activates with only the core layout and slot services', () => {
  const ui = mount({ optionalServices: false });
  assert.equal(ui.rootDataset.dshUiEnhanced, '1');
  assert.equal(ui.dataset.dshUiNeutral, '1');
  assert.equal(ui.dataset.dshUiBackground, undefined);
  assert.equal(ui.links.size, 1);
  ui.dispose();
});

test('native settings control the live background, preview, filters, and reload', () => {
  const ui = mount();
  assert.deepEqual(ui.injected, [
    'settings.general.item', 'settings.section', 'settings.section',
    'conversation.hero.frame', 'sidebar.session.action',
  ]);
  const [link] = ui.links;
  assert.equal(link.href, '/dsh-ui-enhanced/stylesheet');
  assert.equal(link.rel, 'stylesheet');
  assert.equal(ui.rootDataset.dshUiEnhanced, '1');
  assert.equal(ui.dataset.dshUiNeutral, '1');
  assert.equal(ui.dataset.dshUiBackground, undefined);
  assert.equal(ui.find(node => node.props.className === 'dsh-ui-option').length, 16);
  assert.match(ui.text(), /选择背景后将在这里显示/);
  ui.chooseFilter('冷色');
  assert.equal(ui.button('暖沙'), undefined);
  ui.click('海雾');
  assert.equal(ui.dataset.dshUiBackground, 'ocean');
  assert.equal(ui.find(node => node.props['aria-label'] === '背景预览')[0].props['data-dsh-ui-art'], 'ocean');
  assert.equal(ui.button('应用 海雾').props['aria-pressed'], true);
  ui.chooseFilter('系统默认');
  assert.equal(ui.find(node => node.props.className === 'dsh-ui-option').length, 1);
  ui.click('背景已开启');
  assert.equal(ui.dataset.dshUiBackground, undefined);
  assert.ok(ui.notifications > 0);
  const second = mount({ saved: ui.saved });
  assert.equal(second.rootDataset.dshUiEnhanced, '1');
  assert.equal(second.dataset.dshUiBackground, undefined);
  second.click('开启背景');
  assert.equal(second.rootDataset.dshUiEnhanced, '1');
  assert.equal(second.dataset.dshUiBackground, 'ocean');
  second.click('恢复默认背景');
  assert.equal(second.dataset.dshUiBackground, 'canvas');
  ui.dispose();
  link.onerror();
  second.dispose();
  assert.equal(ui.links.size, 0);
  assert.equal(second.dataset.dshUiBackground, undefined);
  assert.equal(second.rootDataset.dshUiEnhanced, undefined);
});

test('service rail keeps the fixed commands and exposes only the prototype more menu', async () => {
  const ui = mount({ pluginItems: [{ name: 'demo-plugin' }] });
  ui.renderRail();
  await new Promise(resolve => setTimeout(resolve, 0));
  const tree = ui.renderRail();
  const aside = findAll(tree, node => node.props.className === 'dsh-ui-rail')[0];
  assert.equal(aside.props.className, 'dsh-ui-rail');
  const button = title => findAll(tree, node => node.type === 'button' && node.props.title === title)[0];
  assert.equal(button('会话').props['aria-current'], 'page');
  ui.selectors.set('.pI_x6G_frame[data-sidebar-collapsed]', {});
  button('DSH 首页').props.onClick();
  button('插件').props.onClick();
  assert.deepEqual(ui.serviceCalls, ['panel:null', 'toggle', 'panel:dsh-plugin-manager']);
  assert.equal(button('计划任务').props['aria-label'], '计划任务');
  assert.equal(button('设置'), undefined);
  assert.equal(button('用户账号').props.className, 'dsh-ui-rail-button dsh-ui-account-button');
  const more = button('更多');
  assert.equal(more.props['aria-expanded'], false);
  assert.equal(findAll(more, node => node.type === 'use')[0].props.href, '#dsw-icon-ellipsis-outline-regular');
  more.props.onClick();
  const repainted = ui.renderRail();
  const openedMore = findAll(repainted, node => node.type === 'button' && node.props.title === '更多')[0];
  assert.equal(openedMore.props['aria-expanded'], true);
  ui.dispatch('click', { target: { closest: () => ({}) } });
  const menu = findAll(repainted, node => node.props?.className === 'dsh-ui-rail-menu dsh-ui-rail-menu-extensions')[0];
  assert.deepEqual(
    findAll(menu, node => node.props?.['data-plugin-icon']).map(node => node.props['data-plugin-icon']),
    ['context', 'company', 'archive'],
  );
  assert.equal(textOf(menu.children[0]), '上下文洞察');
  assert.equal(textOf(menu.children[1]), '公司协作');
  assert.equal(textOf(menu.children[2]), '归档管理');
  assert.equal(textOf(menu.children[4]), '浏览更多插件');
  assert.equal(textOf(menu.children[5]), '创建你的插件');
  assert.deepEqual(
    findAll(menu, node => node.type === 'use').map(node => node.props.href),
    ['#dsw-icon-pin-outline-regular', '#dsw-icon-pin-outline-regular', '#dsw-icon-pin-outline-regular',
      '#dsw-icon-plugin-pinwheel-outline-regular', '#dsw-icon-plus-outline-regular'],
  );
  const contextPin = findAll(menu.children[0], node => node.props?.className === 'dsh-ui-menu-pin')[0];
  assert.ok(contextPin);
  assert.equal(contextPin.props['data-panel-pin'], 'context');
  assert.equal(contextPin.props['data-dsh-ui-tooltip'], '固定到侧边栏');
  assert.equal(menu.children[0].props['data-dsh-ui-pinned'], '0');
  let stopped = 0;
  contextPin.props.onClick({ stopPropagation() { stopped++; } });
  assert.equal(stopped, 1);
  assert.deepEqual(ui.pins, ['panel:context']);
  const pinnedMenu = findAll(ui.renderRail(), node =>
    node.props?.className === 'dsh-ui-rail-menu dsh-ui-rail-menu-extensions')[0];
  const contextPinned = findAll(pinnedMenu.children[0], node => node.props?.className === 'dsh-ui-menu-pin')[0];
  assert.equal(findAll(contextPinned, node => node.type === 'use')[0].props.href, '#dsw-icon-pin-fill-regular');
  assert.equal(contextPinned.props['data-dsh-ui-tooltip'], '取消固定');
  assert.equal(pinnedMenu.children[0].props['data-dsh-ui-pinned'], '1');
  contextPinned.props.onClick({ stopPropagation() {} });
  assert.deepEqual(ui.pins, []);
  assert.equal(textOf(menu), '上下文洞察公司协作归档管理浏览更多插件创建你的插件');
  assert.equal(findAll(menu, node => node.props?.className === 'dsh-ui-menu-pin').length, 3);
  assert.doesNotMatch(textOf(menu), /技能管理|MCP 管理|Sites|Spaces|Code Review|待审批|demo-plugin/);
  findAll(menu.children[0], node => node.props?.className === 'dsh-ui-menu-item')[0].props.onClick();
  assert.equal(ui.button('更多').props['aria-expanded'], false);
  assert.deepEqual(ui.serviceCalls.at(-1), 'panel:context');
  ui.click('更多');
  ui.click('公司协作');
  assert.deepEqual(ui.serviceCalls.at(-1), 'panel:company');
  ui.click('更多');
  ui.click('归档管理');
  assert.deepEqual(ui.serviceCalls.at(-1), 'panel:dsh-archive-manager');
  ui.click('更多');
  ui.click('浏览更多插件');
  assert.deepEqual(ui.serviceCalls.at(-1), 'panel:dsh-plugin-manager');
  ui.click('更多');
  ui.click('创建你的插件');
  assert.equal(ui.button('更多').props['aria-expanded'], false);
  const account = ui.button('用户账号');
  account.props.onClick();
  const accountMenu = findAll(ui.renderRail(), node =>
    node.props?.className === 'dsh-ui-rail-menu dsh-ui-rail-menu-account')[0];
  assert.equal(textOf(accountMenu.children[0]), '设置');
  assert.equal(findAll(accountMenu, node => node.type === 'use')[0].props.href, '#dsw-icon-settings-outline-regular');
  ui.dispose();
});

test('panels without their own icon fall back to the host icon sprite', () => {
  const ui = mount({ barePanels: true, pinned: ['panel:context'] });
  const tree = ui.renderRail();
  const pinnedPanel = findAll(tree, node => node.props?.['data-panel-icon'] === 'context')[0];
  assert.equal(findAll(pinnedPanel, node => node.type === 'use')[0].props.href, '#dsw-icon-layers-outline-regular');
  ui.click('更多');
  const menu = findAll(ui.renderRail(), node =>
    node.props?.className === 'dsh-ui-rail-menu dsh-ui-rail-menu-extensions')[0];
  assert.deepEqual(
    findAll(menu, node => node.props?.['data-plugin-icon']).map(node => node.props['data-plugin-icon']),
    ['company', 'archive'],
  );
  assert.equal(findAll(menu.children[0], node => node.type === 'use')[0].props.href, '#dsw-icon-deliver-doc-regular');
  ui.dispose();
});

test('the more menu reuses the icon the host registers for each panel', () => {
  const ui = mount({ companyLabel: 'Company Collaboration' });
  ui.renderRail();
  ui.click('更多');
  const menu = findAll(ui.renderRail(), node =>
    node.props?.className === 'dsh-ui-rail-menu dsh-ui-rail-menu-extensions')[0];
  const companyItem = findAll(menu.children[1], node => node.props?.className === 'dsh-ui-menu-item')[0];
  // 界面语言不同也仍然命中宿主注册的面板，而不是退回到插件自己画的图标
  assert.equal(
    findAll(companyItem, node => node.props?.['data-plugin-icon'])[0].props['data-plugin-icon'],
    'company',
  );
  assert.equal(findAll(companyItem, node => node.type === 'use').length, 0);
  assert.ok(ui.iconProps.some(props => props.size === 16), '菜单图标尺寸对齐宿主菜单的 16px');
  ui.dispose();
});

test('core panels missing from the panel list still show an icon and can be pinned', () => {
  const ui = mount({ missingCorePanels: true });
  ui.renderRail();
  ui.click('更多');
  const menu = findAll(ui.renderRail(), node =>
    node.props?.className === 'dsh-ui-rail-menu dsh-ui-rail-menu-extensions')[0];
  assert.equal(findAll(menu.children[0], node => node.type === 'use')[0].props.href, '#dsw-icon-deliver-doc-regular');
  const pin = findAll(menu.children[0], node => node.props?.className === 'dsh-ui-menu-pin')[0];
  assert.equal(pin.props['data-panel-pin'], 'menu:上下文洞察');
  pin.props.onClick({ stopPropagation() {} });
  assert.deepEqual(ui.pins, ['panel:menu:上下文洞察']);
  const pinned = findAll(ui.renderRail(), node => node.props?.['data-panel-icon'] === 'menu:上下文洞察')[0];
  assert.ok(pinned);
  assert.equal(findAll(pinned, node => node.type === 'use')[0].props.href, '#dsw-icon-deliver-doc-regular');
  ui.dispose();
});

test('an unavailable panel reports instead of crashing the menu', () => {
  const ui = mount({ unavailablePanels: ['company'] });
  ui.renderRail();
  ui.click('更多');
  ui.click('公司协作');
  assert.deepEqual(ui.serviceCalls.filter(call => call.startsWith('panel:')), []);
  const toast = ui.body.children.at(-1);
  assert.equal(toast.className, 'dsh-ui-toast');
  assert.match(toast.textContent, /当前不可用/);
  ui.dispose();
});

test('a panel the host refuses to open reports instead of throwing', () => {
  const ui = mount({ throwingPanels: ['company'] });
  ui.renderRail();
  ui.click('更多');
  ui.click('公司协作');
  assert.deepEqual(ui.serviceCalls.filter(call => call.startsWith('panel:')), []);
  const toast = ui.body.children.at(-1);
  assert.equal(toast.className, 'dsh-ui-toast');
  assert.match(toast.textContent, /当前不可用/);
  ui.dispose();
});

test('pins recorded against the old menu id move to the real panel id', () => {
  const ui = mount({ pinned: ['panel:menu:上下文洞察'] });
  ui.renderRail();
  assert.deepEqual(ui.pins, ['panel:context']);
  const pinned = findAll(ui.renderRail(), node => node.props?.['data-panel-icon'] === 'context')[0];
  assert.ok(pinned);
  assert.equal(pinned.props['aria-label'], '打开固定面板 上下文洞察');
  ui.dispose();
});

test('installed plugin rows use a persistent pin and immediately update the rail', async () => {
  const ui = mount({ badPins: true });
  ui.renderRail();
  let pinButton;
  const side = {
    querySelector: selector => selector === '[data-dsh-ui-pin-name]' ? pinButton : null,
    appendChild: node => { pinButton = node; },
  };
  const row = {
    querySelector: selector => selector === '.dsh-pm-row-title'
      ? { textContent: 'demo-plugin' }
      : selector === '.dsh-pm-row-side' ? side : null,
  };
  const active = { textContent: '已安装 1' };
  const manager = {
    querySelector: selector => selector === '.dsh-pm-rail-item.on' ? active : null,
    querySelectorAll: selector => selector === '.dsh-pm-row' ? [row, {
      querySelector: () => null,
    }, {
      querySelector: selector => selector === '.dsh-pm-row-title' ? { textContent: '' } : null,
    }] : [],
  };
  ui.selectors.set('.dsh-pm-page:not(.dsh-pm-notes-page)', manager);
  ui.mutate();
  assert.equal(pinButton.className, 'dsh-pm-row-action dsh-ui-plugin-row-pin');
  assert.equal(pinButton.getAttribute('aria-label'), '固定 demo-plugin');
  pinButton.click({ stopPropagation() {} });
  assert.deepEqual(ui.pins, ['plugin:demo-plugin']);
  assert.equal(pinButton.getAttribute('aria-pressed'), 'true');
  assert.equal(pinButton.getAttribute('aria-label'), '收纳 demo-plugin');
  ui.mutate();
  assert.equal(pinButton.getAttribute('aria-label'), '收纳 demo-plugin');
  assert.equal(pinButton.title, '收纳到扩展管理');
  const pinned = ui.find(node => node.props?.['aria-label'] === '打开固定插件 demo-plugin')[0];
  assert.ok(pinned);
  pinButton.click({ stopPropagation() {} });
  assert.deepEqual(ui.pins, []);
  active.textContent = '发现';
  ui.mutate();
  ui.dispose();
});

test('more destinations open and focus the native plugin manager', async () => {
  const ui = mount();
  ui.renderRail();
  let active = false;
  let focused = false;
  let scrolled = false;
  const tab = {
    textContent: '发现',
    classList: { contains: () => active },
    click: () => { active = true; },
  };
  const input = {
    focus: () => { focused = true; },
    scrollIntoView: options => {
      assert.equal(options.block, 'center');
      scrolled = true;
    },
  };
  const manager = {
    querySelector: selector => selector === '[aria-label="手动安装插件"]' ? input : null,
    querySelectorAll: selector => selector === '.dsh-pm-rail-item' ? [tab] : [],
  };
  ui.selectors.set('.dsh-pm-page:not(.dsh-pm-notes-page)', manager);
  ui.click('更多');
  ui.click('浏览更多插件');
  assert.deepEqual(ui.serviceCalls, ['panel:dsh-plugin-manager']);
  assert.equal(active, true);
  ui.mutate();
  ui.click('更多');
  ui.click('创建你的插件');
  assert.equal(focused, true);
  assert.equal(scrolled, true);
  ui.click('更多');
  assert.equal(ui.button('更多').props['aria-expanded'], true);
  ui.dispatch('keydown', { key: 'Escape' });
  assert.equal(ui.button('更多').props['aria-expanded'], false);
  ui.click('更多');
  ui.dispatch('click', { target: { closest: () => null } });
  ui.dispose();
});

test('pinned plugins reuse a matching native panel and legacy panel pins still open', () => {
  const ui = mount({
    pinned: ['plugin:dsh-archive-manager', 'panel:context'],
    pluginItems: [{ name: 'dsh-archive-manager', source: 'bundled' }],
  });
  ui.renderRail();
  ui.click('打开固定插件 dsh-archive-manager');
  ui.click('打开固定面板 上下文洞察');
  assert.deepEqual(ui.serviceCalls, ['panel:dsh-archive-manager', 'panel:context']);
  ui.dispose();
});

test('more opens the native plugin manager fallback and the account opens host settings', async () => {
  const ui = mount({ optionalServices: false });
  ui.renderRail();
  ui.click('更多');
  ui.click('浏览更多插件');
  assert.deepEqual(ui.serviceCalls, ['panel:dsh-plugin-manager']);
  let openedSettings = false;
  ui.selectors.set('[data-slot="sidebar.settings"] button, [data-slot="sidebar.footer.action"] button', [{
    click: () => ui.showOverlay([{
      textContent: '设置',
      click: () => { openedSettings = true; },
    }]),
  }]);
  ui.click('用户账号');
  ui.click('设置');
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(openedSettings, true);
  ui.dispose();
});

test('skills fallback yields to the installed skills manager and returns when absent', () => {
  const ui = mount();
  assert.ok(ui.settingsSections.has('dsh-ui-skills'));
  ui.setSkillsManager(true);
  assert.equal(ui.settingsSections.has('dsh-ui-skills'), false);
  ui.setSkillsManager(false);
  assert.ok(ui.settingsSections.has('dsh-ui-skills'));
  ui.setMissingService('sessions');
  const fallback = ui.settingsSections.get('dsh-ui-skills');
  ui.renderComponent(fallback);
  assert.match(ui.text(), /技能服务尚未就绪/);
  ui.setMissingService('sessions', false);
  ui.dispose();
});

test('registered plugin panels still focus the right native tab and row', async () => {
  const ui = mount({ pinned: ['plugin:builtin'], pluginItems: [{ name: 'builtin', source: 'bundled' }] });
  ui.renderRail();
  await new Promise(resolve => setTimeout(resolve, 0));
  let tabActive = false;
  let focused = false;
  let scrolled = false;
  const tab = { textContent: '内置 1', classList: { contains: () => tabActive }, click: () => { tabActive = true; } };
  const row = {
    querySelector: () => ({ textContent: 'builtin' }),
    focus: options => { assert.deepEqual({ ...options }, { preventScroll: true }); focused = true; },
    scrollIntoView: options => { assert.equal(options.block, 'nearest'); scrolled = true; },
  };
  ui.selectors.set('.dsh-pm-page:not(.dsh-pm-notes-page)', {
    querySelectorAll: selector => selector === '.dsh-pm-rail-item' ? [tab] : [row],
    querySelector: () => null,
  });
  ui.click('打开固定插件 builtin');
  assert.equal(tabActive, true);
  assert.equal(focused, false);
  ui.mutate();
  assert.equal(focused, true);
  assert.equal(scrolled, true);
  assert.equal(row.tabIndex, -1);
  ui.find(() => false);
  assert.equal(ui.events.get('keydown')?.size ?? 0, 0);
  ui.dispose();
});

test('skills settings lists the open session catalog and recovers from errors', async () => {
  let calls = 0;
  let result = {
    ok: true,
    value: { skills: [
      { name: 'review', description: '检查改动', modelInvocable: true },
      { name: 'manual', modelInvocable: false },
    ] },
  };
  const skills = {
    async list(request, signal) {
      calls++
      assert.equal(request.sessionId, 'session-1')
      assert.equal(signal.aborted, false)
      return result
    },
  };
  const ui = mount({
    sessionItems: { ids: ['session-1'], byId: { 'session-1': { id: 'session-1' } } },
    skills,
  });
  const section = ui.settingsSections.get('dsh-ui-skills');
  assert.equal(section.spec.label, '技能管理');
  ui.renderComponent(section);
  await new Promise(resolve => setTimeout(resolve, 0));
  const text = ui.text();
  assert.ok(text.includes('review模型可调用 · 可用 / 引用检查改动'), text);
  assert.ok(text.includes('manual仅限手动 / 引用'), text);
  ui.click('刷新');
  ui.find(() => false);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls, 2);
  result = { ok: false, error: { message: '无权读取' } };
  ui.click('刷新');
  ui.find(() => false);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.match(ui.text(), /技能目录读取失败：无权读取/);
  ui.click('重试');
  ui.find(() => false);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls, 4);
  ui.dispose();

  const empty = mount();
  empty.renderComponent(empty.settingsSections.get('dsh-ui-skills'));
  assert.match(empty.text(), /先打开一个会话/);
  empty.dispose();
});

test('MCP settings uses the host stream and actions and cancels its subscription', async () => {
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  let signal;
  let result = { ok: true, value: { ok: true, closeConfirmed: true } };
  const operations = [];
  const manager = {
    async *watch(abort) {
      signal = abort;
      yield [{ name: 'test-server', configured: true, status: { state: 'connected', toolCount: 2 } }];
      await new Promise(resolve => abort.addEventListener('abort', resolve, { once: true }));
    },
    async probe(name, signal) {
      assert.equal(signal.aborted, false);
      operations.push(`probe:${name}`);
      if (result instanceof Error) throw result;
      return result;
    },
    async restart(name) { operations.push(`restart:${name}`); return { ok: true }; },
  };
  const ui = mount({ manager });
  const section = ui.settingsSections.get('dsh-ui-mcp');
  assert.equal(section.spec.label, 'MCP 管理');
  ui.renderComponent(section);
  assert.match(ui.text(), /正在读取/);
  await tick();
  assert.match(ui.text(), /test-server已连接 · 2 个工具/);
  ui.renderComponent(section, { useRemoteAccess: () => false });
  assert.match(ui.text(), /无权查看/);
  ui.renderComponent(section, { useRemoteAccess: () => true });
  assert.match(ui.text(), /正在读取/);
  await tick();
  assert.match(ui.text(), /test-server已连接 · 2 个工具/);
  await ui.click('测试连接');
  assert.match(ui.text(), /连接测试通过/);
  result = { ok: true, value: { ok: true, closeConfirmed: false } };
  await ui.click('测试连接');
  assert.match(ui.text(), /关闭状态未确认/);
  result = { ok: false };
  await ui.click('测试连接');
  assert.match(ui.text(), /连接测试失败/);
  result = new Error('internal');
  await ui.click('测试连接');
  assert.match(ui.text(), /服务暂不可用/);
  await ui.click('重连');
  assert.match(ui.text(), /已发起重连/);
  assert.deepEqual(operations, Array(4).fill('probe:test-server').concat('restart:test-server'));
  ui.dispose();
  assert.equal(signal.aborted, true);

  const unavailable = mount();
  unavailable.renderComponent(unavailable.settingsSections.get('dsh-ui-mcp'), {});
  assert.match(unavailable.text(), /MCP 服务尚未就绪/);
  unavailable.dispose();
});

test('MCP settings retries a failed host stream', async () => {
  let calls = 0;
  const manager = {
    async *watch(signal) {
      if (++calls === 1) throw new Error('disconnected');
      yield [];
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  };
  const ui = mount({ manager });
  ui.renderComponent(ui.settingsSections.get('dsh-ui-mcp'), { useRemoteAccess: () => true });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.match(ui.text(), /状态暂不可用/);
  ui.click('重试');
  ui.find(() => false);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.match(ui.text(), /尚未配置 MCP 服务器/);
  ui.dispose();
});

test('sidebar attention uses host status and excludes archived sessions and subagents', () => {
  const ui = mount();
  const layer = ui.components.get('sidebar.session.action');
  const native = { type: 'button', props: {}, children: ['新建会话'] };
  const sessions = Object.fromEntries(['pending', 'done', 'archived', 'agent'].map(id => [
    id, { id, displayTitle: id, origin: id === 'agent' ? 'subagent' : 'user' },
  ]));
  const statuses = new Map([
    ['pending', { pendingInteraction: true, completionUnread: true }],
    ['done', { completionUnread: true }],
    ['archived', { completionUnread: true }],
    ['agent', { pendingInteraction: true }],
    ['removed', { pendingInteraction: true }],
  ]);
  const props = {
    children: native, wide: true,
    useSessions: read => read({ byId: sessions }),
    useSessionStatus: read => read(statuses),
    useWorkspaces: read => read({ archivedSessionIds: ['archived'] }),
  };
  ui.renderComponent(layer, props);
  assert.ok(ui.button('新建会话'));
  assert.match(ui.text(), /待我处理 1pending已完成未查看 1done/);
  assert.notEqual(ui.find(node => node.props['aria-label'] === '需要你')[0].props.hidden, true);
  const needChevron = () => ui.find(node => node.props?.className === 'dsh-ui-chevron')[0];
  assert.equal(needChevron().children[0].props.d, 'm6 9 6 6 6-6', '需要你展开时箭头朝下');
  ui.click('pending');
  assert.deepEqual(ui.serviceCalls, ['session:pending']);
  ui.click('需要你2');
  assert.doesNotMatch(ui.text(), /待我处理/);
  assert.equal(needChevron().children[0].props.d, 'm9 6 6 6-6 6', '需要你折叠时箭头朝右');
  const afterReload = mount({ sidebarState: ui.sidebarSaved });
  afterReload.renderComponent(afterReload.components.get('sidebar.session.action'), props);
  assert.equal(afterReload.button('需要你2').props['aria-expanded'], false);
  afterReload.dispose();
  ui.renderComponent(layer, { ...props, wide: false });
  assert.equal(ui.text(), '新建会话');
  ui.dispose();
});

test('head-time initialization waits for the browser body', () => {
  const ui = mount({ hasBody: false });
  assert.equal(ui.rootDataset.dshUiEnhanced, '1');
  assert.equal(ui.dataset.dshUiNeutral, undefined);
  assert.equal(ui.dataset.dshUiBackground, undefined);
  ui.ready();
  assert.equal(ui.dataset.dshUiNeutral, '1');
  assert.equal(ui.dataset.dshUiBackground, undefined);
  ui.dispose();
  assert.equal(ui.dataset.dshUiNeutral, undefined);
  assert.equal(ui.dataset.dshUiBackground, undefined);
  assert.equal(ui.rootDataset.dshUiEnhanced, undefined);
});

test('the quick question uses the host composer and retains composer blocks', () => {
  let blocked;
  const ui = mount({
    conversation: {
      blocks: {
        storeFor(id) {
          assert.equal(id, 'quick');
          return { subscribe: () => () => {}, getSnapshot: () => blocked };
        },
      },
    },
  });
  const frame = ui.components.get('conversation.hero.frame');
  function ComposerOutlet({ opts }) { return opts.fallback; }
  function InputBar({ ownerProps }) { return { type: 'input', props: ownerProps }; }
  const native = { disabled: true, onRequestWorkspace() {}, workspacePickerOpen: true, placeholder: '选择工作区' };
  const bar = { type: InputBar, props: { slotKey: 'conversation.composer.bar', ownerProps: native } };
  const outlet = { type: ComposerOutlet, props: {
    slotKey: 'conversation.composer', ownerProps: { sessionId: 'quick' }, opts: { fallback: bar },
  } };
  const children = { type: 'div', props: { children: [null, outlet] }, children: [outlet] };
  const props = {
    children, hero: true,
    useWorkspaces: read => read({ phase: 'ready', items: [], archivedSessionIds: [] }),
    useSessions: read => read({ byId: { quick: { origin: 'user' } } }),
  };
  const input = overrides => {
    ui.renderComponent(frame, { ...props, ...overrides });
    return ui.find(node => node.type === 'input')[0].props;
  };
  assert.equal(input().disabled, false);
  assert.equal(input().placeholder, '输入你的问题…');
  assert.equal(input().onRequestWorkspace, undefined);
  blocked = { reason: '当前会话暂停输入' };
  assert.equal(input().blocked, blocked);
  assert.equal(input().placeholder, blocked.reason);
  assert.equal(input({ hero: false }).disabled, true);
  assert.equal(input({ useWorkspaces: read => read({
    phase: 'ready', items: [{ sessionIds: ['quick'] }], archivedSessionIds: [],
  }) }).disabled, true);
  assert.equal(input({ useSessions: read => read({ byId: { quick: { origin: 'subagent' } } }) }).disabled, true);
  ui.setMissingService('conversation');
  assert.equal(input().disabled, true);
  ui.dispose();
});

test('sidebar disclosures settle and the task action opens an unbound conversation', async () => {
  const selector = '.bhn1Oq_root:not(.bhn1Oq_rail) [data-sidebar-workspace-header]';
  const attach = (ui, canCreate = true) => {
    const flags = new Set();
    const workspaceLabel = {
      dataset: {},
      children: [],
      contains: node => workspaceLabel.children.includes(node),
      appendChild(node) { node.parentElement = this; this.children.push(node); },
    };
    const taskTitle = {
      dataset: {},
      children: [],
      contains: node => taskTitle.children.includes(node),
      appendChild(node) { node.parentElement = this; this.children.push(node); },
    };
    const taskClasses = new Set();
    const taskGroup = { dataset: {} };
    const taskStyle = new Map();
    const taskChevron = {
      children: [],
      querySelector: selector => selector === '.dsh-ui-task-chevron'
        ? taskChevron.children[0]
        : null,
      appendChild(node) { node.parentElement = this; this.children = [node]; },
    };
    let taskClicks = 0;
    let taskExpanded = false;
    const taskRow = {
      dataset: {},
      classList: {
        add: name => taskClasses.add(name),
        remove: name => taskClasses.delete(name),
      },
      getAttribute: name => (name === 'aria-expanded' ? String(taskExpanded) : null),
      querySelector: selector => selector === '.YDXeBa_title'
        ? taskTitle
        : selector === '.YDXeBa_chevron' ? taskChevron
        : selector === '.YDXeBa_chevron .dsh-ui-task-chevron' ? taskChevron.children[0]
        : selector === '.dsh-ui-task-chevron' ? taskChevron.children[0]
        : undefined,
      closest: selector => selector === '.bhn1Oq_groupSection' ? taskGroup : undefined,
      click: () => { taskClicks++ },
      getBoundingClientRect: () => ({ width: 320, height: 40, left: 0, right: 316 }),
      appendChild(element) { element.remove(); element.parentElement = this; this.action = element; },
      removeChild(element) { element.parentElement = null; delete this.action; },
      style: {
        setProperty: (name, value) => taskStyle.set(name, value),
        getPropertyValue: name => taskStyle.get(name) ?? '',
      },
    };
    const list = {
      emptyTasks: null,
      querySelector: name => name === '.bhn1Oq_treeBody' ? {} : null,
      appendChild(element) {
        element.remove();
        element.parentElement = this;
        this[element.className === 'dsh-ui-empty-tasks' ? 'emptyTasks' : 'notice'] = element;
      },
      removeChild(element) {
        element.parentElement = null;
        this[element.className === 'dsh-ui-empty-tasks' ? 'emptyTasks' : 'notice'] = null;
      },
      toggleAttribute(name, value) { if (value) flags.add(name); else flags.delete(name); },
      removeAttribute(name) { flags.delete(name); },
    };
    const header = {
      dataset: {},
      parentElement: { querySelector: name => name === '[data-sidebar-list-area]' ? list : undefined },
      querySelector: selector => selector === '.bhn1Oq_sectionLabel' ? workspaceLabel : undefined,
      closest: selector => selector === '.hHd-Xa_root'
        ? { querySelector: name => name === '.hHd-Xa_newSession' && canCreate }
        : null,
      appendChild(element) {
        element.remove();
        element.parentElement = this;
        this.button = element;
      },
      removeChild(element) {
        element.parentElement = null;
        this.button = undefined;
      },
    };
    ui.selectors.set(selector, header);
    const taskSelector = '.bhn1Oq_root:not(.bhn1Oq_rail) [data-row-key="workspace:"]';
    ui.selectors.delete(taskSelector);
    ui.mutate();
    assert.equal(list.emptyTasks.className, 'dsh-ui-empty-tasks');
    assert.match(list.emptyTasks.innerHTML, /<details open>/);
    const emptyDetails = list.emptyTasks.querySelector('details');
    emptyDetails.open = true;
    emptyDetails.listeners.get('toggle')({ currentTarget: emptyDetails });
    assert.match(emptyDetails.chevron.innerHTML, /m6 9 6 6 6-6/, '任务展开时箭头朝下');
    emptyDetails.open = false;
    emptyDetails.listeners.get('toggle')({ currentTarget: emptyDetails });
    assert.match(emptyDetails.chevron.innerHTML, /m9 6 6 6-6 6/, '任务折叠时箭头朝右');
    const create = list.emptyTasks.summary.child;
    assert.equal(create?.getAttribute('aria-label'), canCreate ? '新建任务' : undefined);
    assert.equal(list.emptyTasks.summary.child, create, '空态的新建按钮落在任务标题行里');
    ui.selectors.set(taskSelector, taskRow);
    ui.mutate();
    assert.equal(list.emptyTasks, null);
    assert.equal(taskRow.action, create);
  return {
    header, flags, list, taskRow, taskTitle, workspaceLabel, taskGroup, taskClasses,
    taskChevron, taskClicks: () => taskClicks, taskStyle,
    setTaskExpanded: value => { taskExpanded = value; },
  };
  };
  const foldedFlag = 'data-dsh-ui-workspaces-folded';
  let resolveCreate;
  let creationCalls = 0;
  const ui = mount({
    sidebarState: JSON.stringify({ sections: { workspaces: false, need: false } }),
    createSession: (...args) => {
      assert.deepEqual(args, []);
      if (++creationCalls === 1) return new Promise(resolve => { resolveCreate = resolve; });
      return Promise.reject(new Error('offline'));
    },
  });
  const first = attach(ui);
  ui.flushMutations();
  assert.equal(first.header.button.getAttribute('aria-expanded'), 'false');
  assert.equal(first.flags.has(foldedFlag), true);
  assert.equal(first.header.dataset.dshUiSidebarSection, 'workspaces');
  assert.equal(first.workspaceLabel.children[0].className, 'dsh-ui-side-section-count');
  assert.equal(first.taskRow.dataset.dshUiSidebarSection, 'tasks');
  assert.equal(first.taskClasses.has('dsh-ui-sidebar-task-header'), true);
  assert.equal(first.taskGroup.dataset.dshUiSidebarTaskGroup, '1');
  assert.equal(first.taskTitle.children[0].className, 'dsh-ui-side-section-count');
  assert.equal(first.taskChevron.children[0].className, 'dsh-ui-task-chevron');
  assert.match(first.taskChevron.children[0].innerHTML, /m9 6 6 6-6 6/);
  assert.equal(first.taskStyle.get('--dsh-ui-chevron-shift'), '4px', '任务行的箭头按工作区箭头对齐');
  assert.match(first.header.button.innerHTML, /m9 6 6 6-6 6/, '工作区折叠时箭头朝右');
  ui.dispatch('click', {
    target: {
      closest: selector => selector === '[data-dsh-ui-sidebar-section="workspaces"]'
        ? first.header
        : null,
    },
  });
  assert.equal(first.header.button.getAttribute('aria-expanded'), 'true');
  assert.match(first.header.button.innerHTML, /m6 9 6 6 6-6/, '工作区展开时箭头朝下');
  first.header.button.click();
  assert.equal(first.header.button.getAttribute('aria-expanded'), 'false');
  assert.match(first.header.button.innerHTML, /m9 6 6 6-6 6/);
  assert.equal(first.flags.has(foldedFlag), true);
  first.setTaskExpanded(true);
  ui.mutate();
  assert.match(first.taskChevron.children[0].innerHTML, /m6 9 6 6 6-6/, '任务展开时箭头朝下');
  assert.equal(first.taskStyle.get('--dsh-ui-chevron-shift'), '4px', '反复重绘不会让箭头越平越偏');
  first.setTaskExpanded(false);
  ui.mutate();
  assert.match(first.taskChevron.children[0].innerHTML, /m9 6 6 6-6 6/, '任务折叠时箭头朝右');
  ui.dispatch('click', {
    target: {
      closest: selector => selector === '.dsh-ui-sidebar-task-header' ? first.taskRow : null,
    },
  });
  assert.equal(first.taskClicks(), 0, 'The host already handles clicks on the task row');
  let stopped = 0;
  let prevented = 0;
  const click = {
    stopPropagation() { stopped++; },
    preventDefault() { prevented++; },
  };
  const action = first.taskRow.action;
  const creating = action.click(click);
  assert.equal(action.disabled, true);
  await action.click(click);
  assert.equal(creationCalls, 1);
  resolveCreate('unbound-session');
  await creating;
  assert.deepEqual(ui.serviceCalls, ['session:unbound-session']);
  assert.equal(action.disabled, false);
  await action.click(click);
  assert.equal(stopped, 3);
  assert.equal(prevented, 3, '按钮落在标题行里，必须阻止 summary 的默认折叠行为');
  assert.equal(first.list.notice.getAttribute('role'), 'status');
  assert.match(first.list.notice.textContent, /请重试/);
  ui.mutate();
  const second = attach(ui);
  const { button } = second.header;
  assert.equal(first.flags.size, 0);
  assert.equal(first.header.button, undefined);
  assert.equal(first.taskClasses.has('dsh-ui-sidebar-task-header'), false);
  assert.equal(second.flags.has(foldedFlag), true);
  button.click();
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(second.flags.size, 0);
  assert.deepEqual(JSON.parse(ui.sidebarSaved).sections, { workspaces: true, need: false });
  ui.dispose();
  assert.equal(second.header.button, undefined);
  assert.equal(second.taskRow.action, undefined);
  assert.equal(first.list.notice, null);

  const unavailableStorage = mount({ badSidebarState: true, writeFails: true });
  const fallback = attach(unavailableStorage, false);
  assert.equal(fallback.header.button.getAttribute('aria-label'), '收起工作区');
  fallback.header.button.click();
  assert.equal(fallback.flags.has(foldedFlag), true);
  unavailableStorage.dispose();
  assert.equal(fallback.flags.size, 0);
});

test('background uploads compress, persist, and can be removed independently', async () => {
  const ui = mount();
  const finish = async (name, width, height) => {
    const result = ui.upload({ type: 'image/png', size: 1024 * 1024, name });
    const image = ui.images.at(-1);
    assert.equal(image.file.name, name);
    let closed = false;
    image.resolve({ width, height, close: () => { closed = true; } });
    await result;
    assert.equal(closed, true);
  };
  await ui.upload(undefined);
  await ui.upload({ type: 'image/svg+xml', size: 100 });
  await ui.upload({ type: 'image/png', size: 13 * 1024 * 1024 });
  await ui.upload({ type: 'image/webp', size: 0 });
  assert.match(ui.text(), /12 MB/);
  await finish('第一张.png', 2880, 1440);
  assert.equal(ui.canvases[0].width, 1440);
  assert.equal(ui.canvases[0].height, 720);
  const first = ui.dataset.dshUiBackground;
  await finish('第二张.png', 10, 10);
  const second = ui.dataset.dshUiBackground;
  assert.notEqual(first, second);
  assert.equal(ui.properties.get('--dsh-ui-photo'), `url("${jpeg}")`);
  ui.chooseFilter('自定义');
  assert.equal(ui.find(node => node.props.className === 'dsh-ui-option').length, 2);
  assert.equal(ui.button('第二张').props['aria-pressed'], true);
  const restored = mount({ saved: ui.saved });
  assert.equal(restored.dataset.dshUiBackground, second);
  restored.click('管理（2）');
  const removeSecond = () => {
    const row = restored.find(node => node.props.className === 'dsh-ui-manage-row')[1];
    findAll(row, node => node.type === 'button' && textOf(node) === '移除')[0].props.onClick();
  };
  removeSecond();
  restored.click('取消');
  removeSecond();
  restored.click('确认移除');
  assert.equal(restored.dataset.dshUiBackground, 'canvas');
  assert.equal(restored.properties.has('--dsh-ui-photo'), false);
  assert.deepEqual(JSON.parse(restored.saved).custom.map(item => item.id), [first]);
  const legacy = mount({ saved: JSON.stringify({ background: 'photo', photo }) });
  assert.equal(legacy.dataset.dshUiBackground, undefined);
  assert.equal(legacy.properties.get('--dsh-ui-photo'), undefined);
  ui.dispose();
  restored.dispose();
  legacy.dispose();
});

test('background decode and save failures leave the last selected background intact', async () => {
  const ui = mount();
  const file = { type: 'image/png', size: 100 };
  const failed = ui.upload(file);
  ui.images.at(-1).reject(new Error('decode'));
  await failed;
  assert.match(ui.text(), /无法读取或压缩/);
  const pending = ui.upload(file);
  ui.click('晨雾');
  ui.images.at(-1).resolve({ width: 10, height: 10, close() {} });
  await pending;
  assert.equal(ui.dataset.dshUiBackground, 'dawn');
  ui.failWrite();
  const unsaved = ui.upload(file);
  ui.images.at(-1).resolve({ width: 10, height: 10, close() {} });
  await unsaved;
  assert.match(ui.text(), /背景库保存失败/);
  assert.equal(ui.dataset.dshUiBackground, 'dawn');
  assert.deepEqual(JSON.parse(ui.saved).custom, []);
  ui.dispose();
});

test('background library refuses a seventh image before decoding', async () => {
  const custom = Array.from({ length: 6 }, (_, index) => ({ id: `custom-${index}`, label: `背景 ${index}`, image: jpeg }));
  const ui = mount({ saved: JSON.stringify({ custom }) });
  await ui.upload({ type: 'image/png', size: 100 });
  assert.equal(ui.images.length, 0);
  assert.match(ui.text(), /最多保存 6 张自定义背景/);
  assert.equal(JSON.parse(ui.saved).custom.length, 6);
  ui.dispose();
});

test('invalid preferences, storage failure, and stylesheet failure remain recoverable', () => {
  const ui = mount({ saved: '{bad', writeFails: true });
  assert.match(ui.text(), /读取外观偏好失败/);
  ui.click('晨雾');
  assert.equal(ui.dataset.dshUiBackground, 'dawn');
  assert.match(ui.text(), /保存偏好失败/);
  const [link] = ui.links;
  link.onerror();
  assert.match(ui.text(), /样式加载失败/);
  const second = mount({ saved: JSON.stringify({ background: 'photo', photo: 'invalid',
    recent: ['ocean', 'invalid', 'ocean', 'photo'] }) });
  assert.equal(second.dataset.dshUiBackground, undefined);
  assert.equal(second.button('应用 海雾').props['aria-pressed'], false);
  assert.equal(second.find(node => node.props.className === 'dsh-ui-option').length, 16);
  ui.dispose();
  second.dispose();
});
