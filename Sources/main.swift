import AppKit
import Foundation
import Darwin

// MARK: - 顶部辅助类型

private enum LauncherState { case stopped, checking, running, failed }
private enum PortChoice { case reuse(Int), launch(Int) }
private enum DSHInstallMode: Equatable { case firstInstall, upgrade, repair, dshUpdate(version: String) }

/// 线程安全的有界输出缓冲：Pipe 的 readabilityHandler 在后台队列写，主线程读。
/// 只保留尾部——失败归因要的是最后那几条错误，不是整段日志。
private final class CapturedOutputBuffer {
    static let maxBytes = 256 * 1024
    private let lock = NSLock()
    private var data = Data()

    func append(_ chunk: Data) {
        lock.lock(); defer { lock.unlock() }
        data.append(chunk)
        if data.count > Self.maxBytes { data.removeFirst(data.count - Self.maxBytes) }
    }

    var text: String {
        lock.lock(); defer { lock.unlock() }
        return String(data: data, encoding: .utf8) ?? ""
    }

    /// 读走并清空：一次启动失败的归因只用一次。
    func takeText() -> String {
        lock.lock(); defer { lock.unlock() }
        let result = String(data: data, encoding: .utf8) ?? ""
        data = Data()
        return result
    }
}

// macOS 26 may add a semantic icon column to menu groups (notably for
// "设置…"). Drawing every actionable row through the same view keeps the
// title and shortcut columns stable while preserving native menu behavior.
private final class MenuRowView: NSView {
    var title: String { didSet { needsDisplay = true } }
    let shortcut: String
    private let enabled: () -> Bool
    private var trackingArea: NSTrackingArea?

    init(title: String, shortcut: String, enabled: @escaping () -> Bool = { true }) {
        self.title = title
        self.shortcut = shortcut
        self.enabled = enabled
        super.init(frame: NSRect(x: 0, y: 0, width: 360, height: 30))
        autoresizingMask = [.width]
        wantsLayer = true
    }

    required init?(coder: NSCoder) { nil }

    override func updateTrackingAreas() {
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.activeAlways, .inVisibleRect, .mouseEnteredAndExited],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingArea = area
    }

    override func mouseEntered(with event: NSEvent) {
        needsDisplay = true
    }

    override func mouseExited(with event: NSEvent) {
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        guard enabled(), bounds.contains(convert(event.locationInWindow, from: nil)) else { return }
        let item = enclosingMenuItem
        let action = item?.action
        let target = item?.target
        enclosingMenuItem?.menu?.cancelTracking()
        if let action, let target {
            NSApp.sendAction(action, to: target, from: item)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        let highlighted = enclosingMenuItem?.isHighlighted == true
        if highlighted {
            let highlightRect = bounds.insetBy(dx: 8, dy: 2)
            NSColor.selectedContentBackgroundColor.setFill()
            NSBezierPath(roundedRect: highlightRect, xRadius: 10, yRadius: 10).fill()
        }

        let isEnabled = enabled()
        let foregroundColor: NSColor
        if highlighted {
            foregroundColor = NSColor.selectedMenuItemTextColor
        } else if isEnabled {
            foregroundColor = NSColor.labelColor
        } else {
            // 禁用态用语义色，而不是三级文字色（后者在深色菜单里淡到读不出）。
            foregroundColor = NSColor.disabledControlTextColor
        }
        let attributes: [NSAttributedString.Key: Any] = [
            .font: NSFont.menuFont(ofSize: 0),
            .foregroundColor: foregroundColor
        ]
        let textSize = title.size(withAttributes: attributes)
        // 标题必须画进「行宽减去快捷键区」的矩形里并尾部省略：原来是 `draw(at:)`
        // 从 x=32 一路画到底，超过 360pt 的行宽就被菜单裁掉（看不出还有内容），
        // 而右侧快捷键仍按 bounds.width 定位，长包名/长版本号会直接压在快捷键上。
        // 右侧要留出「快捷键列 + 一点间距」：快捷键从 bounds.width - w - 35 起画，
        // 所以无快捷键时留 32pt，有快捷键时留 快捷键宽 + 52pt（两者之间留 17pt 余量）。
        let shortcutWidth: CGFloat = shortcut.isEmpty ? 0 : shortcut.size(withAttributes: attributes).width + 12
        let trailing: CGFloat = shortcut.isEmpty ? 32 : 52
        let titleRect = NSRect(
            x: 32,
            y: (bounds.height - textSize.height) / 2,
            width: max(24, bounds.width - 32 - shortcutWidth - trailing),
            height: textSize.height
        )
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byTruncatingTail
        var titleAttributes = attributes
        titleAttributes[.paragraphStyle] = paragraph
        title.draw(in: titleRect, withAttributes: titleAttributes)
        guard !shortcut.isEmpty else { return }
        let shortcutSize = shortcut.size(withAttributes: attributes)
        shortcut.draw(
            at: NSPoint(x: max(32, bounds.width - shortcutSize.width - 35), y: (bounds.height - shortcutSize.height) / 2),
            withAttributes: attributes
        )
    }
}

final class DHLLauncher: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private var process: Process?
    /// 当前受管 dsh 的启动时刻，只用于识别「启动后几秒就 exit 0」的插件启动循环。
    private var dshStartedAt: Date?
    private var rapidRestartGuard = RuntimeHealthSupport.RapidRestartGuard()
    private var selectedPort: Int?
    private var state: LauncherState = .stopped
    // Only guards the automatic open that happens when the backend becomes ready.
    // Manual menu clicks must always be allowed to open a fresh browser page.
    private var didAutoOpenBrowser = false
    private var openWhenReady = false
    /// 重启 dsh 后待完成的一次「页面接管」：新进程就绪时把已打开的浏览器
    /// 标签页导航到新 token 入口。旧标签持有的是旧进程的认证，仅前置会
    /// 留下一张死页面，用户看来就像「重启没有生效」。
    private var relaunchingAfterRestart = false
    /// 内置 Harness 窗口（WKWebView）。替代系统浏览器成为默认界面：窗口是启动器
    /// 自己的，打开界面只需要前置窗口，不再依赖 AppleScript 选中标签页（多浏览器
    /// 实例下那条路必然落空，正是「又开了一个窗口」的来源）。
    /// 「点会话完成提醒 → 投递跳转命令」的入口已连同启动器侧的发送链路一起下线；
    /// 插件侧的 `/open` 端点仍由 Windows 托盘使用。
    /// 延迟创建：只有真正打开过一次界面才建窗口。
    private var harnessWindow: HarnessWindowController?
    /// 用户主动关闭过内置窗口：自动重启不再把它拉起来，避免刚释放的页面
    /// 又被同一轮重启重新加载。手动打开/点会话提醒会清掉这个状态。
    private var harnessWindowClosedByUser = false
    private var keyMonitor: Any?
    /// 最近一次应用被激活的时刻：用来区分「Dock 点击把后台应用带到前台」与
    /// 「应用已经在前台、用户再次点 Dock 想收窗口」。两者都可能让窗口变成 key，
    /// 只靠 isKeyWindow 会在前者误最小化。
    /// 菜单栏图标旁的短暂状态文案（如「正在重启…」/「已重启 ✓」）。
    /// 点击菜单项后菜单即关闭，反馈必须出现在菜单栏本身才能被看见；
    /// makeStatusImage 重建图标时按此保持 variableLength 不裁剪文案。
    private var statusTitleOverride: String?
    /// 菜单栏角标的合成缓存：未读数 / 更新态 / 深浅色没变时直接复用旧图，
    /// 不再每 3.5 秒重读 PNG、重新 lockFocus 合成。
    private struct StatusBadgeKey: Equatable {
        let unread: Int
        let updateAvailable: Bool
        let isDark: Bool
    }
    private var lastStatusBadgeKey: StatusBadgeKey?
    private var cachedStatusBadgeImage: (key: StatusBadgeKey, image: NSImage)?
    private lazy var statusBarBaseImage: NSImage = {
        guard let url = Bundle.main.url(forResource: "menubar-creature", withExtension: "png"),
              let base = NSImage(contentsOf: url) else {
            return NSImage(size: NSSize(width: 18, height: 18))
        }
        return base
    }()
    // 插件隔离 / 启动前预检 / 安全模式 / 启动失败自动恢复已整体移除：启动器不再
    // 主动禁用、跳过或回退任何插件，dsh 起不来时如实报错即可。
    private var autoUpdateTimer: Timer?
    private var settingsWindow: SettingsWindowController?
    private var pendingUpdate: UpdateManifest?
    private var updateCheckInFlight = false
    private var updateDownloadInFlight = false
    private var updateDownloadWindow: UpdateDownloadWindowController?
    private var updateMenuItem: NSMenuItem?
    private var updateMenuRow: MenuRowView?
    private var dshUpdateMenuItem: NSMenuItem?
    private var dshUpdateMenuRow: MenuRowView?
    private var portMenuRow: MenuRowView?
    private var dshInstallWindow: DSHInstallWindowController?
    private var dshInstallHandle: DSHRuntimeInstallHandle?
    private var dshInstallProgressTracker: DSHInstallProgressTracker?
    private var terminateAfterDSHInstall = false
    /// 只校验本启动器拉起且有更新前快照的实例。
    private var dshUpdateReadiness: DSHUpdateReadiness?
    /// App 自带锁文件要求的运行环境版本（比已装的新时才非 nil）。只作为「可更新
    /// 的目标」缓存：启动流程不会自己开始装，装与不装由用户在弹窗/菜单里决定。
    private var pendingBundledUpgrade: BundledRuntimeUpgrade?
    /// 本次启动器运行里用户拒绝过重建运行环境：拒绝之后不再反复弹窗，只留菜单入口。
    private var rebuildDeclinedThisRun = false
    private var runtimeMenuItem: NSMenuItem?
    private var runtimeMenuRow: MenuRowView?
    // 会话完成提醒：内置 dsh-session-notify 插件把主会话 turn/end 记录在
    // Harness 侧，启动器轮询后以菜单栏数字角标 + Dock 数字 + 菜单区块呈现。
    // 未读落 UserDefaults：启动器重启（更新 / 崩溃 / 手动重开）不该把角标清零。
    // 只做统计与数字提示，**不再**往 Harness 侧栏注入红点（侧栏是 DSH 自己的展示）。
    private let sessionNotifyStore = SessionNotifyStore(defaults: .standard)
    private var sessionNotifyMenuItems: [NSMenuItem] = []
    /// 菜单是否正在屏幕上（追踪中）；追踪期间不增删条目，只记下待重建。
    private var sessionNotifyMenuOpen = false
    private var sessionNotifyMenuRebuildPending = false
    private var sessionNotifyFailureStreak = 0
    private var sessionNotifyUnavailableLogged = false
    // dsh 重启瞬间（stop → start）可能同端口先后起两条轮询链，代际号让旧链自灭。
    private var sessionNotifyLoopID = 0
    // A notification can be clicked while dsh is still starting. Keep the
    // target until the Harness page and its client are ready.
    private var pendingSessionId: String?
    // 插件更新提醒：内置 dsh-plugin-manager 提供 /dsh-plugin-manager/updates，
    // 启动器周期性读回可更新数量（只写日志并驱动更新进度窗口，不再写菜单）；
    // 外部/旧实例没有该接口，静默降级。
    private var pluginUpdatesLoopID = 0
    private var pluginUpdatesFailureStreak = 0
    private var pluginUpdatesUnavailableLogged = false
    private var pluginUpdatesAvailableCount = 0
    // 插件更新的进度窗口：与 dsh 安装共用 DSHInstallWindowController（同一套布局/
    // 进度条/已用时长），插件侧只换文案角色，保证三种更新的进度界面一致。
    private var pluginUpdateProgressActive = false
    private var pluginUpdateFinishedAt: String?
    private var browserOpenInFlight = false
    private var lastBrowserOpenAt = Date.distantPast
    private var pendingBrowserOpenCompletions: [() -> Void] = []
    // dsh 0.1.5-rc.2 起 Web 首页需要 token 认证：进程启动时在 stdout 打印
    // `dsh web: http://127.0.0.1:<port>/?token=…`。打开浏览器必须用这个
    // 带 token 的入口 URL（首次访问换取绑定域名的 cookie）；旧版无 token，
    // 打印的 URL 同样可用。stdout 解析后的入口在主线程按受管进程身份发布。
    private var authenticatedWebURL: URL?
    private let settings = LauncherSettings.shared
    private let updateService = UpdateService()
    private let dshUpdateService = DSHVersionService()
    private var dshUpdateCheckInFlight = false
    // 最近一次检查的完整报告：菜单再次点击时直接进入更新确认，免二次联网检查。
    private var dshUpdateReport: DSHUpdateReport?
    // 菜单栏「有更新」角标是否要亮。两条链路各自反映真实待办：启动器看
    // pendingUpdate，dsh 看这份报告；用户「跳过此版本」后 dsh 那条不再亮——
    // 跳过就是他自己的决定，角标不该继续替它唠叨。
    private var dshUpdateBadgeVisible = false
    private var updateAvailable: Bool {
        pendingUpdate != nil || (dshUpdateBadgeVisible && dshUpdateReport?.isUpdate == true)
    }
    private let logWriterLock = NSLock()
    private var cachedLogWriter: LogFileWriter?
    private lazy var globalHotKeyManager = GlobalHotKeyManager { [weak self] in
        self?.openDHL()
    }
    private let basePort = 3080
    private let maxPort = 3099
    /// 运行中「端口上还有 dsh 在应答吗」的看护。自己拉起的实例有 terminationHandler
    /// 兜底；接管的实例没有进程句柄，它退出时启动器察觉不到，`state` 会一直停在
    /// running、`selectedPort` 指向一个空端口——表现就是每次「打开」都只得到一张
    /// 「Harness 页面打不开 / Could not connect to the server」，而且再也进不去。
    private var runtimeWatchdogTimer: Timer?
    private var runtimeWatchdogPort: Int?
    private var runtimeWatchdogFailures = 0
    /// 正在为「后端没了」重新拉起：防止窗口失败回调与看护节拍同时触发两次重启。
    private var runtimeRecoveryInFlight = false
    /// 已经为退出停过 dsh：给 `applicationShouldTerminate` 放行，避免二次收尾。
    private var runtimeStoppedForTermination = false

    private var rootURL: URL { URL(fileURLWithPath: FileManager.default.currentDirectoryPath).deletingLastPathComponent().appendingPathComponent("deepseek-harness-launcher") }
    private var pluginURL: URL { Bundle.main.resourceURL?.appendingPathComponent("DSHArchiveManager") ?? rootURL.appendingPathComponent("Plugins/DSHArchiveManager") }
    private var pluginManagerURL: URL { Bundle.main.resourceURL?.appendingPathComponent("DSHPluginManager") ?? rootURL.appendingPathComponent("Plugins/DSHPluginManager") }
    private var sessionNotifyPluginURL: URL { Bundle.main.resourceURL?.appendingPathComponent("DSHSessionNotify") ?? rootURL.appendingPathComponent("Plugins/DSHSessionNotify") }
    private var uiEnhancedPluginURL: URL { Bundle.main.resourceURL?.appendingPathComponent("DSHUIEnhanced") ?? rootURL.appendingPathComponent("Plugins/DSHUIEnhanced") }
    private var bundledPlugins: [BundledPlugin] {
        [
            BundledPlugin(linkName: "dsh-archive-manager", bundleMarker: "DSHArchiveManager", url: pluginURL),
            BundledPlugin(linkName: "dsh-plugin-manager", bundleMarker: "DSHPluginManager", url: pluginManagerURL),
            BundledPlugin(linkName: "dsh-session-notify", bundleMarker: "DSHSessionNotify", url: sessionNotifyPluginURL),
            BundledPlugin(linkName: "dsh-ui-enhanced", bundleMarker: "DSHUIEnhanced", url: uiEnhancedPluginURL)
        ]
    }
    private var patchPath: String { pluginURL.appendingPathComponent("cordis.patch.yml").path }
    /// 用户在插件管理面板里停用的插件（面板写状态、启动器读；与崩溃隔离状态分开）。
    private var pluginDisabledStateURL: URL {
        PluginIsolationSupport.disabledStateURL(home: DSHRuntimeSupport.dshHomeURL)
    }
    private var logURL: URL {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let logs = home.appendingPathComponent("Library/Logs/Deepseek Harness Launcher", isDirectory: true)
        try? FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
        let current = logs.appendingPathComponent("dhl.log")
        let legacy = home.appendingPathComponent("Library/Logs/DHL Launcher/dhl.log")
        if !FileManager.default.fileExists(atPath: current.path), FileManager.default.fileExists(atPath: legacy.path) {
            try? FileManager.default.copyItem(at: legacy, to: current)
        }
        return current
    }

    // MARK: - 生命周期

    func applicationDidFinishLaunching(_ notification: Notification) {
        // 内置 Harness 窗口是常规窗口：程序坞要一直有图标，点击图标能回到界面
        // （以前是 LSUIElement 纯菜单栏 App，没有主窗口、也不在 Dock 占格）。
        // 应用菜单必须一起装上：WKWebView 里的输入框要靠「编辑」菜单的 ⌘C/⌘V/⌘Z
        // 才能工作，没有主菜单的常规 App 复制粘贴会静默失效。
        NSApp.setActivationPolicy(.regular)
        NSApp.mainMenu = AppMenuSupport.makeMainMenu(
            appName: LauncherBrand.fullName,
            actions: AppMenuActions(
                quit: #selector(quit),
                settings: #selector(openSettings),
                openLogs: #selector(openLogs),
                reloadPage: #selector(reloadHarnessWindow),
                openHarnessWindow: #selector(openDHL)
            ),
            target: self
        )
        NotificationCenter.default.addObserver(
            self, selector: #selector(applicationDidBecomeActive),
            name: NSApplication.didBecomeActiveNotification, object: nil
        )
        // Cmd/Ctrl+R 强制刷新：菜单快捷键之外再兜一层键盘监听，
        // 页面卡死/焦点在 WKWebView 内时也能触发。
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self else { return event }
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if event.keyCode == 15, flags.contains(.command) || flags.contains(.control) {
                self.reloadHarnessWindow()
                return nil
            }
            return event
        }
        configureStatusItem(); applyGlobalHotKey(showAlert: false); start(); scheduleAutoUpdateChecks(initialCheck: true); scheduleDSHUpdateCheck()
        removeStaleInstallerRelaunchJobs()
    }

    /// Dock 图标右键菜单：提供随时可用的强制刷新入口（不重启 dsh）。
    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let menu = NSMenu()
        let refresh = NSMenuItem(title: "刷新 Harness 页面", action: #selector(reloadHarnessWindow), keyEquivalent: "")
        refresh.target = self
        menu.addItem(refresh)
        return menu
    }

    /// Harness 窗口是否真的在用户眼前（最小化不算——Dock 点击应该能把它拿回来）。
    private var isHarnessWindowPresented: Bool {
        guard let window = harnessWindow?.window else { return false }
        return HarnessWindowSupport.isWindowPresented(
            visible: window.isVisible,
            miniaturized: window.isMiniaturized,
            onActiveSpace: window.isOnActiveSpace
        )
    }

    /// 应用被激活（点 Dock / Cmd-Tab / 从 Finder 再次打开）时恢复 Harness 窗口。
    ///
    /// 不能依赖 `applicationShouldHandleReopen` 的 `hasVisibleWindows`：菜单栏
    /// 状态项本身也持有一个 AppKit 窗口，系统会把它算成「有可见窗口」，于是点
    /// Dock 图标时 flag=true、旧逻辑直接什么都不做——表现就是「窗口不会回来」。
    @objc private func applicationDidBecomeActive() {
        guard settings.embeddedHarnessWindow, state == .running, selectedPort != nil else { return }
        if isHarnessWindowPresented { return }
        // 设置窗口在前台时不要抢：用户点 Dock 可能就是想回到设置。
        if settingsWindow?.window?.isVisible == true { return }
        appendLogString("应用被激活且内置窗口不可见，恢复 Harness 窗口\n")
        openDHL()
    }

    /// 点程序坞图标（或从 Finder 再次打开）时：Harness 窗口不可见就把它拿回来。
    /// `flag` 会把菜单栏状态项的窗口也算进去，不能作为判断依据（见 applicationDidBecomeActive）。
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        guard settingsWindow?.window?.isVisible != true else { return true }
        if !isHarnessWindowPresented {
            appendLogString("收到重新打开请求（hasVisibleWindows=\(flag)），恢复 Harness 窗口\n")
            openDHL()
        }
        return true
    }

    /// 关掉窗口不等于退出：dsh 要继续在后台跑，菜单栏角标/完成提醒照常工作。
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    /// 任何退出路径都要先把 dsh 收掉，不只是菜单里的「退出」。
    ///
    /// dsh 的 stdout/stderr 是启动器持有的管道。App 先退出、读端没了，dsh 下一次写
    /// 日志（llm 插件每 10 分钟打一轮模型列表）会拿到 EPIPE，以未捕获异常退出
    /// （exit 1，没有崩溃报告）——2026-11-20 16:50 那次「自动重启」就是这条链。
    /// 菜单退出走 `quit()` 的既有顺序；这里兜住 Dock「退出」、注销、关机这类系统级结束。
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if runtimeStoppedForTermination { return .terminateNow }
        // 首次安装进行中：没有托管中的 dsh，别把安装流程拖在退出上。
        guard dshInstallHandle == nil else { return .terminateNow }
        runtimeStoppedForTermination = true
        stopDHL { NSApp.terminate(nil) }
        return .terminateLater
    }

    /// 清掉所有 label 含 `dhl-install` 的 launchd keepalive 任务（外部 launchctl submit
    /// 的遗留物：命令一退出 launchd 就重跑它，表现为安装器被反复拉起、DHL 反复重装
    /// 重启——2026-11-03 与 2026-11-12 两次事故的根源）。label 前缀不固定（出现过
    /// `com.local.dhl-install-*`、`com.yuzhou.dhl-install-manual`），所以按关键词匹配，
    /// 正常流程不会产生这类任务。启动时异步清一次，残余循环最多再走一轮就被掐断；
    /// submitted 任务用 remove 才能卸载，bootout 仅作兜底。
    private func removeStaleInstallerRelaunchJobs() {
        let script = """
        launchctl list 2>/dev/null | awk '$3 ~ /dhl-install/ {print $3}' | while IFS= read -r label; do
          launchctl remove "$label" >/dev/null 2>&1 || launchctl bootout "gui/\(getuid())/$label" >/dev/null 2>&1 || true
        done
        """
        DispatchQueue.global(qos: .utility).async {
            let task = Process()
            task.executableURL = URL(fileURLWithPath: "/bin/sh")
            task.arguments = ["-c", script]
            do { try task.run() } catch { return }
            task.waitUntilExit()
        }
    }

    // MARK: - 状态栏与菜单

    private func configureStatusItem() {
        statusItem.button?.image = makeStatusImage()
        statusItem.button?.toolTip = "\(LauncherBrand.fullName) (\(LauncherBrand.shortName))"
        statusItem.menu = makeMenu()
        statusItem.menu?.delegate = self
    }

    private func makeMenu() -> NSMenu {
        let menu = NSMenu()
        menu.showsStateColumn = false
        menu.autoenablesItems = false
        let open = menuRowItem(title: "打开 Deepseek Harness", action: #selector(openDHL), keyEquivalent: "o")
        let port = menuRowItem(title: "端口：未运行", action: nil, enabled: { false }); port.tag = 1001
        portMenuRow = port.view as? MenuRowView
        let refresh = menuRowItem(title: "刷新 Harness 页面", action: #selector(reloadHarnessWindow), keyEquivalent: "r")
        let restart = menuRowItem(title: "重启 Deepseek Harness", action: #selector(restartDSH))
        let update = menuRowItem(title: LauncherMenuTitle.idle, action: #selector(checkForUpdates))
        update.tag = 1002; updateMenuItem = update; updateMenuRow = update.view as? MenuRowView
        let dshUpdate = menuRowItem(title: "检查 Deepseek Harness 更新", action: #selector(checkDSHForUpdates))
        dshUpdate.tag = 1003; dshUpdateMenuItem = dshUpdate; dshUpdateMenuRow = dshUpdate.view as? MenuRowView
        let settingsItem = makeSettingsMenuItem()
        let logs = menuRowItem(title: "打开日志", action: #selector(openLogs), keyEquivalent: "l")
        let quit = menuRowItem(title: "退出 Deepseek Harness", action: #selector(quit), keyEquivalent: "q")
        // 运行环境入口同样按需出现：只有在「App 自带版本更新（用户暂不更新）」或
        // 「运行环境缺失/半份（用户暂不重建）」时才有内容，平时不占菜单空间。
        let runtime = menuRowItem(title: "运行环境", action: #selector(fixRuntimeFromMenu))
        runtime.tag = 1005; runtime.isHidden = true
        runtimeMenuItem = runtime; runtimeMenuRow = runtime.view as? MenuRowView
        [open, port, runtime, refresh, restart, NSMenuItem.separator(), update, dshUpdate, settingsItem, logs, quit].forEach(menu.addItem)
        return menu
    }

    private func menuRowItem(title: String, action: Selector?, keyEquivalent: String = "", enabled: @escaping () -> Bool = { true }) -> NSMenuItem {
        let item = NSMenuItem(title: "", action: action, keyEquivalent: keyEquivalent)
        item.target = self
        item.isEnabled = enabled()
        item.keyEquivalentModifierMask = keyEquivalent.isEmpty ? [] : [.command]
        item.image = nil
        item.onStateImage = nil
        item.offStateImage = nil
        item.mixedStateImage = nil
        item.state = .off
        item.indentationLevel = 0
        let shortcut = keyEquivalent.isEmpty ? "" : (keyEquivalent == "," ? "⌘," : "⌘ \(keyEquivalent.uppercased())")
        item.view = MenuRowView(title: title, shortcut: shortcut, enabled: enabled)
        return item
    }

    private func makeSettingsMenuItem() -> NSMenuItem {
        menuRowItem(title: "设置…", action: #selector(openSettings), keyEquivalent: ",")
    }

    private func setUpdateMenuTitle(_ title: String) {
        setMenuRow(updateMenuItem, row: updateMenuRow, title: title)
    }

    private func setDSHUpdateMenuTitle(_ title: String) {
        setMenuRow(dshUpdateMenuItem, row: dshUpdateMenuRow, title: title)
    }

    /// 菜单行的唯一写法：`NSMenuItem.title` 与 `MenuRowView.title`（真正画出来的那份）
    /// 必须一起改，只改一个就会出现「菜单里还显示上一次的文案」。同时在这里封顶：
    /// 版本号与包名来自远端（npm / GitHub Release），长度不受本地控制，而行视图宽度固定
    /// 360pt——不封顶时超长标题会被裁掉，还会压在右侧快捷键上。
    private func setMenuRow(_ item: NSMenuItem?, row: MenuRowView?, title: String) {
        let capped = AlertBoundary.singleLine(title)
        item?.title = capped
        row?.title = capped
    }

    // MARK: - dsh 更新检查

    private func scheduleDSHUpdateCheck() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
            self?.performDSHUpdateCheck(interactive: false)
        }
    }

    @objc private func checkDSHForUpdates() {
        guard dshInstallHandle == nil else {
            showInfo(title: "正在安装或更新 Deepseek Harness", message: "请等待当前安装/更新完成后再试。")
            return
        }
        // 已知有更新时直接进入更新确认，避免重复联网检查。
        if let report = dshUpdateReport, report.isUpdate {
            presentDSHUpdate(report: report)
            return
        }
        performDSHUpdateCheck(interactive: true)
    }

    private func performDSHUpdateCheck(interactive: Bool) {
        guard DSHRuntimeSupport.isInstalled() else {
            setDSHUpdateMenuTitle("检查 Deepseek Harness 更新")
            return
        }
        // 安装/更新进行中不做检查：结果只会被下一次安装覆盖。
        guard dshInstallHandle == nil else {
            if interactive { showInfo(title: "正在安装或更新 Deepseek Harness", message: "请等待当前安装/更新完成后再试。") }
            return
        }
        guard !dshUpdateCheckInFlight else { return }
        dshUpdateCheckInFlight = true
        if interactive { setDSHUpdateMenuTitle("正在检查 Deepseek Harness 更新…") }
        dshUpdateService.check { [weak self] result in
            guard let self else { return }
            self.dshUpdateCheckInFlight = false
            switch result {
            case .checked(let report):
                self.applyDSHUpdateReport(report, interactive: interactive)
            case .failed(let message):
                self.dshUpdateReport = nil
                self.applyDSHUpdatePresentation()
                self.appendLogString("dsh 更新检查失败：\(message)\n")
                if interactive { self.showInfo(title: "检查 Deepseek Harness 更新失败", message: message) }
            }
        }
    }

    /// 检查结果落地：日志 → 菜单标题 + 菜单栏角标 → 需要时弹窗。自动检查只改菜单
    /// 标题与角标（dsh 更新从不静默安装，是否更新由用户决定），被用户跳过的版本连
    /// 标题和角标都不再动。
    private func applyDSHUpdateReport(_ report: DSHUpdateReport, interactive: Bool) {
        appendLogString("dsh 更新检查：当前 v\(report.current)；" + report.messages.joined(separator: "；") + "\n")
        for warning in report.warnings { appendLogString("dsh 更新检查提示：\(warning)\n") }

        guard report.isUpdate else {
            dshUpdateReport = nil
            applyDSHUpdatePresentation()
            if interactive {
                var message = "当前版本：v\(report.current)"
                if compareDSHVersions(report.best.version, report.current) != .orderedSame {
                    // 当前装的是比 npm / GitHub 上更新的版本（例如提前用了内测版）。
                    message += "\n已发布的最新版本：v\(report.best.version)（\(report.best.channel.label)）"
                }
                showInfo(title: "Deepseek Harness 已是最新版本", message: message)
            }
            return
        }

        // 报告整份留着：跳过某一版不等于「这份检查结果作废」，菜单行与角标由
        // applyDSHUpdatePresentation 按「跳过记录之外的最高版本」重新算。
        dshUpdateReport = report
        applyDSHUpdatePresentation()
        let announceable = DSHUpdatePlanner.bestAnnounceable(report, skipped: settings.skippedDSHVersion)
        if let announceable, announceable.version != report.best.version {
            appendLogString("dsh v\(report.best.version) 已被跳过，改按 v\(announceable.version) 提示\n")
        } else if announceable == nil {
            appendLogString("dsh v\(report.best.version) 已被跳过，不改菜单标题与角标\n")
        }
        if interactive { presentDSHUpdate(report: report) }
    }

    /// 「dsh 更新」菜单行与菜单栏角标的唯一落点：都从 dshUpdateReport + 跳过记录推出
    /// 来，三者不会再各说各话。跳过/取消跳过之后重走这里，而不是清空 dshUpdateReport
    /// ——报告一丢，下一轮检查又按 best 公告，角标先熄再亮。
    private func applyDSHUpdatePresentation() {
        guard let report = dshUpdateReport, report.isUpdate,
              let announceable = DSHUpdatePlanner.bestAnnounceable(report, skipped: settings.skippedDSHVersion) else {
            dshUpdateBadgeVisible = false
            setDSHUpdateMenuTitle("检查 Deepseek Harness 更新")
            refreshUpdateIndicator()
            return
        }
        dshUpdateBadgeVisible = true
        setDSHUpdateMenuTitle("Deepseek Harness 更新可用：v\(announceable.version)（\(announceable.channel.label)）")
        refreshUpdateIndicator()
    }

    /// 更新确认：把所有比当前新的版本列进下拉让用户选（只有一个时退化成单版本提示），
    /// 选项为 更新 / 稍后 / 跳过此版本（跳过会被记住：菜单行回到普通标题、角标熄灭，
    /// 但手动点菜单仍然弹到这里，可随时取消跳过）。
    /// 卡片里的「来源」行：GitHub Release · 发布于 2026-09-22 / npm next 标签。
    private static func sourceLine(for candidate: DSHUpdateCandidate) -> String {
        var text = candidate.source.label
        if let date = candidate.publishedAt { text += " · 发布于 \(dshDayString(date))" }
        return text
    }

    private func presentDSHUpdate(report: DSHUpdateReport) {
        let choices = DSHUpdatePlanner.selectableUpdates(report)
        guard let newest = choices.first ?? (report.isUpdate ? report.best : nil) else { return }
        let multiple = choices.count > 1
        let chosen = { multiple ? $0 : newest }

        let alert = NSAlert()
        AlertDesign.style(alert, tone: .update)
        alert.messageText = multiple ? "Deepseek Harness 有 \(choices.count) 个可选更新版本" : "发现 Deepseek Harness 新版本"
        // 正文只留一句话：版本号、来源、日期与说明都放进下面的卡片，避免一屏文字墙。
        alert.informativeText = state == .running
            ? "更新会从 npm 下载所选版本并自动重启 Deepseek Harness；会话、归档与插件数据不受影响。"
            : "更新会从 npm 下载所选版本，下次启动 Deepseek Harness 时生效。"

        var rows: [NSView] = []
        var picker: DSHUpdateVersionPicker?
        if multiple {
            // 下拉里是所有比当前新的已发布版本，默认选中最新的一版。
            let chooser = DSHUpdateVersionPicker(
                candidates: choices,
                selected: newest,
                width: AlertDesign.cardWidth - 28,
                height: releaseNotesHeight(for: newest.notes)
            )
            picker = chooser
            rows.append(contentsOf: chooser.rows)
        } else {
            rows.append(AlertDesign.versionRow(from: report.current, to: newest.version, channel: newest.channel))
            rows.append(AlertDesign.captionRow("来源：", Self.sourceLine(for: newest)))
            let pane = makeReleaseNotesText(width: AlertDesign.cardWidth - 28, height: releaseNotesHeight(for: newest.notes))
            renderReleaseNotes(newest.notes, into: pane.textView)
            rows.append(pane.scroll)
        }

        var footnote: String?
        if let stable = report.newestStable, stable.version != newest.version,
           compareDSHVersions(stable.version, report.current) == .orderedDescending {
            footnote = "最新正式版是 v\(stable.version)，可在下拉里改选。"
        }
        alert.accessoryView = AlertDesign.accessory(card: AlertDesign.card(rows: rows), footnote: footnote)

        let selected = { picker.map { chosen($0.selection) } ?? newest }
        let skipState = { DSHUpdatePlanner.isSkipped(version: selected().version, skipped: self.settings.skippedDSHVersion) }
        alert.addButton(withTitle: "更新到 v\(newest.version)")
        alert.addButton(withTitle: "稍后")
        alert.addButton(withTitle: skipState() ? "取消跳过此版本" : "跳过此版本")

        // 预发布版本不设为默认按钮：回车不该顺手装上内测版。
        let applyDefaultButton = { (channel: DSHReleaseChannel) in
            alert.buttons[0].keyEquivalent = channel.isPrerelease ? "" : "\r"
            alert.buttons[1].keyEquivalent = channel.isPrerelease ? "\r" : ""
        }
        applyDefaultButton(newest.channel)
        picker?.onChange = { candidate in
            alert.buttons[0].title = "更新到 v\(candidate.version)"
            alert.buttons[2].title = DSHUpdatePlanner.isSkipped(version: candidate.version, skipped: self.settings.skippedDSHVersion)
                ? "取消跳过此版本"
                : "跳过此版本"
            applyDefaultButton(candidate.channel)
        }

        switch AlertDesign.run(alert, escapeButtonIndex: 1) {
        case .alertFirstButtonReturn:
            updateDSHNow(to: selected().version)
        case .alertThirdButtonReturn:
            let version = selected().version
            if DSHUpdatePlanner.isSkipped(version: version, skipped: settings.skippedDSHVersion) {
                settings.skippedDSHVersion = nil
                appendLogString("已取消跳过 dsh v\(version)\n")
            } else {
                settings.skippedDSHVersion = version
                appendLogString("用户跳过 dsh v\(version) 的更新提示\n")
            }
            // 只重算菜单标题与角标，整份报告留着：跳过的若是次新版本，次新那版照常
            // 提示；连 best 都被跳过了才回到普通标题。手动点这一行照样弹到这里。
            applyDSHUpdatePresentation()
        default:
            appendLogString("用户选择稍后更新 dsh（最新 v\(newest.version)，可选 \(choices.count) 个版本）\n")
        }
    }

    /// 菜单「立即更新」：从 npm 安装指定版本替换 runtime。dsh 正在运行/启动中时
    /// 先停止再更新，完成后自动重启回到运行状态；未运行则只更新，下次启动生效。
    private func updateDSHNow(to version: String) {
        runRuntimeInstall(mode: .dshUpdate(version: version))
    }

    /// 「安装/更新/重建运行环境」的统一入口：必要时先停掉正在跑的 Harness，装完
    /// 回到启动流程。调用方负责先拿到用户同意（启动流程见 launch / 菜单见
    /// fixRuntimeFromMenu），这里不再自作主张。
    private func runRuntimeInstall(mode: DSHInstallMode) {
        guard dshInstallHandle == nil else {
            showInfo(title: "正在安装或更新 Deepseek Harness", message: "请等待当前安装/更新完成后再试。")
            return
        }
        let wasActive = state == .running || state == .checking
        let port = selectedPort ?? basePort
        let begin: () -> Void = { [weak self] in
            guard let self else { return }
            self.setState(.checking)
            let environment = LauncherEnvironment.nodeEnvironment(preferOffline: false)
            guard let npmPath = LauncherEnvironment.executablePath(named: "npm", environment: environment) else {
                self.fail("未找到 npm。请先安装 Node.js（包含 npm），或把 Node 加入标准安装路径后重试")
                return
            }
            // 用户此刻明确要求装/修，之前「别再问」的拒绝不再适用。
            self.rebuildDeclinedThisRun = false
            self.beginDSHInstall(
                port: port,
                npmPath: npmPath,
                environment: environment,
                mode: mode,
                relaunchAfterInstall: wasActive
            )
        }
        if wasActive {
            stopDHL(completion: begin)
        } else {
            begin()
        }
    }

    // MARK: - 浏览器打开与连接探测

    @objc private func openDHL() {
        openDHLForSession(nil)
    }

    /// 打开 Harness 界面；`sessionId` 非空时页面就绪后投递「切到该会话」命令
    /// （点菜单里的完成提醒走这条路）。实例没在跑时先把目标记进
    /// `pendingSessionId`，启动完成后再跳，不能因为晚了几秒把这次点击丢掉。
    private func openDHLForSession(_ sessionId: String?) {
        harnessWindowClosedByUser = false
        pendingSessionId = sessionId.flatMap { $0.isEmpty ? nil : $0 }
        if let installWindow = dshInstallWindow {
            openWhenReady = true
            installWindow.present()
            return
        }
        guard state == .running, let port = selectedPort else {
            openWhenReady = true
            if state == .stopped || state == .failed {
                rapidRestartGuard.reset()
                start()
            }
            return
        }
        let target = pendingSessionId
        pendingSessionId = nil
        if settings.embeddedHarnessWindow {
            presentHarnessWindow(port: port, forceReload: false) { [weak self] in
                guard let target else { return }
                self?.requestSessionOpen(sessionId: target, port: port, embeddedOnly: true)
            }
            return
        }
        openWebPage(on: port) { [weak self] in
            guard let target else { return }
            self?.requestSessionOpen(sessionId: target, port: port)
        }
    }

    // MARK: - 内置 Harness 窗口

    /// 内置窗口的唯一入口：确保窗口存在/页面属于当前端口，再把它拿到前面。
    ///
    /// `whenShown` 在窗口真正可见之后执行，供调用方在页面加载完成后再做后续动作。
    private func presentHarnessWindow(
        port: Int,
        forceReload: Bool,
        recreateWebView: Bool = false,
        whenShown: @escaping () -> Void
    ) {
        resolveHarnessEntryURL(port: port) { [weak self] url in
            guard let self else { return }
            guard self.state == .running, self.selectedPort == port, let url else {
                self.openWhenReady = true
                return
            }
            let window = self.ensureHarnessWindow()
            let context = HarnessWindowSupport.Context(
                isRunning: true,
                targetPort: port,
                windowExists: true,
                loadedPort: window.loadedPort,
                loadedEntryURL: window.loadedEntryURL
            )
            let shouldRecreate = HarnessWindowSupport.shouldRecreateWebView(
                restart: recreateWebView,
                loadedPort: window.loadedPort,
                loadedEntryURL: window.loadedEntryURL,
                entryURL: url
            )
            switch HarnessWindowSupport.action(context: context, entryURL: url, forceReload: forceReload) {
            case .openAndLoad(let entry), .showAndLoad(let entry):
                // 等页面真正加载完再跑 whenShown：页面还在加载时的后续动作
                // （历史上是会话命令入队）会被别处残留的浏览器页面抢走。
                window.show(entryURL: entry, reload: true, recreate: shouldRecreate, whenReady: whenShown)
            case .showOnly:
                window.show(entryURL: nil, reload: false, whenReady: whenShown)
            case .waitForRuntime:
                self.openWhenReady = true
                return
            }
        }
    }

    private func ensureHarnessWindow() -> HarnessWindowController {
        if let harnessWindow { return harnessWindow }
        let window = HarnessWindowController(
            logger: { [weak self] message in self?.appendLogString("\(message)\n") },
            onClose: { [weak self] in self?.harnessWindowClosedByUser = true }
        )
        window.onConnectionFailure = { [weak self] port in
            self?.handleHarnessWindowConnectionFailure(port: port)
        }
        harnessWindow = window
        return window
    }

    /// 取内置窗口要加载的入口 URL。
    ///
    /// token 由 dsh 在 stdout 异步打印，进程刚就绪的第一拍可能还没到；直接退到裸
    /// 地址会让窗口停在 401 文案页。所以先等几拍（启动器自己拉起实例时最多 5 秒），
    /// 仍拿不到再退回裸地址——旧版 dsh 没有 token，外部实例则只能显示认证失败页
    /// 并提示改用浏览器。
    private func resolveHarnessEntryURL(port: Int, attempt: Int = 0, completion: @escaping (URL?) -> Void) {
        if let authenticated = authenticatedWebURL, authenticated.port == port {
            completion(authenticated)
            return
        }
        // 外部复用的实例永远不会打印 token：少等两拍，尽快给出可理解的失败页。
        // 自己拉起的实例必须等：dsh 0.2.2-rc.1 在这台机器上从「HTTP 就绪」到
        // 打印 token 实测要 22 秒，只等 5 秒会把 401 兜底页提前盖上来。
        let maxAttempts = process == nil ? 2 : 240
        guard attempt < maxAttempts else {
            completion(BrowserConnectionSupport.pageURL(port: port))
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
            guard let self, self.state == .running, self.selectedPort == port else {
                completion(nil)
                return
            }
            self.resolveHarnessEntryURL(port: port, attempt: attempt + 1, completion: completion)
        }
    }

    /// 主菜单「重新载入 Harness 页面」（⌘R）。只重载页面，不重启 dsh。
    @objc private func reloadHarnessWindow() {
        harnessWindowClosedByUser = false
        guard state == .running, let port = selectedPort else {
            openDHL()
            return
        }
        if settings.embeddedHarnessWindow {
            presentHarnessWindow(port: port, forceReload: true, recreateWebView: true) {}
        } else {
            openWebPage(on: port)
        }
    }

    /// Hand a target session to the Harness client. This is best-effort: an
    /// external Harness may not have the bundled plugin, in which case the
    /// caller still opens the normal Harness home page.
    private func requestSessionOpen(sessionId: String, port: Int, embeddedOnly: Bool = false) {
        guard let url = URL(string: "http://127.0.0.1:\(port)/dsh-session-notify/open"),
              let payload = SessionJumpSupport.openSessionPayload(sessionId: sessionId, embeddedOnly: embeddedOnly),
              let body = try? JSONSerialization.data(withJSONObject: payload) else { return }
        ServiceProbe.postJSON(at: url, body: body, timeout: 1) { [weak self] status in
            // 命令通道不存在（外部 Harness / 旧插件）时页面不会换会话：只有首页被
            // 打开。记一行日志，别让「点了没跳」没有任何痕迹。
            guard let self, status != 200 else { return }
            let reason = status.map { "HTTP \($0)" } ?? "无响应"
            self.appendLogString("会话跳转请求未被页面接收（\(reason)），当前 Harness 未加载 dsh-session-notify 内置插件\n")
        }
    }

    private func openBrowserWhenReadyIfNeeded() {
        let userRequestedOpen = openWhenReady || pendingSessionId != nil
        guard !didAutoOpenBrowser, settings.openBrowserOnReady || openWhenReady || relaunchingAfterRestart else { return }
        didAutoOpenBrowser = true
        openWhenReady = false
        // 重启后的接管只消费一次：关旧标签页、开新页面。dsh 会话全部
        // 持久化，不加这个可见循环用户无法分辨重启是否真的发生。
        let restartTakeover = relaunchingAfterRestart
        relaunchingAfterRestart = false
        guard state == .running, let port = selectedPort else { return }
        let target = pendingSessionId
        pendingSessionId = nil
        if restartTakeover {
            let stamp = String(formatLogTimestamp().dropFirst(11).prefix(8)) // HH:mm:ss
            setPortMenuTitle("端口：\(port) · 已重启 \(stamp)")
            showStatusTitle("已重启 ✓", autoDismissAfter: 6)
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
                guard let self, self.state == .running, self.selectedPort == port else { return }
                self.setPortMenuTitle("端口：\(port)")
            }
        }
        guard HarnessWindowSupport.shouldAutoPresentHarness(
            autoOpenEnabled: settings.openBrowserOnReady,
            userRequestedOpen: userRequestedOpen,
            restartTakeover: restartTakeover,
            closedByUser: harnessWindowClosedByUser
        ) else {
            appendLogString("用户已关闭内置窗口，本次不自动打开（可从菜单重新打开）\n")
            return
        }
        if settings.embeddedHarnessWindow {
            // 重启接管：forceReload 让窗口用新进程的 token 入口重载，而不是把
            // 旧进程的 401 页面留在眼前。「先退出再打开」的可见反馈由菜单栏
            // 「已重启 ✓」承担，与浏览器路径一致。
            presentHarnessWindow(port: port, forceReload: restartTakeover, recreateWebView: restartTakeover) { [weak self] in
                guard let target else { return }
                self?.requestSessionOpen(sessionId: target, port: port, embeddedOnly: true)
            }
            return
        }
        openWebPage(on: port, intent: .automatic, restartTakeover: restartTakeover) { [weak self] in
            guard let target else { return }
            self?.requestSessionOpen(sessionId: target, port: port)
        }
    }

    /// 打开 Harness 页面。`intent` 决定节流策略：菜单点击/热键永远生效，
    /// 后端就绪后的自动打开仍受 2 秒冷却保护，避免连开多个标签页。
    /// `restartTakeover`：重启 dsh 后为 true——先关闭旧的 Harness 标签页，
    /// 再打开新进程入口页面，构成可见的「先退出再打开」循环。
    private func openWebPage(
        on port: Int,
        path: String = "/",
        intent: BrowserOpenIntent = .manual,
        restartTakeover: Bool = false,
        completion: @escaping () -> Void = {}
    ) {
        // 单一闸门：嵌入式模式下任何「打开页面」请求都改走内置窗口，绝不允许
        // 某个分支漏判后把 Harness 页面交给系统浏览器（用户会看到浏览器窗口被
        // 偶尔拉起）。浏览器回退模式（设置显式关闭内置窗口）才继续往下走。
        if settings.embeddedHarnessWindow, state == .running, selectedPort == port {
            appendLogString("嵌入式模式拦截浏览器打开请求（端口 \(port)），转内置窗口\n")
            presentHarnessWindow(port: port, forceReload: false) { completion() }
            return
        }
        guard let url = webRootURL(for: port, path: path) else {
            completion()
            return
        }
        guard !BrowserConnectionSupport.shouldDefer(
            intent: intent, inFlight: browserOpenInFlight, lastOpenAt: lastBrowserOpenAt, now: Date()
        ) else {
            if browserOpenInFlight {
                pendingBrowserOpenCompletions.append(completion)
            } else {
                completion()
            }
            return
        }
        browserOpenInFlight = true
        // 连接仅是页面存在的启发式信号（keep-alive 会在标签页全关后仍保持
        // 连接一段时间），配合注入客户端的 presence 心跳才能准确判断。
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            let clientPIDs = Set(self.lsofConnections(toPort: port).map(\.pid))
            let table = self.processTable()
            let presenceBody = self.presenceBody(port: port)
            let pagePresence = BrowserConnectionSupport.presenceActive(presenceBody)
            let pageVisible = BrowserConnectionSupport.presenceVisible(presenceBody)
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                guard self.state == .running, self.selectedPort == port else {
                    self.finishBrowserOpen(port: port, error: nil, completion: completion)
                    return
                }
                let browser = self.browserConnected(clientPIDs: clientPIDs, table: table, port: port)
                // 页面怎么处理由 SessionJumpSupport.pagePlan 决定（可单测）：
                // 心跳说页面全关 / 没找到浏览器 → 重开页面；重启接管 → 先关旧标签；
                // 其余 → 精确选中已有标签，绝不把 URL 再交给浏览器（会开出重复标签）。
                let plan = SessionJumpSupport.pagePlan(
                    presenceActive: pagePresence,
                    browser: browser.map(self.browserInfo),
                    restartTakeover: restartTakeover
                )
                if plan.usesConnectedBrowser, let browser {
                    // 多实例时先判「AppleScript 会不会寻址到真正连着 Harness 的
                    // 这个实例」：另一个实例里可能也有一个 Harness 标签页（旧进程
                    // 的 401 页 / 自动化浏览器恢复出来的页面），焦点脚本会在那里
                    // 报告 "found"，把用户带到错误的窗口。不可达时完全不碰标签页。
                    let reaches = SessionJumpSupport.appleScriptReachesConnectedInstance(
                        connectedPID: browser.processIdentifier,
                        instances: BrowserAutomationSupport.runningInstances(
                            bundleIdentifier: browser.bundleIdentifier
                        ).map { SessionJumpSupport.BrowserInstance(pid: $0.pid, startedAt: $0.startedAt) }
                    )
                    if reaches {
                        self.deliverPage(
                            url, to: browser, port: port,
                            restartTakeover: plan.closesOldTab, completion: completion
                        )
                    } else {
                        self.deliverPageWithoutTabAutomation(
                            url, to: browser, port: port,
                            restartTakeover: plan.closesOldTab,
                            pageVisible: pageVisible,
                            completion: completion
                        )
                    }
                    return
                }
                if pagePresence == false {
                    self.appendLogString("Harness 页面已全部关闭，重新打开页面\n")
                }
                self.deliverPage(url, to: nil, port: port, completion: completion)
            }
        }
    }

    /// 已连接浏览器 → 计划用的描述（名称 / 实例数）。
    /// 同一 bundle 可能同时跑着多个实例（agent-browser 这类自动化浏览器常驻），
    /// AppleScript 只把事件发给最近启动的那个，实例数是诊断「未找到标签页」的关键。
    private func browserInfo(for app: NSRunningApplication) -> SessionJumpSupport.BrowserInfo {
        SessionJumpSupport.BrowserInfo(
            name: app.localizedName ?? "浏览器",
            bundleIdentifier: app.bundleIdentifier,
            instanceCount: NSRunningApplication
                .runningApplications(withBundleIdentifier: app.bundleIdentifier ?? "")
                .count
        )
    }

    /// 打开页面用的入口 URL：dsh 打印过带 token 的认证入口就优先用它
    /// （0.1.5-rc.2 起首页 401，裸 URL 打不开），否则回退裸地址（旧版）。
    /// token 只对根路径有效，非根 path 一律走裸地址（插件路由无需认证）。
    private func webRootURL(for port: Int, path: String = "/") -> URL? {
        if path == "/", let authenticatedWebURL, authenticatedWebURL.port == port {
            return authenticatedWebURL
        }
        return BrowserConnectionSupport.pageURL(port: port, path: path)
    }

    /// 从 dsh stdout 捕获 `dsh web: <url>` 入口行（含 0.1.5-rc.2 起的
    /// ?token= 认证参数）。URL 是进程生命周期内有效的认证入口，任何时刻
    /// 交给浏览器都能完成 token → cookie 兑换。
    private func captureWebURL(from output: String, port: Int, process task: Process) {
        guard let url = HarnessWebCompatibility.webEntryURL(fromOutput: output, port: port) else { return }
        // dsh 打印 token 可能晚于 HTTP 就绪（本机实测 22 秒）：内置窗口若已经落到
        // 401 兜底页，拿到 token 后自动重载，用户不用再点一次菜单。
        DispatchQueue.main.async { [weak self, weak task] in
            guard let self, let task, self.process === task, self.selectedPort == port else { return }
            self.authenticatedWebURL = url
            self.appendLogString("捕获 Web 认证入口 URL\n")
            self.recoverEmbeddedWindowWaitingForAuth()
        }
    }

    /// 兜底页 → 真实页面的自动恢复（只处理「启动器自己拉起、token 晚到」这一种）。
    private func recoverEmbeddedWindowWaitingForAuth() {
        guard settings.embeddedHarnessWindow,
              state == .running,
              let port = selectedPort,
              let window = harnessWindow,
              window.showingFailurePage else { return }
        appendLogString("已拿到 Harness 认证入口，自动重载内置窗口\n")
        presentHarnessWindow(port: port, forceReload: true) {}
    }

    /// 查询注入客户端的页面心跳原始响应。nil = 接口不存在（外部 Harness /
    /// 旧插件），此时保留「有连接就前置浏览器」的降级行为。响应同时携带
    /// `active`（有没有页面在轮询）与 `visible`（页面是不是当前可见标签）。
    private func presenceBody(port: Int) -> String? {
        guard let url = URL(string: "http://127.0.0.1:\(port)/dsh-session-notify/presence") else { return nil }
        return ServiceProbe.body(at: url, timeout: 1)
    }

    /// 检测到已有 Harness 页面时，先用 Apple Events 选中匹配的标签页，
    /// 不再把 URL 重新交给浏览器。后者在 Chromium/Safari 中会创建重复
    /// 标签页；自动化被拒绝或浏览器不支持时，降级为仅前置浏览器。
    /// 例外：`restartTakeover`（重启 dsh 后）会先关闭匹配的旧标签页，再
    /// 打开新进程的入口页面——dsh 的会话/工作区全部持久化，仅刷新页面看
    /// 起来与重启前完全一样，「先退出再打开」的可见循环才能让用户确认
    /// 重启真的发生了。
    private func deliverPage(
        _ url: URL,
        to browser: NSRunningApplication?,
        port: Int,
        restartTakeover: Bool = false,
        completion: @escaping () -> Void = {}
    ) {
        let openInBrowser = { [weak self] in
            self?.openURLInBrowserApp(url, browser: browser, port: port, completion: completion)
        }

        if let browser {
            let info = browserInfo(for: browser)
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                // 重启接管：先关旧标签页，再新开页面（关不掉也照常新开，
                // 保证重启后总有一张可用的新页面）。
                if restartTakeover {
                    let close = BrowserAutomationSupport.closeHarnessTab(
                        bundleIdentifier: browser.bundleIdentifier, targetURL: url
                    )
                    DispatchQueue.main.async { [weak self] in
                        guard let self else { return }
                        let line = SessionJumpSupport.closeLog(result: close, browser: info)
                        if !line.isEmpty { self.appendLogString(line + "\n") }
                        openInBrowser()
                    }
                    return
                }
                let result = BrowserAutomationSupport.focusHarnessTab(
                    bundleIdentifier: browser.bundleIdentifier, targetURL: url
                )
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    // 走到这里之前 openWebPage 已确认 AppleScript 会寻址到真正
                    // 连着 Harness 的实例，所以「找不到标签页」是真的没有页面。
                    let plan = SessionJumpSupport.focusPlan(
                        result: result, browser: info, addressedConnectedInstance: true
                    )
                    if plan.activateBrowser {
                        _ = browser.activate(options: [.activateIgnoringOtherApps])
                    }
                    // 结果解释与文案统一在 SessionJumpSupport（可单测）；这里只落地。
                    let line = SessionJumpSupport.focusLog(plan, browser: info, port: port)
                    if !line.isEmpty { self.appendLogString(line + "\n") }
                    self.finishBrowserOpen(port: port, error: nil, completion: completion)
                }
            }
            return
        }
        appendLogString("未检测到已连接 Harness 的浏览器，用默认浏览器打开 \(url.absoluteString)\n")
        openInBrowser()
    }

    /// 多实例且 AppleScript 只会落到**别的**实例时的打开路径。
    ///
    /// 事实决定这里不能复用 `deliverPage`：焦点脚本会在那个实例里选中它自己的
    /// Harness 标签页（旧进程的 401 页/自动化浏览器恢复出来的页面），把用户带到
    /// 错误窗口；关闭旧标签同样会作用到错误实例上。所以这次完全不碰标签页，改为
    /// **按 pid** 把 URL 交给真正连着 Harness 的那个实例（`BrowserAutomationSupport.openURL`）：
    /// - Harness 页就是可见标签 → 只前置浏览器；
    /// - 用户切到了别的标签（Harness 页看不见）→ 前置什么也不会发生，必须在该
    ///   实例里新开一个 Harness 标签，才能把页面送到用户眼前（代价是多一张标签）；
    /// - 重启接管时旧标签无法确认关闭，直接新开页面（同样按 pid 定向，不再靠
    ///   「默认实例」碰运气）。
    private func deliverPageWithoutTabAutomation(
        _ url: URL,
        to browser: NSRunningApplication,
        port: Int,
        restartTakeover: Bool = false,
        pageVisible: Bool? = nil,
        completion: @escaping () -> Void = {}
    ) {
        let info = browserInfo(for: browser)
        if restartTakeover {
            let opened = BrowserAutomationSupport.openURL(url, inProcess: browser.processIdentifier)
            appendLogString(SessionJumpSupport.unreachableCloseLog(browser: info, newTabOpened: opened) + "\n")
            if opened {
                _ = browser.activate(options: [.activateIgnoringOtherApps])
                finishBrowserOpen(port: port, error: nil, completion: completion)
            } else {
                openURLInBrowserApp(url, browser: browser, port: port, completion: completion)
            }
            return
        }
        switch SessionJumpSupport.unreachablePresentation(pageVisible: pageVisible) {
        case .activateOnly:
            let plan = SessionJumpSupport.unreachableInstancePlan(browser: info)
            if plan.activateBrowser {
                _ = browser.activate(options: [.activateIgnoringOtherApps])
            }
            appendLogString(SessionJumpSupport.focusLog(plan, browser: info, port: port) + "\n")
        case .openNewTabInConnectedInstance:
            // 入口 URL 是进程生命周期内有效的认证入口（token → cookie 兑换），
            // 任何时刻交给浏览器都能完成登录，重启接管后 cookie 失效也适用。
            let opened = BrowserAutomationSupport.openURL(url, inProcess: browser.processIdentifier)
            let plan = opened
                ? SessionJumpSupport.unreachableNewTabPlan(browser: info)
                : SessionJumpSupport.unreachableNewTabFailedPlan(browser: info)
            if plan.activateBrowser {
                _ = browser.activate(options: [.activateIgnoringOtherApps])
            }
            appendLogString(SessionJumpSupport.focusLog(plan, browser: info, port: port) + "\n")
            guard opened else { break }
            // 新标签要几百毫秒才加载完、开始领命令。等它起来再投递「打开会话」，
            // 否则命令可能被原来那个**隐藏的** Harness 标签先领走（会话切在看不见的
            // 标签里，用户还是什么都没看到）；可见标签领取有 2 秒优先窗口。
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
                self?.finishBrowserOpen(port: port, error: nil, completion: completion)
            }
            return
        }
        finishBrowserOpen(port: port, error: nil, completion: completion)
    }

    /// 把 URL 交给指定浏览器（没有指定时用系统默认浏览器）。`completion` 在
    /// 浏览器回报打开结果后执行，`finishBrowserOpen` 负责清 in-flight 并收尾。
    private func openURLInBrowserApp(
        _ url: URL,
        browser: NSRunningApplication?,
        port: Int,
        completion: @escaping () -> Void
    ) {
        // 这条路径只应出现在浏览器回退模式；嵌入式模式有 openWebPage 的单一闸门
        // 拦截。留下日志，万一还有调用方绕过闸门，能从 dhl.log 直接定位。
        appendLogString("用系统浏览器打开 Harness 页面（浏览器回退路径）\n")
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        configuration.createsNewApplicationInstance = false
        if let bundleID = browser?.bundleIdentifier,
           let browserURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) {
            NSWorkspace.shared.open([url], withApplicationAt: browserURL, configuration: configuration) { [weak self] _, error in
                DispatchQueue.main.async {
                    self?.finishBrowserOpen(port: port, error: error, completion: completion)
                }
            }
            return
        }
        NSWorkspace.shared.open(url, configuration: configuration) { [weak self] _, error in
            DispatchQueue.main.async {
                self?.finishBrowserOpen(port: port, error: error, completion: completion)
            }
        }
    }

    private func finishBrowserOpen(
        port: Int,
        error: Error?,
        completion: @escaping () -> Void = {}
    ) {
        browserOpenInFlight = false
        if let error {
            appendLogString("打开 Deepseek Harness Web 页面失败：\(error.localizedDescription)\n")
        } else {
            lastBrowserOpenAt = Date()
        }
        let completions = pendingBrowserOpenCompletions
        pendingBrowserOpenCompletions = []
        completion()
        completions.forEach { $0() }
    }

    /// 找出正在访问 Harness 端口的浏览器。检测走 `lsof` 客户端连接 +
    /// `ps` 父子链定位浏览器主进程，不需要任何授权。标签页选择只在
    /// 已命中浏览器且用户主动打开 Harness 时才通过 Apple Events 执行。
    private func browserConnected(clientPIDs: Set<Int32>, table: [Int32: (ppid: Int32, command: String)], port: Int) -> NSRunningApplication? {
        guard !clientPIDs.isEmpty else { return nil }
        // Chromium 的连接常记在 Helper(Network) 等子进程名下，且这类
        // 进程不是 AppKit 意义上的「应用」；沿父子链向上找到浏览器
        // 主进程再激活。
        for pid in clientPIDs.sorted() {
            guard let mainPID = walkToMainAppPID(startingAt: pid, table: table) else { continue }
            guard let app = NSRunningApplication(processIdentifier: mainPID),
                  app.bundleIdentifier != Bundle.main.bundleIdentifier else { continue }
            if app.executableURL?.path.contains("/node") == true { continue }
            return app
        }
        appendLogString("端口 \(port) 有客户端连接但未找到对应浏览器进程\n")
        return nil
    }

    private struct LsofEntry { let pid: Int32; let command: String; let name: String }

    /// 同步跑一次 lsof。lsof -i 在连接多时可能超过几十毫秒，调用方应放到
    /// 后台队列执行，避免阻塞主线程。
    private func lsofConnections(toPort port: Int) -> [LsofEntry] {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
        // -iTCP:@127.0.0.1:port 只看连到该端口的连接；-n 不做 DNS 反查（快）
        task.arguments = ["-nP", "-a", "-iTCP:\(port)", "-sTCP:ESTABLISHED", "-Fpn"]
        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = FileHandle.nullDevice
        do { try task.run() } catch { return [] }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        task.waitUntilExit()
        guard let output = String(data: data, encoding: .utf8) else { return [] }
        let pids = BrowserConnectionSupport.clientPIDs(output, port: port)
        return pids.map { LsofEntry(pid: $0, command: "", name: "") }.sorted { $0.pid < $1.pid }
    }

    /// 一次 `ps` 拉全表：pid -> (ppid, 命令路径)，供向上找主进程用。
    private func processTable() -> [Int32: (ppid: Int32, command: String)] {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/ps")
        task.arguments = ["-axo", "pid=,ppid=,command="]
        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = FileHandle.nullDevice
        do { try task.run() } catch { return [:] }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        task.waitUntilExit()
        guard let output = String(data: data, encoding: .utf8) else { return [:] }
        var table: [Int32: (Int32, String)] = [:]
        for line in output.split(separator: "\n") {
            let columns = line.split(separator: " ", omittingEmptySubsequences: true)
            guard columns.count >= 3,
                  let pid = Int32(columns[0]), let ppid = Int32(columns[1]) else { continue }
            // command 可能带空格（含 .app 路径），取剩余全部列
            let command = columns[2...].joined(separator: " ")
            table[pid] = (ppid, command)
        }
        return table
    }

    /// 沿父子链向上找第一个「真正的应用」（AppKit 能识别的浏览器主进程）。
    /// 最多上溯 6 层，防止 ps 时序抖动导致死循环。
    private func walkToMainAppPID(startingAt pid: Int32, table: [Int32: (ppid: Int32, command: String)]) -> Int32? {
        var applications: [Int32: String] = [:]
        for app in NSWorkspace.shared.runningApplications {
            applications[app.processIdentifier] = app.bundleIdentifier ?? ""
        }
        return BrowserConnectionSupport.browserPID(
            start: pid, parents: table.mapValues { $0.ppid }, applications: applications
        )
    }

    // MARK: - 进程停止与重启

    private func stopDHL(completion: (() -> Void)? = nil) {
        cancelDSHInstall()
        // 状态先落下来：看护的下一次探测不该再拿旧端口当「当前服务」。
        stopRuntimeWatchdog()
        let trackedPID = process?.processIdentifier ?? 0
        process = nil; selectedPort = nil; didAutoOpenBrowser = false; openWhenReady = false; pendingSessionId = nil
        // 旧进程的 token 随进程失效，重开后必须用新进程打印的入口 URL。
        authenticatedWebURL = nil
        dshUpdateReadiness = nil
        setState(.stopped)
        DispatchQueue.global(qos: .utility).async { [weak self] in
            var pids = self?.managedDSHPIDs() ?? []
            if trackedPID > 0 && !pids.contains(trackedPID) { pids.insert(trackedPID, at: 0) }
            for pid in pids { self?.terminateProcessGroup(pid: pid) }
            DispatchQueue.main.async {
                completion?()
            }
        }
    }

    /// Restart the managed dsh instance: stop every managed process, then start
    /// fresh (reuses the installed runtime; triggers an upgrade only when a
    /// bundled dsh version differs).
    @objc private func restartDSH() {
        guard dshInstallHandle == nil else {
            showInfo(title: "正在安装或更新 Deepseek Harness", message: "请等待当前安装/更新完成后再重启。")
            return
        }
        rapidRestartGuard.reset()
        setPortMenuTitle("正在重启 Deepseek Harness…")
        // 点击后菜单立即关闭，重启过程（约 4 秒）的反馈只能放在菜单栏本身，
        // 否则用户只看到页面卡一下、无从分辨重启是否发生。
        showStatusTitle("正在重启…")
        appendLogString("用户请求重启 dsh…\n")
        stopDHL { [weak self] in
            guard let self else { return }
            self.appendLogString("dsh 已停止，正在重新启动…\n")
            self.start()
        }
        // stopDHL 的同步段会清空 openWhenReady，置位必须放在其后。重启完成后
        // 接管已打开的页面：旧 token 随旧进程失效，必须让浏览器加载新进程的
        // 入口 URL，否则用户看到的还是重启前的旧页面。
        openWhenReady = true
        relaunchingAfterRestart = true
    }

    private func managedDSHPIDs() -> [Int32] {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/ps")
        task.arguments = ["-axo", "pid=,state=,command="]
        let pipe = Pipe(); task.standardOutput = pipe; task.standardError = FileHandle.nullDevice
        do { try task.run() } catch { return [] }
        // ps output can exceed the 64KB pipe buffer; waiting before draining
        // deadlocks (ps blocks on write, waitUntilExit never returns).
        let outputData = pipe.fileHandleForReading.readDataToEndOfFile()
        task.waitUntilExit()
        guard let output = String(data: outputData, encoding: .utf8) else { return [] }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let runtimeDSH = DSHRuntimeSupport.executableURL.path
        let runtimeRoot = DSHRuntimeSupport.runtimeURL.path
        let managedPatches = [
            patchPath,
            "/Applications/Deepseek Harness Launcher.app/Contents/Resources/DSHArchiveManager/cordis.patch.yml",
            "\(home)/Applications/Deepseek Harness Launcher.app/Contents/Resources/DSHArchiveManager/cordis.patch.yml",
            "/Applications/DHL.app/Contents/Resources/DSHArchiveManager/cordis.patch.yml",
            "\(home)/Applications/DHL.app/Contents/Resources/DSHArchiveManager/cordis.patch.yml",
            "/Applications/DSH.app/Contents/Resources/DSHArchiveManager/cordis.patch.yml",
            "\(home)/Applications/DSH.app/Contents/Resources/DSHArchiveManager/cordis.patch.yml"
        ]
        return output.split(whereSeparator: \.isNewline).compactMap { line in
            let fields = line.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
            guard fields.count == 3, let pid = Int32(fields[0]), fields[1].first != "Z" else { return nil }
            let command = String(fields[2])
            let executable = command.split(separator: " ", maxSplits: 1, omittingEmptySubsequences: true).first.map(String.init) ?? ""
            let isInstalledDSH = executable == runtimeDSH ||
                (command.contains(runtimeRoot) && managedPatches.contains(where: command.contains))
            let isRuntimeInstallProcess = command.contains("\(home)/.dsh/runtime.installing-") &&
                ["npm", "node", "/usr/local/bin/npm", "/usr/local/bin/node", "/opt/homebrew/bin/npm", "/opt/homebrew/bin/node"].contains(executable)
            if isInstalledDSH { return pid }
            if isRuntimeInstallProcess { return pid }
            if ["npm", "node", "/usr/local/bin/npm", "/usr/local/bin/node", "/opt/homebrew/bin/npm", "/opt/homebrew/bin/node"].contains(executable) && managedPatches.contains(where: command.contains) { return pid }
            return nil
        }
    }

    private func terminateProcessGroup(pid: Int32) {
        func signal(_ value: Int32) {
            _ = Darwin.kill(-pid, value)
            _ = Darwin.kill(pid, value)
        }
        func exited() -> Bool {
            let groupAlive = Darwin.kill(-pid, 0) == 0
            let processAlive = Darwin.kill(pid, 0) == 0
            return !groupAlive && !processAlive
        }
        signal(SIGTERM)
        for _ in 0..<20 {
            if exited() { return }
            usleep(100_000)
        }
        appendLogString("\(LauncherBrand.fullName) 未在宽限期内退出，执行强制终止\n")
        signal(SIGKILL)
        for _ in 0..<20 {
            if exited() { return }
            usleep(100_000)
        }
        appendLogString("无法确认 \(LauncherBrand.fullName) 进程组已退出\n")
    }

    // MARK: - 设置窗口与全局快捷键

    @objc private func openLogs() { NSWorkspace.shared.open(logURL) }
    @objc private func openSettings() {
        if settingsWindow == nil {
            settingsWindow = SettingsWindowController(
                onSave: { [weak self] in
                    guard let self else { return false }
                    let applied = self.applyGlobalHotKey()
                    self.scheduleAutoUpdateChecks()
                    return applied
                },
                onCheckNow: { [weak self] in self?.performUpdateCheck(interactive: true) }
            )
        }
        NSApp.activate(ignoringOtherApps: true)
        settingsWindow?.present()
    }

    @discardableResult
    private func applyGlobalHotKey(showAlert: Bool = true) -> Bool {
        let applied = globalHotKeyManager.apply(
            enabled: settings.globalHotKeyEnabled,
            modifiers: settings.globalHotKeyModifiers,
            keyCode: settings.globalHotKeyKeyCode
        )
        if !applied {
            appendLogString("全局快捷键注册失败：\(settings.globalHotKeyDisplay)\n")
            if showAlert {
                showInfo(title: "全局快捷键冲突", message: "\(settings.globalHotKeyDisplay) 已被其他应用占用，请在设置中更换。")
            }
        }
        return applied
    }

    // MARK: - 启动器自更新

    @objc private func checkForUpdates() {
        if updateDownloadInFlight {
            updateDownloadWindow?.present()
            return
        }
        if let pendingUpdate { presentUpdate(manifest: pendingUpdate); return }
        performUpdateCheck(interactive: true)
    }

    private var currentVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"
    }

    /// 后台定时检查：**常开**，按「检查频率」（默认 6 小时）跑一轮，覆盖三条独立
    /// 链路——启动器自更新、dsh 更新、插件更新探测。启动后 8 秒先做一次，用户不用
    /// 等满一个周期；发现新版本只改菜单提示/菜单栏角标，从不静默安装（是否更新由
    /// 用户在弹窗里决定）。设置里改「检查频率」会重新挂一次这张定时器。
    ///
    /// `initialCheck` 只给启动路径传 true：设置保存也会重挂这张定时器，若每次顺手
    /// 再排一个 8 秒首检，保存 N 次设置就多 N 次联网检查，还会把周期起点一再推后。
    private func scheduleAutoUpdateChecks(initialCheck: Bool = false) {
        autoUpdateTimer?.invalidate(); autoUpdateTimer = nil
        let interval = AutoUpdateSchedule.intervalSeconds(hours: settings.updateIntervalHours)
        autoUpdateTimer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
            guard let self else { return }
            self.performUpdateCheck(interactive: false)
            self.performDSHUpdateCheck(interactive: false)
            // 插件探测要联网，按「检查频率」跟着抖动一次；是否真的发请求由
            // 「自动检测插件更新」开关决定（关闭时该函数直接返回）。
            self.requestPluginUpdatesRefresh()
        }
        guard initialCheck else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
            self?.performUpdateCheck(interactive: false)
        }
    }

    /// 「启动器更新」菜单行与 pendingUpdate 的唯一落点：标题从 pendingUpdate 推出来，
    /// 角标与 tooltip 也都看 pendingUpdate，三者不会各说各话。调用方只改
    /// pendingUpdate，不再各自拼文案。
    private func applyLauncherUpdateState(_ manifest: UpdateManifest?) {
        pendingUpdate = manifest
        setUpdateMenuTitle(LauncherMenuTitle.launcherUpdate(pendingVersion: manifest?.version))
    }

    private func performUpdateCheck(interactive: Bool) {
        guard !updateCheckInFlight else { return }
        // 真的换成 ≥ 跳过版本之后，「跳过此版本」的账就作废了。装前清空是错的：
        // 安装脚本可能在中途失败（hdiutil 挂载失败、备份失败），版本没换成却把
        // 用户的跳过决定丢掉，下一次检查又把刚被忽略的版本亮成角标。
        if LauncherUpdatePolicy.shouldClearSkip(currentVersion: currentVersion, skipped: settings.skippedLauncherVersion) {
            settings.skippedLauncherVersion = nil
            appendLogString("已安装 v\(currentVersion)，清除启动器跳过记录\n")
        }
        updateCheckInFlight = true
        if interactive { setUpdateMenuTitle("正在检测启动器更新…") }
        updateService.check(currentVersion: currentVersion) { [weak self] result in
            guard let self else { return }
            self.updateCheckInFlight = false
            switch result {
            case .available(let manifest):
                // 被「跳过此版本」的那一版不再进菜单标题、也不亮角标（手动点击照样
                // 弹窗，弹窗里能取消跳过），否则菜单上那行会一直挂在最显眼的位置。
                let announce = LauncherUpdatePolicy.shouldAnnounce(
                    version: manifest.version,
                    skipped: self.settings.skippedLauncherVersion
                )
                self.applyLauncherUpdateState(announce ? manifest : nil)
                if !announce {
                    self.appendLogString("启动器 v\(manifest.version) 已被跳过，不改菜单标题与角标\n")
                }
                // 后台自动检查（interactive == false）发现新版本也弹窗提示，但同一
                // 版本只提示一次——之后只保留菜单行 + 角标，手动点菜单仍随时可弹。
                // 弹过的记在 lastAnnouncedLauncherVersion 上；换成更高版本后再弹。
                if !interactive && announce
                    && !LauncherUpdatePolicy.isAnnounced(version: manifest.version, lastAnnounced: self.settings.lastAnnouncedLauncherVersion) {
                    self.settings.lastAnnouncedLauncherVersion = manifest.version
                    self.presentUpdate(manifest: manifest)
                }
                self.refreshUpdateIndicator()
                if interactive { self.presentUpdate(manifest: manifest) }
            case .current:
                self.applyLauncherUpdateState(nil)
                self.refreshUpdateIndicator()
                if interactive { self.showInfo(title: "已是最新版本", message: "当前版本：v\(self.currentVersion)") }
            case .noPublishedRelease:
                self.applyLauncherUpdateState(nil)
                self.refreshUpdateIndicator()
                if interactive { self.showInfo(title: "暂无可用更新", message: "项目暂未发布可下载安装的 \(LauncherBrand.fullName) 版本。") }
            case .failed(let message):
                // 一次网络失败不等于「没有更新」：上次已知可用的更新（pendingUpdate）
                // 要留着——标题、角标、tooltip 一起保持原样，点菜单也仍弹那个版本。
                // 没有 pendingUpdate 时 applyLauncherUpdateState(nil) 把三者一起复位。
                self.applyLauncherUpdateState(self.pendingUpdate)
                self.refreshUpdateIndicator()
                self.appendLogString("更新检查失败：\(message)\n")
                if interactive { self.showInfo(title: "检测启动器更新失败", message: message) }
            }
        }
    }

    private func presentUpdate(manifest: UpdateManifest) {
        let alert = NSAlert()
        AlertDesign.style(alert, tone: .update)
        alert.messageText = "发现 \(LauncherBrand.fullName) 新版本"
        alert.informativeText = "下载更新包后由你确认安装；安装会替换当前 App 并重启 Deepseek Harness。"

        var rows: [NSView] = [
            AlertDesign.versionRow(from: currentVersion, to: manifest.version, channel: nil)
        ]
        if let published = updatePublishedCaption(manifest.publishedAt) {
            rows.append(AlertDesign.captionRow("来源：", "GitHub Release · \(published)"))
        }
        if let notes = manifest.notes, !notes.isEmpty {
            let pane = makeReleaseNotesText(width: AlertDesign.cardWidth - 28, height: releaseNotesHeight(for: notes))
            renderReleaseNotes(notes, into: pane.textView)
            rows.append(pane.scroll)
        }
        alert.accessoryView = AlertDesign.accessory(
            card: AlertDesign.card(rows: rows),
            footnote: manifest.notes?.isEmpty == false ? nil : "该版本未提供更新说明。"
        )
        alert.addButton(withTitle: "下载更新")
        alert.addButton(withTitle: "稍后")
        // 与 dsh 更新弹窗同一套口径：跳过的版本只让菜单/角标安静下来，手动点菜单
        // 仍然能弹到这里改主意（所以第三个按钮会在「跳过」与「取消跳过」之间切换）。
        let skipped = LauncherUpdatePolicy.isSkipped(
            version: manifest.version,
            skipped: settings.skippedLauncherVersion
        )
        alert.addButton(withTitle: skipped ? "取消跳过此版本" : "跳过此版本")
        switch AlertDesign.run(alert, escapeButtonIndex: 1) {
        case .alertFirstButtonReturn:
            downloadUpdate(manifest)
        case .alertThirdButtonReturn:
            if skipped {
                settings.skippedLauncherVersion = nil
                applyLauncherUpdateState(manifest)
                appendLogString("已取消跳过启动器 v\(manifest.version)\n")
            } else {
                settings.skippedLauncherVersion = manifest.version
                applyLauncherUpdateState(nil)
                appendLogString("用户跳过启动器 v\(manifest.version) 的更新提示\n")
            }
            refreshUpdateIndicator()
        default:
            appendLogString("用户选择稍后更新启动器（最新 v\(manifest.version)）\n")
        }
    }

    /// 卡片里的「来源」副标题：把 Release 的发布时间写成一行短文案。
    private func updatePublishedCaption(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let iso = ISO8601DateFormatter()
        guard let date = iso.date(from: raw) else { return nil }
        return "发布于 \(dshDayString(date))"
    }

    private func downloadUpdate(_ manifest: UpdateManifest) {
        guard !updateDownloadInFlight else {
            updateDownloadWindow?.present()
            return
        }
        updateDownloadInFlight = true
        setUpdateMenuTitle("正在下载更新…")
        let progressWindow = UpdateDownloadWindowController(version: manifest.version)
        updateDownloadWindow = progressWindow
        progressWindow.present()
        updateService.download(manifest, onProgress: { [weak progressWindow] progress in
            progressWindow?.update(progress)
        }) { [weak self, weak progressWindow] result in
            guard let self else { return }
            self.updateDownloadInFlight = false
            progressWindow?.dismiss()
            self.updateDownloadWindow = nil
            switch result {
            case .success(let url):
                self.applyLauncherUpdateState(manifest)
                let alert = NSAlert()
                AlertDesign.style(alert, tone: .success)
                alert.messageText = "更新包已下载"
                alert.informativeText = "是否立即安装 v\(manifest.version) 并重启 \(LauncherBrand.fullName)？当前后台进程会先关闭，安装完成后重新启动。"
                alert.addButton(withTitle: "安装并重启")
                alert.addButton(withTitle: "稍后安装")
                if AlertDesign.run(alert, escapeButtonIndex: 1) == .alertFirstButtonReturn {
                    self.installUpdateAndRestart(url)
                } else {
                    NSWorkspace.shared.activateFileViewerSelecting([url])
                }
            case .failure(let error):
                self.applyLauncherUpdateState(manifest)
                self.showInfo(title: "下载更新失败", message: error.localizedDescription)
            }
        }
    }

    private func installUpdateAndRestart(_ dmgURL: URL) {
        if dshInstallHandle != nil {
            showInfo(title: "正在安装 Deepseek Harness", message: "首次安装尚未完成，请等待安装结束后再更新 Deepseek Harness Launcher。")
            return
        }
        appendLogString("用户确认安装更新：\(dmgURL.path)\n")
        // 换 App 之前必须先把 dsh 停掉，不能让它活着跨过这次退出。
        //
        // dsh 的 stdout/stderr 是启动器持有的管道：启动器一退出读端就关闭，dsh 下一次
        // 写日志（llm 插件每 10 分钟打一轮模型列表）会拿到 EPIPE，Node 以未捕获异常
        // 退出（exit 1，没有崩溃报告）。2026-11-20 15:40 与 16:50 两次「自动重启」都是
        // 这条链：更新退出 → 心跳写到死管道 → dsh 没了 → 看护发现端口没人 → 重启。
        // 顺带一提，旧实例还一直跑着旧 App 里的内置插件代码，更新后本该换新。
        // 所以这里等 stopDHL 收完进程再退出，由新启动器重新拉起一个 stdio 与进程
        // 句柄都是新装的实例。
        let appURL = Bundle.main.bundleURL
        let appDirectory = appURL.deletingLastPathComponent()
        let pid = ProcessInfo.processInfo.processIdentifier
        let quote: (String) -> String = { value in "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'" }
        let script = """
        set -e
        DMG=\(quote(dmgURL.path))
        APP=\(quote(appURL.path))
        DEST=\(quote(appDirectory.path))
        TARGET=\(quote(appDirectory.appendingPathComponent("Deepseek Harness Launcher.app").path))
        PID=\(pid)
        for i in {1..100}; do
          kill -0 "$PID" 2>/dev/null || break
          sleep 0.1
        done
        MOUNT="$(mktemp -d "${TMPDIR:-/tmp}/dhl-update.XXXXXX")"
        cleanup() { hdiutil detach "$MOUNT" -force >/dev/null 2>&1 || true; rmdir "$MOUNT" >/dev/null 2>&1 || true; }
        trap cleanup EXIT
        hdiutil attach "$DMG" -nobrowse -readonly -mountpoint "$MOUNT" >/dev/null
        test -d "$MOUNT/.Deepseek Harness Launcher-payload.app"
        if [[ "$APP" != "$TARGET" && -e "$APP" ]]; then
          OLD_BACKUP="$DEST/DHL.app.backup-$(date +%Y%m%d-%H%M%S)"
          mv "$APP" "$OLD_BACKUP"
        fi
        if [[ -e "$TARGET" ]]; then
          BACKUP="$DEST/Deepseek Harness Launcher.app.backup-$(date +%Y%m%d-%H%M%S)"
          mv "$TARGET" "$BACKUP"
        fi
        ditto "$MOUNT/.Deepseek Harness Launcher-payload.app" "$TARGET"
        open "$TARGET"
        """
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/zsh")
        task.arguments = ["-c", script]
        task.standardInput = FileHandle.nullDevice
        task.standardOutput = FileHandle.nullDevice
        task.standardError = FileHandle.nullDevice
        // 等 dsh 及其进程组真的停掉再交给更新脚本（stopDHL 的 completion 在
        // terminateProcessGroup 收完进程之后才回调）。此前这里先起脚本、紧接着
        // NSApp.terminate，终止动作还没跑完进程就没了，dsh 于是变成没有读端的孤儿。
        stopDHL { [weak self] in
            guard let self else { return }
            do {
                try task.run()
                self.runtimeStoppedForTermination = true
                NSApp.terminate(nil)
            } catch {
                self.showInfo(title: "启动更新助手失败", message: error.localizedDescription)
                // 更新没发车：把刚才停掉的 dsh 拉回来，别让用户留在一个没有后端的空壳上。
                self.start()
            }
        }
    }

    // MARK: - 通用提示与退出

    private func showInfo(title: String, message: String, tone: AlertTone = .info) {
        let alert = NSAlert()
        AlertDesign.style(alert, tone: tone)
        alert.messageText = title
        // 长正文（网络错误、npm 输出片段）绝不能直接进 informativeText：
        // 见 AlertDesign.setBoundedText 的注释，超长正文会把按钮顶出屏幕。
        AlertDesign.setBoundedText(message, on: alert)
        alert.addButton(withTitle: "好")
        AlertDesign.run(alert, escapeButtonIndex: 0)
    }

    @objc private func quit() {
        if dshInstallHandle != nil {
            terminateAfterDSHInstall = true
            cancelDSHInstall()
            return
        }
        harnessWindow?.closeWindow()
        stopDHL { [weak self] in
            // 已经收完 dsh：让 applicationShouldTerminate 直接放行，不再停第二次。
            self?.runtimeStoppedForTermination = true
            NSApp.terminate(nil)
        }
    }

    // MARK: - 启动与端口选择

    private func start() {
        if dshInstallHandle != nil { return }
        if state == .checking { return }
        if state == .running { openDHL(); return }
        setState(.checking)
        DispatchQueue.global(qos: .userInitiated).async {
            let choice = self.findPort()
            DispatchQueue.main.async {
                guard let choice else { self.fail("3080–3099 均不可用"); return }
                switch choice {
                case .reuse(let port):
                    self.selectedPort = port
                    // 接管意味着这个 dsh 不是本进程拉起的：检测它的 stdio 是否还
                    // 有人读（启动器重启/崩溃留下的孤儿，下一次写日志就会 EPIPE
                    // 退出）只能靠日志留痕，出问题时先看这一行。
                    self.appendLogString("接管已存在的 dsh（端口 \(port)），本启动器拿不到它的进程句柄\n")
                    self.setState(.running)
                    self.startHealthMonitors(port: port)
                case .launch(let port):
                    self.launch(port: port)
                }
            }
        }
    }

    private func findPort() -> PortChoice? {
        for port in basePort...maxPort {
            if canBind(port: port) { return .launch(port) }
            if dshResponds(on: port) { return .reuse(port) }
        }
        return nil
    }

    private func dshResponds(on port: Int) -> Bool {
        probeDSH(on: port).outcome == .alive
    }

    /// 一次存活探测，保留失败原因。
    ///
    /// 判活与判死靠的是同一条请求，但「这个端口上没人监听」和「还活着只是没在
    /// 预算内回应」必须是两件事：前者可以立刻自愈，后者只是忙（dsh 单线程，插件
    /// 扫描/MCP 启动都能占住事件循环十几秒）。`ServiceProbe.body(at:)` 把两者都
    /// 压成 nil，是 2026-11-20 那次误杀的直接原因。
    private func probeDSH(on port: Int) -> RuntimeHealthSupport.ProbeResult {
        guard let url = URL(string: "http://127.0.0.1:\(port)/") else {
            return RuntimeHealthSupport.ProbeResult(outcome: .failure, detail: "无效端口")
        }
        let probe = ServiceProbe.probe(at: url)
        if let body = probe.body, !body.isEmpty {
            // 端口上应答的是不是 dsh：是才算活着；不是则是证据不足（可能正返回
            // 加载中间态），按「忙」处理，别在这里判死。
            return isHarnessWebBody(body)
                ? RuntimeHealthSupport.ProbeResult(outcome: .alive, detail: "")
                : RuntimeHealthSupport.ProbeResult(outcome: .failure, detail: "响应不是 Harness 页面")
        }
        // 收到响应但响应体为空：同样只是证据不足。
        if probe.error == nil {
            return RuntimeHealthSupport.ProbeResult(outcome: .failure, detail: "空响应")
        }
        return RuntimeHealthSupport.classify(error: probe.error)
    }

    private func isHarnessWebBody(_ body: String) -> Bool {
        HarnessWebCompatibility.isHarnessWebBody(body)
    }

    private func canBind(port: Int) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0); guard fd >= 0 else { return false }; defer { close(fd) }
        var reuse: Int32 = 1
        _ = withUnsafePointer(to: &reuse) { pointer in
            setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, pointer, socklen_t(MemoryLayout<Int32>.size))
        }
        var address = sockaddr_in(); address.sin_family = sa_family_t(AF_INET); address.sin_port = in_port_t(port).bigEndian; address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        return withUnsafePointer(to: &address) { pointer in pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0 } }
    }

    private func launch(port: Int) {
        ensurePluginLink()
        // 上次安装/更新在替换 runtime 的中途被打断时，正式 runtime 可能只以快照
        // 形式躺着。先换回来再决策：用户手里那份环境是能跑的，不该被一次「重新
        // 安装」顶掉——重装要联网，装失败就从「还能跑」掉到「什么都没有」。
        if !DSHRuntimeSupport.isInstalled(), DSHRuntimeSupport.hasRuntimeSnapshot(),
           DSHRuntimeSupport.restoreRuntimeSnapshot() {
            appendLogString("上次运行环境更新未完成，已从快照恢复现有运行环境\n")
        }
        let environment = LauncherEnvironment.nodeEnvironment(preferOffline: false)
        guard let npmPath = LauncherEnvironment.executablePath(named: "npm", environment: environment) else {
            fail("未找到 npm。请先安装 Node.js（包含 npm），或把 Node 加入标准安装路径后重试")
            return
        }
        // App 自带锁文件比已装的新时，只把它记成「可更新的目标」：菜单里给入口，
        // 是否更新由用户点头。启动流程绝不因为「有更新」就自己开始装。
        pendingBundledUpgrade = DSHRuntimeSupport.bundledUpgradeTarget(environment: environment)
        let action = RuntimeLaunchPlanner.plan(RuntimeLaunchInput(
            runtimeInstalled: DSHRuntimeSupport.isInstalled(),
            runtimeRunnable: DSHRuntimeSupport.canAttemptLaunch(),
            recoverySnapshotAvailable: DSHRuntimeSupport.hasRuntimeSnapshot(),
            bundledUpgradeTarget: pendingBundledUpgrade,
            harnessInstallPresent: DSHRuntimeSupport.hasHarnessInstall(),
            rebuildDeclinedThisRun: rebuildDeclinedThisRun
        ))
        refreshRuntimeMenuRow()
        switch action {
        case .launchInstalled:
            launchInstalledDSH(port: port, executableURL: DSHRuntimeSupport.executableURL, environment: environment)

        case .recoverSnapshot:
            // 计划里排出这一步时快照刚被换走却仍然不完整（例如快照本身也是半份），
            // 按「需要重建」处理，不让启动卡在半路。
            if DSHRuntimeSupport.hasRuntimeSnapshot(), DSHRuntimeSupport.restoreRuntimeSnapshot() {
                appendLogString("上次运行环境更新未完成，已从快照恢复现有运行环境\n")
                launch(port: port)
                return
            }
            guard confirmRuntimeRebuild() else {
                declineRuntimeRebuild()
                return
            }
            beginDSHInstall(port: port, npmPath: npmPath, environment: environment, mode: .repair)

        case .offerBundledUpgrade(let upgrade):
            // 用户此前已经说过「稍后」：同一版本不再打扰，直接按现有环境启动。
            guard settings.deferredBundledRuntimeVersion != upgrade.bundled else {
                appendLogString("运行环境 v\(upgrade.bundled) 已暂缓更新，本次按 v\(upgrade.installed) 启动\n")
                launchInstalledDSH(port: port, executableURL: DSHRuntimeSupport.executableURL, environment: environment)
                return
            }
            guard confirmBundledRuntimeUpgrade(upgrade) else {
                // 「稍后」= 继续用现在这版启动，并把这次选择记住，别每次打开都问。
                settings.deferredBundledRuntimeVersion = upgrade.bundled
                appendLogString("用户暂不更新运行环境（v\(upgrade.installed) → v\(upgrade.bundled)），按现有版本启动\n")
                refreshRuntimeMenuRow()
                launchInstalledDSH(port: port, executableURL: DSHRuntimeSupport.executableURL, environment: environment)
                return
            }
            beginDSHInstall(port: port, npmPath: npmPath, environment: environment, mode: .upgrade)

        case .offerRepair:
            guard confirmRuntimeRebuild() else {
                declineRuntimeRebuild()
                return
            }
            beginDSHInstall(port: port, npmPath: npmPath, environment: environment, mode: .repair)

        case .rebuildDeclined:
            appendLogString("运行环境缺失且用户已拒绝重建，本次不再提示（菜单里可随时重建）\n")
            showStatusTitle("已跳过重建运行环境", autoDismissAfter: 6)
            setState(.stopped)
            setPortMenuTitle("运行环境缺失：菜单可重建")

        case .firstInstall:
            let alert = NSAlert()
            AlertDesign.style(alert, tone: .question)
            alert.messageText = "首次安装 Deepseek Harness"
            alert.informativeText = "首次安装会下载较多 npm 依赖，可能需要几分钟。启动器会优先尝试更快的镜像，失败后自动回退到官方源。"
            alert.alertStyle = .informational
            alert.addButton(withTitle: "开始安装")
            alert.addButton(withTitle: "取消")
            guard AlertDesign.run(alert, escapeButtonIndex: 1) == .alertFirstButtonReturn else {
                setState(.stopped)
                return
            }
            beginDSHInstall(port: port, npmPath: npmPath, environment: environment, mode: .firstInstall)
        }
    }

    /// App 自带锁文件要求更新运行环境时的确认弹窗。返回 true 表示现在更新；
    /// false（「稍后」）表示照常启动现有环境。
    private func confirmBundledRuntimeUpgrade(_ upgrade: BundledRuntimeUpgrade) -> Bool {
        let alert = NSAlert()
        AlertDesign.style(alert, tone: .update)
        alert.messageText = "运行环境有新版本 v\(upgrade.bundled)"
        alert.informativeText = "启动器自带 v\(upgrade.bundled)，当前运行的是 v\(upgrade.installed)。更新会用 npm ci 重新安装运行环境（不影响你的会话、归档与插件数据），约需一到几分钟。"
        alert.addButton(withTitle: "更新运行环境")
        alert.addButton(withTitle: "稍后")
        alert.accessoryView = AlertDesign.accessory(
            card: AlertDesign.card(rows: [
                AlertDesign.versionRow(from: upgrade.installed, to: upgrade.bundled, channel: nil)
            ]),
            footnote: "选择「稍后」不会打断启动：继续用 v\(upgrade.installed) 跑，菜单里可以随时更新。"
        )
        return AlertDesign.run(alert, escapeButtonIndex: 1) == .alertFirstButtonReturn
    }

    /// 运行环境缺失（或只剩半份）时的重建确认。返回 true 表示现在重建。
    private func confirmRuntimeRebuild() -> Bool {
        let alert = NSAlert()
        AlertDesign.style(alert, tone: .question)
        alert.messageText = "检测到已有 DeepSeek Harness 安装"
        alert.informativeText = "本机已检测到 DeepSeek Harness 数据，但运行环境缺失，需要重新安装运行环境（不影响你的会话、归档与插件数据）。启动器会优先尝试更快的镜像，失败后自动回退到官方源。选择「稍后」则本次不再提示，菜单里可随时重建。"
        alert.alertStyle = .informational
        alert.addButton(withTitle: "重新安装")
        alert.addButton(withTitle: "稍后")
        return AlertDesign.run(alert, escapeButtonIndex: 1) == .alertFirstButtonReturn
    }

    /// 用户拒绝重建：把「别再问」记到本次运行结束，并给出菜单入口与状态提示。
    private func declineRuntimeRebuild() {
        rebuildDeclinedThisRun = true
        appendLogString("用户暂不重建 dsh 运行环境，菜单里可随时重建\n")
        setState(.stopped)
        setPortMenuTitle("运行环境缺失：菜单可重建")
        showStatusTitle("已跳过重建运行环境", autoDismissAfter: 6)
        refreshRuntimeMenuRow()
    }

    // MARK: - 运行环境安装与恢复

    private func beginDSHInstall(
        port: Int,
        npmPath: String,
        environment: [String: String],
        mode: DSHInstallMode,
        relaunchAfterInstall: Bool = true
    ) {
        let updateVersion: String?
        if case .dshUpdate(let version) = mode { updateVersion = version } else { updateVersion = nil }
        let isUpgrade = mode == .upgrade
        let isRepair = mode == .repair
        let isDSHUpdate = updateVersion != nil
        // 重启若转入安装/更新流程，反馈由安装窗口接管，菜单栏文案不再适用。
        showStatusTitle(nil)
        switch mode {
        case .upgrade:
            setPortMenuTitle("正在更新 Deepseek Harness（可能需要几分钟）…")
            appendLogString("检测到新版本 dsh，开始低内存更新（npm ci，按锁定版本）…\n")
        case .repair:
            setPortMenuTitle("正在修复 Deepseek Harness 运行环境…")
            appendLogString("检测到已有 DeepSeek Harness 数据但运行环境缺失，开始重建 runtime（npm ci，保留用户数据）…\n")
        case .firstInstall:
            setPortMenuTitle("正在安装 Deepseek Harness（首次可能需要几分钟）…")
            appendLogString("本地未检测到 DeepSeek Harness，开始执行下载安装。官方命令：npx @deepseek-ai/dsh web\n")
        case .dshUpdate(let version):
            setPortMenuTitle("正在更新 Deepseek Harness 到 v\(version)（可能需要几分钟）…")
            appendLogString("用户请求更新 dsh：开始下载 v\(version)（npm install，指定版本）…\n")
        }
        let commandText: String
        let initialStatus: String
        let initialDetail: String
        switch mode {
        case .upgrade:
            commandText = "更新命令：npm ci（锁定版本）"
            initialStatus = "检测到新的 Deepseek Harness 版本"
            initialDetail = "正在更新 runtime，请保持网络连接。"
        case .repair:
            commandText = "重建运行环境：npm ci（锁定版本）"
            initialStatus = "检测到已有 Deepseek Harness 数据，正在重建运行环境"
            initialDetail = "正在重建 runtime，你的会话、归档与插件数据不会受影响。"
        case .firstInstall:
            commandText = "安装命令：npx @deepseek-ai/dsh web"
            initialStatus = "本地未检测到 Deepseek Harness"
            initialDetail = "正在执行下载安装，请保持网络连接。"
        case .dshUpdate(let version):
            commandText = "更新命令：npm install @deepseek-ai/dsh@\(version)"
            initialStatus = "正在更新 Deepseek Harness 到 v\(version)"
            initialDetail = "正在下载并安装新版本，请保持网络连接。"
        }
        let installWindow = DSHInstallWindowController(commandText: commandText) { [weak self] in
            self?.cancelDSHInstall()
        }
        dshInstallWindow = installWindow
        dshInstallProgressTracker = DSHInstallProgressTracker()
        installWindow.present()
        installWindow.update(status: initialStatus, detail: initialDetail, percentage: nil)
        dshInstallHandle = DSHRuntimeSupport.install(
            npmPath: npmPath,
            environment: environment,
            force: isUpgrade || isRepair || isDSHUpdate,
            packageSpec: updateVersion.map { "@deepseek-ai/dsh@\($0)" },
            preserveRollback: isUpgrade,
            onOutput: { [weak self, weak installWindow] text in
                self?.appendLog(Data(text.utf8), prefix: "npm")
                guard let self else { return }
                let snapshot = self.dshInstallProgressTracker?.consume(text)
                DispatchQueue.main.async {
                    installWindow?.update(
                        status: isRepair ? "正在重建运行环境…" : (isUpgrade || isDSHUpdate) ? "正在更新 Deepseek Harness…" : "正在安装 Deepseek Harness…",
                        detail: snapshot?.detail,
                        percentage: snapshot?.percentage
                    )
                }
            }
        ) { [weak self, weak installWindow] result in
            guard let self else { return }
            self.dshInstallHandle = nil
            self.dshInstallProgressTracker = nil
            installWindow?.dismiss()
            self.dshInstallWindow = nil
            switch result {
            case .success(let executableURL):
                // 装完了：升级目标与「暂缓/拒绝」记忆一起作废，菜单入口跟着收起。
                self.pendingBundledUpgrade = nil
                self.rebuildDeclinedThisRun = false
                if isUpgrade || isRepair { self.settings.deferredBundledRuntimeVersion = nil }
                self.refreshRuntimeMenuRow()
                if isDSHUpdate {
                    self.dshUpdateReport = nil
                    // 已经装上了，之前跳过的同一版本就没有意义了。
                    if let installed = updateVersion,
                       DSHUpdatePlanner.isSkipped(version: installed, skipped: self.settings.skippedDSHVersion) {
                        self.settings.skippedDSHVersion = nil
                    }
                    self.applyDSHUpdatePresentation()
                    if relaunchAfterInstall, self.state != .stopped {
                        self.appendLogString("dsh 新版已安装，正在同步更新已安装插件…\n")
                        self.updateProfilePlugins(executableURL: executableURL, environment: environment) {
                            self.appendLogString("正在启动 dsh 新版并验证会话…\n")
                            self.launchInstalledDSH(port: self.selectedPort ?? port, executableURL: executableURL, environment: environment)
                        }
                    } else {
                        self.setState(.stopped)
                        self.appendLogString("dsh v\(updateVersion ?? "") 已安装，下次启动时验证会话\n")
                        self.showInfo(title: "Deepseek Harness 新版已安装", message: "v\(updateVersion ?? "") 将在下次启动时验证会话。")
                    }
                    return
                }
                guard self.state != .stopped else { return }
                if isUpgrade, relaunchAfterInstall {
                    // App 内置锁文件升级同样是 dsh 版本变化，插件需要跟上
                    self.appendLogString("dsh runtime 安装完成，正在同步更新已安装插件…\n")
                    self.updateProfilePlugins(executableURL: executableURL, environment: environment) {
                        self.launchInstalledDSH(port: self.selectedPort ?? port, executableURL: executableURL, environment: environment)
                    }
                    return
                }
                self.appendLogString("dsh runtime 安装完成，开始启动…\n")
                self.launchInstalledDSH(port: self.selectedPort ?? port, executableURL: executableURL, environment: environment)
            case .failure(let error):
                self.openWhenReady = false
                if case .cancelled = error as? DSHRuntimeError {
                    self.appendLogString(isUpgrade || isDSHUpdate ? "dsh 更新已取消，原 runtime 保持不变\n" : isRepair ? "dsh 运行环境重建已取消，用户数据保持不变\n" : "dsh 首次安装已取消，临时安装目录已清理\n")
                } else if self.state != .stopped || isDSHUpdate {
                    // 手动更新流程即使外部已置为 stopped，也要明确告知更新结果
                    self.showDSHInstallFailure(error)
                }
            }
            if self.terminateAfterDSHInstall {
                self.terminateAfterDSHInstall = false
                NSApp.terminate(nil)
            }
        }
    }

    /// dsh 版本更新后同步更新 profile 里已安装的插件。插件依赖的
    /// @deepseek-ai/* peer 随 dsh 版本演进，旧插件会因 API 移除而加载失败
    /// （0.1.5-rc.2 移除 dsh-settings 的 settingsNamespace 导出即是一例，
    /// 导致 dsh 完全无法启动）。通过 dsh 自带的 plugin 子命令（转发
    /// pnpm）执行 `update --latest`：file:/github: 等本地与固定源依赖
    /// 不受影响。同步失败仍允许启动，以新版实际返回的默认会话状态验证更新。
    private func updateProfilePlugins(executableURL: URL, environment: [String: String], completion: @escaping () -> Void) {
        var env = environment
        let pnpmBin = DSHRuntimeSupport.dshHomeURL.appendingPathComponent("pnpm-bin", isDirectory: true)
        env["PATH"] = "\(pnpmBin.path):\(env["PATH"] ?? "")"
        let task = Process()
        task.executableURL = executableURL
        task.arguments = ["plugin", "--profile", "web", "update", "--latest"]
        task.currentDirectoryURL = DSHRuntimeSupport.dshHomeURL
        task.environment = env
        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = pipe
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else {
                handle.readabilityHandler = nil
                return
            }
            if let text = String(data: data, encoding: .utf8) { self?.appendLog(Data(text.utf8), prefix: "plugin-update") }
        }
        var finished = false
        let finish: (String) -> Void = { [weak self] note in
            guard !finished else { return }
            finished = true
            pipe.fileHandleForReading.readabilityHandler = nil
            if let self {
                self.appendLogString("\(note)（插件更新输出已记入日志）\n")
            }
            DispatchQueue.main.async { completion() }
        }
        task.terminationHandler = { terminated in
            finish(terminated.terminationStatus == 0 ? "插件同步更新完成" : "插件同步更新失败（exit \(terminated.terminationStatus)），继续启动 dsh")
        }
        do {
            try task.run()
            // pnpm 偶发网络挂起时不能卡住启动：超时按失败处理并继续。
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 300) { [weak self, weak task] in
                guard let task, task.isRunning else { return }
                // pnpm 会派生子进程：只 terminate() 直接子进程会留下还在写 profile 的孤儿，
                // 与新起的 dsh 抢同一份依赖，能把 profile 写成半损坏状态。
                task.terminate()
                DSHRuntimeSupport.terminateProcessTree(pid: task.processIdentifier)
                self?.appendLogString("插件同步更新超时，已按进程组终止 pnpm\n")
                finish("插件同步更新超时（5 分钟），继续启动 dsh")
            }
        } catch {
            appendLogString("无法启动插件更新命令：\(error.localizedDescription)，继续启动 dsh\n")
            finish("插件同步更新未能启动")
        }
    }

    private func cancelDSHInstall() {
        guard dshInstallHandle != nil else { return }
        dshInstallWindow?.markCancelling()
        dshInstallHandle?.cancel()
        appendLogString("用户取消 dsh 安装，临时安装目录将被清理\n")
        if state == .checking { setState(.stopped) }
    }

    /// 把面板写入的「用户停用」状态渲染成启动器自己的 --patch overlay。
    /// 没有停用项或写不进去时返回 nil：dsh 对空/不存在的 patch 文件都是致命错误，
    /// 宁可回到“一个插件都不停用”的原始行为，也不能让启动失败。
    private func stagedPluginDisabledPatchPath() -> String? {
        let entries = PluginIsolationSupport.readDisabledState(url: pluginDisabledStateURL)
        guard !entries.isEmpty else { return nil }
        let directory = PluginIsolationSupport.disabledPatchDirectory(home: DSHRuntimeSupport.dshHomeURL)
        guard let patch = PluginIsolationSupport.stagedDisabledPatchFile(disabled: entries, directory: directory) else {
            appendLogString("读取到 \(entries.count) 个已停用插件，但停用覆盖层写入失败；本次启动不会停用任何插件（可重试）\n")
            return nil
        }
        appendLogString("插件停用覆盖层：\(patch.path)（\(entries.map(\.bundle).joined(separator: "、"))）\n")
        return patch.path
    }

    private func launchInstalledDSH(port: Int, executableURL: URL, environment: [String: String]) {
        var environment = environment
        // 插件管理器通过 127.0.0.1:$DSH_PORT 读国内加速状态 / 转发开关。
        environment["DSH_PORT"] = String(port)
        let task = Process(); task.executableURL = executableURL
        let arguments = PluginIsolationSupport.bootArguments(
            port: port,
            basePatch: FileManager.default.isReadableFile(atPath: patchPath) ? patchPath : nil,
            // 用户停用层排在最后：最后应用的覆盖优先级最高，确保用户意图生效。
            disabledPatch: stagedPluginDisabledPatchPath()
        )
        task.arguments = arguments
        task.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        task.environment = environment

        let stdoutPipe = Pipe(); let stderrPipe = Pipe()
        task.standardOutput = stdoutPipe; task.standardError = stderrPipe
        stdoutPipe.fileHandleForReading.readabilityHandler = { [weak self, weak task] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
            } else {
                self?.appendLog(data, prefix: "stdout")
                if let task, let text = String(data: data, encoding: .utf8) {
                    self?.captureWebURL(from: text, port: port, process: task)
                }
            }
        }
        stderrPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil } else {
                self?.appendLog(data, prefix: "stderr")
            }
        }

        let command = ([executableURL.path] + arguments).joined(separator: " ")
        appendLogString("启动命令：\(command)\n")
        task.terminationHandler = { [weak self] terminatedProcess in
            stdoutPipe.fileHandleForReading.readabilityHandler = nil
            stderrPipe.fileHandleForReading.readabilityHandler = nil
            let remainingOut = stdoutPipe.fileHandleForReading.readDataToEndOfFile()
            let remainingErr = stderrPipe.fileHandleForReading.readDataToEndOfFile()
            if !remainingOut.isEmpty { self?.appendLog(remainingOut, prefix: "stdout") }
            if !remainingErr.isEmpty { self?.appendLog(remainingErr, prefix: "stderr") }
            self?.appendLogString("\(LauncherBrand.fullName) 进程退出：code=\(terminatedProcess.terminationStatus), reason=\(terminatedProcess.terminationReason.rawValue)\n")
            DispatchQueue.main.async {
                guard let self, self.state != .stopped else { return }
                // 重启/更新会先停掉旧实例、紧接着启动新实例。旧实例的
                // terminationHandler 在自己的队列上排空管道、写日志，等它回到
                // 主线程时 state 往往已经从 .stopped 走到 .checking，而 process
                // 已指向新实例（或已被 stopDHL 清空）。此时若照旧走失败分支，
                // 用户会在重启成功后收到一条「启动失败／进程已退出」的弹窗，
                // 并且 pollUntilReady 依赖的 process 引用会被误清。
                // 只有退出的仍是当前受管进程，才算真正的启动失败。
                guard self.process === terminatedProcess else {
                    self.appendLogString("旧实例退出不计入启动失败（当前受管实例已更换）\n")
                    return
                }
                let startedAt = self.dshStartedAt
                self.dshStartedAt = nil
                self.process = nil
                self.selectedPort = nil
                self.authenticatedWebURL = nil
                self.dshUpdateReadiness = nil
                // 前端（插件管理）在卸载插件后会调 /dsh-plugin-manager/restart 让 dsh
                // 以 exit 0 优雅退出。此时 dsh 处于 running 状态、退出码为 0，不是崩溃，
                // 启动器应自动拉起新进程，让侧边栏 slot 刷新——而不是弹「进程已退出」。
                if self.state == .running, terminatedProcess.terminationStatus == 0 {
                    let now = Date()
                    let uptime = startedAt.map { now.timeIntervalSince($0) } ?? .greatestFiniteMagnitude
                    guard self.rapidRestartGuard.recordExit(uptime: uptime, at: now) else {
                        let seconds = Int(max(0, min(uptime, 9999)))
                        self.appendLogString("dsh 在启动后 \(seconds) 秒内连续 exit 0，已停止自动拉起（可能是插件启动循环）\n")
                        self.fail("dsh 连续快速退出，已停止自动重启；这通常会避免反复出现约 2GB 的启动峰值。请查看日志或手动重启。")
                        return
                    }
                    self.appendLogString("dsh 收到重启请求（exit 0），正在自动重新启动…\n")
                    self.relaunchingAfterRestart = true
                    self.setState(.stopped)
                    self.start()
                    return
                }
                self.fail("\(LauncherBrand.fullName) 进程已退出，请查看日志")
            }
        }
        do {
            try task.run()
            process = task; selectedPort = port; didAutoOpenBrowser = false
            let startedAt = Date()
            dshStartedAt = startedAt
            pollUntilReady(port: port, process: task, startedAt: startedAt)
        } catch {
            fail("无法启动 Deepseek Harness：\(error.localizedDescription)")
        }
    }

    // 插件隔离 / 启动前静态预检 / 逐个排除 / 安全模式 / 一键回退已整体移除：
    // 启动器不再替用户决定「哪个插件该被禁用」，dsh 起不来时只如实记日志并报错。

    // MARK: - 运行环境入口（按需出现的菜单项）

    /// 运行环境那条菜单入口：只有「需要用户点头」时才有内容——运行环境缺失/半份
    /// （重建/修复），或 App 自带版本更新而用户暂未更新。平时整条隐藏，不占菜单。
    /// 判据都是廉价的文件检查 + 缓存的升级目标：菜单每次打开都会刷新这条，不能在这里
    /// 跑 `dsh --version`。
    private func refreshRuntimeMenuRow() {
        guard let item = runtimeMenuItem else { return }
        guard let title = runtimeMenuTitle() else {
            item.isHidden = true
            return
        }
        item.isHidden = false
        setMenuRow(item, row: runtimeMenuRow, title: title)
    }

    private func runtimeMenuTitle() -> String? {
        if !DSHRuntimeSupport.isInstalled() {
            return DSHRuntimeSupport.canAttemptLaunch()
                ? "修复 Deepseek Harness 运行环境"
                : "重建 Deepseek Harness 运行环境"
        }
        if let upgrade = pendingBundledUpgrade {
            return "更新运行环境到 v\(upgrade.bundled)（App 自带）"
        }
        return nil
    }

    /// 菜单入口：用户主动要处理运行环境——这时才弹确认并真的开始装。
    @objc private func fixRuntimeFromMenu() {
        guard dshInstallHandle == nil else {
            showInfo(title: "正在安装或更新 Deepseek Harness", message: "请等待当前安装/更新完成后再试。")
            return
        }
        if let upgrade = pendingBundledUpgrade, DSHRuntimeSupport.isInstalled() {
            guard confirmBundledRuntimeUpgrade(upgrade) else {
                settings.deferredBundledRuntimeVersion = upgrade.bundled
                appendLogString("用户暂不更新运行环境（v\(upgrade.installed) → v\(upgrade.bundled)）\n")
                refreshRuntimeMenuRow()
                return
            }
            runRuntimeInstall(mode: .upgrade)
            return
        }
        let runnable = DSHRuntimeSupport.canAttemptLaunch()
        let alert = NSAlert()
        AlertDesign.style(alert, tone: .question)
        alert.messageText = runnable ? "修复 Deepseek Harness 运行环境" : "重建 Deepseek Harness 运行环境"
        alert.informativeText = "会按 App 自带的锁文件重新安装运行环境（npm ci，锁定版本），你的会话、归档与插件数据不受影响。"
        alert.addButton(withTitle: "开始重建")
        alert.addButton(withTitle: "取消")
        guard AlertDesign.run(alert, escapeButtonIndex: 1) == .alertFirstButtonReturn else { return }
        runRuntimeInstall(mode: .repair)
    }

    private func ensurePluginLink() {
        let profiles = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".dsh/profiles", isDirectory: true)
        let locations = [
            profiles.appendingPathComponent("node_modules", isDirectory: true),
            profiles.appendingPathComponent("web/node_modules", isDirectory: true)
        ]
        let retired = removeLegacyBundledPluginLinks(profileURLs: locations)
        if !retired.isEmpty {
            appendLogString("已清理旧内置插件软链：\(retired.joined(separator: ", "))\n")
        }
        if !ensureBundledPluginLinks(plugins: bundledPlugins, profileURLs: locations) {
            appendLogString("无法更新内置插件链接，保留现有插件配置\n")
        }
    }

    private func pollUntilReady(port: Int, process task: Process, startedAt: Date) {
        guard process === task, task.isRunning else { return }
        let elapsed = Date().timeIntervalSince(startedAt)
        // A cold dsh runtime bootstrap can still take several minutes. Do not
        // mistake that startup phase for a dead Harness process.
        guard elapsed < 10 * 60 else {
            terminateProcessGroup(pid: task.processIdentifier)
            fail("\(LauncherBrand.fullName) 启动超过 10 分钟，请检查网络和日志")
            return
        }
        if Int(elapsed) > 0 && Int(elapsed) % 30 == 0 {
            setPortMenuTitle("正在安装或启动 Deepseek Harness（已等待 \(Int(elapsed)) 秒）…")
        }
        guard let url = URL(string: "http://127.0.0.1:\(port)/") else { return }
        ServiceProbe.body(at: url) { [weak self] body in
            guard let self, self.process === task, self.state == .checking else { return }
            if let body, self.isHarnessWebBody(body) {
                self.setState(.running)
                self.startHealthMonitors(port: port)
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                    self.pollUntilReady(port: port, process: task, startedAt: startedAt)
                }
            }
        }
    }

    /// 就绪后要跑的探针/轮询。
    ///
    /// 插件兼容性扫描、启动前预检、插件隔离与安全模式已整体移除：启动器不再主动
    /// 禁用或跳过任何插件，也不再为「可能起不来」提前做任何判定。
    private func startHealthMonitors(port: Int) {
        startRuntimeWatchdog(port: port)
        openBrowserWhenReadyIfNeeded()
        let task = process
        dshUpdateReadiness = task != nil && DSHRuntimeSupport.hasRollback() ? DSHUpdateReadiness() : nil
        if let task, dshUpdateReadiness != nil {
            monitorUpdatedSessionPreset(port: port, process: task)
        }
        monitorArchivePlugin(port: port, process: task)
        monitorSessionNotify(port: port)
        monitorPluginUpdates(port: port)
    }

    // MARK: - 运行中存活看护

    /// 就绪之后每 5 秒确认一次「当前端口上还有 dsh 在应答」。
    /// 这是 `findPort` 复用路径的必要补丁：那条路不会拿到 `Process` 句柄，
    /// 也就没有 terminationHandler 可以兜底。Windows 侧 `watchRuntime` 同义。
    /// 自己拉起的实例也一并纳入：进程活着但端口卡死同样会漏过 terminationHandler。
    private func startRuntimeWatchdog(port: Int) {
        stopRuntimeWatchdog()
        // 新实例已经就绪：解除「正在恢复」这把闸，之后它再消失才会再触发一次重启。
        runtimeRecoveryInFlight = false
        runtimeWatchdogPort = port
        runtimeWatchdogFailures = 0
        let timer = Timer(timeInterval: RuntimeHealthSupport.adoptedProbeInterval, repeats: true) { [weak self] _ in
            self?.probeRuntimeHealth()
        }
        // .common：菜单打开（event tracking）时也要跑，否则挂着菜单就永远不检查。
        RunLoop.main.add(timer, forMode: .common)
        runtimeWatchdogTimer = timer
    }

    private func stopRuntimeWatchdog() {
        runtimeWatchdogTimer?.invalidate()
        runtimeWatchdogTimer = nil
        runtimeWatchdogPort = nil
        runtimeWatchdogFailures = 0
    }

    private func probeRuntimeHealth() {
        guard !runtimeRecoveryInFlight,
              state == .running,
              let port = selectedPort,
              port == runtimeWatchdogPort else {
            stopRuntimeWatchdog()
            return
        }
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let probe = self?.probeDSH(on: port) ?? RuntimeHealthSupport.ProbeResult(outcome: .failure, detail: "启动器已释放")
            DispatchQueue.main.async {
                guard let self, self.state == .running, self.selectedPort == port else { return }
                if probe.outcome == .alive {
                    self.runtimeWatchdogFailures = 0
                    return
                }
                // 端口没人监听、且手上没有活着的受管进程：这是唯一能证明「实例已经
                // 没了」的信号，不必等满预算。有句柄又还活着时端口却不应答，更可能
                // 是它正在内部重启（插件管理会以 exit 0 让 dsh 自行退出再拉起），
                // 同样按「忙」处理，交给下面那条连续判据。
                if probe.outcome == .refused, self.process?.isRunning != true {
                    self.runtimeWatchdogFailures = 0
                    self.recoverDeadHarness(port: port, reason: "端口上已没有 dsh 在监听")
                    return
                }
                self.runtimeWatchdogFailures += 1
                if self.runtimeWatchdogFailures == 1 {
                    self.appendLogString("dsh 端口 \(port) 探测无响应（\(probe.outcome.label)：\(probe.detail)），先按「忙」处理，连续 \(RuntimeHealthSupport.unresponsiveFailureThreshold) 次才重启\n")
                }
                guard RuntimeHealthSupport.shouldRestartUnresponsive(failures: self.runtimeWatchdogFailures) else { return }
                let failures = self.runtimeWatchdogFailures
                self.runtimeWatchdogFailures = 0
                self.recoverDeadHarness(port: port, reason: "dsh 连续 \(failures) 次探测无响应（\(probe.outcome.label)：\(probe.detail)）")
            }
        }
    }

    /// 内置窗口连不上那个端口（WKWebView 报到 -1004 之类）时立刻确认一次。
    ///
    /// 只处理**能证明实例没了**的那一种：端口没人监听。其余情况（导航超时、
    /// 连上又断）在窗口里只是一次失败的加载，在服务端可能只是一次事件循环停顿，
    /// 一次探针失败就重启等于把以前那条 0 容忍的误杀路径留着——交给看护的连续
    /// 判据（6 次 ≈ 30 秒），期间用户重开窗口也会重试。
    private func handleHarnessWindowConnectionFailure(port: Int?) {
        guard !runtimeRecoveryInFlight, state == .running, let current = selectedPort else { return }
        let target = port ?? current
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let probe = self?.probeDSH(on: target) ?? RuntimeHealthSupport.ProbeResult(outcome: .failure, detail: "启动器已释放")
            DispatchQueue.main.async {
                guard let self, self.state == .running, self.selectedPort == current else { return }
                guard probe.outcome == .refused, self.process?.isRunning != true else { return }
                self.recoverDeadHarness(port: target, reason: "内置窗口连不上该端口（端口已无人监听）")
            }
        }
    }

    /// 后端确认没了：收尾当前状态（顺带清掉失效 token），再走正常启动流程，
    /// 由 `findPort` 重新选端口拉起一个**受本启动器管理**的实例。
    /// 这条路径同时覆盖「接管的实例退出」与「刚装上/刚更新完那个实例又没起来」。
    private func recoverDeadHarness(port: Int, reason: String) {
        guard !runtimeRecoveryInFlight, dshInstallHandle == nil, state == .running else { return }
        stopRuntimeWatchdog()
        appendLogString("\(reason)（端口 \(port)），正在重新启动…\n")
        showStatusTitle("正在重新启动…")
        // stopDHL 的同步段会清掉 openWhenReady，置位必须放在其后（同 restartDSH）。
        stopDHL { [weak self] in
            guard let self else { return }
            self.appendLogString("已清空失效实例，重新启动 dsh…\n")
            self.start()
        }
        // 置位放在 stopDHL 之后：它的同步段会先把状态落到 stopped，这里再上闸，
        // 挡住窗口失败回调与看护节拍同时发起的第二次重启。不要顺手置
        // openWhenReady：那是「用户要求打开」的语义，自动恢复留给
        // shouldAutoPresentHarness 判断用户是否已经主动关窗。
        runtimeRecoveryInFlight = true
        relaunchingAfterRestart = true
    }

    /// 内置插件探针用的同步 HTTP 探测（区分状态码；超时/连接失败返回 nil）。
    private static func probeResponse(_ url: URL, _ timeout: TimeInterval) -> (status: Int?, body: String?)? {
        ServiceProbe.response(at: url, timeout: timeout)
    }

    /// 归档插件是否已随当前 dsh 加载。
    ///
    /// 首选零成本的 `/health`（重接口 `/archives` 要读会话日志、本机实测 2.3s，拿它当
    /// 就绪探针就是误报来源）。只有 health **确定性 404**（老版本插件没有这条路由，或
    /// profile 里的同名插件不是启动器内置的那份）才回退到 `/archives` 再确认一次。
    /// 超时 / 非 404 一律 `.unknown`——证据不足不等于「没加载」。
    private static func archivePluginVerdict(port: Int, policy: BuiltinPluginProbePolicy) -> BuiltinPluginVerdict {
        let health = BuiltinPluginReadiness.inspect(
            port: port,
            path: "/dsh-archive-manager/health",
            marker: "\"ok\":true",
            policy: policy,
            fetch: probeResponse
        )
        guard health == .missing else { return health }
        return BuiltinPluginReadiness.inspect(
            port: port,
            path: "/dsh-archive-manager/archives",
            marker: "items",
            policy: .legacyEndpointFallback,
            fetch: probeResponse
        )
    }

    /// 等归档插件的路由探针就绪。`.missing`（确定 404）才记「基础模式」。
    /// 放到后台线程用同步探针，不占主线程。
    private func monitorArchivePlugin(port: Int, process task: Process?) {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let verdict = Self.archivePluginVerdict(port: port, policy: .readiness)
            DispatchQueue.main.async {
                guard let self, self.state == .running, self.selectedPort == port, self.process === task else { return }
                switch verdict {
                case .ready:
                    self.appendLogString("归档增强插件已就绪\n")
                    self.dshUpdateReadiness?.archiveReady = true
                    self.finishDSHUpdateIfReady()
                case .missing:
                    self.appendLogString("归档增强插件未随当前 dsh 加载（接口 404），\(LauncherBrand.fullName) 将以基础模式运行\n")
                case .unknown:
                    self.appendLogString("归档增强插件就绪探测未拿到确定结果（超时/非 404），本次不判未加载\n")
                }
            }
        }
    }

    private func monitorUpdatedSessionPreset(port: Int, process task: Process) {
        resolveHarnessEntryURL(port: port) { [weak self] entry in
            guard let self, self.process === task, let entry else { return }
            DSHDefaultSessionReadiness.inspect(entryURL: entry) { [weak self] verdict in
                DispatchQueue.main.async {
                    guard let self, self.state == .running, self.process === task,
                          self.dshUpdateReadiness != nil else { return }
                    self.dshUpdateReadiness?.session = verdict
                    switch verdict {
                    case .ready:
                        self.finishDSHUpdateIfReady()
                    case .broken:
                        self.showDSHUpdateSessionFailure(port: port)
                    case .unverified:
                        self.appendLogString("未能验证新版 dsh 的默认会话预设，保留更新前的运行环境\n")
                    }
                }
            }
        }
    }

    private func finishDSHUpdateIfReady() {
        guard dshUpdateReadiness?.canDiscardRollback == true else { return }
        dshUpdateReadiness = nil
        DSHRuntimeSupport.discardRollback()
        appendLogString("新版 dsh 的默认会话预设和归档已通过验证\n")
    }

    private func showDSHUpdateSessionFailure(port: Int) {
        appendLogString("新版 dsh 的默认会话预设无法激活，保留更新前的运行环境\n")
        setPortMenuTitle("端口：\(port) · 更新后无法新建会话")
        let rollbackVersion = DSHRuntimeSupport.rollbackVersion()
        let target = rollbackVersion.map { "v\($0)" } ?? "更新前的版本"
        let alert = NSAlert()
        AlertDesign.style(alert, tone: .warning)
        alert.messageText = "Deepseek Harness 更新后无法新建会话"
        AlertDesign.setBoundedText(
            "DSH 报告默认会话预设无法激活。更新前的运行环境已经保留，可以回退到 \(target) 并立即重启。",
            on: alert
        )
        alert.addButton(withTitle: "回退并重启")
        alert.addButton(withTitle: "打开日志")
        alert.addButton(withTitle: "继续使用新版")
        switch AlertDesign.runIfIdle(alert, escapeButtonIndex: 2) {
        case .alertFirstButtonReturn:
            rollbackFailedDSHUpdate(to: rollbackVersion)
        case .alertSecondButtonReturn:
            openLogs()
        default:
            break
        }
    }

    private func rollbackFailedDSHUpdate(to version: String?) {
        let target = version.map { "v\($0)" } ?? "更新前版本"
        guard DSHRuntimeSupport.hasRollback() else {
            showInfo(title: "无法回退 Deepseek Harness", message: "更新前的运行环境快照已不存在，请打开日志检查安装状态。")
            return
        }
        appendLogString("用户选择回退 dsh 到 \(target)，正在停止新版并恢复运行环境…\n")
        setPortMenuTitle("正在回退 Deepseek Harness…")
        showStatusTitle("正在回退…")
        stopDHL { [weak self] in
            guard let self else { return }
            guard DSHRuntimeSupport.performRollback() else {
                self.openWhenReady = false
                self.showStatusTitle(nil)
                self.appendLogString("回退 dsh 到 \(target) 失败，运行环境保持现状\n")
                self.setPortMenuTitle("回退失败：菜单可查看日志")
                self.showInfo(
                    title: "回退 Deepseek Harness 失败",
                    message: "未能换回更新前的运行环境。请打开日志检查磁盘空间和文件权限。",
                    tone: .error
                )
                return
            }
            self.appendLogString("已恢复 dsh \(target) 的运行环境，正在重新启动…\n")
            if let upgrade = DSHRuntimeSupport.bundledUpgradeTarget(
                environment: LauncherEnvironment.nodeEnvironment(preferOffline: false)
            ) {
                self.settings.deferredBundledRuntimeVersion = upgrade.bundled
                self.pendingBundledUpgrade = upgrade
                self.appendLogString("本次回退后暂不重试 v\(upgrade.bundled)，菜单仍可手动更新\n")
            }
            self.relaunchingAfterRestart = true
            self.openWhenReady = true
            self.start()
        }
    }

    // 插件兼容性扫描已移除：不再在启动后请求 /installed、不再遍历 node_modules
    // 逐个判 peer 区间（见 startHealthMonitors 的注释）。启动前预检、插件隔离与
    // 安全模式也一并移除；dsh 起不来时只如实报错，不再自动禁用任何插件。

    private var logWriter: LogFileWriter {
        logWriterLock.lock(); defer { logWriterLock.unlock() }
        if let cachedLogWriter { return cachedLogWriter }
        let writer = LogFileWriter(url: logURL)
        cachedLogWriter = writer
        return writer
    }

    private func appendLog(_ data: Data, prefix: String? = nil) {
        if let prefix { appendLogString("[\(formatLogTimestamp())] [\(prefix)] ", includeTimestamp: false) }
        // 常驻句柄 + 2 MB 轮转（LogFileWriter），不再每块输出 open/close。
        logWriter.append(data)
    }

    private func appendLogString(_ text: String, includeTimestamp: Bool = true) {
        let value = includeTimestamp ? "[\(formatLogTimestamp())] \(text)" : text
        appendLog(Data(value.utf8))
    }

    private func setState(_ next: LauncherState) {
        state = next
        statusItem.button?.image = makeStatusImage()
        let portTitle = selectedPort.map { "端口：\($0)" } ?? "端口：未运行"
        setPortMenuTitle(portTitle)
    }

    private func setPortMenuTitle(_ title: String) {
        setMenuRow(statusItem.menu?.item(withTag: 1001), row: portMenuRow, title: title)
    }

    private func fail(_ message: String) {
        openWhenReady = false
        showStatusTitle(nil)
        appendLogString("\(message)\n"); setState(.failed)
        let alert = NSAlert()
        AlertDesign.style(alert, tone: .error)
        alert.messageText = "\(LauncherBrand.fullName) 启动失败"
        AlertDesign.setBoundedText(message, on: alert)
        alert.addButton(withTitle: "打开日志")
        alert.addButton(withTitle: "关闭")
        if AlertDesign.run(alert, escapeButtonIndex: 1) == .alertFirstButtonReturn { openLogs() }
    }

    private func showDSHInstallFailure(_ error: Error) {
        let command = "npx @deepseek-ai/dsh web"
        appendLogString("dsh 安装失败，建议手动执行：\(command)\n")
        setState(.failed)
        let alert = NSAlert()
        AlertDesign.style(alert, tone: .error)
        alert.messageText = "Deepseek Harness 安装失败"
        // npm 失败输出即使截过尾巴也可能上千字符；统一转成可滚动面板，
        // 否则窗口会随行数长高、按钮掉到屏幕外（真机事故）。
        AlertDesign.setBoundedText(
            "\(Self.summarizedInstallError(error.localizedDescription))\n\n"
                + "如果 npm 持续下载失败，请在终端手动执行下面的官方命令，完成后重新打开 Deepseek Harness Launcher：\n\n\(command)",
            on: alert
        )
        alert.alertStyle = .warning
        alert.addButton(withTitle: "复制命令")
        alert.addButton(withTitle: "打开日志")
        alert.addButton(withTitle: "关闭")
        switch AlertDesign.run(alert, escapeButtonIndex: 2) {
        case .alertFirstButtonReturn:
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(command, forType: .string)
        case .alertSecondButtonReturn:
            openLogs()
        default:
            break
        }
    }

    // npm failure output can be tens of thousands of characters; an alert that
    // tall pushes its buttons off-screen and wedges the app in runModal.
    private static func summarizedInstallError(_ text: String) -> String {
        guard text.count > 1500 else { return text }
        return "…（输出过长，仅保留末尾，完整内容请用「打开日志」查看）\n" + String(text.suffix(1500))
    }

    // MARK: - 菜单栏角标

    private func makeStatusImage() -> NSImage {
        // 基于上游 deepseek-harness-desktop 的菜单栏图标（干净单 path 剪影），
        // 角标合成见 Sources/StatusBadgeSupport.swift。底图只读一次；合成结果按
        // 「未读数 + 更新态 + 深浅色」缓存，状态没变时零解码、零绘制。
        let unread = sessionNotifyStore.unreadCount
        // Dock 图标数字：与菜单栏未读角标同口径（按会话计数）。窗口关掉后
        // 用户低头看 Dock 也能看到「有任务完成」。侧栏红点不再由启动器注入，
        // 这里只提供数字统计。
        let dockBadge = unread > 0 ? SessionNotifyStore.badgeText(for: unread) : nil
        if NSApp.dockTile.badgeLabel != dockBadge {
            NSApp.dockTile.badgeLabel = dockBadge
            NSApp.dockTile.display()
        }
        let plan = StatusBadgeSupport.plan(
            unreadText: unread > 0 ? SessionNotifyStore.badgeText(for: unread) : nil,
            updateAvailable: updateAvailable
        )
        // 有角标或状态文案时菜单栏占位必须可变长，否则标题会被裁剪。
        statusItem.length = StatusBadgeSupport.needsVariableLength(plan, hasTitle: statusTitleOverride != nil)
            ? NSStatusItem.variableLength : NSStatusItem.squareLength
        let appearance = statusItem.button?.window?.effectiveAppearance ?? NSApp.effectiveAppearance
        let isDark = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        let key = StatusBadgeKey(unread: unread, updateAvailable: updateAvailable, isDark: isDark)
        if let cachedStatusBadgeImage, cachedStatusBadgeImage.key == key {
            lastStatusBadgeKey = key
            return cachedStatusBadgeImage.image
        }
        let image = StatusBadgeSupport.image(base: statusBarBaseImage, plan: plan, isDark: isDark)
        cachedStatusBadgeImage = (key, image)
        lastStatusBadgeKey = key
        return image
    }

    private func currentStatusBadgeKey() -> StatusBadgeKey {
        let appearance = statusItem.button?.window?.effectiveAppearance ?? NSApp.effectiveAppearance
        let isDark = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        return StatusBadgeKey(unread: sessionNotifyStore.unreadCount, updateAvailable: updateAvailable, isDark: isDark)
    }

    /// 轮询里的无条件重绘改成「状态真的变了才重绘」；深浅色切换也在 key 里，
    /// 最多滞后一个轮询周期（3.5 秒）。
    private func refreshStatusBadgeIfNeeded() {
        guard currentStatusBadgeKey() != lastStatusBadgeKey else { return }
        statusItem.button?.image = makeStatusImage()
    }

    /// 后台检查（手动检查同理）拿到结论后刷新菜单栏角标与悬停提示。
    /// 两条链路（启动器自更新 / dsh 更新）共用一枚角标：有任意一条有新版本就亮。
    private func refreshUpdateIndicator() {
        statusItem.button?.image = makeStatusImage()
        statusItem.button?.toolTip = updateIndicatorTooltip()
    }

    private func updateIndicatorTooltip() -> String {
        var lines = ["\(LauncherBrand.fullName) (\(LauncherBrand.shortName))"]
        if let pendingUpdate { lines.append("启动器可更新：v\(pendingUpdate.version)") }
        if dshUpdateBadgeVisible, let report = dshUpdateReport,
           let announceable = DSHUpdatePlanner.bestAnnounceable(report, skipped: settings.skippedDSHVersion) {
            lines.append("Deepseek Harness 可更新：v\(announceable.version)（\(announceable.channel.label)）")
        }
        return lines.joined(separator: "\n")
    }

    /// 在菜单栏图标旁显示一段短暂的反馈文案。title 为 nil 时清除。
    /// dismissAfter 秒后自动清除（用于「已重启 ✓」这类确认性提示）；
    /// 期间若被新的状态文案替换，旧定时器不会误清。
    private func showStatusTitle(_ title: String?, autoDismissAfter dismissAfter: TimeInterval? = nil) {
        statusTitleOverride = title
        // 菜单栏那几厘米是最贵的空间：包名/版本号进来的文案必须封顶，否则窄屏
        // （13" 带刘海的机型）上别的菜单栏项目会被挤掉。
        statusItem.button?.title = title.map { AlertBoundary.singleLine($0, limit: 20) } ?? ""
        statusItem.button?.image = makeStatusImage()
        guard let dismissAfter else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + dismissAfter) { [weak self] in
            guard let self, self.statusTitleOverride == title else { return }
            self.showStatusTitle(nil)
        }
    }

    // MARK: - 会话完成提醒

    /// 每次轮询有新完成事件时重建菜单顶部的「会话完成」区块；打开菜单
    /// (menuNeedsUpdate) 时也刷新一次，保证区块与角标和当前外观一致。
    ///
    /// `deferWhileMenuOpen`：菜单正在屏幕上（追踪中）时**不许**增删它的条目。
    /// 轮询每 3.5 秒就可能带来一条新完成提醒，而用户点开菜单后会盯着看几秒——
    /// 期间把鼠标下那一行摘掉换成新对象，点击就可能落到已摘除的条目上（表现成
    /// 「点了没反应」）或误触刚好挪到光标下的另一行。这时只记下待重建（角标照旧
    /// 即时更新），等菜单关闭再补一次；`menuNeedsUpdate` 那条路永远立刻重建，
    /// 所以菜单被打开时内容一定是最新的。
    private func rebuildSessionNotifyMenuSection(deferWhileMenuOpen: Bool = true) {
        if deferWhileMenuOpen, sessionNotifyMenuOpen {
            sessionNotifyMenuRebuildPending = true
            statusItem.button?.image = makeStatusImage()
            return
        }
        sessionNotifyMenuRebuildPending = false
        guard let menu = statusItem.menu else { return }
        for item in sessionNotifyMenuItems { menu.removeItem(item) }
        sessionNotifyMenuItems = []
        let entries = sessionNotifyStore.recent(limit: 6)
        guard !entries.isEmpty else {
            statusItem.button?.image = makeStatusImage()
            return
        }
        // 工作区名只作兜底：插件没给标题时用它，否则一行行同名分不清是哪个项目完成的。
        let workspaces = SessionNotifyWorkspaceIndex.load()
        var items: [NSMenuItem] = [NSMenuItem.separator()]
        let header = menuRowItem(title: "会话完成（\(sessionNotifyStore.unreadCount) 个未读）", action: nil, enabled: { false })
        items.append(header)
        for event in entries {
            let label = SessionNotifyStore.menuLabel(
                workspace: workspaces.title(for: event.sessionId),
                title: event.title,
                sessionId: event.sessionId
            )
            let row = menuRowItem(
                title: SessionNotifyStore.menuTitle(for: event, label: label),
                action: #selector(openSessionFromNotify(_:))
            )
            row.representedObject = event.sessionId
            items.append(row)
        }
        items.append(menuRowItem(title: "清除完成提醒", action: #selector(clearSessionNotify)))
        items.append(NSMenuItem.separator())
        for (offset, item) in items.enumerated() {
            menu.insertItem(item, at: offset)
            sessionNotifyMenuItems.append(item)
        }
        statusItem.button?.image = makeStatusImage()
    }

    /// 轮询内置 dsh-session-notify 插件：仅在本启动器管理的 Harness 上存在；
    /// 复用外部实例时接口 404，静默降级（与归档插件的基础模式一致）。
    private func monitorSessionNotify(port: Int) {
        sessionNotifyLoopID += 1
        sessionNotifyFailureStreak = 0
        // 未读是落盘的：重启启动器后把上次没看的提醒接回来，并在日志里留痕
        // （否则「角标突然归零」又会像这次一样查不出原因）。
        if sessionNotifyStore.unreadCount > 0 {
            appendLogString("启动器重启，已恢复 \(sessionNotifyStore.unreadCount) 个会话的未读提醒\n")
        }
        pollSessionNotify(port: port, loopID: sessionNotifyLoopID)
    }

    private func pollSessionNotify(port: Int, loopID: Int) {
        guard loopID == sessionNotifyLoopID, state == .running, selectedPort == port,
              let url = URL(string: "http://127.0.0.1:\(port)/dsh-session-notify/events?after=\(sessionNotifyStore.pollAfterSeq)") else { return }
        ServiceProbe.body(at: url, timeout: 2) { [weak self] body in
            guard let self, loopID == self.sessionNotifyLoopID, self.state == .running, self.selectedPort == port else { return }
            if let feed = body.flatMap(SessionNotifyFeed.parse) {
                self.sessionNotifyFailureStreak = 0
                let ingested = self.sessionNotifyStore.ingest(feed)
                if !ingested.isEmpty {
                    // completions 是这一轮新增的 turn/end 数；角标按会话去重，所以同一
                    // 会话连跑多轮时数字不会跟着涨。resumed 是「用户又在该会话里发消息」，
                    // viewed 是「用户正在 Harness 里看这个会话」——两者都是撤销信号：
                    // 会话在跑、或者他正看着结果，角标都不该亮。
                    if !ingested.completions.isEmpty {
                        self.appendLogString("收到 \(ingested.completions.count) 条会话完成提醒，\(self.sessionNotifyStore.unreadCount) 个会话未读（\(SessionNotifyStore.reasonLabel(ingested.completions.last?.reason ?? ""))）\n")
                    }
                    if !ingested.resumed.isEmpty {
                        self.appendLogString("会话收到新消息，已撤销其完成提醒（\(ingested.resumed.count) 个会话）\n")
                    }
                    if !ingested.viewed.isEmpty {
                        self.appendLogString("会话已在 Harness 中查看，已撤销其完成提醒（\(ingested.viewed.count) 个会话）\n")
                    }
                    self.rebuildSessionNotifyMenuSection()
                }
            } else {
                self.sessionNotifyFailureStreak += 1
                if self.sessionNotifyFailureStreak == 40 && !self.sessionNotifyUnavailableLogged {
                    self.sessionNotifyUnavailableLogged = true
                    self.appendLogString("会话完成通知插件不可用（当前 Harness 未加载内置插件），重启 dsh 后可用\n")
                }
            }
            // 状态没变就不重绘：外观切换（深/浅色）由 key 覆盖，最多滞后一个轮询周期。
            self.refreshStatusBadgeIfNeeded()
            DispatchQueue.main.asyncAfter(deadline: .now() + 3.5) {
                self.pollSessionNotify(port: port, loopID: loopID)
            }
        }
    }

    // MARK: - 插件更新检测

    /// 轮询内置 dsh-plugin-manager 的插件更新结果：仅在本启动器管理的 Harness
    /// 上存在；复用外部/旧实例时接口 404，静默降级（与归档插件一致）。
    /// 代际号随停止/重启递增，让旧轮询链自灭。
    private func monitorPluginUpdates(port: Int) {
        pluginUpdatesLoopID += 1
        let loopID = pluginUpdatesLoopID
        pluginUpdatesFailureStreak = 0
        pluginUpdatesAvailableCount = 0
        pollPluginUpdates(port: port, loopID: loopID)
        // 插件探测要联网、一次可能耗时几秒：等服务与插件加载稳定后只发一次
        // 刷新请求，结果由插件写进自己的缓存，下一轮轮询读回。
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
            guard let self, loopID == self.pluginUpdatesLoopID,
                  self.state == .running, self.selectedPort == port else { return }
            self.requestPluginUpdatesRefresh()
        }
    }

    private func pollPluginUpdates(port: Int, loopID: Int) {
        guard loopID == pluginUpdatesLoopID, state == .running, selectedPort == port else { return }
        // 开关只控制后台检测：关闭时连 GET 都不发（插件侧缓存过期时 GET 自身
        // 也会触发联网刷新）；轮询链保留，把开关重新打开即自动恢复。
        guard settings.autoCheckPluginUpdates,
              let url = URL(string: "http://127.0.0.1:\(port)/dsh-plugin-manager/updates") else {
            scheduleNextPluginUpdatesPoll(port: port, loopID: loopID)
            return
        }
        ServiceProbe.body(at: url, timeout: 2) { [weak self] body in
            guard let self, loopID == self.pluginUpdatesLoopID,
                  self.state == .running, self.selectedPort == port else { return }
            self.applyPluginUpdatesBody(body)
            self.scheduleNextPluginUpdatesPoll(port: port, loopID: loopID)
        }
    }

    private func scheduleNextPluginUpdatesPoll(port: Int, loopID: Int) {
        guard loopID == pluginUpdatesLoopID else { return }
        // 没有更新在跑时 10 秒够用；一旦插件在更新就快轮询，进度窗口才不会一跳一跳。
        let delay: TimeInterval = pluginUpdateProgressActive ? 1 : 10
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self, loopID == self.pluginUpdatesLoopID,
                  self.state == .running, self.selectedPort == port else { return }
            self.pollPluginUpdates(port: port, loopID: loopID)
        }
    }

    private func applyPluginUpdatesBody(_ body: String?) {
        guard let snapshot = PluginUpdatesSnapshot.parse(body) else {
            // 404 / 格式不符都按「插件不可用」处理。插件加载要几秒，早期失败
            // 属于正常降级，攒够约一分钟再记一次日志（最多一次）。
            pluginUpdatesFailureStreak += 1
            if pluginUpdatesFailureStreak == 6 && !pluginUpdatesUnavailableLogged {
                pluginUpdatesUnavailableLogged = true
                appendLogString("插件更新接口不可用（当前 Harness 未加载插件管理器），后台自动检测已跳过\n")
            }
            return
        }
        pluginUpdatesFailureStreak = 0
        let count = max(snapshot.summary.updateAvailable, 0)
        if count != pluginUpdatesAvailableCount {
            appendLogString("插件更新检测：\(count) 个已安装插件可更新\n")
        }
        // 可更新数量只进日志：插件入口在 Harness 侧边栏，启动器菜单里不再放它
        // （用户明确要求），进度窗口仍由这里的轮询驱动。
        pluginUpdatesAvailableCount = count
        applyPluginUpdateProgress(snapshot.progress)
        applyPluginUpdateBatchResult(snapshot.lastBatch)
    }

    /// 把插件侧的更新进度映射到进度窗口：文案、进度条与 dsh 安装完全同款，
    /// 只有措辞不同（见 ProgressWindowWording.pluginUpdate）。
    private func applyPluginUpdateProgress(_ progress: PluginUpdatesSnapshot.Progress?) {
        // 不再弹原生进度窗口：更新进度的呈现归插件管理面板（状态条 + 行内状态 +
        // 收尾提示），启动器弹窗会盖住面板（用户实测要求去掉）。这里只维护 active
        // 标志，让轮询在更新期间加快节奏、结束后及时读到收尾结果。
        pluginUpdateProgressActive = progress?.active == true
    }

    /// 批量更新结束（面板点了「全部更新」）：日志 + 窗口上给一句收尾。
    private func applyPluginUpdateBatchResult(_ batch: PluginUpdatesSnapshot.Batch?) {
        guard let finishedAt = batch?.finishedAt, !finishedAt.isEmpty else { return }
        // 同一个批次只收尾一次（轮询会反复读到同样的 finishedAt）。
        guard finishedAt != pluginUpdateFinishedAt else { return }
        guard let summary = PluginUpdatePresentation.batchSummary(batch) else { return }
        pluginUpdateFinishedAt = finishedAt
        appendLogString("\(summary)（插件批量更新）\n")
    }

    /// 触发插件后台刷新：`?refresh=1` 只发出去、不等长结果（探测结果由插件
    /// 写进缓存，下一轮轮询就能读到），避免阻塞主线程。
    private func requestPluginUpdatesRefresh() {
        guard settings.autoCheckPluginUpdates, state == .running, let port = selectedPort,
              let url = URL(string: "http://127.0.0.1:\(port)/dsh-plugin-manager/updates?refresh=1") else { return }
        ServiceProbe.body(at: url, timeout: 2) { _ in }
    }

    @objc private func openSessionFromNotify(_ sender: NSMenuItem) {
        let sessionId = sender.representedObject as? String
        // 只清掉点中的这一条：其它工作区的完成提醒还得留着，用户想跳别的随时可以点
        // （「清除完成提醒」才是清空）。
        if let sessionId { sessionNotifyStore.markRead(sessionId) }
        rebuildSessionNotifyMenuSection()
        appendLogString("用户查看会话完成提醒：\(sessionId ?? "")\n")
        // 处置分支由 SessionJumpSupport 判定（可单测）：实例在跑就直接跳；
        // 没在跑 / 正在装运行环境都交给 openDHLForSession——它会把这次点击记进
        // pendingSessionId，就绪后照常跳过去，不能因为「晚了几秒」把点击丢掉。
        switch SessionJumpSupport.clickDisposition(
            isRunning: state == .running,
            hasPort: selectedPort != nil,
            isInstalling: dshInstallWindow != nil
        ) {
        case .jumpInPlace:
            guard let port = selectedPort else { return }
            if settings.embeddedHarnessWindow {
                // 内置窗口：先前置窗口（页面因此拿到焦点，命令不会被别处残留的
                // 浏览器页面抢走），再投递「打开会话」命令。标签页匹配整条链路
                // 在这条路上不存在，也就没有「新开一个窗口」的退化。
                presentHarnessWindow(port: port, forceReload: false) { [weak self] in
                    guard let sessionId else { return }
                    self?.requestSessionOpen(sessionId: sessionId, port: port, embeddedOnly: true)
                }
                return
            }
            openWebPage(on: port) { [weak self] in
                guard let sessionId else { return }
                self?.requestSessionOpen(sessionId: sessionId, port: port)
            }
        case .startThenJump, .waitForInstall:
            openDHLForSession(sessionId)
        }
    }

    @objc private func clearSessionNotify() {
        sessionNotifyStore.markAllRead()
        rebuildSessionNotifyMenuSection()
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        // 菜单即将显示：内容必须是最新的，所以这一路不受「追踪中」限制。
        rebuildSessionNotifyMenuSection(deferWhileMenuOpen: false)
        refreshRuntimeMenuRow()
    }

    func menuWillOpen(_ menu: NSMenu) {
        sessionNotifyMenuOpen = true
    }

    /// 菜单关闭（含 tracking 被 cancelTracking 取消）：把追踪期间压下来的重建补上，
    /// 保证下次打开前菜单区块与角标、未读集合一致。
    func menuDidClose(_ menu: NSMenu) {
        sessionNotifyMenuOpen = false
        guard sessionNotifyMenuRebuildPending else { return }
        rebuildSessionNotifyMenuSection(deferWhileMenuOpen: false)
    }
}

let app = NSApplication.shared; let delegate = DHLLauncher(); app.delegate = delegate; app.run()
