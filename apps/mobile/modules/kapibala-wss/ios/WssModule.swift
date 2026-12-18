import ExpoModulesCore
import Foundation

/// 只接收 WSS 目标，沿用系统证书链校验。所有连接状态与回调在主队列串行处理。
public final class WssModule: Module {
  private var sockets: [String: WssConnection] = [:]

  /// JS 侧以随机 ID 区分各次拨号，迟到回调不能关闭或污染新连接。
  public func definition() -> ModuleDefinition {
    Name("KapibalaWss")
    Events("event")
    Function("open") { (id: String, address: String, timeout: Int) in
      DispatchQueue.main.async {
        guard let url = URL(string: address), url.scheme == "wss", url.host != nil,
              url.user == nil, url.password == nil else {
          self.emit(id, "error", "", "wss_handshake_unknown")
          return
        }
        self.sockets.removeValue(forKey: id)?.close()
        let connection = WssConnection()
        self.sockets[id] = connection
        connection.start(url, timeout) { [weak self, weak connection] kind, data, code in
          guard let self, let connection, self.sockets[id] === connection else { return }
          if kind == "error" || kind == "close" {
            self.sockets.removeValue(forKey: id)?.close()
          }
          self.emit(id, kind, data, code)
        }
      }
    }
    Function("sendText") { (id: String, text: String) in
      DispatchQueue.main.async { self.sockets[id]?.send(.string(text)) }
    }
    Function("sendBinary") { (id: String, encoded: String) in
      guard let data = Data(base64Encoded: encoded) else { return }
      DispatchQueue.main.async { self.sockets[id]?.send(.data(data)) }
    }
    Function("close") { (id: String) in
      DispatchQueue.main.async { self.sockets.removeValue(forKey: id)?.close() }
    }
    OnDestroy {
      DispatchQueue.main.async {
        self.sockets.values.forEach { $0.close() }
        self.sockets.removeAll()
      }
    }
  }

  private func emit(_ id: String, _ kind: String, _ data: String, _ code: String) {
    sendEvent("event", ["id": id, "kind": kind, "data": data, "errorCode": code])
  }
}

/// 使用临时会话且不跟随重定向。未识别的升级错误按安全失败处理，禁止猜测证书问题可回退。
private final class WssConnection: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  private var session: URLSession?
  private var task: URLSessionWebSocketTask?
  private var opened = false
  private var event: ((String, String, String) -> Void)?

  func start(_ url: URL, _ timeout: Int, _ emit: @escaping (String, String, String) -> Void) {
    event = emit
    let session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: .main)
    self.session = session
    task = session.webSocketTask(with: url)
    task?.resume()
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(max(1, timeout))) { [weak self] in
      if self?.opened == false { self?.event?("error", "", "dial_timeout") }
    }
  }

  func close() {
    event = nil
    task?.cancel(with: .goingAway, reason: nil)
    session?.invalidateAndCancel()
    task = nil
    session = nil
  }

  func send(_ message: URLSessionWebSocketTask.Message) {
    task?.send(message) { [weak self] error in
      if let error { DispatchQueue.main.async { self?.fail(error) } }
    }
  }

  private func receive() {
    task?.receive { [weak self] result in
      DispatchQueue.main.async {
        guard let self, self.task != nil else { return }
        switch result {
        case .success(.string(let text)): self.event?("text", text, "")
        case .success(.data(let bytes)): self.event?("binary", bytes.base64EncodedString(), "")
        case .failure(let error): self.fail(error); return
        @unknown default: self.event?("error", "", "transport_closed"); return
        }
        self.receive()
      }
    }
  }

  private func fail(_ error: Error) {
    let code: String
    switch (error as? URLError)?.code {
    case .cannotFindHost, .dnsLookupFailed: code = "dns_failed"
    case .cannotConnectToHost, .notConnectedToInternet, .networkConnectionLost:
      code = opened ? "transport_closed" : "network_unreachable"
    case .timedOut: code = opened ? "transport_closed" : "dial_timeout"
    case .secureConnectionFailed, .serverCertificateHasBadDate, .serverCertificateUntrusted,
         .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid, .clientCertificateRejected,
         .clientCertificateRequired: code = "tls_error"
    default: code = opened ? "transport_closed" : "wss_handshake_unknown"
    }
    event?("error", "", code)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask,
                  willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                  didOpenWithProtocol protocol: String?) {
    opened = true
    event?("open", "", "")
    receive()
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                  didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    event?("close", "", opened ? "transport_closed" : "wss_handshake_unknown")
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if let error { fail(error) }
  }
}
