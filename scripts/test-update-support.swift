import Foundation

private final class HTTPStatusProtocol: URLProtocol {
    static var statusCode = 200
    static var body = Data()
    static var atomBody = Data()

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let isAtomRequest = request.url?.path.hasSuffix(".atom") == true
        let statusCode = isAtomRequest ? 200 : Self.statusCode
        let body = isAtomRequest ? Self.atomBody : Self.body
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: statusCode,
            httpVersion: "HTTP/1.1",
            headerFields: nil
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if !body.isEmpty { client?.urlProtocol(self, didLoad: body) }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@main
struct UpdateSupportChecks {
    static func main() {
        precondition(compareVersions("0.1.1", "0.1.2") == .orderedAscending)
        precondition(compareVersions("1.0", "1.0.0") == .orderedSame)
        precondition(compareVersions("2.0.0", "1.9.9") == .orderedDescending)
        // 版本规则（AGENTS.md）：正式 x.y.z；提测 x.y.z-a.b；开发 x.y.z-a.b-SNAPSHOT。
        // 同 base 内排序：SNAPSHOT < 提测 < 正式；后缀按数字逐位比较；base 优先。
        precondition(compareVersions("1.2.3-1.1-SNAPSHOT", "1.2.3-1.1") == .orderedAscending)
        precondition(compareVersions("1.2.3-1.1", "1.2.3-1.2-SNAPSHOT") == .orderedAscending)
        precondition(compareVersions("1.2.3-1.1", "1.2.3-1.2") == .orderedAscending)
        precondition(compareVersions("1.2.3-1.2", "1.2.3") == .orderedAscending)
        precondition(compareVersions("1.2.3-1.10", "1.2.3-1.9") == .orderedDescending)
        precondition(compareVersions("1.2.2-9.9", "1.2.3-1.1-SNAPSHOT") == .orderedAscending)
        precondition(compareVersions("1.2.3-1.1-SNAPSHOT", "1.2.2") == .orderedDescending)
        precondition(compareVersions("1.2.3-1.1", "1.2.4") == .orderedAscending)
        precondition(UpdateDownloadProgress(bytesWritten: 24, totalBytes: 59).fraction! > 0.4)
        precondition(UpdateDownloadProgress(bytesWritten: 24, totalBytes: nil).fraction == nil)

        // 「跳过此版本」：跳过的版本不再进菜单标题、也不亮角标；比较按版本语义走，
        // 所以 v 前缀与位数写法差异不影响判断，更高的版本照常提示。
        precondition(!LauncherUpdatePolicy.isSkipped(version: "0.3.10", skipped: nil))
        precondition(!LauncherUpdatePolicy.isSkipped(version: "0.3.10", skipped: ""))
        precondition(LauncherUpdatePolicy.isSkipped(version: "0.3.10", skipped: "0.3.10"))
        precondition(LauncherUpdatePolicy.isSkipped(version: "0.3.10", skipped: "v0.3.10"))
        precondition(!LauncherUpdatePolicy.isSkipped(version: "0.3.10", skipped: "0.3.9"))
        precondition(LauncherUpdatePolicy.shouldAnnounce(version: "0.3.10", skipped: nil))
        precondition(!LauncherUpdatePolicy.shouldAnnounce(version: "0.3.10", skipped: "0.3.10"))
        // 提测/开发构建形态也按同一套版本语义比较。
        precondition(LauncherUpdatePolicy.isSkipped(version: "0.3.10-1.1", skipped: "0.3.10-1.1"))
        precondition(!LauncherUpdatePolicy.isSkipped(version: "0.3.10-1.1", skipped: "0.3.10-1.2-SNAPSHOT"))

        // 四个检查结果（available / current / noPublishedRelease / failed）共用同一处
        // 标题文案：没有「上次已知可用的更新」时回普通文案，有版本时统一写「更新可用」。
        // 检查失败时 pendingUpdate 保留，标题才不会掉回普通文案、角标却还亮着。
        precondition(LauncherMenuTitle.launcherUpdate(pendingVersion: nil) == "检测启动器（DHL）更新")
        precondition(LauncherMenuTitle.launcherUpdate(pendingVersion: "0.3.10") == "更新可用：v0.3.10")
        // Release tag 带 v 前缀，拼进标题时不能变成 vv0.3.10。
        precondition(LauncherMenuTitle.launcherUpdate(pendingVersion: "v0.3.10") == "更新可用：v0.3.10")

        // 跳过记录只在「真的换成 ≥ 跳过版本」之后作废：装前清空会把 hdiutil/安装失败
        // 也当成已装，下一次检查又把刚被忽略的版本亮成角标。
        precondition(LauncherUpdatePolicy.shouldClearSkip(currentVersion: "0.3.10", skipped: "0.3.10"))
        precondition(LauncherUpdatePolicy.shouldClearSkip(currentVersion: "0.3.10", skipped: "0.3.9"))
        precondition(LauncherUpdatePolicy.shouldClearSkip(currentVersion: "0.3.10", skipped: "v0.3.10"))
        precondition(!LauncherUpdatePolicy.shouldClearSkip(currentVersion: "0.3.9", skipped: "0.3.10"))
        precondition(!LauncherUpdatePolicy.shouldClearSkip(currentVersion: "0.3.10", skipped: nil))
        precondition(!LauncherUpdatePolicy.shouldClearSkip(currentVersion: "0.3.10", skipped: ""))

        // 「后台已提示过」：同一版本只提示一次（之后只保留菜单行与角标）。未提示过、
        // 空记录都不算已提示；比较按版本语义走，v 前缀与位数写法差异不影响判断；
        // 换成更高版本后再提示，旧的提示记录不会拦新版本。
        precondition(!LauncherUpdatePolicy.isAnnounced(version: "0.3.10", lastAnnounced: nil))
        precondition(!LauncherUpdatePolicy.isAnnounced(version: "0.3.10", lastAnnounced: ""))
        precondition(LauncherUpdatePolicy.isAnnounced(version: "0.3.10", lastAnnounced: "0.3.10"))
        precondition(LauncherUpdatePolicy.isAnnounced(version: "0.3.10", lastAnnounced: "v0.3.10"))
        precondition(!LauncherUpdatePolicy.isAnnounced(version: "0.3.10", lastAnnounced: "0.3.9"))
        precondition(!LauncherUpdatePolicy.isAnnounced(version: "0.3.11", lastAnnounced: "0.3.10"))

        // 「检查频率」→ 定时器间隔：0 或负数（旧偏好里的残留）必须钳到最小 1 小时，
        // 否则 Timer 拿到非正间隔会连续空转。
        precondition(AutoUpdateSchedule.intervalSeconds(hours: 6) == 21600)
        precondition(AutoUpdateSchedule.intervalSeconds(hours: 0) == 3600)
        precondition(AutoUpdateSchedule.intervalSeconds(hours: -3) == 3600)

        let manifestURL = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("dhl-update-manifest-\(ProcessInfo.processInfo.processIdentifier).json")
        let manifest = "{\"tag_name\":\"v9.9.9\",\"name\":\"Deepseek Harness Launcher v9.9.9\",\"body\":\"test\",\"published_at\":\"2026-09-01T00:00:00Z\",\"assets\":[{\"name\":\"Deepseek.Harness.Launcher.dmg\",\"browser_download_url\":\"file:///tmp/Deepseek%20Harness%20Launcher.dmg\"}]}"
        try! manifest.data(using: .utf8)!.write(to: manifestURL)

        var completed = false
        UpdateService(releasesURL: manifestURL).check(currentVersion: "0.1.0") { result in
            if case .available(let update) = result {
                precondition(update.version == "9.9.9")
            } else {
                preconditionFailure("expected available update")
            }
            completed = true
        }
        let deadline = Date().addingTimeInterval(5)
        while !completed && Date() < deadline {
            RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.05))
        }
        precondition(completed)

        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HTTPStatusProtocol.self]
        HTTPStatusProtocol.statusCode = 404
        HTTPStatusProtocol.body = Data()
        HTTPStatusProtocol.atomBody = Data()
        completed = false
        UpdateService(
            releasesURL: URL(string: "https://api.github.test/releases/latest")!,
            session: URLSession(configuration: configuration)
        ).check(currentVersion: "0.1.0") { result in
            guard case .noPublishedRelease = result else {
                preconditionFailure("expected no published release")
            }
            completed = true
        }
        let unavailableDeadline = Date().addingTimeInterval(5)
        while !completed && Date() < unavailableDeadline {
            RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.05))
        }
        precondition(completed)

        HTTPStatusProtocol.statusCode = 403
        HTTPStatusProtocol.body = Data()
        HTTPStatusProtocol.atomBody = Data("<?xml version=\"1.0\"?><feed><entry><title>v9.9.9</title><link href=\"https://github.com/sljdxde/deepseek-harness-launcher/releases/tag/v9.9.9\" /></entry></feed>".utf8)
        completed = false
        UpdateService(
            releasesURL: URL(string: "https://api.github.test/releases/latest")!,
            feedURL: URL(string: "https://github.test/releases.atom")!,
            session: URLSession(configuration: configuration)
        ).check(currentVersion: "0.1.0") { result in
            guard case .available(let update) = result, update.version == "9.9.9" else {
                preconditionFailure("expected Atom fallback update")
            }
            precondition(update.dmgURL.contains("Deepseek.Harness.Launcher.dmg"))
            completed = true
        }
        let fallbackDeadline = Date().addingTimeInterval(5)
        while !completed && Date() < fallbackDeadline {
            RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.05))
        }
        precondition(completed)

        // 备用源的 feed 按发布时间**倒序**：最新在最前，最旧在最后。历史实现让每个
        // entry 覆盖前一个，于是取到最旧的 v0.3.5-1.2-SNAPSHOT，比当前版本还旧，
        // 更新检查永远报「已是最新」——真实事故（GitHub API 限流时必现）。
        // 这里用真实的条目顺序，断言取到的是版本号最大的那个。
        func entry(_ tag: String, _ title: String) -> String {
            "<entry><title>\(title)</title><link href=\"https://github.com/sljdxde/deepseek-harness-launcher/releases/tag/\(tag)\" /></entry>"
        }
        let descendingFeed = "<?xml version=\"1.0\"?><feed>"
            + entry("v0.4.2", "Deepseek Harness Launcher v0.4.2")
            + entry("v0.4.1", "Deepseek Harness Launcher v0.4.1")
            + entry("v0.4.0", "Deepseek Harness Launcher v0.4.0")
            + entry("v0.3.5", "Deepseek Harness Launcher v0.3.5")
            + entry("v0.3.5-1.2-SNAPSHOT", "Deepseek Harness Launcher v0.3.5-1.2-SNAPSHOT")
            + "</feed>"
        HTTPStatusProtocol.atomBody = Data(descendingFeed.utf8)
        completed = false
        UpdateService(
            releasesURL: URL(string: "https://api.github.test/releases/latest")!,
            feedURL: URL(string: "https://github.test/releases.atom")!,
            session: URLSession(configuration: configuration)
        ).check(currentVersion: "0.4.1") { result in
            guard case .available(let update) = result else {
                preconditionFailure("倒序 feed 必须取到最新版 v0.4.2，实际 \(result)")
            }
            precondition(update.version == "0.4.2", "取到的是 \(update.version)，不是版本号最大的 v0.4.2")
            precondition(update.dmgURL.contains("/v0.4.2/"), "DMG 地址必须指向 v0.4.2：\(update.dmgURL)")
            completed = true
        }
        let orderDeadline = Date().addingTimeInterval(5)
        while !completed && Date() < orderDeadline {
            RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.05))
        }
        precondition(completed)

        // 中间版本比当前新、末尾更旧：仍然必须取到最新的那个，不能因为末尾更旧就
        // 判定「已是最新」。
        HTTPStatusProtocol.atomBody = Data(("<?xml version=\"1.0\"?><feed>"
            + entry("v0.5.0", "Deepseek Harness Launcher v0.5.0")
            + entry("v0.4.9", "Deepseek Harness Launcher v0.4.9")
            + "</feed>").utf8)
        completed = false
        UpdateService(
            releasesURL: URL(string: "https://api.github.test/releases/latest")!,
            feedURL: URL(string: "https://github.test/releases.atom")!,
            session: URLSession(configuration: configuration)
        ).check(currentVersion: "0.4.1") { result in
            guard case .available(let update) = result, update.version == "0.5.0" else {
                preconditionFailure("应取版本号最大的 v0.5.0，实际 \(result)")
            }
            completed = true
        }
        let maxDeadline = Date().addingTimeInterval(5)
        while !completed && Date() < maxDeadline {
            RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.05))
        }
        precondition(completed)
        print("update support checks passed")
    }
}
