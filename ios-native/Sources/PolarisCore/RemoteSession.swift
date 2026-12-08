import Foundation

/// Data-channel labels and options the controller creates before its offer (src/services/webrtcSession.ts).
public enum DataChannelLabel {
  public static let streamer = "STREAMER_DATA_CHANNEL"
  public static let control = "CONTROL_DATA_CHANNEL"
  public static let mouseMove = "MOUSE_MOVE_CHANNEL"
  public static let text = "TEXT_DATA_CHANNEL"
  public static let binary = "BINARY_DATA_CHANNEL"
  public static let mediaVideo = "MEDIA_VIDEO_CHANNEL"

  /// (label, ordered, maxRetransmits) in creation order.
  public static let all: [(label: String, ordered: Bool, maxRetransmits: Int?)] = [
    (streamer, true, nil), (control, true, nil), (mouseMove, false, 0), (text, true, nil), (binary, true, nil),
    (mediaVideo, false, 0),
  ]
}

/// The WebRTC side, implemented by the app on top of libwebrtc. PolarisCore only sees SDP strings, ICE candidates as
/// JSON, and data-channel payloads; video tracks stay in the app.
@MainActor
public protocol PeerTransport: AnyObject {
  /// A local ICE candidate as `RTCIceCandidate.toJSON()`: `{candidate, sdpMid, sdpMLineIndex}`.
  var onLocalCandidate: ((JSONValue) -> Void)? { get set }
  /// Text or binary payload received on a data channel.
  var onChannelText: ((_ label: String, _ text: String) -> Void)? { get set }
  var onChannelData: ((_ label: String, _ data: Data) -> Void)? { get set }
  /// "new" | "checking" | "connected" | "disconnected" | "failed" | "closed".
  var onConnectionState: ((String) -> Void)? { get set }

  /// Creates the peer connection (max-bundle, rtcp-mux, the given ICE servers), recvonly video + audio transceivers
  /// and every `DataChannelLabel.all` channel.
  func open(iceServers: [JSONValue]) throws
  /// Creates the offer, sets it as the local description and returns its SDP.
  func createOffer(iceRestart: Bool) async throws -> String
  func setRemoteAnswer(_ sdp: String) async throws
  func addRemoteCandidate(_ candidate: JSONValue)
  /// False when the channel is not open (the caller may fall back to the hub).
  func sendText(_ text: String, on label: String) -> Bool
  /// Bytes queued on the channel (to drop mouse moves under backpressure).
  func bufferedAmount(on label: String) -> Int
  func close()
}

/// The controller side of one remote session against a host on a LAN hub: D7 handshake, sealed signaling, bound SDP,
/// RPC, input and the native media path. UI code observes the callbacks.
@MainActor
public final class RemoteSession {
  public enum State: Equatable, Sendable {
    case idle
    case requesting
    case negotiating
    case connected
    case ended(String)
  }

  public enum Identity: Equatable, Sendable {
    /// Bound, and the host key is the one this device already knew.
    case verified
    /// Bound, but first contact: compare the six digits with the host.
    case session(code: String)
    /// The host answered without D7 (older host).
    case unverified
  }

  public let signaling: SignalingClient
  public let signer: DeviceSigner
  public let hostClientId: String
  public let hostOS: String
  public let sessionId: String
  public private(set) var state: State = .idle {
    didSet { if state != oldValue { onState?(state) } }
  }
  public private(set) var identity: Identity?
  public private(set) var hostPublicKeyHex: String?
  public private(set) var grantedMode = ""

  public var onState: ((State) -> Void)?
  public var onIdentity: ((Identity) -> Void)?
  /// Reassembled native-media video frames (only after `startNativeMedia`).
  public var onMediaPacket: ((MediaPacket) -> Void)?
  /// `channel:event` payloads and other host messages the UI may care about (e.g. `control:untrusted`).
  public var onHostEvent: ((JSONValue) -> Void)?
  public var log: ((String) -> Void)?
  /// WebRTC connection state ("checking", "connected", "failed"…), for the UI.
  public var onPeerState: ((String) -> Void)?

  private var transport: PeerTransport?
  private var pending: E2E.PendingHandshake?
  private var keys: E2E.SessionKeys?
  private var seal: SignalSeal?
  private var bindSeq: Int64 = 0
  private var lastAnswerSeq: Int64 = -1
  private var pinnedHostFps: [String]?
  private var localOfferSdp = ""
  private var acceptWaiter: CheckedContinuation<JSONValue, Error>?
  private var answerWaiter: CheckedContinuation<JSONValue, Error>?
  private var rpcWaiters: [String: CheckedContinuation<JSONValue, Error>] = [:]
  private var queuedCandidates: [JSONValue] = []
  private var remoteDescriptionSet = false
  private let reassembler = VideoFrameReassembler()
  private var lastKeyframeRequest: TimeInterval = 0
  public private(set) var virtualDisplayId: Int64?

  /// `expectedHostKey`: the host key from pairing or a previous session; a different key aborts (`unexpected-host-key`).
  private let expectedHostKey: String?

  public init(
    signaling: SignalingClient, signer: DeviceSigner, hostClientId: String, hostOS: String,
    expectedHostKey: String? = nil, sessionId: String? = nil
  ) {
    self.signaling = signaling
    self.signer = signer
    self.hostClientId = hostClientId
    self.hostOS = hostOS
    self.expectedHostKey = expectedHostKey?.lowercased()
    self.sessionId = sessionId ?? Self.makeSessionId()
    reassembler.onVideoLoss = { [weak self] in self?.requestKeyframe() }
  }

  public static func makeSessionId() -> String {
    let alphabet = Array("0123456789abcdefghijklmnopqrstuvwxyz")
    return "sess_\(nowMs())_" + String((0..<4).map { _ in alphabet.randomElement()! })
  }

  // MARK: - Session request (D7 L1)

  /// Sends `session:request` with a signed `peerAuth` and the `e2e` block, waits for the host's decision (the host
  /// user may have to click accept) and verifies `hostAuth`. Throws with the host's message on reject.
  public func request(mode: String = "control", timeout: TimeInterval = 90) async throws {
    state = .requesting
    signaling.onMessage = { [weak self] msg in self?.handleSignal(msg) }
    let ts = nowMs()
    var peerAuth = try PeerAuth.sessionPeerAuth(
      signer: signer, sessionId: sessionId, controllerClientId: signaling.clientId, hostClientId: hostClientId,
      nowMs: ts)
    let hs = try E2E.beginControllerHandshake(
      signer: signer, sessionId: sessionId, controllerClientId: signaling.clientId, hostClientId: hostClientId, ts: ts)
    pending = hs
    peerAuth["alg"] = .string(signer.alg)
    peerAuth["e2e"] = hs.e2e
    signaling.send([
      "type": "session:request", "sessionId": .string(sessionId), "targetClientId": .string(hostClientId),
      "mode": .string(mode), "requireCode": false, "peerAuth": .object(peerAuth),
    ])
    let accept = try await waitFor(timeout: timeout, waiter: .accept) { self.acceptWaiter = $0 }
    try completeHandshake(accept)
  }

  private func completeHandshake(_ accept: JSONValue) throws {
    grantedMode = accept["grantedMode"]?.stringValue ?? "control"
    guard let pending else { throw E2EError("no-pending-handshake") }
    guard let hostAuth = accept["hostAuth"], hostAuth.objectValue != nil else {
      identity = .unverified
      onIdentity?(.unverified)
      log?("host answered without D7 binding")
      return
    }
    let verified = try E2E.verifyHostAuth(hostAuth, pending: pending, nowMs: nowMs())
    if let expectedHostKey, expectedHostKey != verified.hostPub {
      end(reason: "unexpected-host-key")
      throw E2EError("unexpected-host-key")
    }
    // The hub stamps the sender's register:auth key; it must be the key that signed hostAuth.
    if let stamped = accept["fromVerifiedPublicKeyHex"]?.stringValue, !stamped.isEmpty, stamped.lowercased() != verified.hostPub {
      log?("hub-stamped host key differs from hostAuth key")
    }
    keys = verified.keys
    hostPublicKeyHex = verified.hostPub
    seal = SignalSeal(K: verified.keys.K, sessionId: sessionId)
    self.pending = nil
    let id: Identity = expectedHostKey != nil ? .verified : .session(code: verified.sas)
    identity = id
    onIdentity?(id)
  }

  // MARK: - WebRTC (D7 L2)

  /// Opens the peer connection, sends a bound offer, verifies the bound answer.
  public func connect(transport: PeerTransport, iceServers: [JSONValue] = []) async throws {
    self.transport = transport
    state = .negotiating
    transport.onLocalCandidate = { [weak self] c in
      guard let self else { return }
      self.signaling.send([
        "type": "webrtc:ice", "toClientId": .string(self.hostClientId), "sessionId": .string(self.sessionId),
        "candidate": c,
      ])
    }
    transport.onChannelText = { [weak self] label, text in self?.handleChannelText(label, text) }
    transport.onChannelData = { [weak self] label, data in self?.handleChannelData(label, data) }
    transport.onConnectionState = { [weak self] s in
      guard let self else { return }
      self.log?("peer connection: \(s)")
      self.onPeerState?(s)
      if s == "connected" { self.state = .connected }
      if s == "failed" || s == "closed" { self.end(reason: "peer-\(s)") }
    }
    try transport.open(iceServers: iceServers)
    try await negotiate(iceRestart: false)
  }

  private func negotiate(iceRestart: Bool) async throws {
    guard let transport else { return }
    let sdp = try await transport.createOffer(iceRestart: iceRestart)
    localOfferSdp = sdp
    var offer: [String: JSONValue] = [
      "type": "webrtc:offer", "toClientId": .string(hostClientId), "sessionId": .string(sessionId),
      "forceTurnRelay": false, "sdp": ["type": "offer", "sdp": .string(sdp)],
    ]
    if iceRestart { offer["iceRestart"] = true }
    if let keys {
      bindSeq += 1
      offer["bind"] = E2E.signBinding(
        keys: keys, sessionId: sessionId, role: "controller", kind: "offer", seq: bindSeq, iceRestart: iceRestart,
        sdp: sdp)
    }
    remoteDescriptionSet = false
    signaling.send(.object(offer))
    let answer = try await waitFor(timeout: 20, waiter: .answer) { self.answerWaiter = $0 }
    let answerSdp = answer["sdp"]?["sdp"]?.stringValue ?? ""
    if let keys {
      let ok = try E2E.verifyBinding(
        keys: keys, sessionId: sessionId, peerRole: "host", kind: "answer", bind: answer["bind"], sdp: answerSdp,
        localSdp: localOfferSdp, lastSeq: lastAnswerSeq, pinnedFps: iceRestart ? pinnedHostFps : nil)
      lastAnswerSeq = ok.seq
      pinnedHostFps = ok.fps
    }
    try await transport.setRemoteAnswer(answerSdp)
    remoteDescriptionSet = true
    for c in queuedCandidates { transport.addRemoteCandidate(c) }
    queuedCandidates = []
  }

  public func restartIce() async throws { try await negotiate(iceRestart: true) }

  // MARK: - RPC and host features

  /// `channel:rpc` over the hub (sealed on a bound session). Returns `data` of the response.
  @discardableResult
  public func rpc(_ action: String, payload: JSONValue = [:], timeout: TimeInterval = 15) async throws -> JSONValue {
    let requestId = "rpc_\(nowMs())_" + String(UUID().uuidString.prefix(5)).lowercased()
    sendSignal([
      "type": "channel:rpc", "toClientId": .string(hostClientId), "requestId": .string(requestId),
      "action": .string(action), "payload": payload,
    ])
    return try await waitFor(timeout: timeout, waiter: .rpc(requestId)) { self.rpcWaiters[requestId] = $0 }
  }

  /// A host display shaped like this device (macOS hosts). Returns the response data.
  /// `mirrorHost`: the host's physical displays mirror it, so it carries the whole desktop and is what the host
  /// streams (no black bars); hosts without that support just create the display.
  @discardableResult
  /// `extraModes`: other shapes this display may switch to (rotation, display sizes), registered up front so a
  /// switch is a plain mode change on the host.
  public func createVirtualDisplay(
    _ spec: MobileDisplaySpec, refreshRate: Int, extraModes: [MobileDisplaySpec] = []
  ) async throws -> JSONValue {
    let modes: [JSONValue] = extraModes.map {
      ["width": .int(Int64($0.logicalWidth)), "height": .int(Int64($0.logicalHeight))]
    }
    let data = try await rpc(
      "system:create_virtual_display",
      payload: [
        "width": .int(Int64(spec.logicalWidth)), "height": .int(Int64(spec.logicalHeight)),
        "refreshRate": .int(Int64(refreshRate)), "hiDPI": .bool(spec.hiDPI), "mirrorHost": .bool(true),
        "extraModes": .array(modes),
      ])
    if data["ok"]?.boolValue == true, let id = data["displayId"]?.intValue { virtualDisplayId = id }
    return data
  }

  /// The device changed shape (rotation, iPhone Duo fold/unfold, iPad window resize): give the display the new
  /// shape. Uses `system:switch_virtual_display_mode` (same display, mirror kept); hosts without it get the display
  /// removed and created again.
  @discardableResult
  public func reshapeVirtualDisplay(
    _ spec: MobileDisplaySpec, refreshRate: Int, extraModes: [MobileDisplaySpec] = []
  ) async throws -> JSONValue {
    guard let id = virtualDisplayId else {
      return try await createVirtualDisplay(spec, refreshRate: refreshRate, extraModes: extraModes)
    }
    do {
      let data = try await rpc(
        "system:switch_virtual_display_mode",
        payload: [
          "displayId": .int(id), "width": .int(Int64(spec.logicalWidth)), "height": .int(Int64(spec.logicalHeight)),
          "refreshRate": .int(Int64(refreshRate)), "hiDPI": .bool(spec.hiDPI),
        ], timeout: 8)
      if data["ok"]?.boolValue != false { return data }
      log?("switch_virtual_display_mode not ok: \(JSONCodec.serialize(data)); keeping the current shape")
      throw E2EError(data["error"]?.stringValue ?? "mode_switch_failed")
    } catch let e as E2EError where e.reason.contains("未知 RPC") || e.reason.lowercased().contains("unknown") {
      log?("host has no switch_virtual_display_mode; recreating the display")
    } catch {
      // Recreating a mirrored display reconfigures every screen on the host: never do it just because a switch
      // failed. Keep the current shape.
      log?("switch_virtual_display_mode failed (\(error)); keeping the current shape")
      throw error
    }
    await removeVirtualDisplay()
    return try await createVirtualDisplay(spec, refreshRate: refreshRate, extraModes: extraModes)
  }

  public func removeVirtualDisplay() async {
    guard let id = virtualDisplayId else { return }
    virtualDisplayId = nil
    _ = try? await rpc("system:remove_virtual_display", payload: ["displayId": .int(id)], timeout: 5)
  }

  /// Encoded frames over MEDIA_VIDEO_CHANNEL instead of the RTP track (macOS hosts).
  /// `showsCursor: false` keeps the host cursor out of the stream; the controller draws it from `cursor:shape`.
  public func startNativeMedia(
    codec: VideoCodec, width: Int?, height: Int?, fps: Int, bitrate: Int, showsCursor: Bool = false
  ) async throws {
    var payload: [String: JSONValue] = [
      "codec": .string(codec == .hevc ? "hevc" : "h264"), "fps": .int(Int64(fps)), "followHost": .bool(width == nil),
      "bitrate": .int(Int64(bitrate)), "colorMode": "normal", "hdr": false, "showsCursor": .bool(showsCursor),
    ]
    if let width, let height {
      payload["width"] = .int(Int64(width))
      payload["height"] = .int(Int64(height))
    }
    reassembler.reset()
    let data = try await rpc("system:start_native_media", payload: .object(payload))
    guard data["ok"]?.boolValue != false else { throw E2EError(data["error"]?.stringValue ?? "native-media-failed") }
    for delay in [0.45, 1.6] {
      Task { @MainActor [weak self] in
        try? await Task.sleep(for: .seconds(delay))
        self?.requestKeyframe(force: true)
      }
    }
  }

  public func stopNativeMedia() async {
    _ = try? await rpc("system:stop_native_media", payload: .object([:]))
    reassembler.reset()
  }

  // MARK: - Input

  /// Sends one input message on the right channel. Mouse moves are dropped under backpressure, like the stock client.
  public func sendInput(_ message: JSONValue) {
    guard grantedMode != "view" else { return }
    let channel = InputMessage.channel(for: message)
    let label = channel == .mouseMove ? DataChannelLabel.mouseMove : DataChannelLabel.control
    if channel == .mouseMove, let t = transport, t.bufferedAmount(on: label) > 65_536 { return }
    let text = JSONCodec.serialize(message)
    if transport?.sendText(text, on: label) == true { return }
    if channel == .mouseMove, transport?.sendText(text, on: DataChannelLabel.control) == true { return }
    sendSignal([
      "type": "relay:channel", "toClientId": .string(hostClientId), "sessionId": .string(sessionId),
      "channel": .string(label), "payload": message,
    ])
  }

  public func requestKeyframe(force: Bool = false) {
    let now = ProcessInfo.processInfo.systemUptime
    if !force && now - lastKeyframeRequest < 0.25 { return }
    lastKeyframeRequest = now
    _ = transport?.sendText(JSONCodec.serialize(InputMessage.requestKeyframe), on: DataChannelLabel.control)
  }

  // MARK: - End

  public func close(lockHost: Bool = false) async {
    await removeVirtualDisplay()
    signaling.send([
      "type": "session:close", "toClientId": .string(hostClientId), "sessionId": .string(sessionId),
      "lockHost": .bool(lockHost),
    ])
    end(reason: "closed")
  }

  private func end(reason: String) {
    if case .ended = state { return }
    state = .ended(reason)
    transport?.close()
    transport = nil
    let err = E2EError(reason)
    acceptWaiter?.resume(throwing: err)
    acceptWaiter = nil
    answerWaiter?.resume(throwing: err)
    answerWaiter = nil
    for (_, w) in rpcWaiters { w.resume(throwing: err) }
    rpcWaiters = [:]
  }

  // MARK: - Incoming

  private func sendSignal(_ message: JSONValue) {
    if seal != nil, let sealed = try? seal!.outgoing(message) {
      signaling.send(sealed)
    } else {
      signaling.send(message)
    }
  }

  private func handleSignal(_ raw: JSONValue) {
    let from = raw["fromClientId"]?.stringValue ?? ""
    let sid = raw["sessionId"]?.stringValue ?? ""
    if !from.isEmpty && from != hostClientId { return }
    if !sid.isEmpty && sid != sessionId && raw["requestId"] == nil { return }
    var msg = raw
    log?("<- \(raw["type"]?.stringValue ?? "?")\(raw["sealed"] != nil ? " (sealed)" : "")")
    if seal != nil {
      switch seal!.incoming(raw) {
      case .deliver(let m): msg = m
      case .drop(let reason):
        log?("dropped \(raw["type"]?.stringValue ?? "?"): \(reason)")
        return
      }
    }
    switch msg["type"]?.stringValue ?? "" {
    case "session:accept":
      acceptWaiter?.resume(returning: msg)
      acceptWaiter = nil
    case "session:reject", "session:error":
      let text = msg["message"]?.stringValue ?? msg["code"]?.stringValue ?? "rejected"
      if let w = acceptWaiter {
        acceptWaiter = nil
        w.resume(throwing: E2EError(text))
      }
      end(reason: text)
    case "webrtc:answer":
      answerWaiter?.resume(returning: msg)
      answerWaiter = nil
    case "webrtc:ice":
      guard let c = msg["candidate"], !(c["candidate"]?.stringValue ?? "").isEmpty else { return }
      if remoteDescriptionSet { transport?.addRemoteCandidate(c) } else { queuedCandidates.append(c) }
    case "channel:rpc_response":
      guard let id = msg["requestId"]?.stringValue, let w = rpcWaiters.removeValue(forKey: id) else { return }
      if msg["ok"]?.boolValue == true {
        w.resume(returning: msg["data"] ?? .null)
      } else {
        // Hosts reply with a string, or with the result object carrying its own `error`.
        let e = msg["error"]
        w.resume(throwing: E2EError(e?.stringValue ?? e?["error"]?.stringValue ?? e.map { JSONCodec.serialize($0) } ?? "rpc-failed"))
      }
    case "channel:event":
      if let p = msg["payload"] { onHostEvent?(p) }
    case "session:close", "session:takeover":
      end(reason: msg["reason"]?.stringValue ?? msg["message"]?.stringValue ?? "host-closed")
    case "session:peer_reconnecting":
      log?("host reconnecting")
    case "relay:channel":
      if let p = msg["payload"] {
        if let t = p.stringValue { handleChannelText(msg["channel"]?.stringValue ?? "", t) } else { onHostEvent?(p) }
      }
    default:
      break
    }
  }

  private func handleChannelText(_ label: String, _ text: String) {
    guard let msg = try? JSONCodec.parse(text) else { return }
    if msg["type"]?.stringValue == "dc:media_packet", let b64 = msg["base64"]?.stringValue, let bytes = Data(base64Encoded: b64) {
      onMediaPacket?(
        MediaPacket(
          packetType: UInt8(msg["packetType"]?.intValue ?? 0), codecId: UInt8(msg["codecId"]?.intValue ?? 0),
          timestampMs: UInt32(truncatingIfNeeded: msg["timestampMs"]?.intValue ?? 0), bytes: bytes))
      return
    }
    onHostEvent?(msg)
  }

  private func handleChannelData(_ label: String, _ data: Data) {
    guard label == DataChannelLabel.mediaVideo else { return }
    if let pkt = reassembler.push(data) { onMediaPacket?(pkt) }
  }

  // MARK: - Waiting

  private enum Waiter: Equatable {
    case accept
    case answer
    case rpc(String)
  }

  private func waitFor(
    timeout: TimeInterval, waiter: Waiter, register: @escaping (CheckedContinuation<JSONValue, Error>) -> Void
  ) async throws -> JSONValue {
    let timer = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(timeout))
      guard let self, !Task.isCancelled else { return }
      self.fail(waiter, E2EError("timeout: \(waiter)"))
    }
    defer { timer.cancel() }
    return try await withCheckedThrowingContinuation { register($0) }
  }

  private func fail(_ waiter: Waiter, _ err: Error) {
    switch waiter {
    case .accept:
      acceptWaiter?.resume(throwing: err)
      acceptWaiter = nil
    case .answer:
      answerWaiter?.resume(throwing: err)
      answerWaiter = nil
    case .rpc(let id):
      rpcWaiters.removeValue(forKey: id)?.resume(throwing: err)
    }
  }
}
