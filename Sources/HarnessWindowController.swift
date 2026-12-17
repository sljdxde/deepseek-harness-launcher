import AppKit
import WebKit

/// Harness 内置窗口：启动器自己持有的 `WKWebView` 窗口。
///
/// 为什么不再用浏览器：菜单栏「打开 Harness」和「会话完成」跳转以前都落在系统
/// 浏览器上，而 macOS 只能把 AppleScript 发给「最近启动」的同 bundle 实例。
/// `chrome-devtools-mcp` / agent-browser 这类自动化浏览器常驻时，真正连着 Harness
/// 的 Chrome 永远不是被寻址的那个，标签定位必然落空，最后只能新开一个标签页——
/// 用户看到的就是「点已完成任务，又开了一个窗口」。
///
/// 这个窗口把页面收归启动器自己：只有一个窗口、没有 AppleScript、没有标签匹配。
/// 窗口关闭时会释放 `WKWebView`（连同它背后的 WebContent 进程），下次打开重建；
/// 否则一个长会话页面的数百 MB 会在后台一直占着。
/// 历史上「跳转到某个会话」还要通过 `dsh-session-notify` 插件命令切会话；会话完成
/// 提醒下线后，这个入口连同启动器侧的发送链路一起移除（插件端点留给 Windows 托盘）。
///
/// 它同时也是普通浏览器行为的最小替身：外链交给系统浏览器、`<input type=file>`
/// 用原生文件选择器、下载落到 `~/Downloads`、JS alert/confirm/prompt 用原生弹窗。
/// 这些都不是锦上添花——少一个，Harness 界面就有功能会「点了没反应」。
final class HarnessWindowController: NSWindowController, NSWindowDelegate,
    WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    // 直接访问该成员会让旧 SDK（CI 的 macos-15 runner）编译失败，运行时按 selector 设置。
    private static let securityRestrictionModeSelector = NSSelectorFromString("setSecurityRestrictionMode:")

    private let logger: (String) -> Void
    private let onClose: () -> Void
    /// 页面**连不上**当前端口（不是 401、不是内容错误）时回调，参数是这次要加载的
    /// 端口。启动器据此立刻确认「端口上还有没有 dsh」——没有就重新拉起。
    /// 只在窗口里贴一张「Could not connect」的兜底页，用户就永远出不来了：
    /// 下一次点「打开」还是同一个空端口，重载也一样（历史事故现场）。
    var onConnectionFailure: ((Int?) -> Void)?

    private var webView: WKWebView?
    /// 已请求加载的页面端口。SPA 内部路由不会改它；换端口/重载才会。
    private(set) var loadedPort: Int?
    private(set) var loadedEntryURL: URL?
    /// 失败兜底页正在显示：此时 loadedPort 已清空，下一次「打开」会重新加载。
    private(set) var showingFailurePage = false
    /// `WKDownload.delegate` 是 weak，必须在这里强持有，否则下载会中途丢代理。
    private var activeDownloads: [WKDownload] = []
    /// 关窗时还有下载：等下载结束再释放页面，别让关闭窗口把下载打断。
    private var pendingWebViewRelease = false
    /// 页面 `didFinish` 后要执行的一次性回调（会话跳转必须等页面开始轮询后再投递
    /// 命令：命令的「焦点优先领取」窗口只有 2.5 秒，页面还没加载完就入队，会被
    /// 别处残留的浏览器页面先领走——那正是这次要修掉的现象）。
    private var pageReadyCallbacks: [() -> Void] = []
    /// WebContent 崩溃后的重载预算：连续崩溃不能无限重建同一个重页面。
    private var webContentReloadPolicy = HarnessWindowSupport.WebContentReloadPolicy()
    private var scheduledWebContentReload: DispatchWorkItem?

    /// 窗口尺寸来自 `HarnessWindowSupport`，方便和单测共用同一套边界。
    init(logger: @escaping (String) -> Void = { _ in }, onClose: @escaping () -> Void = {}) {
        self.logger = logger
        self.onClose = onClose
        let size = HarnessWindowSupport.defaultWindowSize
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: size.width, height: size.height),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = HarnessWindowSupport.windowTitle
        window.minSize = HarnessWindowSupport.minimumWindowSize
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed
        window.setFrameAutosaveName("HarnessMainWindow")
        super.init(window: window)
        window.delegate = self
        _ = ensureWebView()
        if !window.setFrameUsingName("HarnessMainWindow") {
            window.center()
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    // MARK: - 构建

    /// 当前没有页面时按窗口尺寸重建一个 `WKWebView`。
    ///
    /// 每次重建都使用新的 configuration（默认数据仓不变，cookie/localStorage 还在）；
    /// 旧 webView 释放后，WebKit 才有机会结束旧的 WebContent 进程。
    @discardableResult
    private func ensureWebView() -> WKWebView? {
        if let webView { return webView }
        guard let window, let contentView = window.contentView else { return nil }
        let configuration = WKWebViewConfiguration()
        // 默认数据仓：cookie / localStorage 跟着 App 走，重启启动器后页面状态还在
        // （会话列表、主题、工作区选择都属于 Harness 自己的持久状态）。
        configuration.websiteDataStore = .default()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        // 旧版 WebKit 不支持 CSS 锚点定位，而 DSH 前端完全依赖它定位弹层且没有
        // 降级方案——不注入的话，macOS 15 及更早系统上所有菜单都叠在左上角。
        // 脚本自身会先探测能力，支持锚点定位的新系统不受影响。
        configuration.userContentController.addUserScript(
            WKUserScript(
                source: HarnessAnchorFallback.userScript,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )
        let webView = WKWebView(frame: contentView.bounds, configuration: configuration)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsMagnification = true
        contentView.addSubview(webView)
        self.webView = webView
        return webView
    }

    // MARK: - 对外入口

    /// 显示窗口；`reload` 为 true 时用 `entryURL` 重新加载页面。
    ///
    /// 调用方（`main.swift`）已经通过 `HarnessWindowSupport.action` 决定「新建/重载/
    /// 只前置」，这里只执行，不再做判断——判断全在可单测的 Support 里。
    ///
    /// - Parameter recreate: true 时先释放旧 webView，再重建一个新的 WebContent。
    /// - Parameter whenReady: 页面 `didFinish` 后执行一次；不重载（只前置）时立即执行。
    ///   会话跳转用它保证「页面先开始轮询、命令后入队」。
    func show(entryURL: URL?, reload: Bool, recreate: Bool = false, whenReady: (() -> Void)? = nil) {
        if reload, let entryURL {
            // 用户重新打开了窗口：之前「下载结束后释放」的计划作废。
            pendingWebViewRelease = false
            scheduledWebContentReload?.cancel()
            scheduledWebContentReload = nil
            webContentReloadPolicy.reset()
            if recreate {
                if releaseWebView() {
                    logger("重建内置窗口页面，释放旧 WebContent")
                } else {
                    // 下载还没结束：保留当前页面，普通重载即可。
                    pendingWebViewRelease = false
                    logger("内置窗口有下载在进行，暂不重建页面")
                }
            }
            if let whenReady { pageReadyCallbacks.append(whenReady) }
            load(entryURL)
            present()
            return
        }
        pendingWebViewRelease = false
        present()
        whenReady?()
    }

    func closeWindow() {
        window?.performClose(nil)
    }

    private func present() {
        guard let window else { return }
        if window.isMiniaturized { window.deminiaturize(nil) }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    private func load(_ url: URL) {
        guard let webView = ensureWebView() else {
            logger("内置窗口没有可用的内容视图，无法加载 Harness 页面")
            return
        }
        loadedPort = url.port
        loadedEntryURL = url
        showingFailurePage = false
        logger("内置窗口加载 Harness 页面（端口 \(url.port.map(String.init) ?? "?")）")
        webView.load(URLRequest(url: url))
    }

    private func presentFailure(message: String, detail: String? = nil) {
        // 清掉「已加载」标记：下次点击会走 openAndLoad/showAndLoad 重新加载。
        loadedPort = nil
        loadedEntryURL = nil
        showingFailurePage = true
        pageReadyCallbacks.removeAll()
        ensureWebView()?.loadHTMLString(HarnessWindowSupport.failureHTML(message: message, detail: detail), baseURL: nil)
        logger("内置窗口页面加载失败：\(message)\(detail.map { "（\($0)）" } ?? "")")
    }

    // MARK: - 页面释放

    /// 释放页面对象。窗口本身保留，下次打开由 `ensureWebView()` 重建。
    ///
    /// 只把 webView 从视图树移除还不够：必须同时断开 delegate、停止加载并清掉
    /// 加载状态，否则 WebKit 可能继续持有旧页面，页面回调也会落到新页面上。
    @discardableResult
    private func releaseWebView() -> Bool {
        guard let webView else { return true }
        // 关窗/重建后旧页面的 didFinish 回调已经失效；即使因为下载要延迟
        // 释放 webView，也不能让旧回调落到下一次打开的新页面上。
        pageReadyCallbacks.removeAll()
        scheduledWebContentReload?.cancel()
        scheduledWebContentReload = nil
        webContentReloadPolicy.reset()
        guard activeDownloads.isEmpty else {
            pendingWebViewRelease = true
            logger("仍有下载进行中，下载结束后再释放页面")
            return false
        }
        pendingWebViewRelease = false
        loadedPort = nil
        loadedEntryURL = nil
        showingFailurePage = false
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.stopLoading()
        webView.removeFromSuperview()
        self.webView = nil
        logger("内置窗口页面已释放")
        return true
    }

    private func releaseWebViewIfPending() {
        guard pendingWebViewRelease, activeDownloads.isEmpty else { return }
        _ = releaseWebView()
    }

    // MARK: - NSWindowDelegate

    func windowWillClose(_ notification: Notification) {
        logger("内置 Harness 窗口已关闭（释放页面；dsh 继续在后台运行）")
        _ = releaseWebView()
        onClose()
    }

    // MARK: - WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        preferences: WKWebpagePreferences,
        decisionHandler: @escaping (WKNavigationActionPolicy, WKWebpagePreferences) -> Void
    ) {
        if #available(macOS 26.4, *),
           preferences.responds(to: Self.securityRestrictionModeSelector) {
            let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
            let useCompatibility = HarnessWindowSupport.shouldUseWebKitCompatibilityMode(
                enabled: LauncherSettings.shared.webKitCompatibilityMode,
                isMainFrame: isMainFrame,
                supportsMaximumCompatibility: true
            )
            // 1 = WKSecurityRestrictionModeMaximizeCompatibility，0 = .none。
            preferences.setValue(
                NSNumber(value: useCompatibility ? 1 : 0),
                forKey: "securityRestrictionMode"
            )
        }
        decideNavigationPolicy(for: navigationAction, in: webView) { policy in
            decisionHandler(policy, preferences)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decideNavigationPolicy(for: navigationAction, in: webView, decisionHandler: decisionHandler)
    }

    private func decideNavigationPolicy(
        for navigationAction: WKNavigationAction,
        in webView: WKWebView,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let frameIsMain = navigationAction.targetFrame?.isMainFrame ?? true
        if HarnessWindowSupport.navigationRedirect(
            url: url, harnessPort: loadedPort, frameIsMainFrame: frameIsMain
        ) != nil {
            // 外链不留在没有地址栏的窗口里：文档、外站、mailto、file 一律交给系统。
            logger("内置窗口外链交由系统打开：\(url.host ?? url.scheme ?? "未知")")
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        if navigationAction.targetFrame == nil {
            // window.open / target=_blank：同源页面就在本窗口里打开（不新建第二个
            // Harness 窗口——「又一个窗口」正是这次要修掉的东西）。
            if HarnessWindowSupport.linkAction(url: url, harnessPort: loadedPort) == .inWindow {
                webView.load(navigationAction.request)
            } else {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if navigationResponse.isForMainFrame,
           let http = navigationResponse.response as? HTTPURLResponse,
           http.statusCode == 401 {
            // 401 = 启动器手里没有这个实例的认证入口（外部启动的 dsh、或旧 token
            // 在重启后失效）。不要把这行文案留在窗口里让用户以为是插件坏了。
            decisionHandler(.cancel)
            // 不在决策回调里同步发起新导航：先让本次响应结束，下一拍再切兜底页。
            DispatchQueue.main.async { [weak self] in
                self?.presentFailure(
                    message: HarnessWindowSupport.authenticationFailureMessage,
                    detail: "当前 dsh 实例没有向启动器打印 token 入口；它可能是外部启动的，或刚刚重启过。"
                )
            }
            return
        }
        if !navigationResponse.canShowMIMEType, navigationResponse.isForMainFrame {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        attach(download)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        attach(download)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard !showingFailurePage else { return }
        scheduledWebContentReload?.cancel()
        scheduledWebContentReload = nil
        logger("内置窗口页面加载完成（端口 \(loadedPort.map(String.init) ?? "?")）")
        let callbacks = pageReadyCallbacks
        pageReadyCallbacks = []
        callbacks.forEach { $0() }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard !showingFailurePage else { return }
        let failedPort = loadedPort
        presentFailure(message: "Harness 页面加载失败", detail: error.localizedDescription)
        reportConnectionFailure(error, port: failedPort)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard !showingFailurePage else { return }
        // 被取消的导航（外链改道、JS 中断）不是错误，别把兜底页盖上去。
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
        let failedPort = loadedPort
        presentFailure(message: "Harness 页面打不开", detail: error.localizedDescription)
        reportConnectionFailure(nsError, port: failedPort)
    }

    /// 连接失败（端口上没人）交回启动器：它会再确认一次服务是否还在，必要时重启。
    /// 认证/内容类失败不在此列——那种情况重启也没用，兜底页里的提示才是正解。
    /// `port` 必须在 `presentFailure` 之前取：它会把 loadedPort 清掉。
    private func reportConnectionFailure(_ error: Error, port: Int?) {
        guard let onConnectionFailure else { return }
        let nsError = error as NSError
        guard RuntimeHealthSupport.isConnectionFailure(nsError) else { return }
        onConnectionFailure(port)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // WebKit 内容进程崩溃：dsh 还活着，页面只是没了。单次崩溃短暂延迟后
        // 重载；连续崩溃逐次退避，达到上限就停手，避免加载即崩的页面反复重建。
        guard let entryURL = loadedEntryURL else { return }
        guard let delay = webContentReloadPolicy.nextDelay() else {
            logger("内置窗口的 WebKit 内容进程连续退出，停止自动重载")
            presentFailure(
                message: "Harness 页面反复崩溃",
                detail: "已连续 \(webContentReloadPolicy.streak) 次在加载后退出。为避免反复占用内存，已停止自动重载；请从菜单重新打开或重启 dsh。"
            )
            return
        }
        logger("内置窗口的 WebKit 内容进程退出，\(delay) 秒后重新加载")
        scheduledWebContentReload?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.loadedEntryURL == entryURL, self.webView != nil else { return }
            self.load(entryURL)
        }
        scheduledWebContentReload = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    // MARK: - WKUIDelegate

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = navigationAction.request.url else { return nil }
        if HarnessWindowSupport.linkAction(url: url, harnessPort: loadedPort) == .inWindow {
            webView.load(navigationAction.request)
        } else {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        // 附件上传 / 目录选择：WKWebView 不提供文件面板，必须由宿主接
        // `runOpenPanelWith`，否则点「添加附件」没有任何反应。
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = !parameters.allowsDirectories
        panel.canCreateDirectories = false
        guard let window else {
            completionHandler(nil)
            return
        }
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        showInfoAlert(title: "Harness 页面", message: message)
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        AlertDesign.style(alert, tone: .info)
        alert.messageText = "Harness 页面"
        AlertDesign.setBoundedText(message, on: alert)
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        completionHandler(AlertDesign.run(alert, escapeButtonIndex: 1) == .alertFirstButtonReturn)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = NSAlert()
        AlertDesign.style(alert, tone: .info)
        alert.messageText = "Harness 页面"
        AlertDesign.setBoundedText(prompt, on: alert)
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        let field = NSTextField(string: defaultText ?? "")
        field.frame = NSRect(x: 0, y: 0, width: AlertDesign.cardWidth, height: 24)
        alert.accessoryView = field
        let response = AlertDesign.run(alert, escapeButtonIndex: 1)
        completionHandler(response == .alertFirstButtonReturn ? field.stringValue : nil)
    }

    private func showInfoAlert(title: String, message: String) {
        let alert = NSAlert()
        AlertDesign.style(alert, tone: .info)
        alert.messageText = title
        AlertDesign.setBoundedText(message, on: alert)
        alert.addButton(withTitle: "好")
        AlertDesign.run(alert, escapeButtonIndex: 0)
    }

    // MARK: - WKDownloadDelegate

    private func attach(_ download: WKDownload) {
        activeDownloads.append(download)
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let downloads = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Downloads", isDirectory: true)
        let destination = HarnessWindowSupport.downloadDestination(
            directory: downloads,
            suggestedFilename: suggestedFilename,
            fileExists: { FileManager.default.fileExists(atPath: $0.path) }
        )
        logger("内置窗口下载文件到 \(destination.lastPathComponent)")
        completionHandler(destination)
    }

    func downloadDidFinish(_ download: WKDownload) {
        activeDownloads.removeAll { $0 === download }
        releaseWebViewIfPending()
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        activeDownloads.removeAll { $0 === download }
        releaseWebViewIfPending()
        logger("内置窗口下载失败：\(error.localizedDescription)")
    }
}
