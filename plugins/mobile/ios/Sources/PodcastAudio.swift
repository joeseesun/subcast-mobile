import AVFoundation
import Foundation
import Tauri
import UIKit

struct PodcastCommand: Decodable {
  let session: String
  let action: String
  let episodeId: String?
  let url: String?
  let value: Double?
  let rate: Double?
  let video: Bool?
  let revision: Int?
  let autoplay: Bool?
  let layout: PodcastVideoLayout?
  let youtubeID: String?
  let youtubeLabels: PodcastYouTubeLabels?
  let cues: [PodcastCue]?
}

struct PlaybackCheckpoint: Codable {
  let episodeId: String
  let time: Double
  let updatedAt: Double
}

/// One subtitle line pair on the episode's timeline (seconds), as the page's overlay would show it.
struct PodcastCue: Codable {
  let s: Double
  let e: Double
  let zh: String?
  let o: String?
}

/// One selected episode. Preparing an item may fetch and decode audio, but never starts the clock.
final class PodcastAudio {
  private(set) var session = ""
  private(set) var player: AVPlayer?
  private(set) var currentEpisodeId: String?
  var hasActivePlayer: Bool { player != nil }
  var isPlayingOrWantsPlay: Bool { wantsPlay || (player?.timeControlStatus == .playing) }
  private var hasVideo = false
  var currentTimeSeconds: Double { currentPosition() }
  private var stallTimer: DispatchWorkItem?
  var isSystemVideoFullscreen: (() -> Bool)?
  var onNowPlayingRefresh: ((_ playing: Bool, _ position: Double) -> Void)?
  private var itemStatus: NSKeyValueObservation?
  private var playerStatus: NSKeyValueObservation?
  private var positioning = false
  private var timeStatus: NSKeyValueObservation?
  private var periodic: Any?
  private var notifications = [NSObjectProtocol]()
  private var wantsPlay = false
  private var wasPlayingBeforeInterruption = false
  private var revision = 0
  private var ready = false
  private var rate: Float = 1
  private var position: Double = 0
  private var lastBuffer: Double = -1
  private var lastCheckpointAt: TimeInterval = 0
  private var bufferObserver: NSKeyValueObservation?
  private let checkpointKey = "subcast.lastPlayback"
  var notify: ((JSObject) -> Void)?

  func readCheckpoint() -> PlaybackCheckpoint? {
    guard let data = UserDefaults.standard.data(forKey: checkpointKey) else { return nil }
    return try? JSONDecoder().decode(PlaybackCheckpoint.self, from: data)
  }

  private func currentPosition() -> Double {
    guard let p = player else { return position }
    let t = ready ? p.currentTime().seconds : position
    return t.isFinite ? max(0, t) : max(0, position)
  }

  private func saveCheckpoint(force: Bool = false) {
    guard let episodeId = currentEpisodeId, !episodeId.isEmpty, player != nil else { return }
    let now = Date().timeIntervalSince1970
    if !force && now - lastCheckpointAt < 5 { return }
    let t = currentPosition()
    if !force && t <= 0 { return }
    lastCheckpointAt = now
    let cp = PlaybackCheckpoint(episodeId: episodeId, time: t, updatedAt: now * 1000)
    if let data = try? JSONEncoder().encode(cp) {
      UserDefaults.standard.set(data, forKey: checkpointKey)
    }
  }

  private func activateAudioSession() {
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playback, mode: .spokenAudio, options: [])
    try? session.setActive(true)
  }

  func nativePlay() {
    guard player != nil else { return }
    wasPlayingBeforeInterruption = false
    wantsPlay = true
    activateAudioSession()
    if ready { start() }
    let t = currentPosition()
    saveCheckpoint(force: true)
    onNowPlayingRefresh?(true, t)
    publish("remote")
  }

  func nativePause() {
    guard let p = player else { return }
    wasPlayingBeforeInterruption = false
    wantsPlay = false
    p.pause()
    let t = currentPosition()
    saveCheckpoint(force: true)
    onNowPlayingRefresh?(false, t)
    publish("remote")
  }

  func nativeToggle() {
    if wantsPlay || (player?.timeControlStatus == .playing) { nativePause() }
    else { nativePlay() }
  }

  func nativeSkip(by delta: Double) {
    nativeSeek(to: currentPosition() + delta)
  }

  func nativeSeek(to seconds: Double) {
    guard let p = player else { return }
    let maxDur = p.currentItem?.duration.seconds
    var target = max(0, seconds)
    if let d = maxDur, d.isFinite, d > 0 { target = min(target, d) }
    position = target
    let keepPlaying = wantsPlay || (p.timeControlStatus == .playing)
    if ready {
      p.cancelPendingPrerolls()
      p.seek(to: CMTime(seconds: target, preferredTimescale: 600)) { [weak self] _ in
        DispatchQueue.main.async {
          guard let self, self.player === p else { return }
          if self.wantsPlay { self.start() }
          self.saveCheckpoint(force: true)
          self.onNowPlayingRefresh?(self.wantsPlay, target)
          self.publish("remote")
        }
      }
    }
    saveCheckpoint(force: true)
    onNowPlayingRefresh?(keepPlaying, target)
    publish("remote")
  }

  func reset() {
    stop()
    session = ""
  }

  func apply(_ command: PodcastCommand) {
    // A page that just loaded owns no player. After iOS kills the web content process the page loads again with a
    // new session, and the old player would keep playing with nothing on screen to stop it.
    if command.action == "reset" { stop(); session = ""; return }
    if command.action == "status" { publish(); return }
    if command.action == "prepare" {
      guard let raw = command.url else { return }
      let parsed = URL(string: raw) ?? (raw.hasPrefix("file://") ? URL(fileURLWithPath: String(raw.dropFirst(7))) : nil)
      guard let url = parsed, ["http", "https", "file"].contains(url.scheme?.lowercased() ?? "") else { return }
      stop()
      session = command.session
      currentEpisodeId = command.episodeId
      position = max(0, command.value ?? 0)
      rate = Float(command.rate ?? 1)
      let item = AVPlayerItem(url: url)
      hasVideo = command.video == true
      item.preferredForwardBufferDuration = hasVideo ? 12 : 20
      let p = AVPlayer(playerItem: item)
      player = p
      p.automaticallyWaitsToMinimizeStalling = true
      itemStatus = item.observe(\.status, options: [.initial, .new]) { [weak self] _, _ in
        DispatchQueue.main.async { self?.prepareIfReady(p) }
      }
      playerStatus = p.observe(\.status, options: [.initial, .new]) { [weak self] _, _ in
        DispatchQueue.main.async { self?.prepareIfReady(p) }
      }
      timeStatus = p.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
        DispatchQueue.main.async {
          guard let self, self.player === p else { return }
          if self.hasVideo && self.ready && self.isSystemVideoFullscreen?() == true {
            self.wantsPlay = p.timeControlStatus != .paused
          }
          if UIApplication.shared.applicationState == .background {
            if p.timeControlStatus == .playing {
              self.onNowPlayingRefresh?(true, self.currentPosition())
            } else if p.timeControlStatus == .paused && !self.wantsPlay {
              self.onNowPlayingRefresh?(false, self.currentPosition())
            }
          }
          self.publish()
        }
      }
      bufferObserver = item.observe(\.loadedTimeRanges, options: [.new]) { [weak self] _, _ in
        DispatchQueue.main.async {
          guard let self = self, self.player === p, self.ready else { return }
          let end = self.bufferEnd()
          // Waiting for AVPlayer's own "won't stall" estimate can take seconds on a progressive file: three
          // seconds in hand is enough to start; a later stall waits again by itself.
          if self.wantsPlay, p.timeControlStatus == .waitingToPlayAtSpecifiedRate, end - p.currentTime().seconds >= 3 {
            p.playImmediately(atRate: self.rate)
          }
          if abs(self.lastBuffer - end) >= 1 { self.lastBuffer = end; self.publish() }
        }
      }
      periodic = p.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 2), queue: .main) { [weak self] _ in
        guard let self, self.player === p else { return }
        self.saveCheckpoint(force: false)
        self.publish()
      }
      let center = NotificationCenter.default
      notifications.append(center.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { [weak self] _ in
        guard let self = self, self.player === p else { return }
        self.wasPlayingBeforeInterruption = false
        self.wantsPlay = false
        self.saveCheckpoint(force: true)
        self.onNowPlayingRefresh?(false, self.currentPosition())
        self.publish("ended")
      })
      notifications.append(center.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main) { [weak self] _ in
        if self?.player === p { self?.publish("failed") }
      })
      notifications.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
        guard let self, self.player === p else { return }
        guard let typeRaw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else { return }
        switch type {
        case .began:
          let active = self.wantsPlay || p.timeControlStatus == .playing
          self.wasPlayingBeforeInterruption = active
          self.wantsPlay = false
          p.pause()
          self.saveCheckpoint(force: true)
          self.onNowPlayingRefresh?(false, self.currentPosition())
          self.publish("interrupted")
        case .ended:
          let optRaw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
          let options = AVAudioSession.InterruptionOptions(rawValue: optRaw)
          if self.wasPlayingBeforeInterruption && options.contains(.shouldResume) {
            self.wasPlayingBeforeInterruption = false
            self.wantsPlay = true
            if self.ready { self.start() }
            self.onNowPlayingRefresh?(true, self.currentPosition())
            self.publish("resumed")
          } else {
            self.wasPlayingBeforeInterruption = false
          }
        @unknown default:
          break
        }
      })
      notifications.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] note in
        guard let self, self.player === p else { return }
        if (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue {
          self.wasPlayingBeforeInterruption = false
          self.wantsPlay = false
          p.pause()
          self.saveCheckpoint(force: true)
          self.onNowPlayingRefresh?(false, self.currentPosition())
          self.publish("interrupted")
        }
      })
      notifications.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
        guard let self, self.player === p else { return }
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio, options: [])
        self.publish()
      })
      for name in [UIApplication.willResignActiveNotification, UIApplication.didEnterBackgroundNotification, UIApplication.willTerminateNotification] {
        notifications.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
          self?.saveCheckpoint(force: true)
        })
      }
      return
    }
    guard session == command.session, let p = player else { return }
    if let revision = command.revision { self.revision = revision }
    switch command.action {
    case "dispose": stop(); return
    case "pause":
      wasPlayingBeforeInterruption = false
      wantsPlay = false
      p.pause()
      saveCheckpoint(force: true)
    case "toggle" where wantsPlay:
      wasPlayingBeforeInterruption = false
      wantsPlay = false
      p.pause()
      saveCheckpoint(force: true)
    case "toggle", "play":
      wasPlayingBeforeInterruption = false
      wantsPlay = true
      if ready { start() }
    case "seek":
      position = max(0, command.value ?? 0)
      wantsPlay = true
      if ready {
        p.cancelPendingPrerolls()
        p.seek(to: CMTime(seconds: position, preferredTimescale: 600))
        start()
      }
      saveCheckpoint(force: true)
    case "rate": rate = Float(command.value ?? 1); if wantsPlay && ready { p.rate = rate }
    case "mute": p.isMuted = (command.value ?? 0) != 0
    default: return
    }
    publish()
  }

  func returnedToInlineVideo() {
    guard hasVideo, ready, wantsPlay, let player, player.timeControlStatus == .paused else { return }
    start()
    publish()
  }

  func detachedVideoForBackground() {
    guard hasVideo, wantsPlay, let p = player else { return }
    DispatchQueue.main.async { [weak self, weak p] in
      guard let self, let p, self.player === p, self.wantsPlay, p.timeControlStatus == .paused else { return }
      self.start()
      self.onNowPlayingRefresh?(true, self.currentPosition())
      self.publish("remote")
    }
  }

  private func prepareIfReady(_ p: AVPlayer) {
    guard player === p, let item = p.currentItem else { return }
    if item.status == .failed || p.status == .failed { publish("failed"); return }
    guard p.status == .readyToPlay, item.status == .readyToPlay, !ready, !positioning else { return }
    let duration = item.duration.seconds
    if duration.isFinite && position >= duration - 1 { position = 0 }
    let target = position
    let finish = {
      guard self.player === p else { return }
      self.positioning = false
      if self.position != target { self.prepareIfReady(p); return }
      self.ready = true
      self.stallTimer?.cancel()
      self.stallTimer = nil
      if self.wantsPlay { self.start() }
      else if p.status == .readyToPlay && p.rate == 0 { p.preroll(atRate: self.rate) { _ in } }
      self.publish()
    }
    if target > 0 {
      positioning = true
      p.seek(to: CMTime(seconds: target, preferredTimescale: 600)) { _ in DispatchQueue.main.async { finish() } }
    } else { finish() }
  }

  private func start() {
    guard let p = player else { return }
    p.cancelPendingPrerolls()
    activateAudioSession()
    if let duration = p.currentItem?.duration.seconds, duration.isFinite, p.currentTime().seconds >= duration - 0.1 {
      p.seek(to: .zero)
    }
    if p.currentItem?.isPlaybackLikelyToKeepUp == true || bufferEnd() - p.currentTime().seconds >= 3 { p.playImmediately(atRate: rate) }
    else { p.rate = rate }
  }

  private func bufferEnd() -> Double {
    guard let p = player else { return 0 }
    let time = p.currentTime().seconds
    for value in p.currentItem?.loadedTimeRanges ?? [] {
      let range = value.timeRangeValue
      if range.start.seconds <= time + 0.1 && range.end.seconds >= time { return range.end.seconds }
    }
    return 0
  }

  private func publish(_ event: String = "") {
    guard let p = player else { return }
    let time = ready ? p.currentTime().seconds : position
    let duration = p.currentItem?.duration.seconds ?? 0
    let playing = p.timeControlStatus == .playing
    let buffered = bufferEnd()
    let waiting = wantsPlay && !playing
    if hasVideo && waiting && event != "failed" && UIApplication.shared.applicationState != .background {
      if stallTimer == nil {
        let timer = DispatchWorkItem { [weak self, weak p] in
          guard let self, let p, self.player === p, self.wantsPlay, p.timeControlStatus != .playing else { return }
          self.publish("failed")
        }
        stallTimer = timer
        // Opening a progressive file can require several metadata ranges before the first seek.
        DispatchQueue.main.asyncAfter(deadline: .now() + (ready ? 11 : 24), execute: timer)
      }
    } else {
      stallTimer?.cancel()
      stallTimer = nil
    }
    notify?(["session": session, "event": event, "time": time.isFinite ? time : 0,
             "duration": duration.isFinite ? duration : 0, "buffer": buffered.isFinite ? buffered : 0,
             "playing": playing, "waiting": waiting, "revision": revision])
  }

  private func stop() {
    saveCheckpoint(force: true)
    stallTimer?.cancel(); stallTimer = nil
    itemStatus = nil; playerStatus = nil; timeStatus = nil; bufferObserver = nil
    if let observer = periodic { player?.removeTimeObserver(observer) }
    notifications.forEach { NotificationCenter.default.removeObserver($0) }
    notifications.removeAll()
    periodic = nil
    player?.cancelPendingPrerolls()
    player?.pause()
    player?.replaceCurrentItem(with: nil)
    player = nil; currentEpisodeId = nil; ready = false; positioning = false; wantsPlay = false; wasPlayingBeforeInterruption = false; lastBuffer = -1; hasVideo = false; revision = 0
  }
}
