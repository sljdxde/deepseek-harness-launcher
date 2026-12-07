window.__ModuleLoader__.load({ id: 'dsh-ui-enhanced', factory: require => {
  const React = require('react')
  const { createElement: h, useEffect, useRef, useState, useSyncExternalStore } = React
  const storageKey = 'dsh-ui-enhanced.appearance'
  const pinStorageKey = 'dsh-ui-enhanced.pinned-plugins'
  const sidebarStorageKey = 'dsh-ui-enhanced.sidebar-state'
  const pinChangeEvent = 'dsh-ui-enhanced:pins-changed'
  let sidebarSectionCounts = { workspaces: 0, tasks: 0 }
  let refreshSidebarSections = () => {}
  const options = [
    ['canvas', '当前 DSH', 'neutral'], ['dawn', '晨雾', 'cool'], ['mist', '山岚', 'cool'],
    ['sand', '暖沙', 'warm'], ['dusk', '暮云', 'cool'], ['paper', '纸白', 'neutral'],
    ['ocean', '海雾', 'cool'], ['slate', '灰岩', 'neutral'], ['mocha', '暖巧', 'warm'],
    ['mint', '薄荷', 'cool'], ['olive', '橄榄', 'warm'], ['rose', '蔷薇', 'warm'],
    ['ink', '靛青', 'cool'], ['plum', '烟梅', 'warm'], ['amber', '琥珀', 'warm'],
    ['pine', '松墨', 'cool'],
  ]
  const filters = [
    ['all', '全部'], ['system', '系统默认'], ['cool', '冷色'],
    ['warm', '暖色'], ['neutral', '中性'], ['custom', '自定义'],
  ]
  const customLimit = 6
  const uploadLimit = 12 * 1024 * 1024
  const photoTypes = ['image/png', 'image/jpeg', 'image/webp']

  function validImage(value) {
    return typeof value === 'string'
      && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
  }

  function imageStyle(photo) {
    return photo ? { '--dsh-ui-photo': `url("${photo}")` } : undefined
  }

  function BrandMark() {
    return h('span', { className: 'dsh-ui-brand-mark', 'aria-hidden': 'true' },
      h('svg', { viewBox: '0 0 23.16 17.04', fill: 'currentColor' },
        h('path', { d: 'M22.9168 1.43018C22.6713 1.31018 22.5658 1.53918 22.4223 1.65519C22.3733 1.69269 22.3318 1.74169 22.2903 1.78669C21.9317 2.1697 21.5127 2.42121 20.9657 2.39121C20.1657 2.34621 19.4827 2.59771 18.8787 3.20973C18.7502 2.45521 18.3236 2.0047 17.6746 1.71569C17.3351 1.56568 16.9916 1.41518 16.7536 1.08867C16.5876 0.856163 16.5421 0.597155 16.4591 0.341647C16.4061 0.187643 16.3536 0.0301382 16.1761 0.00363739C15.9836 -0.0263635 15.9081 0.135141 15.8326 0.270145C15.5306 0.822162 15.4136 1.43018 15.4251 2.0462C15.4516 3.43174 16.0366 4.53527 17.1991 5.3203C17.3311 5.4103 17.3651 5.5003 17.3236 5.63181C17.2441 5.90231 17.1501 6.16482 17.0671 6.43533C17.0141 6.60784 16.9351 6.64584 16.7501 6.57033C16.1121 6.30383 15.5611 5.90931 15.074 5.4328C14.2475 4.63328 13.5 3.75075 12.568 3.05973C12.349 2.89822 12.13 2.74822 11.9034 2.60522C10.9524 1.68169 12.028 0.923165 12.277 0.833162C12.5375 0.739159 12.3675 0.41615 11.5259 0.42015C10.6844 0.42365 9.91439 0.705658 8.93286 1.08117C8.78935 1.13767 8.63835 1.17867 8.48384 1.21267C7.59332 1.04367 6.66829 1.00617 5.70226 1.11517C3.88321 1.31768 2.43016 2.1777 1.36213 3.64575C0.0790928 5.4103 -0.222916 7.41536 0.146595 9.50642C0.535106 11.7105 1.66014 13.535 3.38869 14.9616C5.18125 16.4406 7.24581 17.1657 9.60138 17.0266C11.0319 16.9441 12.6245 16.7526 14.421 15.2321C14.874 15.4576 15.3496 15.5476 16.1381 15.6151C16.7456 15.6716 17.3306 15.5851 17.7836 15.4911C18.4931 15.3411 18.4441 14.6841 18.1876 14.5636C16.1081 13.595 16.5646 13.9891 16.1496 13.67C17.2061 12.42 18.8202 10.1979 19.3182 7.17235C19.3672 6.83834 19.4297 6.36783 19.4222 6.09732C19.4182 5.93231 19.4562 5.86831 19.6447 5.84931C20.1657 5.78931 20.6712 5.64681 21.1357 5.3913C22.4833 4.65528 23.0268 3.44624 23.1548 1.9972C23.1738 1.77569 23.1508 1.54668 22.9168 1.43018ZM11.1749 14.4736C9.15936 12.889 8.18184 12.3675 7.77832 12.39C7.40081 12.4125 7.46881 12.8445 7.55182 13.126C7.63882 13.404 7.75182 13.5955 7.91033 13.8396C8.01983 14.0011 8.09533 14.2411 7.80083 14.4216C7.15181 14.8231 6.02327 14.2866 5.97027 14.2601C4.65673 13.4865 3.5587 12.4655 2.78467 11.069C2.03715 9.72493 1.60314 8.28289 1.53164 6.74384C1.51264 6.37233 1.62214 6.24082 1.99215 6.17332C2.47916 6.08332 2.98118 6.06432 3.46769 6.13582C5.52476 6.43633 7.27581 7.35586 8.74385 8.8129C9.58188 9.64243 10.2159 10.634 10.8689 11.6025C11.5634 12.631 12.3105 13.611 13.262 14.4146C13.598 14.6961 13.866 14.9101 14.1225 15.0681C13.349 15.1546 12.058 15.1731 11.1749 14.4746L11.1749 14.4736ZM12.141 8.25988C12.141 8.09488 12.273 7.96338 12.439 7.96338C12.4765 7.96338 12.5105 7.97088 12.541 7.98188C12.5825 7.99688 12.6205 8.01938 12.6505 8.05338C12.7035 8.10588 12.7335 8.18088 12.7335 8.25988C12.7335 8.42489 12.6015 8.55639 12.4355 8.55639C12.2695 8.55639 12.141 8.42489 12.141 8.25988ZM15.1415 9.79893C14.949 9.87793 14.7565 9.94544 14.5715 9.95294C14.2845 9.96794 13.9715 9.85143 13.8015 9.70893C13.5375 9.48742 13.3485 9.36342 13.2695 8.97691C13.2355 8.8119 13.2545 8.55639 13.2845 8.40989C13.3525 8.09438 13.277 7.89187 13.0545 7.70787C12.8735 7.55786 12.643 7.51636 12.39 7.51636C12.2955 7.51636 12.209 7.47486 12.1445 7.44136C12.039 7.38886 11.9519 7.25735 12.035 7.09585C12.0615 7.04335 12.19 6.91584 12.22 6.89334C12.5635 6.69784 12.9595 6.76184 13.326 6.90834C13.6655 7.04735 13.9225 7.30236 14.292 7.66287C14.6695 8.09838 14.7375 8.21838 14.9525 8.54539C15.1225 8.8009 15.277 9.06341 15.3831 9.36392C15.4471 9.55142 15.3641 9.70493 15.1415 9.79893Z' })))
  }

  const railLabels = {
    plugins: '插件',
    schedules: '计划任务',
    'dsh-archive-manager': '归档管理',
  }

  // 「更多」菜单里的三个面板。id 用宿主真实的面板 id —— 面板标题跟着界面语言变
  // （可能是英文），拿中文标题去匹配会落空，菜单项就点不开、图标也退化成手画图。
  // fallbackId 是面板没注册时的兜底 id（老的固定记录用的也是它，迁移时会被换成真实 id）。
  const coreMenuPanels = [
    {
      id: 'dsh-context', fallbackId: 'menu:上下文洞察', label: '上下文洞察',
      icon: 'dsw-icon-deliver-doc-regular', aliases: ['上下文洞察', 'Context Insight'],
    },
    {
      id: 'menu:公司协作', fallbackId: 'menu:公司协作', label: '公司协作',
      icon: 'dsw-icon-users-outline-regular',
      aliases: ['公司协作', '协作', 'Company Collaboration', 'Collaboration'],
    },
    {
      id: 'dsh-archive-manager', fallbackId: 'menu:归档管理', label: '归档管理',
      icon: 'dsw-icon-archive-outline-regular', aliases: ['归档管理', 'Archive Manager'],
    },
  ]

  // 面板标题在宿主里是 {zh,en} 这样的语言包对象，得用宿主的 locale 解析，
  // 否则只能拿到面板 id，菜单里就匹配不到「上下文洞察」这类中文名。
  function panelLabel(entry, ctx) {
    const value = entry.options?.label
    if (typeof value === 'string') return value
    if (typeof value === 'function') {
      for (const args of [[], [{}]]) {
        try {
          const resolved = value(...args)
          if (typeof resolved === 'string' && resolved) return resolved
        } catch {}
      }
    }
    const localized = ctx?.locale?.resolveText?.(value)
    if (typeof localized === 'string' && localized) return localized
    return railLabels[entry.options?.id] ?? entry.options?.id ?? '面板'
  }

  function railPanels(ctx) {
    return (ctx.slots.entriesOfSlot?.('sidebar.panellist') ?? [])
      .map(entry => ({
        id: entry.options?.id,
        label: panelLabel(entry, ctx),
        component: entry.component,
        order: Number(entry.options?.order) || 0,
      }))
      .filter(entry => typeof entry.id === 'string')
      .sort((left, right) => left.order - right.order)
  }

  function railIcon(path, viewBox = '0 0 24 24') {
    const paths = Array.isArray(path) ? path : [path]
    return h('span', { className: 'dsh-ui-rail-icon', 'aria-hidden': 'true' },
      h('svg', {
        viewBox, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, paths.map((value, index) => h('path', { key: index, d: value }))))
  }

  // DSH 页面自带一套 dsw-icon-* 的 svg sprite（原生面板、设置页都在用），
  // 插件直接复用同一套图标，不再手画 path，免得和宿主的图标风格打架。
  function dslIcon(id, className = 'dsh-ui-dsl-icon') {
    return h('span', { className, 'aria-hidden': 'true' },
      h('svg', { 'data-icon': id, focusable: 'false' },
        h('use', { href: `#${id}` })))
  }

  function showToast(message) {
    if (!document.body) return
    const toast = document.createElement('p')
    toast.className = 'dsh-ui-toast'
    toast.setAttribute('role', 'status')
    toast.textContent = message
    document.body.appendChild(toast)
    window.setTimeout(() => toast.remove(), 2600)
  }

  // 折叠箭头：方向直接写在 path 里（展开 = 向下，折叠 = 向右），
  // 不再依赖 CSS rotate，避免宿主样式或别处规则把三段箭头转成不同方向。
  const CHEVRON_CLOSED_PATH = 'm9 6 6 6-6 6'
  const CHEVRON_OPEN_PATH = 'm6 9 6 6 6-6'

  function chevronSvg(open) {
    const d = open ? CHEVRON_OPEN_PATH : CHEVRON_CLOSED_PATH
    return `<svg class="dsh-ui-chevron" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="${d}"/></svg>`
  }

  function chevronIcon(open) {
    return h('span', { className: 'dsh-ui-rail-icon dsh-ui-chevron-host', 'aria-hidden': 'true' },
      h('svg', {
        className: 'dsh-ui-chevron', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, [h('path', { d: open ? CHEVRON_OPEN_PATH : CHEVRON_CLOSED_PATH })]))
  }

  function setChevronState(root, open) {
    if (!root) return
    // 侧栏是 MutationObserver 驱动的，重写 innerHTML 会再次触发观察器，
    // 所以先记状态，状态没变就不动 DOM。
    const state = open ? 'open' : 'closed'
    if (root.dataset?.dshUiChevron === state) return
    root.dataset.dshUiChevron = state
    root.innerHTML = chevronSvg(open)
  }

  const pluginIconFallbacks = [
    ['M5 4h5l2 3h7v13H5zM9 12h6m-6 4h4'],
    ['M12 3 9.8 9.2 4 12l5.8 2.8L12 21l2.2-6.2L20 12l-5.8-2.8Z'],
    ['M5 5h6v6H5zM13 13h6v6h-6zM13 5h6v5h-6zM5 14h6v5H5z'],
    ['M8 4h8l3 3v13H5V4zM9 9h6m-6 4h6m-6 4h4'],
    ['M4 17V9l8-5 8 5v8l-8 5zM4 9l8 5 8-5M12 14v8'],
    ['M4 6h16v12H4zM8 10h8m-8 4h5'],
    ['M12 3a9 9 0 1 0 9 9M12 3v4m9-4-6 6'],
    ['M5 4h14v16H5zM8 8h8M8 12h8M8 16h5'],
    ['M4 12h4l2-6 4 12 2-6h4'],
    ['M7 3h10v5l-2 2v4l4 4v3H5v-3l4-4v-4L7 8Z'],
    ['M5 7h14M7 7V4h10v3M7 12h10M7 17h10'],
    ['M4 5h7v7H4zM13 12h7v7h-7zM13 5h7v4h-7zM4 15h7v4H4z'],
  ]

  function fallbackPluginIcon(name) {
    const text = normalizedPluginName(name)
    let hash = 0
    for (let index = 0; index < text.length; index++) hash = ((hash << 5) - hash + text.charCodeAt(index)) | 0
    return pluginIconFallbacks[Math.abs(hash) % pluginIconFallbacks.length]
  }

  function panelIcon(panel, fallback, size = 19, active = false) {
    if (typeof panel?.component === 'function') {
      return h('span', {
        className: 'dsh-ui-rail-icon dsh-ui-registered-plugin-icon',
        'data-dsh-ui-icon-source': 'plugin',
        'aria-hidden': 'true',
      }, h(panel.component, { size, active }))
    }
    if (typeof fallback === 'string' && fallback.startsWith('dsw-icon-')) {
      return dslIcon(fallback, 'dsh-ui-rail-icon dsh-ui-dsl-icon')
    }
    return railIcon(fallback, Array.isArray(fallback) ? '1 1 22 22' : undefined)
  }

  function readPinnedPlugins() {
    try {
      const value = JSON.parse(window.localStorage.getItem(pinStorageKey))
      return new Set(Array.isArray(value) ? value.filter(item => typeof item === 'string') : [])
    } catch {
      return new Set()
    }
  }

  function savePinnedPlugins(values) {
    try {
      window.localStorage.setItem(pinStorageKey, JSON.stringify([...values]))
    } catch {}
  }

  function updatePluginPin(name, pinned) {
    const values = readPinnedPlugins()
    values.delete(name)
    values.delete(pinKey('plugin', name))
    if (pinned) values.add(pinKey('plugin', name))
    savePinnedPlugins(values)
    window.dispatchEvent(new window.Event(pinChangeEvent))
    return values
  }

  function pinKey(kind, id) {
    return `${kind}:${id}`
  }

  function isPinned(pins, kind, id) {
    return pins.has(pinKey(kind, id)) || kind === 'plugin' && pins.has(id)
  }

  function normalizedPluginName(name) {
    return name.toLowerCase().replace(/^@[^/]+\//, '').replace(/^dsh[-_]/, '').replace(/[^a-z0-9]/g, '')
  }

  function panelForPlugin(name, panels) {
    const normalized = normalizedPluginName(name)
    return panels.find(panel => normalizedPluginName(panel.id) === normalized)
  }

  function popoverPinId(panel) {
    return typeof panel?.id === 'string' ? panel.id : ''
  }

  function fixedOverlays() {
    return [...document.body.children]
      .filter(node => node instanceof HTMLElement && getComputedStyle(node).position === 'fixed')
  }

  async function openSettingsSection() {
    if (!fixedOverlays().some(node => node.textContent.includes('设置'))) {
      [...document.querySelectorAll('[data-slot="sidebar.settings"] button, [data-slot="sidebar.footer.action"] button')].at(-1)?.click()
    }
    await new Promise(resolve => window.setTimeout(resolve, 80))
    fixedOverlays().flatMap(node => [...node.querySelectorAll('button')])
      .find(button => button.textContent.trim().startsWith('设置'))?.click()
    await new Promise(resolve => window.setTimeout(resolve, 160))
  }

  function openInstalledPlugin({ name, source }, services, panel) {
    services.layout.selectPanel(panel)
    if (panel !== 'dsh-plugin-manager') return
    const navigation = services.layout.beginNavigation()
    const root = document.body
    const observer = new MutationObserver(focusPlugin)
    const timeout = window.setTimeout(stop, 4000)
    function stop() {
      observer.disconnect()
      window.clearTimeout(timeout)
      navigation.removeEventListener('abort', stop)
    }
    function focusPlugin() {
      const manager = root.querySelector('.dsh-pm-page:not(.dsh-pm-notes-page)')
      if (!manager) return
      const tab = [...manager.querySelectorAll('.dsh-pm-rail-item')]
        .find(node => node.textContent.trim().startsWith(source === 'bundled' ? '内置' : '已安装'))
      if (tab && !tab.classList.contains('on')) {
        tab.click()
        return
      }
      const row = [...manager.querySelectorAll('.dsh-pm-row')]
        .find(node => node.querySelector('.dsh-pm-row-title')?.textContent?.trim() === name)
      if (!row) return
      stop()
      row.tabIndex = -1
      row.focus({ preventScroll: true })
      row.scrollIntoView({ block: 'nearest' })
    }
    navigation.addEventListener('abort', stop)
    observer.observe(root, { childList: true, subtree: true })
    focusPlugin()
  }

  function openPluginManagerDestination(services, panel, destination) {
    services.layout.selectPanel(panel)
    if (panel !== 'dsh-plugin-manager') return
    const navigation = services.layout.beginNavigation?.()
    const observer = new MutationObserver(focusDestination)
    const timeout = window.setTimeout(stop, 4000)
    function stop() {
      observer.disconnect()
      window.clearTimeout(timeout)
      navigation?.removeEventListener?.('abort', stop)
    }
    function focusDestination() {
      const manager = document.querySelector('.dsh-pm-page:not(.dsh-pm-notes-page)')
      if (!manager) return
      const discover = [...manager.querySelectorAll('.dsh-pm-rail-item')]
        .find(node => node.textContent.trim().startsWith('发现'))
      if (discover && !discover.classList.contains('on')) {
        discover.click()
        return
      }
      if (destination === 'discover') {
        stop()
        return
      }
      const input = manager.querySelector('[aria-label="手动安装插件"]')
      if (!input) return
      stop()
      input.focus()
      input.scrollIntoView?.({ block: 'center' })
    }
    navigation?.addEventListener?.('abort', stop)
    observer.observe(document.body, { childList: true, subtree: true })
    focusDestination()
  }

  function pluginPinSvg() {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4h6l-1 5 4 3v2H6v-2l4-3-1-5ZM12 14v6"/></svg>'
  }

  function decoratePluginPins() {
    const manager = document.querySelector('.dsh-pm-page:not(.dsh-pm-notes-page)')
    if (!manager) return
    const activeTab = manager.querySelector('.dsh-pm-rail-item.on')?.textContent?.trim() ?? ''
    if (!activeTab.startsWith('已安装') && !activeTab.startsWith('内置')) return
    for (const row of manager.querySelectorAll('.dsh-pm-row')) {
      const name = row.querySelector('.dsh-pm-row-title')?.textContent?.trim()
      const side = row.querySelector('.dsh-pm-row-side')
      if (!name || !side) continue
      let button = side.querySelector('[data-dsh-ui-pin-name]')
      if (!button) {
        button = document.createElement('button')
        button.type = 'button'
        button.className = 'dsh-pm-row-action dsh-ui-plugin-row-pin'
        button.dataset.dshUiPinName = name
        button.innerHTML = pluginPinSvg()
        button.addEventListener('click', event => {
          event.stopPropagation()
          const next = !readPinnedPlugins().has(pinKey('plugin', name))
          updatePluginPin(name, next)
          decoratePluginPins()
        })
        side.appendChild(button)
      }
      const pinned = readPinnedPlugins().has(pinKey('plugin', name))
      if (button.getAttribute('aria-pressed') === String(pinned)) continue
      button.setAttribute('aria-pressed', String(pinned))
      button.setAttribute('aria-label', `${pinned ? '收纳' : '固定'} ${name}`)
      button.title = pinned ? '收纳到扩展管理' : '固定到侧栏'
    }
  }

  function watchPluginPins() {
    const observer = new MutationObserver(decoratePluginPins)
    observer.observe(document.body, { childList: true, subtree: true })
    decoratePluginPins()
    return () => observer.disconnect()
  }

  function readSidebarState() {
    try {
      const value = JSON.parse(window.localStorage.getItem(sidebarStorageKey))
      return value && typeof value === 'object' ? value : {}
    } catch {
      return {}
    }
  }

  function saveSidebarState(value) {
    try {
      window.localStorage.setItem(sidebarStorageKey, JSON.stringify(value))
    } catch {}
  }

  function mapComposerSlot(node, slot, visit) {
    if (Array.isArray(node)) return node.map(child => mapComposerSlot(child, slot, visit))
    if (!React.isValidElement(node)) return node
    if (node.props.slotKey === slot) return visit(node)
    const children = node.props.children
    return children == null ? node : React.cloneElement(node, null, mapComposerSlot(children, slot, visit))
  }

  function QuickTaskComposer({ outlet, sessionId, blocks, useWorkspaces, useSessions }) {
    const unbound = useWorkspaces(snapshot => snapshot.phase === 'ready'
      && !snapshot.archivedSessionIds.includes(sessionId)
      && !snapshot.items.some(workspace => workspace.sessionIds.includes(sessionId)))
    const ordinary = useSessions(snapshot => {
      const session = snapshot.byId[sessionId]
      return Boolean(session && session.origin !== 'subagent')
    })
    const store = blocks.storeFor(sessionId)
    const blocked = useSyncExternalStore(store.subscribe, store.getSnapshot)
    if (!ordinary || !unbound) return outlet
    const { opts } = outlet.props
    const fallback = mapComposerSlot(opts.fallback, 'conversation.composer.bar', bar => {
      const props = bar.props.ownerProps
      return props?.disabled && props.onRequestWorkspace
        ? React.cloneElement(bar, {
          ownerProps: {
            ...props,
            disabled: false,
            onRequestWorkspace: undefined,
            workspacePickerOpen: false,
            blocked,
            placeholder: blocked?.reason ?? '输入你的问题…',
          },
        })
        : bar
    })
    return React.cloneElement(outlet, { opts: { ...opts, fallback } })
  }

  function watchWorkspaceSection(ctx, layout) {
    let open = readSidebarState().sections?.workspaces !== false
    let disposed = false
    let header
    let list
    let workspaceCount
    let taskRow
    let taskCount
    let taskGroup
    let taskObserver
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'dsh-ui-workspace-toggle'
    button.innerHTML = chevronSvg(open)
    const emptyTasks = document.createElement('section')
    emptyTasks.className = 'dsh-ui-empty-tasks'
    emptyTasks.innerHTML = `<details open><summary class="dsh-ui-sidebar-task-header">任务<span class="dsh-ui-side-section-count">0</span><span class="dsh-ui-task-chevron">${chevronSvg(true)}</span></summary><p>快速提问，无需选择工作区。</p></details>`
    const emptyTaskDetails = emptyTasks.querySelector('details')
    emptyTaskDetails?.addEventListener('toggle', event => {
      setChevronState(event.currentTarget.querySelector('.dsh-ui-task-chevron'), event.currentTarget.open)
    })
    const create = document.createElement('button')
    create.type = 'button'
    create.className = 'dsh-ui-task-create'
    create.title = '新建任务 · 快速提问'
    create.setAttribute('aria-label', '新建任务')
    create.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>'
    const notice = document.createElement('p')
    notice.className = 'dsh-ui-task-notice'
    notice.setAttribute('role', 'status')
    create.addEventListener('click', async event => {
      event.stopPropagation()
      // 按钮落在 <summary> 里，不阻止默认行为会顺带把折叠区切换掉。
      event.preventDefault()
      if (create.disabled) return
      create.disabled = true
      notice.remove()
      const navigation = layout.beginNavigation()
      try {
        const id = await ctx.get('sessions').create()
        if (!disposed && !navigation.aborted) ctx.get('uiWorkspace').openSession(id)
      } catch {
        if (!disposed && !navigation.aborted) {
          notice.textContent = '无法打开任务，请重试。'
          list.appendChild(notice)
        }
      } finally {
        create.disabled = false
      }
    })

    const drawCount = (badge, count) => {
      const value = String(count)
      if (badge && badge.textContent !== value) badge.textContent = value
    }
    const draw = () => {
      list.toggleAttribute('data-dsh-ui-workspaces-folded', !open)
      button.setAttribute('aria-expanded', String(open))
      button.setAttribute('aria-label', open ? '收起工作区' : '展开工作区')
      setChevronState(button, open)
      drawCount(workspaceCount, sidebarSectionCounts.workspaces)
      drawCount(taskCount, sidebarSectionCounts.tasks)
    }
    button.addEventListener('click', () => {
      open = !open
      const state = readSidebarState()
      saveSidebarState({ ...state, sections: { ...state.sections, workspaces: open } })
      draw()
    })

    // 「需要你 / 工作区 / 任务」三段标题的右箭头必须落在同一条竖线上。
    // 任务行是宿主的原生行，右侧留白会随分组内缩漂移，CSS 量不到实际位置，
    // 所以这里以「工作区」箭头为基准量一次差值，再整体平移任务行的箭头与新建按钮。
    // 基准取任务行本身（它不会被平移），避免「量到已平移的位置」造成来回抖动。
    let alignScheduled = false
    const alignTaskActions = () => {
      const host = taskRow ?? emptyTasks
      const reference = button.getBoundingClientRect?.()
      const base = host.getBoundingClientRect?.()
      if (!reference?.width || !base?.width) return
      const applied = Number.parseFloat(host.style?.getPropertyValue?.('--dsh-ui-chevron-shift') ?? '') || 0
      const shift = Math.round(reference.right - base.right)
      if (shift === applied) return
      host.style?.setProperty?.('--dsh-ui-chevron-shift', `${shift}px`)
    }
    const scheduleAlign = () => {
      if (alignScheduled) return
      alignScheduled = true
      const run = () => {
        alignScheduled = false
        alignTaskActions()
      }
      if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run)
      else run()
    }

    const toggleFromHeader = event => {
      const section = event.target.closest?.('[data-dsh-ui-sidebar-section="workspaces"]')
      if (section && !event.target.closest('button,input')) button.click()
    }

    const connect = () => {
      const next = document.querySelector('.bhn1Oq_root:not(.bhn1Oq_rail) [data-sidebar-workspace-header]')
      const nextList = next?.parentElement.querySelector('[data-sidebar-list-area]')
      const nextTask = document.querySelector('.bhn1Oq_root:not(.bhn1Oq_rail) [data-row-key="workspace:"]')
      if (!nextList) return
      if (next !== header || nextList !== list) {
        list?.removeAttribute('data-dsh-ui-workspaces-folded')
        delete header?.dataset.dshUiSidebarSection
        header = next
        list = nextList
        header.dataset.dshUiSidebarSection = 'workspaces'
      }
      if (button.parentElement !== header) header.appendChild(button)
      const workspaceLabel = header.querySelector('.bhn1Oq_sectionLabel')
      if (workspaceLabel && !workspaceLabel.contains(workspaceCount ?? null)) {
        workspaceCount?.remove()
        workspaceCount = document.createElement('span')
        workspaceCount.className = 'dsh-ui-side-section-count'
        workspaceLabel.appendChild(workspaceCount)
      }
      if (nextTask !== taskRow) {
        taskObserver?.disconnect()
        taskObserver = undefined
        taskRow?.classList.remove('dsh-ui-sidebar-task-header')
        taskCount?.remove()
        taskCount = undefined
        delete taskGroup?.dataset.dshUiSidebarTaskGroup
        delete taskRow?.dataset.dshUiSidebarSection
        taskRow = nextTask
        taskGroup = taskRow?.closest?.('.bhn1Oq_groupSection') ?? taskRow
        if (taskRow) {
          taskRow.classList.add('dsh-ui-sidebar-task-header')
          taskRow.dataset.dshUiSidebarSection = 'tasks'
          taskGroup.dataset.dshUiSidebarTaskGroup = '1'
          const observedRow = taskRow
          taskObserver = new MutationObserver(() => {
            const arrow = observedRow.querySelector('.YDXeBa_chevron .dsh-ui-task-chevron')
            setChevronState(arrow, observedRow.getAttribute('aria-expanded') === 'true')
          })
          taskObserver.observe(observedRow, { attributes: true, attributeFilter: ['aria-expanded'] })
        }
      }
      const taskTitle = taskRow?.querySelector('.YDXeBa_title')
      if (taskTitle && !taskTitle.contains(taskCount ?? null)) {
        taskCount?.remove()
        taskCount = document.createElement('span')
        taskCount.className = 'dsh-ui-side-section-count'
        taskTitle.appendChild(taskCount)
      }
      const taskChevron = taskRow?.querySelector('.YDXeBa_chevron')
      if (taskChevron) {
        let arrow = taskChevron.querySelector('.dsh-ui-task-chevron')
        if (!arrow) {
          arrow = document.createElement('span')
          arrow.className = 'dsh-ui-task-chevron'
          arrow.innerHTML = chevronSvg(false)
          taskChevron.appendChild(arrow)
        }
        setChevronState(arrow, taskRow.getAttribute('aria-expanded') === 'true')
      }
      const showEmptyTasks = !taskRow && list.querySelector('.bhn1Oq_treeBody')
      if (showEmptyTasks && emptyTasks.parentElement !== list) list.appendChild(emptyTasks)
      if (!showEmptyTasks) emptyTasks.remove()
      const taskHeader = taskRow
        ?? (showEmptyTasks ? emptyTasks.querySelector('.dsh-ui-sidebar-task-header') : null)
      const canCreate = taskHeader && header.closest('.hHd-Xa_root')?.querySelector('.hHd-Xa_newSession')
      if (canCreate && create.parentElement !== taskHeader) taskHeader.appendChild(create)
      if (!canCreate) create.remove()
      draw()
      scheduleAlign()
    }
    connect()
    const observer = new MutationObserver(connect)
    observer.observe(document.body, { childList: true, subtree: true })
    document.addEventListener('click', toggleFromHeader)
    window.addEventListener('resize', scheduleAlign)
    refreshSidebarSections = connect
    return () => {
      disposed = true
      observer.disconnect()
      taskObserver?.disconnect()
      document.removeEventListener('click', toggleFromHeader)
      window.removeEventListener('resize', scheduleAlign)
      refreshSidebarSections = () => {}
      button.remove()
      create.remove()
      notice.remove()
      emptyTasks.remove()
      workspaceCount?.remove()
      taskCount?.remove()
      delete header?.dataset.dshUiSidebarSection
      delete taskRow?.dataset.dshUiSidebarSection
      delete taskGroup?.dataset.dshUiSidebarTaskGroup
      taskRow?.classList.remove('dsh-ui-sidebar-task-header')
      list?.removeAttribute('data-dsh-ui-workspaces-folded')
    }
  }

  function CodexRail({ services }) {
    const [menu, setMenu] = useState('')
    const [plugins, setPlugins] = useState(null)
    const [pins, setPins] = useState(readPinnedPlugins)
    const railRef = useRef(null)
    const [panels, setPanels] = useState(() => railPanels(services.ctx))
    const activePanel = useSyncExternalStore(services.layout.panelInfo.subscribe,
      services.layout.panelInfo.getSnapshot).activePanelId
    const pluginPanel = panels.some(panel => panel.id === 'dsh-plugin-manager') ? 'dsh-plugin-manager' : 'plugins'
    useEffect(() => {
      const sync = () => setPanels(railPanels(services.ctx))
      return services.ctx.slots.subscribe('sidebar.panellist', sync)
    }, [services.ctx])
    useEffect(() => {
      const sync = () => setPins(readPinnedPlugins())
      window.addEventListener(pinChangeEvent, sync)
      return () => window.removeEventListener(pinChangeEvent, sync)
    }, [])
    useEffect(() => {
      if (pluginPanel !== 'dsh-plugin-manager') return
      let alive = true
      window.fetch('/dsh-plugin-manager/installed', { cache: 'no-store' })
        .then(async response => {
          const value = await response.json()
          if (!response.ok) throw Error(value.error || `HTTP ${response.status}`)
          if (alive) setPlugins(Array.isArray(value.items) ? value.items : [])
        })
        .catch(() => {})
      return () => { alive = false }
    }, [pluginPanel])
    useEffect(() => {
      if (!menu) return undefined
      const dismiss = event => {
        if (!railRef.current?.contains(event.target) && !event.target.closest('.dsh-ui-rail-menu')) setMenu('')
      }
      const escape = event => {
        if (event.key === 'Escape') setMenu('')
      }
      document.addEventListener('click', dismiss)
      document.addEventListener('keydown', escape)
      return () => {
        document.removeEventListener('click', dismiss)
        document.removeEventListener('keydown', escape)
      }
    }, [menu])
    const openPanel = id => {
      setMenu('')
      if (!id) return
      if (services.layout.hasMainPanel && !services.layout.hasMainPanel(id)) {
        showToast('该面板当前不可用，可能还没安装对应插件。')
        return
      }
      // 主区只认注册过的 key，点到没注册的面板会直接抛错，这里兜住并给出提示。
      try {
        services.layout.selectPanel(id)
      } catch {
        showToast('该面板当前不可用，可能还没安装对应插件。')
      }
    }
    const returnToConversation = () => {
      setMenu('')
      services.layout.selectPanel(null)
      document.querySelector('.launcher-rail [data-rail-key="conversation"]')?.click()
      if (document.querySelector('.pI_x6G_frame[data-sidebar-collapsed]')) services.layout.toggleSidebar()
    }
    const navButton = (label, id, icon) => h('button', {
      type: 'button', className: 'dsh-ui-rail-button', title: label, 'aria-label': label,
      'aria-current': activePanel === id ? 'page' : undefined,
      onClick: id === null ? returnToConversation : () => openPanel(id),
    }, icon)
    const openPlugin = plugin => {
      setMenu('')
      const panel = panelForPlugin(plugin.name, panels)
      if (panel) {
        services.layout.selectPanel(panel.id)
        return
      }
      openInstalledPlugin(plugin, services, pluginPanel)
    }
    const pinnedPluginNames = [...pins]
      .filter(key => !key.startsWith('panel:'))
      .map(key => key.startsWith('plugin:') ? key.slice('plugin:'.length) : key)
    const pinnedPlugins = [...new Set(pinnedPluginNames)].map(name =>
      plugins?.find(plugin => plugin.name === name) ?? { name, source: 'installed' })
    // 菜单项按 id 找面板：面板标题跟着界面语言变（可能是英文），拿中文标题匹配会落空，
    // 结果就是点不开、图标退化成手画图。先按真实 id 命中，再按中英文别名兜底。
    const menuPanel = label => {
      const core = coreMenuPanels.find(item => item.label === label)
      if (!core) return panels.find(panel => panel.label?.includes(label))
      const byId = panels.find(panel => panel.id === core.id)
      if (byId) return { ...byId, label: core.label }
      const byAlias = panels.find(panel => core.aliases.some(alias => panel.label?.includes(alias)))
      return byAlias ? { ...byAlias, label: core.label } : { ...core, id: core.fallbackId }
    }
    const pinnablePanels = [
      ...panels.filter(panel => panel.id !== pluginPanel
        && panel.id !== 'plugins'
        && panel.id !== 'schedules'
        && panel.id !== 'dsh-approvals'
        && !coreMenuPanels.some(core => core.id === panel.id || core.fallbackId === panel.id)),
      ...coreMenuPanels.map(core => menuPanel(core.label)),
    ].filter((panel, index, list) => list.findIndex(item => item.id === panel.id) === index)
    const pinnedPanels = pinnablePanels.filter(panel => panel.id !== pluginPanel
      && panel.id !== 'schedules'
      && panel.id !== 'dsh-approvals'
      && !panel.label.includes('待审批')
      && isPinned(pins, 'panel', panel.id))
    // 早期版本用「menu:中文名」当固定 id，面板接入后换成宿主真实 id，这里迁一次，
    // 否则用户之前固定过的面板会从侧边栏里凭空消失。
    useEffect(() => {
      const values = readPinnedPlugins()
      let changed = false
      for (const core of coreMenuPanels) {
        const legacy = pinKey('panel', core.fallbackId)
        const target = pinKey('panel', menuPanel(core.label)?.id ?? core.fallbackId)
        if (legacy === target || !values.has(legacy)) continue
        values.delete(legacy)
        if (!values.has(target)) values.add(target)
        changed = true
      }
      if (!changed) return
      savePinnedPlugins(values)
      setPins(readPinnedPlugins())
    }, [panels])
    const togglePanelPin = id => {
      const next = !isPinned(pins, 'panel', id)
      const values = readPinnedPlugins()
      values.delete(pinKey('panel', id))
      values.delete(id)
      if (next) values.add(pinKey('panel', id))
      savePinnedPlugins(values)
      window.dispatchEvent(new window.Event(pinChangeEvent))
      setPins(readPinnedPlugins())
    }
    const panelForMenu = label => menuPanel(label)
    const menuAction = (label, iconId, action, panel) => {
      const id = popoverPinId(panel)
      const item = h('button', {
        type: 'button', className: 'dsh-ui-menu-item', role: 'menuitem', onClick: () => {
          setMenu('')
          action()
        },
      }, panel ? panelIcon(panel, iconId, 16, activePanel === panel.id) : dslIcon(iconId),
        h('span', { className: 'dsh-ui-menu-label' }, label))
      if (!id) return h('div', { className: 'dsh-ui-menu-row', role: 'none' }, item)
      const pinned = isPinned(pins, 'panel', id)
      return h('div', {
        className: 'dsh-ui-menu-row', role: 'none', 'data-dsh-ui-pinned': pinned ? '1' : '0',
      }, item,
      h('button', {
        type: 'button', className: 'dsh-ui-menu-pin', 'data-panel-pin': id,
        'aria-label': pinned ? `取消固定${label}` : `把${label}固定到侧边栏`,
        'data-dsh-ui-tooltip': pinned ? '取消固定' : '固定到侧边栏',
        onClick: event => {
          event.stopPropagation()
          togglePanelPin(id)
        },
      }, dslIcon(pinned ? 'dsw-icon-pin-fill-regular' : 'dsw-icon-pin-outline-regular')))
    }
    const extensionMenu = menu === 'more' && h('div', {
      className: 'dsh-ui-rail-menu dsh-ui-rail-menu-extensions', role: 'menu', 'aria-label': '扩展与管理',
    },
      menuAction('上下文洞察', 'dsw-icon-deliver-doc-regular',
        () => openPanel(menuPanel('上下文洞察')?.id), panelForMenu('上下文洞察')),
      menuAction('公司协作', 'dsw-icon-users-outline-regular',
        () => openPanel(menuPanel('公司协作')?.id), panelForMenu('公司协作')),
      menuAction('归档管理', 'dsw-icon-archive-outline-regular',
        () => openPanel(menuPanel('归档管理')?.id), panelForMenu('归档管理')),
      h('span', { className: 'dsh-ui-menu-separator', role: 'separator', 'aria-orientation': 'horizontal' }),
      menuAction('浏览更多插件', 'dsw-icon-plugin-pinwheel-outline-regular',
        () => openPluginManagerDestination(services, pluginPanel, 'discover')),
      menuAction('创建你的插件', 'dsw-icon-plus-outline-regular',
        () => openPluginManagerDestination(services, pluginPanel, 'create')),
    )
    const accountMenu = menu === 'account' && h('div', {
      className: 'dsh-ui-rail-menu dsh-ui-rail-menu-account', role: 'menu', 'aria-label': '用户账号',
    },
      h('div', { className: 'dsh-ui-menu-row', role: 'none' },
        h('button', {
          type: 'button', className: 'dsh-ui-menu-item', role: 'menuitem', onClick: () => {
            setMenu('')
            openSettingsSection()
          },
        }, dslIcon('dsw-icon-settings-outline-regular'),
          h('span', { className: 'dsh-ui-menu-label' }, '设置'))),
    )
    return h('nav', { className: 'dsh-ui-rail', 'aria-label': 'DSH 导航', ref: railRef },
      h('button', {
        type: 'button', className: 'dsh-ui-rail-button dsh-ui-rail-brand',
        title: 'DSH 首页', 'aria-label': 'DSH 首页', onClick: returnToConversation,
      }, h(BrandMark)),
      navButton('会话', null, dslIcon('dsw-icon-new-chat-outline-regular', 'dsh-ui-rail-icon dsh-ui-dsl-icon')),
      navButton('插件', pluginPanel,
        panelIcon(panels.find(panel => panel.id === 'plugins')
          ?? panels.find(panel => panel.id === pluginPanel), 'dsw-icon-plugin-pinwheel-outline-regular')),
      navButton('计划任务', 'schedules',
        panelIcon(panels.find(panel => panel.id === 'schedules'), 'dsw-icon-clock-outline-regular')),
      h('div', { className: 'dsh-ui-rail-popover-anchor' },
        h('button', {
          type: 'button', className: 'dsh-ui-rail-button',
          title: '更多', 'aria-label': '更多', 'aria-haspopup': 'menu', 'aria-expanded': menu === 'more',
          onClick: () => setMenu(value => value === 'more' ? '' : 'more'),
        }, dslIcon('dsw-icon-ellipsis-outline-regular', 'dsh-ui-rail-icon dsh-ui-dsl-icon')),
        extensionMenu),
      h('span', { className: 'dsh-ui-rail-divider', 'aria-hidden': 'true' }),
      h('div', { className: 'dsh-ui-rail-pins', 'aria-label': '已固定的扩展' },
        pinnedPlugins.map(plugin => h('button', {
          key: plugin.name, type: 'button', className: 'dsh-ui-rail-button dsh-ui-pinned-plugin',
          title: plugin.name, 'aria-label': `打开固定插件 ${plugin.name}`,
          'data-plugin-icon': plugin.name, onClick: () => openPlugin(plugin),
        }, panelIcon(panelForPlugin(plugin.name, panels), fallbackPluginIcon(plugin.name)))),
        pinnedPanels.map(panel => h('button', {
          key: panel.id, type: 'button', className: 'dsh-ui-rail-button dsh-ui-pinned-panel',
          title: panel.label, 'aria-label': `打开固定面板 ${panel.label}`,
          'data-panel-icon': panel.id, onClick: () => openPanel(panel.id),
        }, panelIcon(panel, panel.icon || 'dsw-icon-layers-outline-regular'))),
      ),
      h('div', { className: 'dsh-ui-rail-spacer', 'aria-hidden': 'true' }),
      h('div', { className: 'dsh-ui-rail-popover-anchor dsh-ui-rail-popover-anchor-account' },
        h('button', {
          type: 'button', className: 'dsh-ui-rail-button dsh-ui-account-button',
          title: '用户账号', 'aria-label': '用户账号', 'aria-haspopup': 'menu', 'aria-expanded': menu === 'account',
          onClick: () => setMenu(value => value === 'account' ? '' : 'account'),
        }, dslIcon('dsw-icon-user-outline-regular', 'dsh-ui-rail-icon dsh-ui-dsl-icon')),
        accountMenu),
    )
  }

  function SidebarAttention({ useSessions, useSessionStatus, useWorkspaces, open }) {
    const sessions = useSessions(snapshot => snapshot)
    const statuses = useSessionStatus(snapshot => snapshot)
    const workspaceSnapshot = useWorkspaces(snapshot => snapshot) ?? {}
    const archived = new Set(workspaceSnapshot.archivedSessionIds ?? [])
    const [expanded, setExpanded] = useState(() => readSidebarState().sections?.need !== false)
    const pending = []
    const unread = []
    for (const [id, status] of statuses) {
      const session = sessions.byId[id]
      if (!session || session.blank || session.origin === 'subagent' || archived.has(id)) continue
      if (status.pendingInteraction) pending.push(session)
      else if (status.completionUnread) unread.push(session)
    }
    const visibleIds = Array.isArray(sessions.ids) ? sessions.ids : Object.keys(sessions.byId ?? {})
    const workspaceItems = Array.isArray(workspaceSnapshot.items) ? workspaceSnapshot.items : []
    const workspaceSessionIds = new Set(workspaceItems.flatMap(workspace => workspace?.sessionIds ?? []))
    const tasks = visibleIds.filter(id => {
      const session = sessions.byId[id]
      return session && !session.blank && session.origin !== 'subagent'
        && !archived.has(id) && !workspaceSessionIds.has(id)
    })
    useEffect(() => {
      sidebarSectionCounts = {
        workspaces: workspaceItems.length,
        tasks: tasks.length,
      }
      refreshSidebarSections()
    }, [workspaceItems.length, tasks.length])
    const group = (name, rows, kind) => rows.length > 0 && h('div', {
      className: 'dsh-ui-attention-group', 'data-kind': kind,
    },
      h('div', { className: 'dsh-ui-attention-label' }, name, ' ', rows.length),
      rows.map(session => h('button', {
        key: session.id, type: 'button', title: session.displayTitle, onClick: () => open(session.id),
      }, h('i', { 'aria-hidden': true }), h('span', null, session.displayTitle || '新会话'))))
    return h('section', { className: 'dsh-ui-attention', 'aria-label': '需要你' },
      h('button', { type: 'button', 'aria-expanded': expanded, onClick: () => {
        const state = readSidebarState()
        saveSidebarState({ ...state, sections: { ...state.sections, need: !expanded } })
        setExpanded(!expanded)
      } }, '需要你', h('span', { className: 'dsh-ui-attention-count' }, pending.length + unread.length),
      chevronIcon(expanded)),
      expanded && h('div', { className: 'dsh-ui-attention-body' },
        group('待我处理', pending, 'pending'), group('已完成未查看', unread, 'unread'),
        pending.length + unread.length === 0 && h('p', null, '暂时没有需要处理的会话。')))
  }

  const mcpStates = {
    closed: '已关闭', disabled: '已停用', connecting: '连接中', connected: '已连接',
    reconnecting: '正在重连', 'waiting-credentials': '等待凭据', failed: '连接失败',
  }

  function McpSettings({ manager, useRemoteAccess }) {
    const access = typeof useRemoteAccess === 'function' ? useRemoteAccess : () => true
    const canWatch = Boolean(manager?.watch) && access('mcpManager/watch')
    const canProbe = Boolean(manager?.probe) && access('mcpManager/probe')
    const canRestart = Boolean(manager?.restart) && access('mcpManager/restart')
    const [servers, setServers] = useState(null)
    const [offline, setOffline] = useState(false)
    const [retry, setRetry] = useState(0)
    const [busy, setBusy] = useState('')
    const [notice, setNotice] = useState('')
    const lifetime = useRef(null)
    useEffect(() => {
      if (!canWatch || !manager) return
      const controller = new AbortController()
      lifetime.current = controller
      setServers(null)
      setBusy('')
      async function watch() {
        try {
          for await (const items of manager.watch(controller.signal)) {
            if (controller.signal.aborted) return
            setServers(items)
            setOffline(false)
          }
        } catch {
          if (!controller.signal.aborted) setServers(null)
        } finally {
          if (!controller.signal.aborted) setOffline(true)
        }
      }
      void watch()
      return () => controller.abort()
    }, [manager, canWatch, retry])

    async function operate(name, probe) {
      const signal = lifetime.current.signal
      setBusy(name)
      setNotice('')
      try {
        const result = await (probe ? manager.probe(name, signal) : manager.restart(name))
        if (signal.aborted) return
        if (!result.ok) setNotice(probe ? '连接测试失败。' : '无法重连该服务器。')
        else if (!probe) setNotice('已发起重连。')
        else if (!result.value.closeConfirmed) setNotice('测试结束，连接关闭状态未确认。')
        else setNotice(result.value.ok ? '连接测试通过。' : '连接测试失败。')
      } catch {
        if (!signal.aborted) setNotice('MCP 服务暂不可用。')
      } finally {
        if (!signal.aborted) setBusy('')
      }
    }

    return h('section', { className: 'dsh-ui-mcp', 'aria-label': 'MCP 管理' },
      h('h3', null, 'MCP 管理'),
      !manager ? h('p', null, 'MCP 服务尚未就绪，请稍后重试。')
        : !canWatch ? h('p', null, '当前连接无权查看 MCP 服务器。')
        : offline ? h('div', null, h('p', null, '服务器状态暂不可用。'),
          h('button', { type: 'button', onClick: () => { setOffline(false); setRetry(value => value + 1) } }, '重试'))
          : servers === null ? h('p', null, '正在读取服务器…')
            : servers.length === 0 ? h('p', null, '尚未配置 MCP 服务器。')
              : h('ul', null, servers.map(({ name, configured, status }) => h('li', { key: name },
                h('div', null, h('strong', null, name), h('small', null, mcpStates[status.state] ?? '状态未知',
                  status.state === 'connected' && ` · ${status.toolCount} 个工具`)),
                configured && canProbe && h('button', {
                  type: 'button', disabled: Boolean(busy), onClick: () => operate(name, true),
                }, '测试连接'),
                configured && canRestart && status.state !== 'disabled' && h('button', {
                  type: 'button', disabled: Boolean(busy), onClick: () => operate(name, false),
                }, '重连')))),
      notice && h('p', { role: 'status' }, notice))
  }

  function SkillsSettings({ sessions, remote }) {
    const sessionList = sessions.list
    const snapshot = useSyncExternalStore(sessionList.subscribe, sessionList.getSnapshot)
    const sessionId = snapshot.ids.find(id => sessions.binding(id) !== undefined)
    const [skills, setSkills] = useState(null)
    const [error, setError] = useState('')
    const [retry, setRetry] = useState(0)
    useEffect(() => {
      if (sessionId === undefined) {
        setSkills([])
        setError('')
        return undefined
      }
      const controller = new AbortController()
      setSkills(null)
      setError('')
      Promise.resolve().then(() => remote.skills.list({ sessionId }, controller.signal))
        .then(result => {
          if (controller.signal.aborted) return
          if (!result.ok) throw new Error(result.error?.message || '技能目录读取失败')
          setSkills(Array.isArray(result.value?.skills) ? result.value.skills : [])
        })
        .catch(cause => {
          if (!controller.signal.aborted) setError(String(cause?.message || cause))
        })
      return () => controller.abort()
    }, [remote, sessionId, retry])
    return h('section', { className: 'dsh-ui-mcp dsh-ui-skills', 'aria-label': '技能管理' },
      h('div', { className: 'dsh-ui-section-heading' },
        h('div', null, h('h3', null, '技能管理'),
          h('p', null, '技能来自当前打开会话的工作区与用户技能目录。')),
        sessionId !== undefined && h('button', {
          type: 'button', onClick: () => setRetry(value => value + 1),
        }, '刷新')),
      sessionId === undefined ? h('p', null, '先打开一个会话，再查看可用技能。')
        : error ? h('div', null, h('p', null, `技能目录读取失败：${error}`),
          h('button', { type: 'button', onClick: () => setRetry(value => value + 1) }, '重试'))
          : skills === null ? h('p', null, '正在读取技能…')
            : skills.length === 0 ? h('p', null, '当前会话没有可用技能。')
              : h('ul', null, skills.map(skill => h('li', { key: skill.name },
                h('div', null, h('strong', null, skill.name),
                  h('small', null, skill.modelInvocable ? '模型可调用 · 可用 / 引用' : '仅限手动 / 引用')),
                skill.description && h('p', null, skill.description)))))
  }

  function mountCodexRail(services) {
    const host = document.createElement('div')
    host.id = 'dsh-ui-enhanced-rail-root'
    document.body.appendChild(host)
    const root = require('react-dom/client').createRoot(host)
    root.render(h(CodexRail, { services }))
    return () => {
      root.unmount()
      host.remove()
    }
  }

  function skillsManagerEntry(ctx) {
    return (ctx.slots.entriesOfSlot?.('settings.section') ?? [])
      .some(entry => entry.options?.id === 'skills-manager')
  }

  function registerSkillsFallback(ctx) {
    let dispose
    let registering = false
    const sync = () => {
      if (skillsManagerEntry(ctx)) {
        dispose?.()
        dispose = undefined
        return
      }
      if (dispose || registering) return
      registering = true
      try {
        dispose = ctx.slots.register({
          name: 'settings.section', id: 'dsh-ui-skills', order: 35, label: '技能管理',
        }, () => {
          const sessions = ctx.get('sessions')
          const remote = ctx.get('remote')
          return sessions && remote ? h(SkillsSettings, { sessions, remote })
            : h('section', { className: 'dsh-ui-mcp', 'aria-label': '技能管理' },
              h('h3', null, '技能管理'), h('p', null, '技能服务尚未就绪，请稍后重试。'))
        })
      } finally {
        registering = false
      }
    }
    sync()
    const unsubscribe = ctx.slots.subscribe?.('settings.section', sync)
    return () => {
      unsubscribe?.()
      dispose?.()
    }
  }

  function apply(ctx) {
    const layout = ctx.get('layout')
    const railServices = { ctx, layout }
    const root = document.documentElement
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = '/dsh-ui-enhanced/stylesheet'
    const listeners = new Set()
    let alive = true
    let photoRead = 0
    let stored
    let notice = ''
    let railCleanup = null
    try {
      stored = JSON.parse(window.localStorage.getItem(storageKey))
    } catch {
      notice = '读取外观偏好失败，已使用默认背景。'
    }

    const photos = new Map()
    if (validImage(stored?.photo)) {
      photos.set('photo', { id: 'photo', label: '本地图片', image: stored.photo })
    }
    for (const item of Array.isArray(stored?.custom) ? stored.custom : []) {
      if (photos.size >= customLimit) break
      if (typeof item?.id !== 'string' || !/^(photo|custom-\d+)$/.test(item.id) || !validImage(item.image)) continue
      photos.set(item.id, { id: item.id, label: String(item.label || '自定义背景').slice(0, 40), image: item.image })
    }
    const available = id => photos.has(id) || options.some(([key]) => key === id)
    let state = {
      enabled: stored?.persistedEnabled === true,
      background: available(stored?.background) ? stored.background : 'canvas',
      recent: Array.isArray(stored?.recent) ? [...new Set(stored.recent.filter(available))].slice(0, 4) : [],
      custom: [...photos.values()],
      notice,
    }

    function draw() {
      root.dataset.dshUiEnhanced = '1'
      const body = document.body
      if (!body) return
      body.dataset.dshUiNeutral = '1'
      if (state.enabled) body.dataset.dshUiBackground = state.background
      else delete body.dataset.dshUiBackground
      const image = state.custom.find(item => item.id === state.background)?.image
      if (state.enabled && image) body.style.setProperty('--dsh-ui-photo', imageStyle(image)['--dsh-ui-photo'])
      else body.style.removeProperty('--dsh-ui-photo')
    }

    function update(patch, message = '', requireSave = false) {
      if (!alive) return false
      const { enabled, background, recent, custom } = { ...state, ...patch }
      try {
        window.localStorage.setItem(storageKey, JSON.stringify({
          enabled, persistedEnabled: enabled, background, recent, custom,
        }))
      } catch {
        if (requireSave) {
          state = { ...state, notice: '背景库保存失败。请释放浏览器存储空间后重试。' }
          listeners.forEach(listener => listener())
          return false
        }
        message = '外观已应用，保存偏好失败。'
      }
      state = { enabled, background, recent, custom, notice: message }
      draw()
      listeners.forEach(listener => listener())
      return true
    }

    function select(id) {
      photoRead++
      update({
        enabled: true,
        background: id,
        recent: [id, ...state.recent.filter(item => item !== id)].slice(0, 4),
      })
    }

    async function upload(file) {
      const request = ++photoRead
      if (!photoTypes.includes(file.type) || file.size > uploadLimit || file.size === 0) {
        update({}, '请选择 12 MB 以内的 JPG、PNG 或 WebP 图片。')
        return false
      }
      if (state.custom.length >= customLimit) {
        update({}, `最多保存 ${customLimit} 张自定义背景，请先移除一张。`)
        return false
      }
      try {
        const bitmap = await window.createImageBitmap(file)
        const canvas = document.createElement('canvas')
        try {
          const scale = Math.min(1, 1440 / Math.max(bitmap.width, bitmap.height))
          canvas.width = Math.max(1, Math.round(bitmap.width * scale))
          canvas.height = Math.max(1, Math.round(bitmap.height * scale))
          const context = canvas.getContext('2d')
          context.fillStyle = '#f5f5f5'
          context.fillRect(0, 0, canvas.width, canvas.height)
          context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
        } finally {
          bitmap.close()
        }
        if (!alive || request !== photoRead) return false
        const image = canvas.toDataURL('image/jpeg', 0.76)
        if (!validImage(image)) throw new Error('encode failed')
        let stamp = Date.now()
        while (state.custom.some(item => item.id === `custom-${stamp}`)) stamp++
        const id = `custom-${stamp}`
        const label = file.name?.replace(/\.[^.]+$/, '').slice(0, 40) || '自定义背景'
        return update({ enabled: true, custom: [...state.custom, { id, label, image }], background: id,
          recent: [id, ...state.recent].slice(0, 4) }, '已保存并应用本地背景。', true)
      } catch {
        if (request === photoRead) update({}, '图片无法读取或压缩，请换一张重试。')
        return false
      }
    }

    function removeCustom(id) {
      photoRead++
      return update({
        custom: state.custom.filter(item => item.id !== id),
        background: state.background === id ? 'canvas' : state.background,
        recent: state.recent.filter(item => item !== id),
      }, '已移除自定义背景。', true)
    }

    const subscribe = listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    const snapshot = () => state
    link.onerror = () => {
      if (!alive) return
      state = { ...state, notice: '界面增强样式加载失败，重新打开 DSH 可重试。' }
      listeners.forEach(listener => listener())
    }

    function Appearance() {
      const { enabled, background, recent, custom, notice } = useSyncExternalStore(subscribe, snapshot)
      const [filter, setFilter] = useState('all')
      const [manage, setManage] = useState(false)
      const [remove, setRemove] = useState('')
      const [busy, setBusy] = useState(false)
      const inputRef = useRef(null)
      const cards = [...options.map(([id, label, group]) => ({ id, label, group })),
        ...custom.map(item => ({ ...item, group: 'custom' }))]
      const shown = cards.filter(card => filter === 'all' || card.group === filter
        || (filter === 'system' && card.id === 'canvas'))
      const active = cards.find(card => card.id === background)
      const recentCards = recent.map(id => cards.find(card => card.id === id))
      const artwork = card => ({ 'data-dsh-ui-art': card.id, style: imageStyle(card.image) })
      const uploadButton = (label, className, detail) => h('button', {
        type: 'button', className, disabled: busy, onClick: () => inputRef.current?.click(),
      }, label, detail)
      return h('section', { className: 'dsh-ui-gallery', 'aria-label': '背景设置' },
        h('header', { className: 'dsh-ui-heading' },
          h('div', null, h('h3', null, '背景设置'), h('p', null, '背景与界面色系同步，选择后即时生效。')),
          h('div', { className: 'dsh-ui-toolbar' },
            h('button', { type: 'button', 'aria-pressed': enabled, onClick: () => update({ enabled: !enabled }) },
              enabled ? '背景已开启' : '开启背景'),
            h('button', { type: 'button', onClick: () => { setFilter('all'); select('canvas') } }, '恢复默认背景'),
            uploadButton(busy ? '正在处理…' : '上传背景', 'dsh-ui-upload-primary')),
          h('input', { ref: inputRef, type: 'file', name: 'dsh-ui-background-image', hidden: true,
            accept: photoTypes.join(','), onChange: async event => {
              const file = event.currentTarget.files[0]
              event.currentTarget.value = ''
              if (!file) return
              setBusy(true)
              try {
                if (await upload(file)) setFilter('custom')
              } finally {
                setBusy(false)
              }
            } })),
        h('div', { className: 'dsh-ui-preview', ...artwork(active), 'aria-label': '背景预览' },
          h('div', { className: 'dsh-ui-preview-copy' },
            h('small', null, '实时预览'), h('strong', null, active.label),
            h('span', null, enabled ? '已应用' : '背景已关闭')),
          h('div', { className: 'dsh-ui-mini', 'aria-hidden': 'true' },
            h('div', { className: 'dsh-ui-mini-rail' }, h(BrandMark), h('i'), h('i')),
            h('div', { className: 'dsh-ui-mini-side' }, h('b', null, 'DSH'), h('i'), h('i'), h('i')),
            h('div', { className: 'dsh-ui-mini-chat' }, h('b', null, '新会话'),
              h('span', null, '你好，有什么可以帮你？'), h('span', null, '输入消息…')))),
        h('div', { className: 'dsh-ui-heading' }, h('h4', null, '背景库'), h('small', null, `${shown.length} 款背景`)),
        h('div', { className: 'dsh-ui-filters', role: 'group', 'aria-label': '背景分类' },
          filters.map(([id, label]) => h('button', {
            key: id, type: 'button', 'aria-pressed': filter === id, onClick: () => setFilter(id),
          }, label))),
        h('div', { className: 'dsh-ui-grid', role: 'group', 'aria-label': '背景选项' },
          shown.map(card => h('button', {
            key: card.id, type: 'button', className: 'dsh-ui-option', 'aria-pressed': background === card.id,
            'aria-label': card.label, ...artwork(card), onClick: () => select(card.id),
          }, h('span', { className: 'dsh-ui-swatch', 'aria-hidden': 'true' },
            background === card.id && h('span', null, '当前')),
          h('span', { className: 'dsh-ui-palette', 'aria-hidden': 'true' }),
          h('strong', null, card.label))),
          shown.length === 0 && h('p', null, '暂无自定义背景，上传图片即可添加。')),
        h('div', { className: 'dsh-ui-extras' },
          h('section', { className: 'dsh-ui-extra' },
            h('h4', null, '最近使用'),
            recentCards.length ? h('div', { className: 'dsh-ui-recent' }, recentCards.map(card => h('button', {
              key: card.id, type: 'button', 'aria-label': `应用 ${card.label}`,
              'aria-pressed': background === card.id, onClick: () => select(card.id),
            }, h('span', artwork(card)), h('small', null, card.label))))
              : h('p', null, '选择背景后将在这里显示。')),
          h('section', { className: 'dsh-ui-extra' },
            h('div', { className: 'dsh-ui-heading' }, h('h4', null, '自定义背景'),
              h('button', { type: 'button', 'aria-expanded': manage, onClick: () => {
                setManage(value => !value)
                setRemove('')
              } }, manage ? '完成' : `管理（${custom.length}）`)),
            uploadButton('＋ 上传本地图片', 'dsh-ui-upload', h('small', null, 'JPG / PNG / WebP · 最大 12 MB')),
            manage && (custom.length ? h('div', { className: 'dsh-ui-manage' },
              custom.map(item => h('div', { key: item.id, className: 'dsh-ui-manage-row' },
                h('span', artwork(item)), h('span', null, item.label),
                remove === item.id ? h('div', { className: 'dsh-ui-toolbar' },
                  h('button', { type: 'button', onClick: () => { if (removeCustom(item.id)) setRemove('') } }, '确认移除'),
                  h('button', { type: 'button', onClick: () => setRemove('') }, '取消'))
                  : h('button', { type: 'button', onClick: () => setRemove(item.id) }, '移除'))))
              : h('p', null, '没有已上传图片。')))),
        notice && h('p', { role: 'status' }, notice))
    }

    draw()
    document.head.appendChild(link)
    const mountRail = () => {
      if (railCleanup || !document.body || document.getElementById('dsh-ui-enhanced-rail-root')) return
      const unmount = mountCodexRail(railServices)
      const stopWatchingPluginPins = watchPluginPins()
      const stopWatchingWorkspace = watchWorkspaceSection(ctx, layout)
      railCleanup = () => {
        stopWatchingWorkspace()
        stopWatchingPluginPins()
        unmount()
      }
    }
    mountRail()
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', draw, { once: true })
      document.addEventListener('DOMContentLoaded', mountRail, { once: true })
    }
    ctx.effect(() => () => {
      alive = false
      document.removeEventListener('DOMContentLoaded', draw)
      document.removeEventListener('DOMContentLoaded', mountRail)
      railCleanup?.()
      link.remove()
      delete root.dataset.dshUiEnhanced
      if (document.body) {
        delete document.body.dataset.dshUiNeutral
        delete document.body.dataset.dshUiBackground
        document.body.style.removeProperty('--dsh-ui-photo')
      }
    })
    ctx.slots.inject('settings.general.item', () => ctx.slots.register({
      name: 'settings.general.item', id: 'dsh-ui-enhanced', order: 10.5, priority: 1,
    }, Appearance))
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section', id: 'dsh-ui-mcp', order: 36, label: 'MCP 管理',
    }, ({ useRemoteAccess }) => h(McpSettings, {
      manager: ctx.get('remote')?.mcpManager, useRemoteAccess,
    })))
    ctx.slots.inject('settings.section', () => registerSkillsFallback(ctx))
    ctx.slots.inject('conversation.hero.frame', () => ctx.slots.register({
      name: 'conversation.hero.frame', id: 'dsh-ui-task-composer',
    }, ({ children, hero, useWorkspaces, useSessions }) => {
      if (!hero) return children
      return mapComposerSlot(children, 'conversation.composer', outlet => {
        const sessionId = outlet.props.ownerProps?.sessionId
        if (!sessionId || !outlet.props.opts?.fallback) return outlet
        const blocks = ctx.get('conversation')?.blocks
        return blocks ? h(QuickTaskComposer, { outlet, sessionId, blocks, useWorkspaces, useSessions }) : outlet
      })
    }))
    ctx.slots.inject('sidebar.session.action', () => ctx.slots.register({
      name: 'sidebar.session.action', id: 'dsh-ui-attention',
    }, ({ children, wide, useSessions, useSessionStatus, useWorkspaces }) => h(React.Fragment, null,
      children,
      wide && useSessions && useSessionStatus && useWorkspaces && h(SidebarAttention, {
        useSessions, useSessionStatus, useWorkspaces, open: id => ctx.get('uiWorkspace')?.openSession(id),
      }))))
  }

  return { inject: ['slots', 'layout'], apply }
}})
