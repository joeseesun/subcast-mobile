import AVFoundation
import Foundation
import MediaPlayer
import Photos
import SwiftRs
import Tauri
import UIKit
import UniformTypeIdentifiers
import WebKit

struct PickedTextFilePayload: Encodable {
  let name: String
  let content: String
}

struct SavePhotoArgs: Decodable {
  let path: String
  let title: String?
}

struct AppearanceArgs: Decodable {
  let mode: String
}

struct ReadTextFileArgs: Decodable {
  let url: String
}

struct SavePhotoResultPayload: Encodable {
  let saved: Bool
}

struct ShareArgs: Decodable {
  let text: String?
  let path: String?
  let mime: String?
  let title: String?
}

struct ExportPDFArgs: Decodable {
  let title: String
  let html: String
}

struct RenderSpeechArgs: Decodable {
  let text: String
  let voice: String?
  let language: String
}

struct NowPlayingArgs: Decodable {
  let episodeId: String?
  let title: String
  let artist: String?
  let artwork: String?
  let duration: Double?
  let position: Double?
  let rate: Double?
  let playing: Bool
  let skipForward: Double?
  let skipBackward: Double?
}

/// Background audio, lock-screen controls and the share sheet for SubCast's web view.
class MobilePlugin: Plugin {
  private var artworkURL: String?
  private var artwork: MPMediaItemArtwork?
  private var commandsReady = false
  private var skipForwardInterval: Double = 30
  private var skipBackwardInterval: Double = 15
  private var currentRate: Double = 1
  private var nowPlayingEpisodeId: String?
  private var interruptions: [NSObjectProtocol] = []
  private var viewportObservers: [NSObjectProtocol] = []
  private weak var podcastWebView: WKWebView?
  private let editingHandler = EditingStateHandler()
  private var articlePDF: ArticlePDF?
  private var speechRenders: [UUID: SpeechRender] = [:]
  private let youtubeAccess = YouTubeSession()

  @objc public func youtubeSession(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(YouTubeSessionArgs.self)
    DispatchQueue.main.async {
      self.youtubeAccess.execute(invoke, args: args, host: self.manager.viewController)
    }
  }

  private static let canvasColor = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 25 / 255, green: 20 / 255, blue: 17 / 255, alpha: 1)
      : UIColor(red: 250 / 255, green: 247 / 255, blue: 241 / 255, alpha: 1)
  }

  private func applyInterfaceStyle(_ mode: String) {
    let style: UIUserInterfaceStyle
    switch mode {
    case "dark": style = .dark
    case "light": style = .light
    default: style = .unspecified
    }
    let apply = {
      for scene in UIApplication.shared.connectedScenes {
        guard let windowScene = scene as? UIWindowScene else { continue }
        for window in windowScene.windows {
          window.overrideUserInterfaceStyle = style
        }
      }
      self.manager.viewController?.overrideUserInterfaceStyle = style
      if let webview = self.podcastWebView {
        self.configureViewport(for: webview)
      }
    }
    if Thread.isMainThread {
      apply()
    } else {
      DispatchQueue.main.async(execute: apply)
    }
  }

  private func configureViewport(for webview: WKWebView) {
    let apply = {
      let savedMode = UserDefaults.standard.string(forKey: "subcast.theme") ?? "auto"
      let style: UIUserInterfaceStyle = savedMode == "dark" ? .dark : savedMode == "light" ? .light : .unspecified
      self.manager.viewController?.overrideUserInterfaceStyle = style
      webview.window?.overrideUserInterfaceStyle = style
      let scrollView = webview.scrollView
      scrollView.contentInsetAdjustmentBehavior = .never
      scrollView.automaticallyAdjustsScrollIndicatorInsets = false
      scrollView.contentInset = .zero
      scrollView.scrollIndicatorInsets = .zero
      webview.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      if let superview = webview.superview, webview.frame != superview.bounds {
        webview.frame = superview.bounds
      }
      let canvas = Self.canvasColor
      webview.backgroundColor = canvas
      scrollView.backgroundColor = canvas
      webview.superview?.backgroundColor = canvas
      self.manager.viewController?.view.backgroundColor = canvas
      webview.window?.backgroundColor = canvas
      if #available(iOS 15.0, *) {
        webview.underPageBackgroundColor = canvas
      }
    }
    if Thread.isMainThread {
      apply()
    } else {
      DispatchQueue.main.async(execute: apply)
    }
  }

  private func resetViewportOffset(for webview: WKWebView) {
    let apply = {
      let scrollView = webview.scrollView
      scrollView.contentInsetAdjustmentBehavior = .never
      scrollView.contentInset = .zero
      scrollView.scrollIndicatorInsets = .zero
      if let superview = webview.superview, webview.frame != superview.bounds {
        webview.frame = superview.bounds
      }
      if scrollView.contentOffset != .zero {
        scrollView.setContentOffset(.zero, animated: false)
      }
    }
    if Thread.isMainThread {
      apply()
    } else {
      DispatchQueue.main.async(execute: apply)
    }
  }

  override func load(webview: WKWebView) {
    podcastWebView = webview
    configureViewport(for: webview)
    DispatchQueue.main.async { [weak self, weak webview] in
      guard let self, let webview else { return }
      self.configureViewport(for: webview)
      self.resetViewportOffset(for: webview)
    }
    // Suppress the redundant iOS Translate/Look Up/Copy callout during reading selection (keeps native input editing).
    webview.configuration.userContentController.removeScriptMessageHandler(forName: "subcastEditing")
    webview.configuration.userContentController.add(editingHandler, name: "subcastEditing")
    SubcastReadingMenu.install(for: webview)
    // .playback keeps the web view's <audio> going with the screen locked or the app in the background
    // (with UIBackgroundModes = audio in Info.plist) and ignores the mute switch, like any podcast app.
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playback, mode: .spokenAudio, options: [])
    // Not activated here: that would stop the music another app is playing as soon as SubCast opens. Playback
    // activates the session when it starts (PodcastAudio.start, nowPlaying).
    webview.configuration.allowsInlineMediaPlayback = true
    let center = NotificationCenter.default
    if viewportObservers.isEmpty {
      for name in [UIResponder.keyboardWillHideNotification, UIResponder.keyboardDidHideNotification] {
        viewportObservers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self, weak webview] _ in
          guard let self, let webview else { return }
          self.resetViewportOffset(for: webview)
        })
      }
      for name in [UIApplication.didBecomeActiveNotification, UIDevice.orientationDidChangeNotification] {
        viewportObservers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self, weak webview] _ in
          guard let self, let webview else { return }
          self.configureViewport(for: webview)
          self.resetViewportOffset(for: webview)
        })
      }
    }
    if interruptions.isEmpty {
      interruptions.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
        guard let self, !self.podcast.hasActivePlayer, !self.podcastYouTube.isActive else { return }
        if (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) == AVAudioSession.InterruptionType.began.rawValue {
          self.trigger("remote", data: ["action": "interruption"])
        }
      })
      interruptions.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] note in
        guard let self, !self.podcast.hasActivePlayer, !self.podcastYouTube.isActive else { return }
        if (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue {
          self.trigger("remote", data: ["action": "interruption"])
        }
      })
    }
  }

  deinit {
    interruptions.forEach { NotificationCenter.default.removeObserver($0) }
    viewportObservers.forEach { NotificationCenter.default.removeObserver($0) }
  }

  private let podcast = PodcastAudio()
  private let podcastVideo = PodcastVideoSurface()
  private let podcastYouTube = PodcastInlineYouTube()
  private var glassDock: AnyObject?
  private var textFilePicker: TextFilePicker?

  @objc public func updateGlassDock(_ invoke: Invoke) throws {
    guard #available(iOS 26.0, *) else { invoke.resolve(false); return }
    let state = try invoke.parseArgs(GlassDockState.self)
    DispatchQueue.main.async {
      guard let parent = self.manager.viewController else { invoke.resolve(false); return }
      let dock = (self.glassDock as? GlassDock) ?? GlassDock()
      self.glassDock = dock
      dock.update(state, in: parent) { [weak self] action, id in
        self?.trigger("glass-dock-action", data: ["action": action, "id": id])
      }
      invoke.resolve(true)
    }
  }

  @objc public func podcastAudio(_ invoke: Invoke) throws {
    let command = try invoke.parseArgs(PodcastCommand.self)
    DispatchQueue.main.async {
      switch command.action {
      case "checkpoint":
        invoke.resolve(self.podcast.readCheckpoint())
        return
      case "present-embed":
        guard let host = self.manager.viewController, host.presentedViewController == nil,
              host.viewIfLoaded?.window != nil, let id = command.youtubeID, let labels = command.youtubeLabels,
              let player = PodcastYouTubePlayer(videoID: id, time: command.value ?? 0, labels: labels, cues: command.cues ?? [],
                                                finish: { invoke.resolve($0) }) else {
          invoke.reject("The YouTube player is unavailable")
          return
        }
        let navigation = UINavigationController(rootViewController: player)
        navigation.overrideUserInterfaceStyle = .dark
        navigation.modalPresentationStyle = .fullScreen
        host.present(navigation, animated: true)
        return
      case "video-layout":
        if self.podcast.session == command.session, let layout = command.layout {
          self.podcastVideo.update(layout)
        }
      case "video-cues":
        if self.podcast.session == command.session { self.podcastVideo.setCues(command.cues ?? []) }
      case "video-fullscreen":
        guard self.podcast.session == command.session, let controller = self.manager.viewController,
              self.podcastVideo.showFullscreen(from: controller) else {
          invoke.reject("Full-screen video is unavailable")
          return
        }
      case "embed-prepare":
        self.podcastVideo.stop()
        self.podcast.reset()
        guard let id = command.youtubeID, let webView = self.podcastWebView,
              let root = self.manager.viewController?.view else {
          invoke.reject("Inline YouTube is unavailable")
          return
        }
        self.podcastYouTube.onEvent = { [weak self] data in
          self?.trigger("podcast", data: data)
        }
        self.podcastYouTube.prepare(
          session: command.session,
          episodeId: command.episodeId,
          videoID: id,
          startTime: command.value ?? 0,
          rate: command.rate ?? 1,
          autoplay: command.autoplay == true,
          initialLayout: command.layout,
          cues: command.cues ?? [],
          webView: webView,
          host: root
        )
      case "embed-layout":
        if self.podcastYouTube.session == command.session, let layout = command.layout {
          self.podcastYouTube.update(layout)
        }
      case "embed-cues":
        if self.podcastYouTube.session == command.session {
          self.podcastYouTube.setCues(command.cues ?? [])
        }
      case "embed-play":
        if self.podcastYouTube.session == command.session {
          self.podcastYouTube.play(revision: command.revision)
        }
      case "embed-pause":
        if self.podcastYouTube.session == command.session {
          self.podcastYouTube.pause(revision: command.revision)
        }
      case "embed-seek":
        if self.podcastYouTube.session == command.session, let value = command.value {
          self.podcastYouTube.seek(to: value, revision: command.revision)
        }
      case "embed-rate":
        if self.podcastYouTube.session == command.session, let rate = command.rate {
          self.podcastYouTube.setRate(rate)
        }
      case "embed-mute":
        if self.podcastYouTube.session == command.session {
          self.podcastYouTube.setMuted((command.value ?? 0) > 0.5)
        }
      case "embed-fullscreen":
        if self.podcastYouTube.session == command.session {
          self.podcastYouTube.setFullscreen((command.value ?? 1) > 0.5)
        }
      case "embed-dispose":
        if self.podcastYouTube.session == command.session {
          self.podcastYouTube.stop()
        }
      default:
        if command.action == "prepare" || command.action == "reset" || (command.action == "dispose" && self.podcast.session == command.session) {
          self.podcastVideo.stop()
          self.podcastYouTube.stop()
        }
        self.podcastVideo.didReturnInline = { [weak self] in self?.podcast.returnedToInlineVideo() }
        self.podcastVideo.didDetachForBackground = { [weak self] in self?.podcast.detachedVideoForBackground() }
        self.podcast.isSystemVideoFullscreen = { [weak self] in self?.podcastVideo.isFullscreen ?? false }
        self.podcast.onNowPlayingRefresh = { [weak self] playing, position in
          self?.updateNowPlayingTransport(playing: playing, position: position)
        }
        self.podcast.notify = { [weak self] data in
          if let playing = data["playing"] as? Bool, let waiting = data["waiting"] as? Bool {
            self?.podcastVideo.setTransport(playing: playing, waiting: waiting)
          }
          self?.trigger("podcast", data: data)
        }
        self.podcast.apply(command)
        if command.action == "prepare", command.video == true {
          guard command.session == self.podcast.session, let player = self.podcast.player,
                let webView = self.podcastWebView, let root = self.manager.viewController?.view else {
            invoke.reject("Inline video is unavailable")
            return
          }
          self.podcastVideo.attach(player, webView: webView, host: root)
        }
      }
      invoke.resolve()
    }
  }

  @objc public func presentSettingsIndex(_ invoke: Invoke) throws {
    let state = try invoke.parseArgs(SettingsIndexState.self)
    DispatchQueue.main.async {
      guard let parent = self.manager.viewController, parent.presentedViewController == nil,
            parent.viewIfLoaded?.window != nil else { invoke.resolve(); return }
      let settings = SettingsIndex(state: state) { choice in invoke.resolve(choice) }
      let navigation = UINavigationController(rootViewController: settings)
      navigation.navigationBar.prefersLargeTitles = state.choiceSheet != true
      navigation.view.tintColor = UIColor { traits in
        traits.userInterfaceStyle == .dark
          ? UIColor(red: 1, green: 0.62, blue: 0.43, alpha: 1)
          : UIColor(red: 0.72, green: 0.21, blue: 0.03, alpha: 1)
      }
      navigation.modalPresentationStyle = state.choiceSheet == true ? .pageSheet : .fullScreen
      if state.choiceSheet == true, let sheet = navigation.sheetPresentationController {
        if #available(iOS 16.0, *) {
          let rowCount = state.groups.reduce(0) { $0 + $1.count }
          let height: CGFloat = rowCount <= 3 ? CGFloat(124 + 48 * rowCount) : 450
          sheet.detents = [.custom { min(height, $0.maximumDetentValue * 0.85) }, .large()]
        } else {
          sheet.detents = [.medium(), .large()]
        }
        sheet.prefersGrabberVisible = true
        sheet.delegate = settings
      }
      parent.present(navigation, animated: true)
    }
  }

  private lazy var selectionGenerator = UISelectionFeedbackGenerator()

  @objc public func selectionFeedback(_ invoke: Invoke) {
    DispatchQueue.main.async {
      self.selectionGenerator.selectionChanged()
      self.selectionGenerator.prepare()
      invoke.resolve()
    }
  }

  @objc public func setAppearance(_ invoke: Invoke) {
    let args = try? invoke.parseArgs(AppearanceArgs.self)
    let mode = args?.mode ?? "auto"
    UserDefaults.standard.set(mode, forKey: "subcast.theme")
    applyInterfaceStyle(mode)
    invoke.resolve()
  }

  @objc public func icloudStatus(_ invoke: Invoke) {
    DispatchQueue.global(qos: .userInitiated).async {
      invoke.resolve(ICloudSync.shared.status())
    }
  }

  @objc public func icloudClearFolder(_ invoke: Invoke) {
    DispatchQueue.global(qos: .userInitiated).async {
      invoke.resolve(ICloudSync.shared.clearFolder())
    }
  }

  @objc public func icloudPickFolder(_ invoke: Invoke) {
    DispatchQueue.main.async {
      guard let host = self.manager.viewController else {
        invoke.reject("无法打开文件选择器")
        return
      }
      ICloudSync.shared.pickFolder(from: host) { res in
        switch res {
        case .some(.success(let status)):
          invoke.resolve(status)
        case .some(.failure(let err)):
          invoke.reject(err.localizedDescription)
        case .none:
          invoke.resolve(Optional<ICloudStatusPayload>.none)
        }
      }
    }
  }

  @objc public func icloudRead(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ICloudRelPathArgs.self)
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        let text = try ICloudSync.shared.readFile(relPath: args.relPath)
        invoke.resolve(ICloudReadPayload(content: text))
      } catch {
        invoke.reject(error.localizedDescription)
      }
    }
  }

  @objc public func icloudWrite(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ICloudWriteArgs.self)
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        try ICloudSync.shared.writeFile(relPath: args.relPath, content: args.content)
        invoke.resolve()
      } catch {
        invoke.reject(error.localizedDescription)
      }
    }
  }

  private func updateNowPlayingTransport(playing: Bool, position: Double) {
    guard var info = MPNowPlayingInfoCenter.default().nowPlayingInfo else { return }
    info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = max(0, position)
    info[MPNowPlayingInfoPropertyPlaybackRate] = playing ? currentRate : 0
    info[MPNowPlayingInfoPropertyDefaultPlaybackRate] = currentRate
    MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    if #available(iOS 13.0, *) {
      MPNowPlayingInfoCenter.default().playbackState = playing ? .playing : .paused
    }
  }

  private var shouldRouteRemoteToPodcast: Bool {
    podcast.hasActivePlayer && !(nowPlayingEpisodeId?.hasPrefix("readaloud:") ?? false)
  }

  private func setUpCommands() {
    if commandsReady { return }
    commandsReady = true
    UIApplication.shared.beginReceivingRemoteControlEvents()
    let center = MPRemoteCommandCenter.shared()
    let onMain: (@escaping () -> Void) -> Void = { work in
      if Thread.isMainThread { work() } else { DispatchQueue.main.async(execute: work) }
    }
    let send: (String, Double?) -> Void = { [weak self] action, position in
      var data: JSObject = ["action": action]
      if let p = position { data["position"] = p }
      self?.trigger("remote", data: data)
    }
    center.playCommand.isEnabled = true
    center.playCommand.addTarget { [weak self] _ in
      onMain {
        guard let self else { return }
        if self.shouldRouteRemoteToPodcast { self.podcast.nativePlay() }
        else {
          let session = AVAudioSession.sharedInstance()
          try? session.setCategory(.playback, mode: .spokenAudio, options: [])
          try? session.setActive(true)
          send("play", nil)
        }
      }
      return .success
    }
    center.pauseCommand.isEnabled = true
    center.pauseCommand.addTarget { [weak self] _ in
      onMain {
        guard let self else { return }
        if self.shouldRouteRemoteToPodcast { self.podcast.nativePause() }
        else { send("pause", nil) }
      }
      return .success
    }
    center.togglePlayPauseCommand.isEnabled = true
    center.togglePlayPauseCommand.addTarget { [weak self] _ in
      onMain {
        guard let self else { return }
        if self.shouldRouteRemoteToPodcast { self.podcast.nativeToggle() }
        else {
          let session = AVAudioSession.sharedInstance()
          try? session.setCategory(.playback, mode: .spokenAudio, options: [])
          try? session.setActive(true)
          send("toggle", nil)
        }
      }
      return .success
    }
    center.skipForwardCommand.isEnabled = true
    center.skipForwardCommand.preferredIntervals = [NSNumber(value: skipForwardInterval)]
    center.skipForwardCommand.addTarget { [weak self] event in
      let interval = (event as? MPSkipIntervalCommandEvent)?.interval
      onMain {
        guard let self else { return }
        if self.shouldRouteRemoteToPodcast { self.podcast.nativeSkip(by: interval ?? self.skipForwardInterval) }
        else { send("forward", nil) }
      }
      return .success
    }
    center.skipBackwardCommand.isEnabled = true
    center.skipBackwardCommand.preferredIntervals = [NSNumber(value: skipBackwardInterval)]
    center.skipBackwardCommand.addTarget { [weak self] event in
      let interval = (event as? MPSkipIntervalCommandEvent)?.interval
      onMain {
        guard let self else { return }
        if self.shouldRouteRemoteToPodcast { self.podcast.nativeSkip(by: -(interval ?? self.skipBackwardInterval)) }
        else { send("back", nil) }
      }
      return .success
    }
    center.changePlaybackPositionCommand.isEnabled = true
    center.changePlaybackPositionCommand.addTarget { [weak self] event in
      guard let e = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
      onMain {
        guard let self else { return }
        if self.shouldRouteRemoteToPodcast { self.podcast.nativeSeek(to: e.positionTime) }
        else { send("seek", e.positionTime) }
      }
      return .success
    }
    center.bookmarkCommand.isEnabled = true
    center.bookmarkCommand.localizedTitle = "抓金句"
    center.bookmarkCommand.localizedShortTitle = "金句"
    center.bookmarkCommand.addTarget { [weak self] _ in
      onMain {
        guard let self else { return }
        let pos = self.podcast.hasActivePlayer ? self.podcast.currentTimeSeconds : nil
        send("snip", pos)
      }
      return .success
    }
    center.nextTrackCommand.isEnabled = false
    center.previousTrackCommand.isEnabled = false
  }

  @objc public func nowPlaying(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(NowPlayingArgs.self)
    DispatchQueue.main.async {
      if self.podcastYouTube.isActive && (args.episodeId == nil || args.episodeId == self.podcastYouTube.episodeId) {
        invoke.resolve()
        return
      }
      self.nowPlayingEpisodeId = args.episodeId
      let sameEpisode = args.episodeId == nil || args.episodeId == self.podcast.currentEpisodeId
      let useNative = self.podcast.hasActivePlayer && sameEpisode
      let effectivePlaying = useNative ? self.podcast.isPlayingOrWantsPlay : args.playing
      let effectivePosition = useNative ? self.podcast.currentTimeSeconds : (args.position ?? 0)
      if let forward = args.skipForward, forward > 0, forward != self.skipForwardInterval {
        self.skipForwardInterval = forward
        if self.commandsReady {
          MPRemoteCommandCenter.shared().skipForwardCommand.preferredIntervals = [NSNumber(value: forward)]
        }
      }
      if let backward = args.skipBackward, backward > 0, backward != self.skipBackwardInterval {
        self.skipBackwardInterval = backward
        if self.commandsReady {
          MPRemoteCommandCenter.shared().skipBackwardCommand.preferredIntervals = [NSNumber(value: backward)]
        }
      }
      if let rate = args.rate, rate > 0 { self.currentRate = rate }
      self.setUpCommands()
      if effectivePlaying {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .spokenAudio, options: [])
        try? session.setActive(true)
      }
      var info: [String: Any] = [
        MPMediaItemPropertyTitle: args.title,
        MPNowPlayingInfoPropertyElapsedPlaybackTime: effectivePosition,
        MPNowPlayingInfoPropertyPlaybackRate: effectivePlaying ? (args.rate ?? 1) : 0,
        MPNowPlayingInfoPropertyDefaultPlaybackRate: args.rate ?? 1,
      ]
      if let a = args.artist { info[MPMediaItemPropertyArtist] = a }
      if let d = args.duration, d > 0 { info[MPMediaItemPropertyPlaybackDuration] = d }
      if let art = self.artwork, self.artworkURL == args.artwork { info[MPMediaItemPropertyArtwork] = art }
      MPNowPlayingInfoCenter.default().nowPlayingInfo = info
      if #available(iOS 13.0, *) { MPNowPlayingInfoCenter.default().playbackState = effectivePlaying ? .playing : .paused }
      if let url = args.artwork, url != self.artworkURL { self.loadArtwork(url) }
    }
    invoke.resolve()
  }

  private func loadArtwork(_ url: String) {
    artworkURL = url
    artwork = nil
    guard let u = URL(string: url) else { return }
    URLSession.shared.dataTask(with: u) { data, _, _ in
      guard let data = data, let image = UIImage(data: data) else { return }
      DispatchQueue.main.async {
        guard self.artworkURL == url else { return }
        let art = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
        self.artwork = art
        var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
        info[MPMediaItemPropertyArtwork] = art
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
      }
    }.resume()
  }

  @objc public func clearNowPlaying(_ invoke: Invoke) throws {
    DispatchQueue.main.async {
      self.nowPlayingEpisodeId = nil
      MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
      if #available(iOS 13.0, *) { MPNowPlayingInfoCenter.default().playbackState = .stopped }
    }
    invoke.resolve()
  }

  @objc public func share(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ShareArgs.self)
    var items: [Any] = []
    if let path = args.path {
      let url = URL(fileURLWithPath: path)
      if args.mime?.hasPrefix("image/") == true, let image = UIImage(contentsOfFile: path) { items.append(image) } else { items.append(url) }
    }
    if let text = args.text {
      // Long text (an OPML export) goes as a file, so it can be saved to Files or sent to another app.
      if text.count > 2000, let title = args.title {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(title)
        try? text.write(to: url, atomically: true, encoding: .utf8)
        items.append(url)
      } else {
        items.append(text)
      }
    }
    if items.isEmpty { invoke.reject("nothing to share"); return }
    DispatchQueue.main.async {
      self.presentShare(items: items, invoke: invoke)
    }
  }

  @objc public func exportPdf(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ExportPDFArgs.self)
    DispatchQueue.main.async {
      guard self.articlePDF == nil, let view = self.manager.viewController?.viewIfLoaded, view.window != nil else {
        invoke.reject("PDF export unavailable")
        return
      }
      let article = ArticlePDF(title: args.title)
      self.articlePDF = article
      article.start(html: args.html, in: view) { result in
        self.articlePDF = nil
        switch result {
        case .success(let file):
          self.presentShare(items: [file], invoke: invoke) { ArticlePDF.clean(file.deletingLastPathComponent()) }
        case .failure(let error):
          invoke.reject(error.localizedDescription)
        }
      }
    }
  }

  @objc public func renderSpeech(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(RenderSpeechArgs.self)
    DispatchQueue.main.async {
      let id = UUID()
      let render = SpeechRender()
      self.speechRenders[id] = render
      render.start(text: args.text, voice: args.voice, language: args.language) { result in
        self.speechRenders.removeValue(forKey: id)
        switch result {
        case .success(let audio):
          invoke.resolve(audio)
        case .failure(let error):
          invoke.reject(error.localizedDescription)
        }
      }
    }
  }

  private func presentShare(items: [Any], invoke: Invoke, cleanup: (() -> Void)? = nil) {
    guard let root = manager.viewController, root.viewIfLoaded?.window != nil else {
      cleanup?()
      invoke.reject("no view")
      return
    }
    var presenter = root
    while let next = presenter.presentedViewController, !next.isBeingDismissed { presenter = next }
    let host = UIViewController()
    host.view.backgroundColor = .clear
    host.modalPresentationStyle = .overFullScreen
    let sheet = UIActivityViewController(activityItems: items, applicationActivities: nil)
    if UIDevice.current.userInterfaceIdiom == .pad {
      if let pop = sheet.popoverPresentationController {
        pop.sourceView = host.view
        pop.sourceRect = CGRect(x: host.view.bounds.midX, y: host.view.bounds.maxY - 80, width: 1, height: 1)
        pop.permittedArrowDirections = []
      }
    } else {
      #if compiler(>=6.4)
      if #available(iOS 27.0, *) {
        sheet.sheetPresentationController?.preferredPlacement = .center
      }
      #endif
      if #available(iOS 15.0, *) { sheet.sheetPresentationController?.sourceView = nil }
    }
    sheet.completionWithItemsHandler = { _, _, _, error in
      host.dismiss(animated: false) {
        cleanup?()
        if let error = error { invoke.reject(error.localizedDescription) } else { invoke.resolve() }
      }
    }
    presenter.present(host, animated: false) { host.present(sheet, animated: true) }
  }

  @objc public func savePhoto(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SavePhotoArgs.self)
    let fileURL = URL(fileURLWithPath: args.path)
    guard let data = try? Data(contentsOf: fileURL), !data.isEmpty else {
      invoke.reject("无法读取海报图片文件")
      return
    }
    let writeToLibrary = {
      PHPhotoLibrary.shared().performChanges({
        let request = PHAssetCreationRequest.forAsset()
        let options = PHAssetResourceCreationOptions()
        if let title = args.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
          options.originalFilename = title.hasSuffix(".png") ? title : "\(title).png"
        }
        request.addResource(with: .photo, data: data, options: options)
      }) { success, error in
        if success {
          invoke.resolve(SavePhotoResultPayload(saved: true))
        } else {
          invoke.reject(error?.localizedDescription ?? "无法保存到相册")
        }
      }
    }
    if #available(iOS 14.0, *) {
      PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
        if status == .authorized || status == .limited {
          writeToLibrary()
        } else {
          invoke.resolve(SavePhotoResultPayload(saved: false))
        }
      }
    } else {
      PHPhotoLibrary.requestAuthorization { status in
        if status == .authorized {
          writeToLibrary()
        } else {
          invoke.resolve(SavePhotoResultPayload(saved: false))
        }
      }
    }
  }

  @objc public func pickTextFile(_ invoke: Invoke) {
    DispatchQueue.main.async {
      guard let root = self.manager.viewController, root.viewIfLoaded?.window != nil else {
        invoke.reject("无法打开文件选择器")
        return
      }
      var presenter = root
      while let next = presenter.presentedViewController, !next.isBeingDismissed {
        presenter = next
      }
      let picker = TextFilePicker { [weak self] result in
        self?.textFilePicker = nil
        switch result {
        case .success(let payload):
          if let payload {
            invoke.resolve(payload)
          } else {
            invoke.resolve(Optional<PickedTextFilePayload>.none)
          }
        case .failure(let error):
          invoke.reject(error.localizedDescription)
        }
      }
      self.textFilePicker = picker
      picker.present(from: presenter)
    }
  }

  @objc public func readTextFile(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ReadTextFileArgs.self)
    let raw = args.url.trimmingCharacters(in: .whitespacesAndNewlines)
    let targetURL = URL(string: raw) ?? URL(fileURLWithPath: raw)
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        let payload = try TextFilePicker.readPayload(from: targetURL)
        invoke.resolve(payload)
      } catch {
        invoke.reject(error.localizedDescription)
      }
    }
  }

  @objc public func detectClipboardUrl(_ invoke: Invoke) {
    if #available(iOS 16.0, *) {
      UIPasteboard.general.detectPatterns(for: [.probableWebURL]) { result in
        switch result {
        case .success(let patterns):
          invoke.resolve(patterns.contains(.probableWebURL))
        case .failure:
          invoke.resolve(false)
        }
      }
    } else {
      DispatchQueue.main.async {
        invoke.resolve(UIPasteboard.general.hasURLs)
      }
    }
  }

  @objc public func readClipboardText(_ invoke: Invoke) {
    DispatchQueue.main.async {
      invoke.resolve(UIPasteboard.general.string)
    }
  }
}

private enum PickTextFileError: LocalizedError {
  case tooLarge
  case unreadableEncoding

  var errorDescription: String? {
    switch self {
    case .tooLarge: return "文件过大，请选择 20 MB 以内的订阅文件"
    case .unreadableEncoding: return "无法识别文件文本编码"
    }
  }
}

private final class TextFilePicker: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
  private let finish: (Result<PickedTextFilePayload?, Error>) -> Void
  private var finished = false

  init(finish: @escaping (Result<PickedTextFilePayload?, Error>) -> Void) {
    self.finish = finish
  }

  func present(from presenter: UIViewController) {
    let controller: UIDocumentPickerViewController
    if #available(iOS 14.0, *) {
      controller = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
    } else {
      controller = UIDocumentPickerViewController(documentTypes: ["public.item"], in: .import)
    }
    controller.allowsMultipleSelection = false
    controller.delegate = self
    controller.presentationController?.delegate = self
    presenter.present(controller, animated: true)
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard let url = urls.first else {
      complete(.success(nil))
      return
    }
    do {
      complete(.success(try Self.readPayload(from: url)))
    } catch {
      complete(.failure(error))
    }
  }

  static func readPayload(from url: URL) throws -> PickedTextFilePayload {
    let accessed = url.startAccessingSecurityScopedResource()
    defer {
      if accessed { url.stopAccessingSecurityScopedResource() }
    }
    let data = try readCoordinatedData(from: url)
    if data.count > 20 * 1024 * 1024 {
      throw PickTextFileError.tooLarge
    }
    guard let content = decodeText(data) else {
      throw PickTextFileError.unreadableEncoding
    }
    return PickedTextFilePayload(name: url.lastPathComponent, content: content)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    complete(.success(nil))
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    complete(.success(nil))
  }

  private static func readCoordinatedData(from url: URL) throws -> Data {
    var readError: NSError?
    var fileData: Data?
    var innerError: Error?
    let coordinator = NSFileCoordinator()
    coordinator.coordinate(readingItemAt: url, options: .withoutChanges, error: &readError) { coordinatedURL in
      do {
        fileData = try Data(contentsOf: coordinatedURL)
      } catch {
        innerError = error
      }
    }
    if let readError { throw readError }
    if let innerError { throw innerError }
    return fileData ?? Data()
  }

  private static func decodeText(_ data: Data) -> String? {
    if let utf8 = String(data: data, encoding: .utf8) { return utf8 }
    if let utf16 = String(data: data, encoding: .utf16) { return utf16 }
    let gb18030 = CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue))
    if let gb = String(data: data, encoding: String.Encoding(rawValue: gb18030)) { return gb }
    return String(data: data, encoding: .isoLatin1)
  }

  private func complete(_ result: Result<PickedTextFilePayload?, Error>) {
    guard !finished else { return }
    finished = true
    finish(result)
  }
}

@_cdecl("init_plugin_mobile")
public func initPlugin() -> Plugin {
  return MobilePlugin()
}

private final class EditingStateHandler: NSObject, WKScriptMessageHandler {
  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    if let editing = message.body as? Bool {
      SubcastReadingMenu.isEditing = editing
    }
  }
}

private enum SubcastReadingMenu {
  static var isEditing = false
  static weak var targetWebView: WKWebView?
  private static var installed = false

  static func install(for webView: WKWebView) {
    targetWebView = webView
    guard !installed else { return }
    installed = true
    let cls: AnyClass = WKWebView.self
    let origSel = #selector(UIResponder.buildMenu(with:))
    let swapSel = #selector(WKWebView.subcast_buildMenu(with:))
    guard let origMethod = class_getInstanceMethod(cls, origSel),
          let swapMethod = class_getInstanceMethod(cls, swapSel) else { return }
    if class_addMethod(cls, origSel, method_getImplementation(swapMethod), method_getTypeEncoding(swapMethod)) {
      class_replaceMethod(cls, swapSel, method_getImplementation(origMethod), method_getTypeEncoding(origMethod))
    } else {
      method_exchangeImplementations(origMethod, swapMethod)
    }
  }
}

private extension WKWebView {
  @objc func subcast_buildMenu(with builder: UIMenuBuilder) {
    subcast_buildMenu(with: builder)
    guard self === SubcastReadingMenu.targetWebView,
          !SubcastReadingMenu.isEditing,
          builder.system == .context else { return }
    builder.remove(menu: .standardEdit)
    builder.remove(menu: .replace)
    builder.remove(menu: .format)
    builder.remove(menu: .spelling)
    builder.remove(menu: .speech)
    if #available(iOS 16.0, *) {
      builder.remove(menu: .lookup)
      builder.remove(menu: .share)
    }
    if #available(iOS 17.0, *) {
      builder.remove(menu: .autoFill)
    }
    if builder.menu(for: .root) != nil {
      builder.replaceChildren(ofMenu: .root) { _ in [] }
    }
  }
}
