import Foundation
import Darwin

struct UpdateManifest: Codable {
    let version: String
    let dmgURL: String
    let notes: String?
    let publishedAt: String?
}

struct UpdateDownloadProgress: Equatable {
    let bytesWritten: Int64
    let totalBytes: Int64?

    var fraction: Double? {
        guard let totalBytes, totalBytes > 0 else { return nil }
        return min(1, max(0, Double(bytesWritten) / Double(totalBytes)))
    }
}

enum UpdateCheckResult {
    case noPublishedRelease
    case current
    case available(UpdateManifest)
    case failed(String)
}

/// Version forms follow AGENTS.md: official releases are `x.y.z`, test
/// submissions are `x.y.z-a.b`, and in-development builds are
/// `x.y.z-a.b-SNAPSHOT`. Ranking within one base version: SNAPSHOT build <
/// its submission < official release; test suffixes compare numerically
/// component by component; the base `x.y.z` always dominates the suffix. A
/// development or submission build is therefore never prompted to "update"
/// onto an older official version. Unparsable numeric components fall back
/// to 0, as before.
func compareVersions(_ lhs: String, _ rhs: String) -> ComparisonResult {
    let left = parseVersion(lhs)
    let right = parseVersion(rhs)
    for index in 0..<max(left.base.count, right.base.count) {
        let l = index < left.base.count ? left.base[index] : 0
        let r = index < right.base.count ? right.base[index] : 0
        if l < r { return .orderedAscending }
        if l > r { return .orderedDescending }
    }
    switch (left.testSuffix, right.testSuffix) {
    case (nil, .some):
        return .orderedDescending
    case (.some, nil):
        return .orderedAscending
    case (.some(let l), .some(let r)):
        for index in 0..<max(l.count, r.count) {
            let a = index < l.count ? l[index] : 0
            let b = index < r.count ? r[index] : 0
            if a < b { return .orderedAscending }
            if a > b { return .orderedDescending }
        }
        if left.isSnapshot != right.isSnapshot {
            return left.isSnapshot ? .orderedAscending : .orderedDescending
        }
    default:
        break
    }
    // 后缀与正式态一致、仅 SNAPSHOT 标记不同时（裸 x.y.z-SNAPSHOT 的兜底）。
    if left.isSnapshot != right.isSnapshot {
        return left.isSnapshot ? .orderedAscending : .orderedDescending
    }
    return .orderedSame
}

private struct ParsedVersion {
    let base: [Int]
    let testSuffix: [Int]?
    let isSnapshot: Bool
}

private func parseVersion(_ value: String) -> ParsedVersion {
    var base: [Int] = []
    var suffix: [Int]?
    var isSnapshot = false
    for token in value.split(separator: "-") {
        let components = token.split(separator: ".").map { Int($0) }
        if base.isEmpty && components.allSatisfy({ $0 != nil }) {
            base = components.map { $0! }
        } else if token == "SNAPSHOT" || components.contains(nil) {
            // 任何文本性后缀（SNAPSHOT / rc.2 / beta）都排在同 base 正式版之前。
            isSnapshot = true
        } else {
            suffix = components.map { $0! }
        }
    }
    return ParsedVersion(base: base, testSuffix: suffix, isSnapshot: isSnapshot)
}

/// 启动器自更新的「跳过此版本」口径，与 dsh 那条链路（`DSHUpdatePlanner`）对称：
/// 跳过的版本不再进菜单标题、也不亮菜单栏角标；手动点菜单仍然弹窗（弹窗里可以
/// 「取消跳过此版本」），所以跳过只是让它安静，不是让它消失。
enum LauncherUpdatePolicy {
    /// 按版本比较（不是字符串比较）：`v0.3.10` 与 `0.3.10` 视为同一版本。
    static func isSkipped(version: String, skipped: String?) -> Bool {
        guard let skipped, !skipped.isEmpty else { return false }
        return compareVersions(normalize(skipped), normalize(version)) == .orderedSame
    }

    /// 这次检查结果要不要写进菜单标题与菜单栏角标。
    static func shouldAnnounce(version: String, skipped: String?) -> Bool {
        !isSkipped(version: version, skipped: skipped)
    }

    /// 「跳过此版本」的账什么时候作废：真的换成 ≥ 跳过版本之后才清。`downloadUpdate`
    /// 曾经在安装脚本动手之前就清空，hdiutil 或安装失败时版本没换成、跳过决定却丢了，
    /// 下一次检查又把刚被忽略的版本亮成角标——判断必须落在「已装版本」上。
    static func shouldClearSkip(currentVersion: String, skipped: String?) -> Bool {
        guard let skipped, !skipped.isEmpty else { return false }
        return compareVersions(normalize(currentVersion), normalize(skipped)) != .orderedAscending
    }

    /// 这个版本是否已经弹过提示：后台自动检查同一版本只提示一次（之后只保留
    /// 菜单行与角标，手动点菜单仍会弹窗），避免每轮检查都弹窗打断用户。
    /// 比较按版本语义走，`v` 前缀与位数写法差异不影响判断。
    static func isAnnounced(version: String, lastAnnounced: String?) -> Bool {
        guard let lastAnnounced, !lastAnnounced.isEmpty else { return false }
        return compareVersions(normalize(lastAnnounced), normalize(version)) == .orderedSame
    }

    /// Release tag 有的带 `v` 前缀、有的不带；比较前统一去掉，免得同一个版本因为写法
    /// 不同而绕过「跳过」记录（compareVersions 只认数字，带前缀会被当成别的版本）。
    private static func normalize(_ version: String) -> String {
        if version.hasPrefix("v") || version.hasPrefix("V") { return String(version.dropFirst()) }
        return version
    }
}

/// 启动器更新那一行菜单的文案。四个检查结果（有更新 / 已最新 / 暂无发布 / 检查失败）
/// 都走这里：标题必须由 `pendingUpdate` 推出来，否则失败分支就会出现「菜单行说没有
/// 更新、角标和 tooltip 还在说可更新」的两套口径。
enum LauncherMenuTitle {
    static let idle = "检测启动器（DHL）更新"

    /// `pendingVersion` 是「上次已知可用的更新」。没版本时回普通文案，有版本时统一
    /// 去掉可能存在的 `v` 前缀再加回去（Release tag 带的 `v` 不会变成 `vv`）。
    static func launcherUpdate(pendingVersion: String?) -> String {
        guard let version = pendingVersion, !version.isEmpty else { return idle }
        let normalized = version.hasPrefix("v") || version.hasPrefix("V") ? String(version.dropFirst()) : version
        return "更新可用：v\(normalized)"
    }
}

/// 「检查频率」换算成定时器间隔。设置里存的可能是历史遗留的 0 或负数（旧版本允许
/// 关掉后台检查），Timer 拿到非正间隔会连续空转，所以这里统一钳到最小 1 小时——
/// 与 `LauncherSettings.updateIntervalHours` 的下限同口径，两处只留这一个公式。
enum AutoUpdateSchedule {
    static let minimumHours: Double = 1

    static func intervalSeconds(hours: Double) -> TimeInterval {
        max(hours, minimumHours) * 3600
    }
}

final class LauncherSettings {
    static let shared = LauncherSettings()
    private let defaults = UserDefaults.standard

    private init() {
        defaults.register(defaults: [
            "autoCheckPluginUpdates": true,
            "updateIntervalHours": 6.0,
            "openBrowserOnReady": true,
            "embeddedHarnessWindow": true,
            "webKitCompatibilityMode": true,
            "launchAtLogin": false,
            "globalHotKeyEnabled": true,
            "globalHotKeyModifiers": 0x1800,
            "globalHotKeyKeyCode": 2,
            "globalHotKeyDisplay": "⌃⌥D"
        ])
    }

    /// 后台检查周期（小时，默认 6，最小 1）。启动器自更新与 dsh 更新共用这一项，
    /// 检查本身常开：只提示、从不静默安装，所以没有「要不要自动检查」的开关。
    var updateIntervalHours: Double {
        get { max(defaults.double(forKey: "updateIntervalHours"), 1) }
        set { defaults.set(max(newValue, 1), forKey: "updateIntervalHours") }
    }

    /// 后台自动检测已安装插件的新版本（默认开）。关闭只影响后台检测，
    /// 插件管理面板里的手动「检查更新」仍然可用。
    var autoCheckPluginUpdates: Bool {
        get { defaults.bool(forKey: "autoCheckPluginUpdates") }
        set { defaults.set(newValue, forKey: "autoCheckPluginUpdates") }
    }

    var openBrowserOnReady: Bool {
        get { defaults.bool(forKey: "openBrowserOnReady") }
        set { defaults.set(newValue, forKey: "openBrowserOnReady") }
    }

    /// 用内置窗口（WKWebView）显示 Harness 界面，而不是打开系统浏览器。
    ///
    /// 默认开：浏览器方案在多实例环境里无法精确选中标签页（macOS 只把 AppleScript
    /// 发给最近启动的同 bundle 实例），点「已完成任务」经常退化成「又开一个窗口」。
    /// 关掉它回到旧行为，用于「内置窗口打不开 / 想用浏览器扩展」等回退场景。
    var embeddedHarnessWindow: Bool {
        get {
            // 键不存在时 bool(forKey:) 返回 false，会把老用户直接判成「用浏览器」；
            // 用 object(forKey:) 区分「没设置过」（跟随默认值 true）。
            if defaults.object(forKey: "embeddedHarnessWindow") == nil { return true }
            return defaults.bool(forKey: "embeddedHarnessWindow")
        }
        set { defaults.set(newValue, forKey: "embeddedHarnessWindow") }
    }

    /// 关闭内置 Harness 页面的 JavaScript JIT。
    /// macOS 26.4+ 的 `.maximizeCompatibility` 改走解释执行，绕开 JSC JIT 崩溃；
    /// 代价是 CPU 密集脚本变慢，所以设置里允许关闭。
    var webKitCompatibilityMode: Bool {
        get { defaults.bool(forKey: "webKitCompatibilityMode") }
        set { defaults.set(newValue, forKey: "webKitCompatibilityMode") }
    }

    /// 用户选择「跳过此版本」的 dsh 版本：不再写进菜单标题，也不亮菜单栏角标；
    /// 手动点菜单仍然弹窗，并可以在弹窗里取消跳过。
    var skippedDSHVersion: String? {
        get { defaults.string(forKey: "skippedDSHVersion") }
        set {
            if let newValue, !newValue.isEmpty {
                defaults.set(newValue, forKey: "skippedDSHVersion")
            } else {
                defaults.removeObject(forKey: "skippedDSHVersion")
            }
        }
    }

    /// 用户选择「跳过此版本」的启动器版本（口径同 `skippedDSHVersion`）：菜单行回到
    /// 「检测启动器（DHL）更新」、角标熄灭；手动点菜单仍会弹窗并可取消跳过。
    var skippedLauncherVersion: String? {
        get { defaults.string(forKey: "skippedLauncherVersion") }
        set {
            if let newValue, !newValue.isEmpty {
                defaults.set(newValue, forKey: "skippedLauncherVersion")
            } else {
                defaults.removeObject(forKey: "skippedLauncherVersion")
            }
        }
    }

    /// 上次已弹过提示的启动器版本：后台自动检查同一版本只提示一次（之后只保留
    /// 菜单行与角标），手动点菜单仍会弹窗。与 `skippedLauncherVersion` 各管一件事：
    /// 跳过是「别再提示/亮角标」，这是「已经提示过了，别再重复弹」。
    var lastAnnouncedLauncherVersion: String? {
        get { defaults.string(forKey: "lastAnnouncedLauncherVersion") }
        set {
            if let newValue, !newValue.isEmpty {
                defaults.set(newValue, forKey: "lastAnnouncedLauncherVersion")
            } else {
                defaults.removeObject(forKey: "lastAnnouncedLauncherVersion")
            }
        }
    }

    /// 用户选择「稍后」的 App 自带运行环境版本（bundled dsh）。启动器只在「App
    /// 自带锁文件比已装的新」时问一次；用户说过稍后就不再每次打开都问，菜单里那条
    /// 「更新运行环境到 vX（App 自带）」仍随时可用。装成后自动清空。
    var deferredBundledRuntimeVersion: String? {
        get { defaults.string(forKey: "deferredBundledRuntimeVersion") }
        set {
            if let newValue, !newValue.isEmpty {
                defaults.set(newValue, forKey: "deferredBundledRuntimeVersion")
            } else {
                defaults.removeObject(forKey: "deferredBundledRuntimeVersion")
            }
        }
    }

    var launchAtLogin: Bool {
        get { defaults.bool(forKey: "launchAtLogin") }
        set { defaults.set(newValue, forKey: "launchAtLogin") }
    }

    var globalHotKeyEnabled: Bool {
        get { defaults.bool(forKey: "globalHotKeyEnabled") }
        set { defaults.set(newValue, forKey: "globalHotKeyEnabled") }
    }

    var globalHotKeyModifiers: UInt32 {
        get { UInt32(defaults.integer(forKey: "globalHotKeyModifiers")) }
        set { defaults.set(Int(newValue), forKey: "globalHotKeyModifiers") }
    }

    var globalHotKeyKeyCode: UInt32 {
        get { UInt32(defaults.integer(forKey: "globalHotKeyKeyCode")) }
        set { defaults.set(Int(newValue), forKey: "globalHotKeyKeyCode") }
    }

    var globalHotKeyDisplay: String {
        get { defaults.string(forKey: "globalHotKeyDisplay") ?? "⌃⌥D" }
        set { defaults.set(newValue, forKey: "globalHotKeyDisplay") }
    }
}

enum LoginItemManager {
    private static let label = "com.local.dhl-launcher"

    static func setEnabled(_ enabled: Bool, appURL: URL = Bundle.main.bundleURL) throws {
        let agents = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/LaunchAgents", isDirectory: true)
        let plistURL = agents.appendingPathComponent("\(label).plist")
        if enabled {
            try FileManager.default.createDirectory(at: agents, withIntermediateDirectories: true)
            let payload: [String: Any] = [
                "Label": label,
                "ProgramArguments": ["/usr/bin/open", "-a", appURL.path],
                "RunAtLoad": true,
                "ProcessType": "Interactive"
            ]
            let data = try PropertyListSerialization.data(fromPropertyList: payload, format: .xml, options: 0)
            try data.write(to: plistURL, options: .atomic)
            bootstrap(plistURL)
        } else {
            bootout(plistURL)
            try? FileManager.default.removeItem(at: plistURL)
        }
    }

    private static func bootstrap(_ plistURL: URL) {
        runLaunchctl(["bootstrap", "gui/\(getuid())", plistURL.path])
    }

    private static func bootout(_ plistURL: URL) {
        runLaunchctl(["bootout", "gui/\(getuid())", plistURL.path])
    }

    private static func runLaunchctl(_ arguments: [String]) {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        task.arguments = arguments
        try? task.run()
        task.waitUntilExit()
    }
}

final class UpdateService {
    static let repository = "sljdxde/deepseek-harness-launcher"
    // GitHub release assets cannot contain spaces; they are stored as dots.
    static let dmgAssetName = "Deepseek.Harness.Launcher.dmg"
    static let releasesPageURL = URL(string: "https://github.com/\(repository)/releases")!
    static let latestReleaseAPIURL = URL(string: "https://api.github.com/repos/\(repository)/releases/latest")!
    static let releasesFeedURL = URL(string: "https://github.com/\(repository)/releases.atom")!

    private struct GitHubRelease: Decodable {
        let tagName: String
        let name: String?
        let body: String?
        let publishedAt: String?
        let assets: [GitHubAsset]

        enum CodingKeys: String, CodingKey {
            case tagName = "tag_name"
            case name
            case body
            case publishedAt = "published_at"
            case assets
        }
    }

    private struct GitHubAsset: Decodable {
        let name: String
        let browserDownloadURL: String

        enum CodingKeys: String, CodingKey {
            case name
            case browserDownloadURL = "browser_download_url"
        }
    }

    /// atom feed 的备用解析器（GitHub API 限流时的唯一来源）。
    ///
    /// **不能取「最后一个」entry**：feed 按发布时间倒序，最后一条是最旧的
    /// release。历史实现让每个 entry 都覆盖 `latestTag`，结果取到
    /// `v0.3.5-1.2-SNAPSHOT`——比当前版本还旧，于是更新检查永远报「已是最新」，
    /// 用户看到的就是「检测不到新版本」。这里按版本号取最大值，与 feed 顺序无关。
    final class AtomReleaseParser: NSObject, XMLParserDelegate {
        private var currentText = ""
        private var insideEntry = false
        /// 当前 entry 解析出的 tag / title，遇到 `</entry>` 时提交。
        private var entryTag: String?
        private var entryTitle: String?
        /// 已提交的候选，按版本号比较后保留最大者。
        private(set) var bestTag: String?
        private(set) var bestTitle: String?

        func parse(_ data: Data) -> (tag: String, title: String?)? {
            let parser = XMLParser(data: data)
            parser.delegate = self
            guard parser.parse(), let bestTag else { return nil }
            return (bestTag, bestTitle)
        }

        func parser(_ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?, qualifiedName qName: String?, attributes attributeDict: [String : String] = [:]) {
            currentText = ""
            if elementName == "entry" {
                insideEntry = true
                entryTag = nil
                entryTitle = nil
                return
            }
            if insideEntry, elementName == "link", let href = attributeDict["href"], href.contains("/releases/tag/") {
                let rawTag = URL(string: href)?.pathComponents.last ?? ""
                let tag = rawTag.removingPercentEncoding ?? rawTag
                if !tag.isEmpty { entryTag = tag }
            }
        }

        func parser(_ parser: XMLParser, foundCharacters string: String) {
            currentText += string
        }

        func parser(_ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?, qualifiedName qName: String?) {
            if insideEntry, elementName == "title" {
                let value = currentText.trimmingCharacters(in: .whitespacesAndNewlines)
                if !value.isEmpty { entryTitle = value }
            }
            if elementName == "entry" {
                insideEntry = false
                commitEntry()
            }
            currentText = ""
        }

        /// 把一个 entry 的 tag 与已选出的最优 tag 比较，取版本号更大的那个。
        private func commitEntry() {
            guard let tag = entryTag else { return }
            let candidate = tag.trimmingCharacters(in: CharacterSet(charactersIn: "vV "))
            guard !candidate.isEmpty else { return }
            if let current = bestTag {
                let currentVersion = current.trimmingCharacters(in: CharacterSet(charactersIn: "vV "))
                if compareVersions(candidate, currentVersion) != .orderedDescending { return }
            }
            bestTag = tag
            bestTitle = entryTitle
        }
    }

    private let session: URLSession
    private let releasesURL: URL
    private let feedURL: URL
    private var activeDownload: DownloadDelegate?

    private final class DownloadDelegate: NSObject, URLSessionDownloadDelegate {
        let destination: URL
        let onProgress: (UpdateDownloadProgress) -> Void
        let completion: (Result<URL, Error>) -> Void
        var session: URLSession?
        private var didFinish = false

        init(
            destination: URL,
            onProgress: @escaping (UpdateDownloadProgress) -> Void,
            completion: @escaping (Result<URL, Error>) -> Void
        ) {
            self.destination = destination
            self.onProgress = onProgress
            self.completion = completion
        }

        func start(url: URL) {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.timeoutIntervalForRequest = 30
            configuration.timeoutIntervalForResource = 60 * 60
            let session = URLSession(configuration: configuration, delegate: self, delegateQueue: .main)
            self.session = session
            session.downloadTask(with: url).resume()
        }

        func urlSession(
            _ session: URLSession,
            downloadTask: URLSessionDownloadTask,
            didWriteData bytesWritten: Int64,
            totalBytesWritten: Int64,
            totalBytesExpectedToWrite: Int64
        ) {
            let total = totalBytesExpectedToWrite > 0 ? totalBytesExpectedToWrite : nil
            onProgress(UpdateDownloadProgress(bytesWritten: totalBytesWritten, totalBytes: total))
        }

        func urlSession(
            _ session: URLSession,
            downloadTask: URLSessionDownloadTask,
            didFinishDownloadingTo location: URL
        ) {
            do {
                try copyReplacing(source: location, destination: destination)
                let bytes = (try? FileManager.default.attributesOfItem(atPath: destination.path)[.size] as? NSNumber)?.int64Value ?? 0
                onProgress(UpdateDownloadProgress(bytesWritten: bytes, totalBytes: bytes > 0 ? bytes : nil))
                finish(.success(destination))
            } catch {
                finish(.failure(error))
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            if let error { finish(.failure(error)) }
        }

        private func finish(_ result: Result<URL, Error>) {
            guard !didFinish else { return }
            didFinish = true
            session?.invalidateAndCancel()
            completion(result)
        }

        private func copyReplacing(source: URL, destination: URL) throws {
            if FileManager.default.fileExists(atPath: destination.path) {
                try FileManager.default.removeItem(at: destination)
            }
            try FileManager.default.copyItem(at: source, to: destination)
        }
    }

    init(
        releasesURL: URL = UpdateService.latestReleaseAPIURL,
        feedURL: URL = UpdateService.releasesFeedURL,
        session: URLSession? = nil
    ) {
        if let session {
            self.session = session
        } else {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.timeoutIntervalForRequest = 15
            configuration.timeoutIntervalForResource = 60
            self.session = URLSession(configuration: configuration)
        }
        self.releasesURL = releasesURL
        self.feedURL = feedURL
    }

    func check(currentVersion: String, completion: @escaping (UpdateCheckResult) -> Void) {
        guard let scheme = releasesURL.scheme?.lowercased(), ["http", "https", "file"].contains(scheme) else {
            DispatchQueue.main.async { completion(.failed("GitHub Releases 地址无效")) }
            return
        }

        if scheme == "file" {
            DispatchQueue.global(qos: .utility).async {
                do {
                    let data = try Data(contentsOf: self.releasesURL)
                    self.finishGitHubCheck(data: data, currentVersion: currentVersion, completion: completion)
                } catch { DispatchQueue.main.async { completion(.failed(error.localizedDescription)) } }
            }
            return
        }

        var request = URLRequest(url: releasesURL)
        request.setValue("Deepseek Harness Launcher", forHTTPHeaderField: "User-Agent")
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.cachePolicy = .reloadIgnoringLocalCacheData
        session.dataTask(with: request) { data, response, error in
            if let error { DispatchQueue.main.async { completion(.failed(error.localizedDescription)) }; return }
            guard let http = response as? HTTPURLResponse else {
                DispatchQueue.main.async { completion(.failed("GitHub Releases 返回了无效响应")) }
                return
            }
            if http.statusCode == 404 {
                DispatchQueue.main.async { completion(.noPublishedRelease) }
                return
            }
            if http.statusCode == 403 {
                self.checkAtomFeed(currentVersion: currentVersion, completion: completion)
                return
            }
            guard (200..<300).contains(http.statusCode), let data else {
                let message = "GitHub Releases 请求失败（HTTP \(http.statusCode)）"
                DispatchQueue.main.async { completion(.failed(message)) }
                return
            }
            self.finishGitHubCheck(data: data, currentVersion: currentVersion, completion: completion)
        }.resume()
    }

    private func checkAtomFeed(currentVersion: String, completion: @escaping (UpdateCheckResult) -> Void) {
        loadData(from: feedURL) { result in
            switch result {
            case .failure:
                DispatchQueue.main.async { completion(.failed("GitHub Releases 暂时无法访问（API 限流且备用源不可用）")) }
            case .success(let data):
                guard let release = AtomReleaseParser().parse(data) else {
                    DispatchQueue.main.async { completion(.noPublishedRelease) }
                    return
                }
                let version = release.tag.trimmingCharacters(in: CharacterSet(charactersIn: "vV "))
                guard !version.isEmpty else {
                    DispatchQueue.main.async { completion(.failed("GitHub Release 缺少版本号")) }
                    return
                }
                let dmgURL = "https://github.com/\(Self.repository)/releases/download/\(release.tag)/\(Self.dmgAssetName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? Self.dmgAssetName)"
                let manifest = UpdateManifest(version: version, dmgURL: dmgURL, notes: release.title, publishedAt: nil)
                let result: UpdateCheckResult = compareVersions(currentVersion, version) == .orderedAscending ? .available(manifest) : .current
                DispatchQueue.main.async { completion(result) }
            }
        }
    }

    private func loadData(from url: URL, completion: @escaping (Result<Data, Error>) -> Void) {
        if url.scheme?.lowercased() == "file" {
            DispatchQueue.global(qos: .utility).async {
                completion(Result { try Data(contentsOf: url) })
            }
            return
        }
        var request = URLRequest(url: url)
        request.setValue("Deepseek Harness Launcher", forHTTPHeaderField: "User-Agent")
        request.setValue("application/atom+xml, application/xml;q=0.9, */*;q=0.8", forHTTPHeaderField: "Accept")
        request.cachePolicy = .reloadIgnoringLocalCacheData
        session.dataTask(with: request) { data, response, error in
            if let error { completion(.failure(error)); return }
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode), let data else {
                completion(.failure(UpdateError.invalidResponse)); return
            }
            completion(.success(data))
        }.resume()
    }

    func download(
        _ manifest: UpdateManifest,
        onProgress: @escaping (UpdateDownloadProgress) -> Void = { _ in },
        completion: @escaping (Result<URL, Error>) -> Void
    ) {
        guard let url = URL(string: manifest.dmgURL), ["http", "https", "file"].contains(url.scheme?.lowercased() ?? "") else {
            DispatchQueue.main.async { completion(.failure(UpdateError.invalidDownloadURL)) }
            return
        }
        let destination = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Downloads", isDirectory: true)
            .appendingPathComponent("Deepseek Harness Launcher-\(manifest.version).dmg")
        try? FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)

        if url.scheme?.lowercased() == "file" {
            do {
                let bytes = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.int64Value ?? 0
                onProgress(UpdateDownloadProgress(bytesWritten: 0, totalBytes: bytes > 0 ? bytes : nil))
                try copyReplacing(source: url, destination: destination)
                onProgress(UpdateDownloadProgress(bytesWritten: bytes, totalBytes: bytes > 0 ? bytes : nil))
                DispatchQueue.main.async { completion(.success(destination)) }
            } catch { DispatchQueue.main.async { completion(.failure(error)) } }
            return
        }

        let delegate = DownloadDelegate(destination: destination, onProgress: onProgress) { [weak self] result in
            self?.activeDownload = nil
            completion(result)
        }
        activeDownload = delegate
        delegate.start(url: url)
    }

    private func finishGitHubCheck(data: Data, currentVersion: String, completion: @escaping (UpdateCheckResult) -> Void) {
        do {
            let release = try JSONDecoder().decode(GitHubRelease.self, from: data)
            let version = release.tagName.trimmingCharacters(in: CharacterSet(charactersIn: "vV "))
            guard !version.isEmpty else {
                DispatchQueue.main.async { completion(.failed("GitHub Release 缺少版本号")) }
                return
            }
            guard let asset = release.assets.first(where: { $0.name.caseInsensitiveCompare(Self.dmgAssetName) == .orderedSame }) else {
                DispatchQueue.main.async { completion(.failed("GitHub Release 未包含 \(Self.dmgAssetName)")) }
                return
            }
            let manifest = UpdateManifest(
                version: version,
                dmgURL: asset.browserDownloadURL,
                notes: release.body?.isEmpty == false ? release.body : release.name,
                publishedAt: release.publishedAt
            )
            let result: UpdateCheckResult = compareVersions(currentVersion, manifest.version) == .orderedAscending ? .available(manifest) : .current
            DispatchQueue.main.async { completion(result) }
        } catch { DispatchQueue.main.async { completion(.failed("GitHub Release 数据格式无效")) } }
    }

    private func copyReplacing(source: URL, destination: URL) throws {
        if FileManager.default.fileExists(atPath: destination.path) { try FileManager.default.removeItem(at: destination) }
        try FileManager.default.copyItem(at: source, to: destination)
    }
}

enum UpdateError: LocalizedError {
    case invalidDownloadURL
    case missingDownload
    case invalidResponse

    var errorDescription: String? {
        switch self {
        case .invalidDownloadURL: return "更新包地址无效"
        case .missingDownload: return "未收到更新包"
        case .invalidResponse: return "GitHub Releases 返回了无效响应"
        }
    }
}
