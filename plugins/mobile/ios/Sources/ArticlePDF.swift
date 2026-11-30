import UIKit
import WebKit

final class ArticlePDF: NSObject, WKNavigationDelegate {
  private final class PageRenderer: UIPrintPageRenderer {
    override var paperRect: CGRect { CGRect(x: 0, y: 0, width: 595, height: 842) }
    override var printableRect: CGRect { paperRect.insetBy(dx: 44, dy: 44) }
  }

  private var webView: WKWebView?
  private var completion: ((Result<URL, Error>) -> Void)?
  private let title: String

  init(title: String) { self.title = title }

  func start(html: String, in host: UIView, completion: @escaping (Result<URL, Error>) -> Void) {
    self.completion = completion
    let configuration = WKWebViewConfiguration()
    configuration.defaultWebpagePreferences.allowsContentJavaScript = false
    configuration.websiteDataStore = .nonPersistent()
    let view = WKWebView(frame: CGRect(x: -595, y: 0, width: 595, height: 842), configuration: configuration)
    view.navigationDelegate = self
    host.addSubview(view)
    webView = view
    view.loadHTMLString(html, baseURL: nil)
    DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in
      self?.finish(.failure(CocoaError(.fileReadUnknown)))
    }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    DispatchQueue.main.async { [weak self] in self?.render(webView) }
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    finish(.failure(error))
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    finish(.failure(error))
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    finish(.failure(CocoaError(.fileReadUnknown)))
  }

  private func render(_ view: WKWebView) {
    guard completion != nil else { return }
    let renderer = PageRenderer()
    renderer.addPrintFormatter(view.viewPrintFormatter(), startingAtPageAt: 0)
    let count = renderer.numberOfPages
    guard count > 0 else { finish(.failure(CocoaError(.fileWriteUnknown))); return }
    renderer.prepare(forDrawingPages: NSRange(location: 0, length: count))
    let format = UIGraphicsPDFRendererFormat()
    format.documentInfo = [kCGPDFContextTitle as String: title, kCGPDFContextCreator as String: "SubCast"]
    let pdf = UIGraphicsPDFRenderer(bounds: renderer.paperRect, format: format).pdfData { context in
      for page in 0..<count {
        context.beginPage()
        renderer.drawPage(at: page, in: renderer.paperRect)
      }
    }
    let forbidden = CharacterSet(charactersIn: "/\\:?*\"<>|").union(.controlCharacters)
    let safeTitle = title.components(separatedBy: forbidden).joined(separator: " ")
    var fileName = ""
    var byteCount = 0
    for character in safeTitle {
      byteCount += String(character).utf8.count
      if byteCount > 240 { break }
      fileName.append(character)
    }
    let name = fileName.trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    do {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
      let destination = directory.appendingPathComponent(name.isEmpty ? "SubCast" : name).appendingPathExtension("pdf")
      try pdf.write(to: destination, options: .atomic)
      finish(.success(destination))
    } catch {
      Self.clean(directory)
      finish(.failure(error))
    }
  }

  static func clean(_ directory: URL) {
    if FileManager.default.fileExists(atPath: directory.path) {
      do { try FileManager.default.removeItem(at: directory) }
      catch { NSLog("ArticlePDF cleanup failed: %@", error.localizedDescription) }
    }
  }

  private func finish(_ result: Result<URL, Error>) {
    let callback = completion
    completion = nil
    webView?.navigationDelegate = nil
    webView?.removeFromSuperview()
    webView = nil
    callback?(result)
  }
}
