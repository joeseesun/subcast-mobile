import AVFoundation
import Foundation

final class SpeechRender {
  private let synthesizer = AVSpeechSynthesizer()
  private let destination = FileManager.default.temporaryDirectory
    .appendingPathComponent(UUID().uuidString).appendingPathExtension("wav")
  private var file: AVAudioFile?
  private var completion: ((Result<String, Error>) -> Void)?

  func start(text: String, voice: String?, language: String, completion: @escaping (Result<String, Error>) -> Void) {
    self.completion = completion
    let utterance = AVSpeechUtterance(string: text)
    utterance.voice = voice.flatMap(AVSpeechSynthesisVoice.init(identifier:)) ?? AVSpeechSynthesisVoice(language: language)
    utterance.rate = AVSpeechUtteranceDefaultSpeechRate
    synthesizer.write(utterance) { [weak self] buffer in
      DispatchQueue.main.async { self?.receive(buffer) }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in
      guard let self = self, self.completion != nil else { return }
      self.finish(.failure(CocoaError(.fileWriteUnknown)))
    }
  }

  private func receive(_ buffer: AVAudioBuffer) {
    guard completion != nil else { return }
    guard let pcm = buffer as? AVAudioPCMBuffer else {
      finish(.failure(CocoaError(.fileWriteUnknown)))
      return
    }
    do {
      if pcm.frameLength == 0 {
        guard (file?.length ?? 0) > 0 else { throw CocoaError(.fileReadCorruptFile) }
        file = nil
        finish(.success(try Data(contentsOf: destination).base64EncodedString()))
        return
      }
      if file == nil {
        file = try AVAudioFile(forWriting: destination, settings: pcm.format.settings,
                               commonFormat: pcm.format.commonFormat, interleaved: pcm.format.isInterleaved)
      }
      try file?.write(from: pcm)
    } catch {
      finish(.failure(error))
    }
  }

  private func finish(_ result: Result<String, Error>) {
    let callback = completion
    completion = nil
    file = nil
    synthesizer.stopSpeaking(at: .immediate)
    if FileManager.default.fileExists(atPath: destination.path) {
      do { try FileManager.default.removeItem(at: destination) }
      catch { NSLog("SpeechRender cleanup failed: %@", error.localizedDescription) }
    }
    callback?(result)
  }
}
