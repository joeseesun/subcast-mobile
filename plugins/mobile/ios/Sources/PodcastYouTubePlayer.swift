import Tauri
import UIKit
import WebKit

struct PodcastYouTubeLabels: Decodable {
  let title: String
  let close: String
  let unavailable: String
}

/// The official player is a fallback for videos the direct player cannot open.
final class PodcastYouTubePlayer: UIViewController, WKScriptMessageHandler {
  private let videoID: String
  private let labels: PodcastYouTubeLabels
  private let browser: WKWebView
  private let spinner = UIActivityIndicatorView(style: .medium)
  private let message = UILabel()
  private let identity: String
  private let bridgeNonce = UUID().uuidString
  private var lastTime: Double
  private let cues: [PodcastCue]
  private var finish: ((Double) -> Void)?

  init?(videoID: String, time: Double, labels: PodcastYouTubeLabels, cues: [PodcastCue] = [], finish: @escaping (Double) -> Void) {
    guard let bundle = Bundle.main.bundleIdentifier,
          videoID.range(of: "^[A-Za-z0-9_-]{11}$", options: .regularExpression) != nil else { return nil }
    self.videoID = videoID
    self.labels = labels
    self.cues = cues
    self.lastTime = time.isFinite && time >= 0 && time < Double(Int32.max) ? time : 0
    self.identity = bundle
    self.finish = finish
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.allowsInlineMediaPlayback = true
    config.mediaTypesRequiringUserActionForPlayback = []
    browser = WKWebView(frame: .zero, configuration: config)
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) { nil }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .black
    title = labels.title
    navigationItem.largeTitleDisplayMode = .never
    let dismissal = UIBarButtonItem(barButtonSystemItem: .close, target: self, action: #selector(close))
    dismissal.accessibilityLabel = labels.close
    navigationItem.leftBarButtonItem = dismissal
    browser.configuration.userContentController.add(self, name: "podcastVideo")
    browser.isOpaque = false
    browser.backgroundColor = .black
    browser.scrollView.isScrollEnabled = false
    browser.translatesAutoresizingMaskIntoConstraints = false
    spinner.color = .white
    spinner.translatesAutoresizingMaskIntoConstraints = false
    message.text = labels.unavailable
    message.textColor = .white
    message.textAlignment = .center
    message.numberOfLines = 0
    message.isHidden = true
    message.font = .preferredFont(forTextStyle: .body)
    message.adjustsFontForContentSizeCategory = true
    message.translatesAutoresizingMaskIntoConstraints = false
    for element in [browser, spinner, message] { view.addSubview(element) }
    let area = view.safeAreaLayoutGuide
    NSLayoutConstraint.activate([
      browser.leadingAnchor.constraint(equalTo: area.leadingAnchor),
      browser.trailingAnchor.constraint(equalTo: area.trailingAnchor),
      browser.topAnchor.constraint(equalTo: area.topAnchor),
      browser.bottomAnchor.constraint(equalTo: area.bottomAnchor),
      spinner.centerXAnchor.constraint(equalTo: area.centerXAnchor),
      spinner.centerYAnchor.constraint(equalTo: area.centerYAnchor),
      message.centerXAnchor.constraint(equalTo: area.centerXAnchor),
      message.centerYAnchor.constraint(equalTo: area.centerYAnchor),
      message.leadingAnchor.constraint(greaterThanOrEqualTo: area.leadingAnchor, constant: 24),
      message.trailingAnchor.constraint(lessThanOrEqualTo: area.trailingAnchor, constant: -24),
    ])
    NotificationCenter.default.addObserver(self, selector: #selector(backgrounded), name: UIApplication.didEnterBackgroundNotification, object: nil)
    spinner.startAnimating()
    let origin = "https://\(identity)"
    // The bilingual subtitles ride along: drawn over YouTube's own player, following its clock.
    let cueJSON = (try? String(data: JSONEncoder().encode(cues), encoding: .utf8)) ?? "[]"
    let safeCues = cueJSON.replacingOccurrences(of: "</", with: "<\\/")
      .replacingOccurrences(of: "\u{2028}", with: "\\u2028").replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    browser.loadHTMLString("""
      <!doctype html>
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <meta name="referrer" content="strict-origin-when-cross-origin">
      <style>
        html,body,#player,iframe{width:100%;height:100%;margin:0;background:#000}
        body{position:relative;-webkit-text-size-adjust:100%}
        #cap{position:absolute;left:12px;right:12px;bottom:64px;text-align:center;pointer-events:none;font:600 17px/1.35 -apple-system,"PingFang SC",sans-serif;color:#fff;text-shadow:0 1px 3px #000,0 0 8px rgba(0,0,0,.6)}
        #cap span{display:inline-block;padding:4px 10px;border-radius:8px;background:rgba(0,0,0,.55);margin-top:4px;-webkit-box-decoration-break:clone}
        #cap .o{font-weight:500;font-size:14px;opacity:.88}
        #cap:empty{display:none}
      </style>
      <div id="player"></div>
      <div id="cap"></div>
      <script>
        function post(data) { window.webkit.messageHandlers.podcastVideo.postMessage({ ...data, nonce: "\(bridgeNonce)" }); }
        let player, ready = false, started = false;
        function onYouTubeIframeAPIReady() {
          player = new YT.Player("player", {
            videoId: "\(videoID)",
            playerVars: { playsinline: 1, controls: 1, rel: 0, origin: "\(origin)", start: \(Int(lastTime)) },
            events: {
              onReady: () => { ready = true; post({kind:"ready"}); player.playVideo(); },
              onStateChange: event => { if (event.data === 1) started = true; },
              onError: () => post({kind:"failed"})
            }
          });
        }
        function pausePlayback() { player?.pauseVideo?.(); }
        const CUES = \(safeCues);
        const cap = document.getElementById("cap");
        let shown = -1;
        function cueAt(t) {
          let lo = 0, hi = CUES.length - 1, found = -1;
          while (lo <= hi) { const m = (lo + hi) >> 1; if (CUES[m].s <= t) { found = m; lo = m + 1; } else hi = m - 1; }
          return found >= 0 && t < CUES[found].e ? found : -1;
        }
        function line(text, cls) { const s = document.createElement("span"); if (cls) s.className = cls; s.textContent = text; return s; }
        setInterval(() => {
          const time = player?.getCurrentTime?.();
          if (!Number.isFinite(time)) return;
          if (CUES.length) {
            const i = cueAt(time);
            if (i !== shown) {
              shown = i;
              cap.replaceChildren();
              if (i >= 0) {
                const c = CUES[i];
                if (c.zh) { cap.appendChild(line(c.zh)); cap.appendChild(document.createElement("br")); }
                if (c.o) cap.appendChild(line(c.o, c.zh ? "o" : ""));
              }
            }
          }
        }, 200);
        setInterval(() => {
          const time = player?.getCurrentTime?.();
          if (started && Number.isFinite(time) && time >= 0) post({kind:"time", time});
        }, 650);
        setTimeout(() => { if (!ready) post({kind:"failed"}); }, 14000);
      </script>
      <script async src="https://www.youtube.com/iframe_api" onerror="post({kind:'failed'})"></script>
      """, baseURL: URL(string: origin))
  }

  private func pause() { browser.evaluateJavaScript("pausePlayback()") }

  @objc private func backgrounded(_ notification: Notification) { pause() }

  @objc private func close() {
    guard let finish else { return }
    self.finish = nil
    pause()
    browser.stopLoading()
    browser.configuration.userContentController.removeScriptMessageHandler(forName: "podcastVideo")
    NotificationCenter.default.removeObserver(self)
    let position = lastTime
    dismiss(animated: true) { finish(position) }
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive event: WKScriptMessage) {
    guard event.frameInfo.isMainFrame, let data = event.body as? [String: Any],
          data["nonce"] as? String == bridgeNonce, let kind = data["kind"] as? String else { return }
    switch kind {
    case "ready": spinner.stopAnimating()
    case "failed":
      spinner.stopAnimating()
      browser.isHidden = true
      message.isHidden = false
    case "time":
      if let time = data["time"] as? Double, time.isFinite && time >= 0 { lastTime = time }
    default: break
    }
  }
}

/// Inline YouTube IFrame player positioned over the WebView's video slot, with bilingual subtitles
/// and in-place fullscreen expansion that never reloads the player.
final class PodcastInlineYouTube: NSObject, WKScriptMessageHandler {
  private let clippingView = InlineYouTubeContainerView()
  private var browser: WKWebView?
  private let spinner = UIActivityIndicatorView(style: .medium)
  private let fsButton = InlineVideoButton(symbol: "arrow.up.left.and.arrow.down.right")
  private let fsExitButton = InlineVideoButton(symbol: "arrow.down.right.and.arrow.up.left")
  private weak var webView: WKWebView?
  private weak var host: UIView?
  private(set) var session = ""
  private(set) var episodeId: String?
  var isActive: Bool { !session.isEmpty }
  private var bridgeNonce = UUID().uuidString
  private var layout: PodcastVideoLayout?
  private var cues = [PodcastCue]()
  private var ready = false
  private var pendingPlay = false
  private var wantsPlay = false
  private var playing = false
  private var waiting = false
  private var lastTime: Double = 0
  private var duration: Double = 0
  private var rate: Double = 1
  private var revision = 0
  private var isFullscreen = false
  private var fullscreenByTheater = false
  private var disposed = false
  private var playTimer: DispatchWorkItem?
  private var lifecycleObservers = [NSObjectProtocol]()
  var onEvent: ((JSObject) -> Void)?

  override init() {
    super.init()
    clippingView.clipsToBounds = true
    clippingView.backgroundColor = .black
    clippingView.isHidden = true
    spinner.color = .white
    spinner.hidesWhenStopped = true
    fsButton.accessibilityLabel = "全屏播放"
    fsButton.addTarget(self, action: #selector(enterFullscreenTap), for: .touchUpInside)
    fsExitButton.accessibilityLabel = "退出全屏"
    fsExitButton.isHidden = true
    fsExitButton.addTarget(self, action: #selector(exitFullscreenTap), for: .touchUpInside)
    clippingView.addSubview(spinner)
    clippingView.addSubview(fsButton)
    clippingView.addSubview(fsExitButton)
    clippingView.onLayout = { [weak self] in
      guard let self, self.isFullscreen else { return }
      self.layoutFullscreen()
    }
    let center = NotificationCenter.default
    lifecycleObservers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self, !self.session.isEmpty else { return }
      self.pause()
    })
  }

  deinit {
    lifecycleObservers.forEach { NotificationCenter.default.removeObserver($0) }
  }

  func prepare(
    session: String,
    episodeId: String?,
    videoID: String,
    startTime: Double,
    rate: Double,
    autoplay: Bool,
    initialLayout: PodcastVideoLayout?,
    cues: [PodcastCue],
    webView: WKWebView,
    host: UIView
  ) {
    stop()
    guard let bundle = Bundle.main.bundleIdentifier,
          videoID.range(of: "^[A-Za-z0-9_-]{11}$", options: .regularExpression) != nil else {
      self.session = session
      emit("failed")
      return
    }
    self.session = session
    self.episodeId = episodeId
    self.webView = webView
    self.host = host
    self.bridgeNonce = UUID().uuidString
    let initialTime = startTime.isFinite && startTime >= 0 && startTime < Double(Int32.max) ? startTime : 0
    self.lastTime = initialTime
    self.duration = 0
    self.rate = rate > 0 ? rate : 1
    self.cues = cues
    self.layout = initialLayout
    self.ready = false
    self.pendingPlay = autoplay
    self.wantsPlay = autoplay
    self.playing = false
    self.waiting = autoplay
    self.revision = 0
    self.disposed = false
    self.isFullscreen = false
    self.fullscreenByTheater = false

    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.allowsInlineMediaPlayback = true
    config.mediaTypesRequiringUserActionForPlayback = []
    let bw = WKWebView(frame: .zero, configuration: config)
    bw.isOpaque = false
    bw.backgroundColor = .black
    bw.scrollView.isScrollEnabled = false
    bw.scrollView.contentInsetAdjustmentBehavior = .never
    bw.configuration.userContentController.add(self, name: "podcastVideo")
    self.browser = bw
    clippingView.insertSubview(bw, at: 0)
    host.addSubview(clippingView)
    spinner.startAnimating()

    place()
    if clippingView.isHidden || bw.bounds.width < 10 || bw.bounds.height < 10 {
      let w = max(320, host.bounds.width)
      let h = max(180, (w * 9 / 16).rounded())
      bw.transform = .identity
      bw.frame = CGRect(x: 0, y: 0, width: w, height: h)
      spinner.center = CGPoint(x: w / 2, y: h / 2)
    }

    let origin = "https://\(bundle)"
    let safeCues = encodeCuesJSON(cues)
    bw.loadHTMLString(
      htmlPage(videoID: videoID, origin: origin, start: Int(initialTime), rate: self.rate, autoplay: autoplay, cuesJSON: safeCues),
      baseURL: URL(string: origin)
    )
    if autoplay { emit() }
  }

  func stop() {
    disposed = true
    cancelPlayWatchdog()
    session = ""
    episodeId = nil
    ready = false
    pendingPlay = false
    wantsPlay = false
    playing = false
    waiting = false
    isFullscreen = false
    fullscreenByTheater = false
    layout = nil
    cues = []
    spinner.stopAnimating()
    if let bw = browser {
      bw.stopLoading()
      bw.configuration.userContentController.removeScriptMessageHandler(forName: "podcastVideo")
      bw.removeFromSuperview()
      browser = nil
    }
    clippingView.isHidden = true
    clippingView.removeFromSuperview()
    fsExitButton.isHidden = true
    fsButton.isHidden = false
  }

  private func cancelPlayWatchdog() {
    playTimer?.cancel()
    playTimer = nil
  }

  private func schedulePlayWatchdog() {
    cancelPlayWatchdog()
    guard ready, wantsPlay, !playing else { return }
    let currentSession = session
    let item = DispatchWorkItem { [weak self] in
      guard let self, !self.disposed, self.session == currentSession, self.wantsPlay, !self.playing else { return }
      self.waiting = false
      self.wantsPlay = false
      self.pendingPlay = false
      self.emit()
    }
    playTimer = item
    DispatchQueue.main.asyncAfter(deadline: .now() + 8.0, execute: item)
  }

  func update(_ layout: PodcastVideoLayout) {
    let prev = self.layout
    self.layout = layout
    if layout.theater && !isFullscreen {
      fullscreenByTheater = true
      setFullscreen(true)
    } else if !layout.theater && isFullscreen && fullscreenByTheater {
      fullscreenByTheater = false
      setFullscreen(false)
    }
    if prev?.font != layout.font || prev?.scale != layout.scale || prev?.origScale != layout.origScale || prev?.lift != layout.lift || prev?.origFirst != layout.origFirst || prev?.showCaptions != layout.showCaptions || prev?.boxed != layout.boxed || prev?.rounded != layout.rounded || prev?.theater != layout.theater {
      pushCaptionStyle()
    }
    if isFullscreen {
      layoutFullscreen()
    } else {
      place()
    }
  }

  func setCues(_ cues: [PodcastCue]) {
    self.cues = cues
    guard !session.isEmpty else { return }
    let safe = encodeCuesJSON(cues)
    browser?.evaluateJavaScript("window.scSetCues?.(\(safe))")
  }

  func play(revision: Int?) {
    if let revision { self.revision = max(self.revision, revision) }
    wantsPlay = true
    waiting = true
    if ready {
      browser?.evaluateJavaScript("window.scPlay?.()")
      schedulePlayWatchdog()
    } else {
      pendingPlay = true
    }
    emit()
  }

  func pause(revision: Int? = nil) {
    if let revision { self.revision = max(self.revision, revision) }
    cancelPlayWatchdog()
    wantsPlay = false
    pendingPlay = false
    waiting = false
    playing = false
    browser?.evaluateJavaScript("window.scPause?.()")
    emit()
  }

  func seek(to time: Double, revision: Int?) {
    if let revision { self.revision = max(self.revision, revision) }
    let target = max(0, time.isFinite ? time : 0)
    lastTime = target
    wantsPlay = true
    waiting = true
    browser?.evaluateJavaScript("window.scSeek?.(\(target))")
    if ready { schedulePlayWatchdog() }
    emit()
  }

  func setRate(_ rate: Double) {
    guard rate > 0 else { return }
    self.rate = rate
    browser?.evaluateJavaScript("window.scSetRate?.(\(rate))")
  }

  func setMuted(_ muted: Bool) {
    browser?.evaluateJavaScript("window.scSetMuted?.(\(muted ? "true" : "false"))")
  }

  func setFullscreen(_ on: Bool) {
    guard !session.isEmpty else { return }
    if isFullscreen == on { return }
    isFullscreen = on
    if !on { fullscreenByTheater = false }
    pushCaptionStyle()
    if on {
      layoutFullscreen()
    } else {
      place()
    }
  }

  @objc private func enterFullscreenTap() {
    fullscreenByTheater = false
    setFullscreen(true)
  }

  @objc private func exitFullscreenTap() {
    fullscreenByTheater = false
    setFullscreen(false)
    emit("fullscreen-exit")
  }

  private func layoutFullscreen() {
    guard let host, let browser else { return }
    clippingView.isHidden = false
    clippingView.layer.cornerRadius = 0
    clippingView.isUserInteractionEnabled = true
    clippingView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    if clippingView.frame != host.bounds { clippingView.frame = host.bounds }
    host.bringSubviewToFront(clippingView)
    if browser.transform != .identity { browser.transform = .identity }
    browser.isUserInteractionEnabled = true
    let safe = clippingView.safeAreaInsets
    let topInset = max(safe.top, 8)
    let bottomInset = max(safe.bottom, 8)
    let leftInset = safe.left
    let rightInset = safe.right
    let browserFrame = CGRect(
      x: leftInset,
      y: topInset,
      width: max(200, clippingView.bounds.width - leftInset - rightInset),
      height: max(200, clippingView.bounds.height - topInset - bottomInset)
    )
    if browser.frame != browserFrame { browser.frame = browserFrame }
    spinner.center = CGPoint(x: clippingView.bounds.midX, y: clippingView.bounds.midY)
    fsButton.isHidden = true
    fsExitButton.isHidden = false
    fsExitButton.frame = CGRect(x: max(14, leftInset + 12), y: topInset + 10, width: 34, height: 34)
  }

  private func place() {
    guard !isFullscreen, let browser else { return }
    guard let layout, layout.visible, let webView, let host,
          layout.width > 0, layout.height > 0, layout.width <= 4000, layout.height <= 4000 else {
      clippingView.isHidden = true
      return
    }
    let frame = webView.convert(CGRect(x: layout.x, y: layout.y, width: layout.width, height: layout.height), to: host)
    let displayed = CGRect(x: frame.minX, y: frame.minY + layout.clipTop, width: frame.width,
                           height: max(0, frame.height - layout.clipTop - layout.clipBottom))
      .intersection(webView.convert(webView.bounds, to: host))
      .intersection(host.bounds)
    clippingView.isHidden = displayed.isEmpty || displayed.isNull
    if clippingView.isHidden { return }
    clippingView.autoresizingMask = []
    clippingView.frame = displayed
    host.bringSubviewToFront(clippingView)
    clippingView.layer.cornerRadius = layout.rounded ? 7 : 0
    fsExitButton.isHidden = true

    if layout.rounded {
      // Keep the YouTube IFrame viewport >= 320x180 and scale it down so YouTube doesn't pause for being < 200px.
      let logicalW: CGFloat = 320
      let logicalH: CGFloat = 180
      let sx = max(0.1, frame.width / logicalW)
      let sy = max(0.1, frame.height / logicalH)
      browser.transform = .identity
      browser.bounds = CGRect(x: 0, y: 0, width: logicalW, height: logicalH)
      browser.center = CGPoint(x: frame.midX - displayed.minX, y: frame.midY - displayed.minY)
      browser.transform = CGAffineTransform(scaleX: sx, y: sy)
      clippingView.isUserInteractionEnabled = false
      browser.isUserInteractionEnabled = false
      fsButton.isHidden = true
      spinner.center = CGPoint(x: displayed.width / 2, y: displayed.height / 2)
    } else {
      browser.transform = .identity
      browser.frame = frame.offsetBy(dx: -displayed.minX, dy: -displayed.minY)
      clippingView.isUserInteractionEnabled = true
      browser.isUserInteractionEnabled = true
      fsButton.isHidden = layout.theater
      fsButton.frame = CGRect(x: displayed.width - 42, y: 10, width: 32, height: 32)
      spinner.center = CGPoint(x: displayed.width / 2, y: displayed.height / 2)
    }
  }

  private func pushCaptionStyle() {
    guard !session.isEmpty, let layout else { return }
    let font = layout.font.replacingOccurrences(of: "'", with: "")
    let scale = min(2.0, max(0.7, layout.scale))
    let origScale = min(2.0, max(0.7, layout.origScale ?? layout.scale))
    let lift = min(70.0, max(-4.0, layout.lift ?? 0))
    let origFirst = (layout.origFirst ?? false) ? "true" : "false"
    let showCaptions = (layout.showCaptions ?? true) ? "true" : "false"
    let boxed = layout.boxed ? "true" : "false"
    let hidden = (layout.rounded && !isFullscreen) ? "true" : "false"
    let fs = isFullscreen ? "true" : "false"
    browser?.evaluateJavaScript("window.scSetCaptionStyle?.('\(font)', \(scale), \(origScale), \(lift), \(origFirst), \(showCaptions), \(boxed), \(hidden), \(fs))")
  }

  private func encodeCuesJSON(_ cues: [PodcastCue]) -> String {
    let raw = (try? String(data: JSONEncoder().encode(cues), encoding: .utf8)) ?? "[]"
    return raw.replacingOccurrences(of: "</", with: "<\\/")
      .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
      .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
  }

  private func emit(_ event: String = "", lift: Double? = nil) {
    guard !session.isEmpty else { return }
    var payload: JSObject = [
      "session": session,
      "event": event,
      "time": lastTime.isFinite ? lastTime : 0,
      "duration": duration.isFinite ? duration : 0,
      "buffer": 0.0,
      "playing": playing,
      "waiting": waiting,
      "revision": revision,
    ]
    if let lift { payload["lift"] = lift }
    onEvent?(payload)
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive event: WKScriptMessage) {
    guard !disposed, event.frameInfo.isMainFrame, let data = event.body as? [String: Any],
          data["nonce"] as? String == bridgeNonce, let kind = data["kind"] as? String else { return }
    switch kind {
    case "ready":
      spinner.stopAnimating()
      ready = true
      if let dur = data["duration"] as? Double, dur.isFinite && dur > 0 { duration = dur }
      if pendingPlay || wantsPlay {
        pendingPlay = false
        browser?.evaluateJavaScript("window.scPlay?.()")
        schedulePlayWatchdog()
      }
      pushCaptionStyle()
      emit("ready")
    case "failed":
      cancelPlayWatchdog()
      spinner.stopAnimating()
      playing = false
      waiting = false
      wantsPlay = false
      pendingPlay = false
      emit("failed")
    case "state":
      if let t = data["time"] as? Double, t.isFinite && t >= 0 { lastTime = t }
      if let d = data["duration"] as? Double, d.isFinite && d > 0 { duration = d }
      let st = data["state"] as? Int ?? -1
      // 1 = playing, 2 = paused, 0 = ended, 3 = buffering, 5 = cued, -1 = unstarted
      if st == 1 {
        cancelPlayWatchdog()
        playing = true
        waiting = false
        wantsPlay = true
      } else if st == 3 {
        playing = false
        waiting = true
        if wantsPlay { schedulePlayWatchdog() }
      } else if st == 2 || st == 0 || st == 5 {
        cancelPlayWatchdog()
        playing = false
        waiting = false
        wantsPlay = false
      } else if st == -1 && !pendingPlay && !wantsPlay {
        cancelPlayWatchdog()
        playing = false
        waiting = false
      }
      emit(st == 0 ? "ended" : "")
    case "time":
      if let t = data["time"] as? Double, t.isFinite && t >= 0 { lastTime = t }
      if let d = data["duration"] as? Double, d.isFinite && d > 0 { duration = d }
      emit()
    case "lift":
      if let raw = data["value"] as? Double, raw.isFinite {
        let clamped = min(70.0, max(-4.0, raw)).rounded()
        emit("subtitle-lift", lift: clamped)
      }
    default: break
    }
  }

  private func htmlPage(videoID: String, origin: String, start: Int, rate: Double, autoplay: Bool, cuesJSON: String) -> String {
    let initFont = (layout?.font ?? "sans").replacingOccurrences(of: "'", with: "")
    let initScale = min(2.0, max(0.7, layout?.scale ?? 1.0))
    let initOrigScale = min(2.0, max(0.7, layout?.origScale ?? layout?.scale ?? 1.0))
    let initLift = min(70.0, max(-4.0, layout?.lift ?? 0.0))
    let initOrigFirst = (layout?.origFirst ?? false) ? "true" : "false"
    let initShow = (layout?.showCaptions ?? true) ? "true" : "false"
    let initBoxed = (layout?.boxed ?? false) ? "true" : "false"
    let initHidden = ((layout?.rounded ?? false) && !isFullscreen) ? "true" : "false"
    let initFs = isFullscreen ? "true" : "false"
    return """
    <!doctype html>
    <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
    <meta name="referrer" content="strict-origin-when-cross-origin">
    <style>
      html,body,#player,iframe{width:100%;height:100%;margin:0;padding:0;background:#000;overflow:hidden}
      body{position:relative;-webkit-text-size-adjust:100%}
      #cap{position:absolute;left:10px;right:10px;bottom:6%;text-align:center;pointer-events:none;font:600 14px/1.35 -apple-system,"PingFang SC",sans-serif;color:#fff9f2;text-shadow:0 0 2px #000,0 1px 3px rgba(0,0,0,.92),0 0 8px rgba(0,0,0,.65);z-index:20}
      #cap .box{display:inline-flex;flex-direction:column;align-items:center;gap:2px;max-width:100%;padding:4px 10px;border-radius:9px;pointer-events:auto;touch-action:none;user-select:none;-webkit-user-select:none}
      #cap .box.dragging{outline:1.5px dashed rgba(255,255,255,.72);outline-offset:2px}
      #cap.boxed .box{background:rgba(0,0,0,.62);text-shadow:0 1px 2px #000}
      #cap .zh{display:block;font-size:var(--zh-size,14px);line-height:1.34}
      #cap .o{display:block;font-weight:500;font-size:var(--o-size,11.5px);line-height:1.3;opacity:.92}
      #cap:empty,#cap.hidden{display:none}
    </style>
    <div id="player"></div>
    <div id="cap"></div>
    <script>
      function post(data) { window.webkit.messageHandlers.podcastVideo.postMessage({ ...data, nonce: "\(bridgeNonce)" }); }
      let player, ready = false, pendingPlay = \(autoplay ? "true" : "false"), wantPlay = \(autoplay ? "true" : "false"), pendingSeek = null, currentRate = \(rate), retryTimer = 0;
      function hideCC() {
        try { player?.setOption?.("captions", "track", {}); } catch {}
        try { player?.unloadModule?.("captions"); player?.unloadModule?.("cc"); } catch {}
      }
      function scheduleRetry() {
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          if (!wantPlay || !ready) return;
          const st = player?.getPlayerState?.();
          if (st === -1 || st === 5) {
            try { player?.playVideo?.(); } catch {}
          }
        }, 1500);
      }
      function onYouTubeIframeAPIReady() {
        player = new YT.Player("player", {
          videoId: "\(videoID)",
          width: "100%",
          height: "100%",
          host: "https://www.youtube.com",
          playerVars: { playsinline: 1, controls: 1, fs: 0, rel: 0, modestbranding: 1, cc_load_policy: 0, iv_load_policy: 3, origin: "\(origin)", start: \(start) },
          events: {
            onReady: () => {
              ready = true;
              hideCC();
              if (Math.abs(currentRate - 1) > 0.01) { try { player.setPlaybackRate(currentRate); } catch {} }
              const d = player?.getDuration?.() || 0;
              post({ kind: "ready", duration: d });
              if (pendingSeek !== null) { const t = pendingSeek; pendingSeek = null; player.seekTo(t, true); }
              if (pendingPlay) { pendingPlay = false; wantPlay = true; player.playVideo(); scheduleRetry(); }
            },
            onStateChange: event => {
              if (event.data === 1 || event.data === 2 || event.data === 0) clearTimeout(retryTimer);
              if (event.data === 1) { wantPlay = true; hideCC(); }
              else if (event.data === 2 || event.data === 0) { wantPlay = false; }
              const t = player?.getCurrentTime?.() || 0;
              const d = player?.getDuration?.() || 0;
              post({ kind: "state", state: event.data, time: t, duration: d });
            },
            onError: e => { clearTimeout(retryTimer); wantPlay = false; post({ kind: "failed", code: e?.data ?? -1 }); }
          }
        });
      }
      window.scPlay = () => {
        wantPlay = true;
        if (!ready) { pendingPlay = true; return; }
        player?.playVideo?.();
        scheduleRetry();
      };
      window.scPause = () => {
        wantPlay = false;
        pendingPlay = false;
        clearTimeout(retryTimer);
        player?.pauseVideo?.();
      };
      window.scSeek = t => {
        wantPlay = true;
        if (!ready) { pendingSeek = t; pendingPlay = true; return; }
        player?.seekTo?.(t, true);
        player?.playVideo?.();
        scheduleRetry();
      };
      window.scSetRate = r => { currentRate = r; if (ready) try { player?.setPlaybackRate?.(r); } catch {} };
      window.scSetMuted = m => { if (!ready) return; if (m) player?.mute?.(); else player?.unMute?.(); };

      let CUES = \(cuesJSON);
      const cap = document.getElementById("cap");
      let shown = -1;
      let curOrigFirst = \(initOrigFirst);
      let curLift = \(initLift);
      let curFs = \(initFs);
      const FONT_URLS = {
        kai: "https://fontsapi.zeoseven.com/292/main/result.css",
        serif: "https://fonts.googleapis.cn/css2?family=Noto+Serif+SC:wght@500;600;700&display=swap",
        sans: "https://fonts.googleapis.cn/css2?family=Noto+Sans+SC:wght@400;500;600;700&display=swap"
      };
      const loadedFonts = {};
      function ensureFontCss(fontId) {
        const url = FONT_URLS[fontId];
        if (!url || loadedFonts[fontId]) return;
        loadedFonts[fontId] = true;
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = url;
        document.head.appendChild(link);
      }
      function applyLiftBottom() {
        const base = curFs ? 8 : 6;
        cap.style.bottom = "clamp(2%, " + (base + curLift) + "%, 82%)";
      }
      function cueAt(t) {
        let lo = 0, hi = CUES.length - 1, found = -1;
        while (lo <= hi) { const m = (lo + hi) >> 1; if (CUES[m].s <= t) { found = m; lo = m + 1; } else hi = m - 1; }
        return found >= 0 && t <= CUES[found].e ? found : -1;
      }
      function renderCue(i) {
        cap.replaceChildren();
        if (i < 0) return;
        const c = CUES[i];
        if (!c || (!c.zh && !c.o)) return;
        const box = document.createElement("span");
        box.className = "box";
        const addZh = () => { if (c.zh) { const s = document.createElement("span"); s.className = "zh"; s.textContent = c.zh; box.appendChild(s); } };
        const addOrig = () => { if (c.o) { const s = document.createElement("span"); s.className = "o"; s.textContent = c.o; box.appendChild(s); } };
        if (curOrigFirst) { addOrig(); addZh(); } else { addZh(); addOrig(); }
        cap.appendChild(box);
      }
      window.scSetCues = list => { CUES = Array.isArray(list) ? list : []; shown = -2; };
      window.scSetCaptionStyle = (font, scale, origScale, lift, origFirst, showCaptions, boxed, hidden, fs) => {
        curFs = !!fs;
        curLift = Number.isFinite(lift) ? Math.min(70, Math.max(-4, lift)) : 0;
        const nextOrigFirst = !!origFirst;
        const orderChanged = nextOrigFirst !== curOrigFirst;
        curOrigFirst = nextOrigFirst;
        cap.classList.toggle("boxed", !!boxed);
        cap.classList.toggle("hidden", !!hidden || showCaptions === false);
        cap.classList.toggle("fs", curFs);
        applyLiftBottom();
        const zhBase = curFs ? 20 : 14;
        const origBase = curFs ? 15 : 11.5;
        cap.style.setProperty("--zh-size", (zhBase * (scale || 1)).toFixed(1) + "px");
        cap.style.setProperty("--o-size", (origBase * (origScale || scale || 1)).toFixed(1) + "px");
        ensureFontCss(font);
        if (font === "serif") cap.style.fontFamily = '"Noto Serif SC",ui-serif,Georgia,serif';
        else if (font === "kai") cap.style.fontFamily = '"LXGW WenKai","STKaiti",serif';
        else if (font === "sans") cap.style.fontFamily = '"Noto Sans SC",-apple-system,"PingFang SC",sans-serif';
        else cap.style.fontFamily = '-apple-system,"PingFang SC",sans-serif';
        if (orderChanged && shown >= 0) renderCue(shown);
      };
      window.scSetCaptionStyle('\(initFont)', \(initScale), \(initOrigScale), \(initLift), \(initOrigFirst), \(initShow), \(initBoxed), \(initHidden), \(initFs));

      let drag = null, lastTap = 0;
      cap.addEventListener("touchstart", e => {
        const box = e.target && e.target.closest ? e.target.closest(".box") : null;
        if (!box || e.touches.length !== 1) return;
        drag = { y: e.touches[0].clientY, startLift: curLift, moved: false, box };
      }, { passive: true });
      cap.addEventListener("touchmove", e => {
        if (!drag || e.touches.length !== 1) return;
        const dy = drag.y - e.touches[0].clientY;
        if (!drag.moved && Math.abs(dy) < 5) return;
        e.preventDefault();
        drag.moved = true;
        drag.box.classList.add("dragging");
        const h = Math.max(120, document.body.clientHeight || window.innerHeight || 200);
        curLift = Math.round(Math.min(70, Math.max(-4, drag.startLift + (dy / h) * 100)));
        applyLiftBottom();
      }, { passive: false });
      const endDrag = cancelled => {
        if (!drag) return;
        const d = drag;
        drag = null;
        d.box.classList.remove("dragging");
        if (d.moved && !cancelled) {
          post({ kind: "lift", value: curLift });
          return;
        }
        if (!cancelled) {
          const now = Date.now();
          if (now - lastTap < 320) {
            lastTap = 0;
            curLift = 0;
            applyLiftBottom();
            post({ kind: "lift", value: 0 });
          } else {
            lastTap = now;
          }
        }
      };
      cap.addEventListener("touchend", () => endDrag(false), { passive: true });
      cap.addEventListener("touchcancel", () => endDrag(true), { passive: true });

      setInterval(() => {
        const time = player?.getCurrentTime?.();
        if (!Number.isFinite(time)) return;
        if (CUES.length) {
          const i = cueAt(time);
          if (i !== shown) { shown = i; renderCue(i); }
        }
        const st = player?.getPlayerState?.();
        if (st === 1 || st === 3) {
          post({ kind: "time", time, duration: player?.getDuration?.() || 0 });
        }
      }, 220);
      setTimeout(() => { if (!ready) post({ kind: "failed", code: -2 }); }, 14000);
    </script>
    <script async src="https://www.youtube.com/iframe_api" onerror="post({kind:'failed',code:-3})"></script>
    """
  }
}

private final class InlineYouTubeContainerView: UIView {
  var onLayout: (() -> Void)?
  override func layoutSubviews() {
    super.layoutSubviews()
    onLayout?()
  }
}

private final class InlineVideoButton: UIButton {
  init(symbol: String) {
    super.init(frame: .zero)
    backgroundColor = UIColor(white: 0.07, alpha: 0.67)
    tintColor = UIColor(red: 1, green: 0.97, blue: 0.93, alpha: 1)
    layer.cornerRadius = 9
    let image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 13, weight: .semibold))
    setImage(image, for: .normal)
  }
  required init?(coder: NSCoder) { nil }
}
