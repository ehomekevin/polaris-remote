import Foundation

/// One JSON-over-WebSocket connection to a hub (here: the host's LAN hub, `ws://<ip>:<port>`).
/// Handles `welcome` → `register` / `register:auth`, keepalive pings, and hands every other message to `onMessage`.
@MainActor
public final class SignalingClient {
  public enum State: Equatable, Sendable {
    case idle
    case connecting
    case registered
    case closed(String)
  }

  public let url: URL
  public let clientId: String
  public private(set) var state: State = .idle {
    didSet { if state != oldValue { onState?(state) } }
  }
  /// The host descriptor from `registered.host` / `host:update` (LAN hubs list only the host).
  public private(set) var host: JSONValue?
  public private(set) var registerAuthOk = false

  public var onMessage: ((JSONValue) -> Void)?
  public var onState: ((State) -> Void)?
  public var onHostUpdate: ((JSONValue) -> Void)?

  private let signer: DeviceSigner
  private let registerPayload: [String: JSONValue]
  private var task: URLSessionWebSocketTask?
  private var pingTask: Task<Void, Never>?
  private var registeredWaiters: [CheckedContinuation<JSONValue?, Error>] = []
  private let session: URLSession

  /// `registerPayload` holds the fields of the `register` message besides `type` and `clientId`
  /// (name, os, runtime, publicKeyHex, fingerprint, capabilities…; see `SignalingClient.defaultRegister`).
  public init(
    url: URL, clientId: String, signer: DeviceSigner, registerPayload: [String: JSONValue],
    session: URLSession = .shared
  ) {
    self.url = url
    self.clientId = clientId
    self.signer = signer
    self.registerPayload = registerPayload
    self.session = session
  }

  public static func defaultRegister(signer: DeviceSigner, name: String, os: String = "ios") -> [String: JSONValue] {
    [
      "codeId": "", "name": .string(name), "os": .string(os), "runtime": .string(os), "ephemeral": true,
      "specs": [:], "monitors": [], "allowAssist": false, "assistCode": "",
      "capabilities": [
        "screenCapture": false, "inputInjection": false, "realFs": false, "realTerminal": false,
        "realPortForward": false,
      ],
      "publicKeyHex": .string(signer.publicKeyHex),
      "fingerprint": .string(PeerAuth.fingerprint(publicKeyHex: signer.publicKeyHex)),
    ]
  }

  /// Connects and resolves once the hub has answered `register` (returns the host descriptor, if attached).
  @discardableResult
  public func connect(timeout: TimeInterval = 8) async throws -> JSONValue? {
    if state == .registered { return host }
    state = .connecting
    let t = session.webSocketTask(with: url)
    t.maximumMessageSize = 32 * 1024 * 1024
    task = t
    t.resume()
    var reg: [String: JSONValue] = registerPayload
    reg["type"] = "register"
    reg["clientId"] = .string(clientId)
    send(.object(reg))
    receiveLoop(t)
    startPings()
    let timer = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(timeout))
      guard let self, !Task.isCancelled, self.state != .registered else { return }
      self.close(reason: "signaling-timeout")
    }
    defer { timer.cancel() }
    return try await withCheckedThrowingContinuation { registeredWaiters.append($0) }
  }

  public func send(_ message: JSONValue) {
    guard let task else { return }
    task.send(.string(JSONCodec.serialize(message))) { [weak self] error in
      guard let error else { return }
      Task { @MainActor in self?.fail("send: \(error.localizedDescription)") }
    }
  }

  public func close(reason: String = "closed") {
    pingTask?.cancel()
    pingTask = nil
    task?.cancel(with: .normalClosure, reason: nil)
    task = nil
    fail(reason)
  }

  // MARK: - Internals

  private func fail(_ reason: String) {
    if case .closed = state { return }
    state = .closed(reason)
    let waiters = registeredWaiters
    registeredWaiters = []
    waiters.forEach { $0.resume(throwing: E2EError(reason)) }
  }

  private func receiveLoop(_ t: URLSessionWebSocketTask) {
    Task { @MainActor [weak self] in
      while let self, self.task === t {
        do {
          let msg = try await t.receive()
          let text: String
          switch msg {
          case .string(let s): text = s
          case .data: continue  // the hub ignores binary frames; so do we
          @unknown default: continue
          }
          guard let value = try? JSONCodec.parse(text) else { continue }
          self.handle(value)
        } catch {
          self.fail("socket: \(error.localizedDescription)")
          return
        }
      }
    }
  }

  private func startPings() {
    pingTask?.cancel()
    pingTask = Task { @MainActor [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(5))
        guard let self, self.task != nil else { return }
        self.send(["type": "ping", "ts": .int(nowMs())])
      }
    }
  }

  private func handle(_ msg: JSONValue) {
    switch msg["type"]?.stringValue ?? "" {
    case "welcome":
      if let nonce = msg["registerNonce"]?.stringValue, !nonce.isEmpty,
        let auth = try? PeerAuth.registerAuth(signer: signer, registerNonce: nonce, clientId: clientId, nowMs: nowMs())
      {
        send(["type": "register:auth", "clientId": .string(clientId), "registerAuth": auth])
      }
    case "register:auth_result":
      registerAuthOk = msg["ok"]?.boolValue == true
    case "registered":
      host = msg["host"]
      state = .registered
      let waiters = registeredWaiters
      registeredWaiters = []
      waiters.forEach { $0.resume(returning: host) }
      if let host { onHostUpdate?(host) }
    case "host:update":
      host = msg["host"]
      if let host { onHostUpdate?(host) }
    case "pong":
      break
    default:
      onMessage?(msg)
    }
  }
}

public func nowMs() -> Int64 { Int64((Date().timeIntervalSince1970 * 1000).rounded()) }
