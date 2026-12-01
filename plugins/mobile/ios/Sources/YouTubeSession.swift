import Foundation
import SafariServices
import Tauri
import UIKit
import WebKit

struct YouTubeSessionArgs: Decodable {
  let action: String
  let videoId: String?
  let url: String?
  let cookieHeader: String
  let proxy: String
  let script: String
  let destination: String?
  let requestId: String?
}

final class YouTubeSession: NSObject, WKScriptMessageHandler, WKNavigationDelegate, URLSessionTaskDelegate {
  private weak var host: UIViewController?
  private var browser: WKWebView?
  private var pending: Invoke?
  private var arguments: YouTubeSessionArgs?
  private var network: URLSession?
  private var requests: [Int: URLSessionDataTask] = [:]
  private var watchdog: DispatchWorkItem?
  private var loaded = false
  private var activeProxy: String?
  private var diagnosticEvents: [[String: Any]] = []
  private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
  private var audioFile: FileHandle?
  private var audioBytes = 0
  private var awakeReasons = Set<String>()
  private var previousIdleTimerState: Bool?
  private let nonce = UUID().uuidString

  func execute(_ invoke: Invoke, args: YouTubeSessionArgs, host: UIViewController?) {
    if args.action == "workBegin" || args.action == "workEnd" {
      guard let identifier = args.requestId else { invoke.reject("YouTube 访问任务正在进行"); return }
      keepAwake(identifier, active: args.action == "workBegin")
      invoke.resolve(["updated": true])
      return
    }
    if args.action == "cancel" {
      if arguments?.requestId == args.requestId && args.requestId != nil {
        fail("已取消", reset: true)
      }
      invoke.resolve(["cancelled": true])
      return
    }
    if args.action == "clear" {
      if pending != nil { fail("YouTube 会话已移除", reset: true) }
      else { resetBrowser() }
      activeProxy = nil
      invoke.resolve(["cleared": true])
      return
    }
    if args.action == "settings" {
      guard let bundle = Bundle.main.bundleIdentifier else { invoke.reject("无法识别 Safari 扩展"); return }
      if #available(iOS 26.2, *) {
        SFSafariSettings.openExtensionsSettings(forIdentifiers: [bundle + ".youtube-session"]) { error in
          if error != nil { invoke.reject("无法打开 Safari 扩展设置，请在系统设置中启用 SubCast YouTube") }
          else { invoke.resolve(["opened": true]) }
        }
      } else {
        invoke.reject("请在系统设置 → Safari → 扩展中启用 SubCast YouTube")
      }
      return
    }
    guard pending == nil else { invoke.reject("YouTube 访问任务正在进行"); return }
    guard let host else { invoke.reject("YouTube 访问界面不可用"); return }
    self.host = host
    pending = invoke
    arguments = args
    diagnosticEvents = []
    backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "SubCast YouTube") { [weak self] in
      self?.fail("YouTube 后台任务已到期，请保持应用打开后重试", reset: true)
    }
    keepAwake("youtube.request", active: true)
    record("execute", ["action": args.action, "connected": !args.cookieHeader.isEmpty, "applicationState": UIApplication.shared.applicationState.rawValue])
    if args.action == "download" {
      guard let path = args.destination else { fail("YouTube 音频保存路径缺失"); return }
      let requested = URL(fileURLWithPath: path).standardizedFileURL
      let parent = requested.deletingLastPathComponent().resolvingSymlinksInPath()
      let url = parent.appendingPathComponent(requested.lastPathComponent).resolvingSymlinksInPath()
      let home = URL(fileURLWithPath: NSHomeDirectory()).resolvingSymlinksInPath().path
      let normalized = url.path.hasPrefix("/private/") ? String(url.path.dropFirst(8)) : url.path
      let normalizedHome = home.hasPrefix("/private/") ? String(home.dropFirst(8)) : home
      let withinHome = normalized.hasPrefix(normalizedHome + "/")
      var parentIsDirectory: ObjCBool = false
      let parentExists = FileManager.default.fileExists(atPath: parent.path, isDirectory: &parentIsDirectory) && parentIsDirectory.boolValue
      record("audio_path", ["withinHome": withinHome, "parentExists": parentExists])
      guard withinHome, parentExists else { fail("YouTube 音频保存路径无效"); return }
      guard FileManager.default.createFile(atPath: url.path, contents: nil),
            let handle = FileHandle(forWritingAtPath: url.path) else {
        fail("YouTube 音频文件无法创建"); return
      }
      audioFile = handle
      audioBytes = 0
    }
    NSLog("[SubCast YouTube] action=%@ connected=%@", args.action, args.cookieHeader.isEmpty ? "false" : "true")
    let timeout = DispatchWorkItem { [weak self] in self?.fail("YouTube 访问超时，请检查网络或代理", reset: true) }
    watchdog = timeout
    DispatchQueue.main.asyncAfter(deadline: .now() + (args.action == "download" ? 900 : 75), execute: timeout)
    if activeProxy != args.proxy {
      resetBrowser()
      activeProxy = args.proxy
    }
    do {
      if browser == nil { try prepare(args) }
      if loaded { run() }
    } catch {
      fail("YouTube 代理配置无效", reset: true)
    }
  }

  private func prepare(_ args: YouTubeSessionArgs) throws {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    configuration.userContentController.add(self, name: "subcastYouTube")
    let browser = WKWebView(frame: host?.view.bounds ?? .zero, configuration: configuration)
    browser.navigationDelegate = self
    browser.isUserInteractionEnabled = false
    browser.accessibilityElementsHidden = true
    browser.alpha = 0.01
    host?.view.insertSubview(browser, at: 0)
    self.browser = browser
    let settings = URLSessionConfiguration.ephemeral
    settings.httpCookieStorage = nil
    settings.httpShouldSetCookies = false
    settings.timeoutIntervalForRequest = 25
    settings.timeoutIntervalForResource = 900
    settings.connectionProxyDictionary = try proxySettings(args.proxy)
    network = URLSession(configuration: settings, delegate: self, delegateQueue: .main)
    browser.loadHTMLString("<!doctype html><html><head><meta charset=\"utf-8\"></head><body></body></html>", baseURL: URL(string: "https://www.youtube.com/"))
  }

  private func proxySettings(_ value: String) throws -> [AnyHashable: Any]? {
    if value.isEmpty { return nil }
    guard let url = URL(string: value), let host = url.host, let scheme = url.scheme,
          ["http", "https", "socks5", "socks5h"].contains(scheme) else {
      throw NSError(domain: "SubCastYouTube", code: 1)
    }
    let port = url.port ?? (scheme == "https" ? 443 : 8080)
    if scheme.hasPrefix("socks") {
      return ["SOCKSEnable": 1, "SOCKSProxy": host, "SOCKSPort": port]
    }
    var settings: [AnyHashable: Any] = [
      "HTTPEnable": 1, "HTTPProxy": host, "HTTPPort": port,
      "HTTPSEnable": 1, "HTTPSProxy": host, "HTTPSPort": port,
    ]
    if let user = url.user { settings["ProxyUsername"] = user }
    if let password = url.password { settings["ProxyPassword"] = password }
    return settings
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard let args = arguments else { return }
    webView.evaluateJavaScript("window.__subcastNonce = \(quoted(nonce));\n" + args.script) { [weak self] _, error in
      guard let self else { return }
      if error != nil { self.fail("YouTube 浏览器模块初始化失败", reset: true); return }
      self.loaded = true
      self.run()
    }
  }

  private func run() {
    guard let args = arguments else { return }
    let command: [String: Any] = [
      "action": args.action, "videoId": args.videoId ?? "",
      "url": args.url ?? "", "cookieHeader": args.cookieHeader,
    ]
    browser?.callAsyncJavaScript("window.__subcastYouTubeRun(command)", arguments: ["command": command], in: nil, in: .page) { [weak self] result in
      if case .failure = result { self?.fail("YouTube 浏览器模块执行失败", reset: true) }
    }
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    fail("YouTube 浏览器模块加载失败", reset: true)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    fail("YouTube 浏览器进程终止，请重新检查访问", reset: true)
  }

  private func quoted(_ value: String) -> String {
    let data = try! JSONEncoder().encode(value)
    return String(decoding: data, as: UTF8.self)
  }

  private func record(_ stage: String, _ fields: [String: Any] = [:]) {
    guard diagnosticEvents.count < 200 else { return }
    diagnosticEvents.append(fields.merging([
      "stage": stage, "timestamp": Date().timeIntervalSince1970
    ]) { _, updated in updated })
  }

  private func recordJavaScript(_ body: [String: Any]) {
    var fields: [String: Any] = [:]
    for key in ["phase", "status", "reason", "errorName", "client"] {
      if let value = body[key] as? String,
         value.range(of: "^[A-Za-z_ -]{1,64}$", options: .regularExpression) != nil {
        fields[key] = value
      }
    }
    for key in ["loggedIn", "tracks", "formats", "audioFormats", "directAudio", "cipherAudio", "sabr"] {
      if let value = body[key] as? NSNumber { fields[key] = value }
    }
    record("javascript", fields)
  }

  private func allowed(_ url: URL) -> Bool {
    guard url.scheme == "https", url.user == nil, url.password == nil,
          url.port == nil || url.port == 443 else { return false }
    if url.host == "www.youtube.com" {
      return ["/", "/sw.js_data", "/iframe_api", "/api/timedtext", "/api/jnn/v1/GenerateIT"].contains(url.path)
        || url.path.hasPrefix("/youtubei/v1/") || url.path.hasPrefix("/s/player/")
    }
    if url.host == "youtubei.googleapis.com" { return url.path.hasPrefix("/youtubei/v1/") }
    if url.host?.hasSuffix(".googlevideo.com") == true { return url.path == "/videoplayback" }
    return url.host == "jnn-pa.googleapis.com"
      && ["/$rpc/google.internal.waa.v1.Waa/Create", "/$rpc/google.internal.waa.v1.Waa/GenerateIT"].contains(url.path)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    guard let url = request.url, allowed(url) else { completionHandler(nil); return }
    var request = request
    request.setValue(url.host == "www.youtube.com" ? arguments?.cookieHeader : nil, forHTTPHeaderField: "Cookie")
    completionHandler(request)
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any],
          body["nonce"] as? String == nonce, pending != nil else { return }
    switch body["kind"] as? String {
    case "fetch": fetch(body)
    case "cancel":
      if let id = body["id"] as? Int { requests.removeValue(forKey: id)?.cancel() }
    case "result":
      guard var value = body["value"] as? [String: Any] else { fail("YouTube 响应格式无效"); return }
      if arguments?.action == "download" { value["writtenBytes"] = audioBytes }
      record("completed")
      value["_diagnostics"] = diagnosticEvents
      let invoke = pending
      finish()
      NSLog("[SubCast YouTube] completed")
      invoke?.resolve(value)
    case "error":
      fail(String((body["message"] as? String ?? "YouTube 访问失败").prefix(512)))
    case "diagnostic":
      recordJavaScript(body)
    case "audioChunk":
      saveAudio(body)
    default: fail("YouTube 浏览器消息无效")
    }
  }

  private func fetch(_ body: [String: Any]) {
    guard let id = body["id"] as? Int, let address = body["url"] as? String,
          let url = URL(string: address), allowed(url),
          let method = body["method"] as? String, ["GET", "POST", "HEAD"].contains(method),
          let encoded = body["body"] as? String, let data = Data(base64Encoded: encoded),
          data.count < 1024 * 1024 else { fail("YouTube 请求不在允许范围内"); return }
    var request = URLRequest(url: url)
    request.httpMethod = method
    if !data.isEmpty { request.httpBody = data }
    for (name, value) in body["headers"] as? [String: String] ?? [:] {
      if ["host", "connection", "content-length", "cookie", "accept-encoding"].contains(name.lowercased()) { continue }
      guard !name.contains("\n"), !value.contains("\n"), !value.contains("\r") else {
        fail("YouTube 请求头无效"); return
      }
      request.setValue(value, forHTTPHeaderField: name)
    }
    if url.host == "www.youtube.com", let cookies = arguments?.cookieHeader, !cookies.isEmpty {
      request.setValue(cookies, forHTTPHeaderField: "Cookie")
    }
    if (url.host == "www.youtube.com" && url.path.hasPrefix("/youtubei/v1/"))
      || url.host?.hasSuffix(".googlevideo.com") == true {
      request.setValue("https://www.youtube.com", forHTTPHeaderField: "Origin")
      request.setValue("https://www.youtube.com/", forHTTPHeaderField: "Referer")
      if url.host == "www.youtube.com" {
        request.setValue("https://www.youtube.com", forHTTPHeaderField: "X-Origin")
      }
    }
    record("http_started", [
      "id": id, "path": url.path, "method": method,
      "cookieAttached": request.value(forHTTPHeaderField: "Cookie") != nil,
      "authorizationAttached": request.value(forHTTPHeaderField: "Authorization") != nil,
      "originMatches": request.value(forHTTPHeaderField: "Origin") == "https://www.youtube.com",
      "referrerMatches": request.value(forHTTPHeaderField: "Referer") == "https://www.youtube.com/"
    ])
    let task = network!.dataTask(with: request) { [weak self] data, response, error in
      DispatchQueue.main.async {
        guard let self, self.pending != nil else { return }
        self.requests.removeValue(forKey: id)
        if let error {
          let code = (error as NSError).code
          self.record("http_error", ["id": id, "code": code])
          self.respond(["id": id, "error": "网络请求失败（\(code)）"])
          NSLog("[SubCast YouTube] network code=%ld", code)
          return
        }
        let limit = url.host?.hasSuffix(".googlevideo.com") == true ? 64 * 1024 * 1024 : 8 * 1024 * 1024
        guard let response = response as? HTTPURLResponse, let data, data.count <= limit else {
          self.respond(["id": id, "error": "YouTube 响应过大或格式无效"]); return
        }
        self.record("http_completed", ["id": id, "path": url.path, "statusCode": response.statusCode, "bytes": data.count])
        var headers: [String: String] = [:]
        for (key, value) in response.allHeaderFields {
          let name = String(describing: key)
          if ["set-cookie", "content-encoding"].contains(name.lowercased()) { continue }
          headers[name] = String(describing: value)
        }
        self.respond(["id": id, "status": response.statusCode, "headers": headers, "body": data.base64EncodedString()])
        NSLog("[SubCast YouTube] request=%@ status=%ld", url.path, response.statusCode)
      }
    }
    requests[id] = task
    task.resume()
  }

  private func saveAudio(_ body: [String: Any]) {
    guard let id = body["id"] as? Int, let encoded = body["body"] as? String,
          let data = Data(base64Encoded: encoded), data.count <= 2 * 1024 * 1024,
          let file = audioFile else { fail("YouTube 音频片段无效", reset: true); return }
    do {
      try file.write(contentsOf: data)
      audioBytes += data.count
      browser?.callAsyncJavaScript("window.__subcastSaved(response)",
        arguments: ["response": ["id": id]], in: nil, in: .page) { [weak self] result in
          if case .failure = result { self?.fail("YouTube 音频写入确认失败", reset: true) }
        }
    } catch {
      fail("YouTube 音频写入失败", reset: true)
    }
  }

  private func respond(_ value: [String: Any]) {
    browser?.callAsyncJavaScript("window.__subcastHTTP(response)", arguments: ["response": value], in: nil, in: .page) { [weak self] result in
      if case .failure = result { self?.fail("YouTube 网络响应传递失败", reset: true) }
    }
  }

  private func finish() {
    watchdog?.cancel()
    watchdog = nil
    for task in requests.values { task.cancel() }
    requests.removeAll()
    pending = nil
    arguments = nil
    audioFile?.closeFile()
    audioFile = nil
    keepAwake("youtube.request", active: false)
    if backgroundTask != .invalid {
      let currentTask = backgroundTask
      backgroundTask = .invalid
      UIApplication.shared.endBackgroundTask(currentTask)
    }
  }

  private func fail(_ message: String, reset: Bool = false) {
    let invoke = pending
    let reasons = [
      "YouTube 后台任务已到期，请保持应用打开后重试": "BACKGROUND_EXPIRED",
      "YouTube 浏览器进程终止，请重新检查访问": "WEB_CONTENT_TERMINATED",
      "YouTube 网络响应传递失败": "RESPONSE_BRIDGE_FAILED",
      "YouTube 请求不在允许范围内": "REQUEST_REJECTED",
      "YouTube 浏览器模块加载失败": "WEB_CONTENT_LOAD_FAILED",
      "YouTube 音频保存路径缺失": "AUDIO_PATH_MISSING",
      "YouTube 音频保存路径无效": "AUDIO_PATH_INVALID",
      "YouTube 音频文件无法创建": "AUDIO_CREATE_FAILED",
      "YouTube 音频写入确认失败": "AUDIO_BRIDGE_FAILED",
    ]
    record("failed", [
      "reason": reasons[message] ?? "JAVASCRIPT_FAILURE",
      "applicationState": UIApplication.shared.applicationState.rawValue, "audioBytes": audioBytes,
    ])
    let diagnostics = diagnosticEvents
    finish()
    if reset { resetBrowser() }
    NSLog("[SubCast YouTube] failed=%@", message)
    invoke?.resolve(["_error": message, "_diagnostics": diagnostics])
  }

  private func resetBrowser() {
    browser?.stopLoading()
    browser?.configuration.userContentController.removeScriptMessageHandler(forName: "subcastYouTube")
    browser?.navigationDelegate = nil
    browser?.removeFromSuperview()
    browser = nil
    loaded = false
    network?.invalidateAndCancel()
    network = nil
  }

  private func keepAwake(_ reason: String, active: Bool) {
    if active {
      if awakeReasons.isEmpty {
        previousIdleTimerState = UIApplication.shared.isIdleTimerDisabled
        UIApplication.shared.isIdleTimerDisabled = true
      }
      awakeReasons.insert(reason)
    } else {
      awakeReasons.remove(reason)
      if awakeReasons.isEmpty, let previousIdleTimerState {
        UIApplication.shared.isIdleTimerDisabled = previousIdleTimerState
        self.previousIdleTimerState = nil
      }
    }
  }
}
