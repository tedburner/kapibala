import ExpoModulesCore
import Foundation

/// 只接收 WSS 目标，沿用系统证书链校验。网络收发与 Base64 编码在专用串行队列执行，绝不阻塞 UI 主线程。
public final class WssModule: Module {
  private let ioQueue = DispatchQueue(label: "app.kapibala.wss.io", qos: .userInitiated)
  private var sockets: [String: WssConnection] = [:]

  /// JS 侧以随机 ID 区分各次拨号，迟到回调不能关闭或污染新连接。
  public func definition() -> ModuleDefinition {
    Name("KapibalaWss")
    Events("event")
    Function("open") { (id: String, address: String, timeout: Int) in
      self.ioQueue.async {
        guard let url = URL(string: address), url.scheme == "wss", url.host != nil,
              url.user == nil, url.password == nil else {
          self.emit(id, "error", "", "wss_handshake_unknown")
          return
        }
        self.sockets.removeValue(forKey: id)?.close()
        let connection = WssConnection(queue: self.ioQueue)
        self.sockets[id] = connection
        let clampedTimeout = min(30_000, max(500, timeout))
        connection.start(url, clampedTimeout) { [weak self, weak connection] kind, data, code in
          guard let self, let connection, self.sockets[id] === connection else { return }
          if kind == "error" || kind == "close" {
            self.sockets.removeValue(forKey: id)?.close()
          }
          self.emit(id, kind, data, code)
        }
      }
    }
    Function("sendText") { (id: String, text: String) in
      self.ioQueue.async { self.sockets[id]?.send(.string(text)) }
    }
    Function("sendBinary") { (id: String, encoded: String) in
      self.ioQueue.async {
        guard let data = Data(base64Encoded: encoded) else {
          self.sockets.removeValue(forKey: id)?.close()
          self.emit(id, "error", "", "transport_closed")
          return
        }
        self.sockets[id]?.send(.data(data))
      }
    }
    Function("close") { (id: String) in
      self.ioQueue.async { self.sockets.removeValue(forKey: id)?.close() }
    }
    OnDestroy {
      self.ioQueue.async {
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
  private let queue: DispatchQueue
  private let delegateQueue: OperationQueue
  private var session: URLSession?
  private var task: URLSessionWebSocketTask?
  private var opened = false
  private var event: ((String, String, String) -> Void)?

  init(queue: DispatchQueue) {
    self.queue = queue
    let opQueue = OperationQueue()
    opQueue.maxConcurrentOperationCount = 1
    opQueue.underlyingQueue = queue
    self.delegateQueue = opQueue
  }

  func start(_ url: URL, _ timeout: Int, _ emit: @escaping (String, String, String) -> Void) {
    event = emit
    let session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: delegateQueue)
    self.session = session
    task = session.webSocketTask(with: url)
    task?.resume()
    queue.asyncAfter(deadline: .now() + .milliseconds(timeout)) { [weak self] in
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
      if let error { self?.queue.async { self?.fail(error) } }
    }
  }

  private func receive() {
    task?.receive { [weak self] result in
      self?.queue.async {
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
    if opened {
      event?("error", "", "transport_closed")
      return
    }
    let nsError = error as NSError
    if nsError.domain == NSPOSIXErrorDomain {
      switch Int32(nsError.code) {
      case ETIMEDOUT:
        event?("error", "", "dial_timeout")
        return
      case ECONNREFUSED, ENETUNREACH, EHOSTUNREACH, ENETDOWN:
        event?("error", "", "network_unreachable")
        return
      default:
        break
      }
    }
    let code: String
    switch (error as? URLError)?.code {
    case .cannotFindHost, .dnsLookupFailed: code = "dns_failed"
    case .cannotConnectToHost, .notConnectedToInternet, .networkConnectionLost:
      code = "network_unreachable"
    case .timedOut: code = "dial_timeout"
    case .secureConnectionFailed, .serverCertificateHasBadDate, .serverCertificateUntrusted,
         .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid, .clientCertificateRejected,
         .clientCertificateRequired: code = "tls_error"
    default: code = "wss_handshake_unknown"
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
