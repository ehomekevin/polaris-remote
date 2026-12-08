import Foundation
import Observation
import PolarisCore
import UIKit
import WebRTC
import os

let polarisLog = Logger(subsystem: "app.polaris", category: "session")

/// Glue between the UI and PolarisCore: pairing → hub → D7 session → virtual display → WebRTC → input.
@MainActor
@Observable
final class SessionController {
  enum Phase: Equatable {
    case idle
    case working(String)
    case live
    case failed(String)
  }

  enum VideoPath: String, CaseIterable, Identifiable {
    case rtp = "WebRTC"
    case native = "原生 HEVC"
    var id: String { rawValue }
  }

  var phase: Phase = .idle
  var identity: RemoteSession.Identity?
  var hostName = ""
  /// The user's choice; `activeVideoPath` is what this session actually shows (native falls back to WebRTC).
  var videoPath: VideoPath = .native
  private(set) var activeVideoPath: VideoPath = .rtp
  var stats = ""
  /// Diagnostics shown until the first frame arrives.
  var peerState = "—"
  var videoSize: CGSize = .zero
  /// Normalised cursor for the local overlay (trackpad mode); nil while the host draws it in the stream.
  var cursor: CGPoint?
  /// Local picture zoom (pinch); mirrors the trackpad's so SwiftUI redraws the cursor overlay.
  private(set) var zoom: CGFloat = 1
  private(set) var zoomCenter = CGPoint(x: 0.5, y: 0.5)
  /// The host's cursor image (`cursor:shape`), drawn locally when the native stream leaves the cursor out.
  var hostCursor: HostCursor?
  private(set) var videoTrack: RTCVideoTrack?

  struct HostCursor {
    var image: UIImage?
    /// Host points (the PNG may be @2x); the hotspot is in the same units, from the top-left.
    var size: CGSize
    var hotspot: CGPoint
    var visible: Bool
  }

  let trackpad = TrackpadModel()
  let renderer = FrameRenderer()
  private let haptics = TrackpadHaptics()
  private let decoder = AnnexBVideoDecoder()
  private var signaling: SignalingClient?
  private var session: RemoteSession?
  private var transport: WebRTCTransport?
  private var heldModifiers: Set<String> = []
  /// The virtual display's current shape (nil: none, e.g. Windows host or `-noVirtualDisplay`).
  private var displaySpec: MobileDisplaySpec?
  private var displayScale: Double = 3
  private var refreshRate = 60
  private var reshapeTask: Task<Void, Never>?
  private var pendingShape: CGSize?
  private var reshaping = false
  private var holdFramesUntil: TimeInterval = 0
  /// Shown while the host re-lays out its desktop for a new shape.
  var reshapeNote: String?
  private var surfaceSize: CGSize = .zero
  /// 显示大小, remembered across sessions.
  var displaySize: DisplaySize =
    DisplaySize(rawValue: UserDefaults.standard.string(forKey: "displaySize") ?? "") ?? .standard
  {
    didSet {
      UserDefaults.standard.set(displaySize.rawValue, forKey: "displaySize")
      guard displaySize != oldValue, surfaceSize != .zero else { return }
      pendingShape = surfaceSize
      reshapeTask?.cancel()
      reshapeTask = Task { [weak self] in await self?.applyPendingShape() }
    }
  }
  var hasVirtualDisplay: Bool { displaySpec != nil }

  /// 鼠标模式 (trackpad + on-screen buttons) or 触屏模式 (tap where you point). Phones default to the mouse, iPads to
  /// touch; remembered.
  var inputMode: TrackpadModel.Mode =
    TrackpadModel.Mode(rawValue: UserDefaults.standard.string(forKey: "inputMode") ?? "")
    ?? (UIDevice.current.userInterfaceIdiom == .pad ? .touch : .mouse)
  {
    didSet {
      UserDefaults.standard.set(inputMode.rawValue, forKey: "inputMode")
      trackpad.mode = inputMode
    }
  }
  /// On-screen left / right buttons in mouse mode.
  var showMouseButtons: Bool = UserDefaults.standard.object(forKey: "showMouseButtons") as? Bool ?? true {
    didSet { UserDefaults.standard.set(showMouseButtons, forKey: "showMouseButtons") }
  }
  /// Sticky modifiers from the combo bar ("ctrl", "alt", "shift", "meta"): applied to the next key or click, then
  /// released.
  var latchedModifiers: Set<String> = []

  /// Native stream frame rate, chosen by the user (30 / 60 / 120 / 144), remembered; switched live on the host.
  static let frameRates = [30, 60, 120, 144]
  var frameRate: Int = {
    let v = UserDefaults.standard.integer(forKey: "frameRate")
    return SessionController.frameRates.contains(v) ? v : 60
  }()
  {
    didSet {
      UserDefaults.standard.set(frameRate, forKey: "frameRate")
      guard frameRate != oldValue, activeVideoPath == .native, let session else { return }
      Task { await self.applyFrameRate(session) }
    }
  }

  /// Bitrate that keeps quality per frame roughly constant as the frame rate changes.
  static func bitrate(fps: Int) -> Int {
    switch fps {
    case ...30: return 12_000_000
    case ...60: return 20_000_000
    case ...120: return 30_000_000
    default: return 35_000_000
    }
  }

  var hostOS: String { session?.hostOS ?? "macos" }

  init() {
    trackpad.mode = inputMode
    decoder.onFrame = { [weak self] frame in
      Task { @MainActor in
        guard let self else { return }
        guard self.activeVideoPath == .native else { return }
        // While the host reconfigures its display it streams black / half-laid-out frames: keep the last good one.
        if self.reshaping || ProcessInfo.processInfo.systemUptime < self.holdFramesUntil { return }
        self.renderer.show(frame)
        let s = self.renderer.stats
        if s.videoSize != self.videoSize { self.videoSize = s.videoSize }
        self.stats = String(format: "%.0f fps · 解码 %.1f ms · %.0f×%.0f", s.fps, s.lastDecodeMs, s.videoSize.width, s.videoSize.height)
      }
    }
    decoder.onNeedKeyframe = { [weak self] in Task { @MainActor in self?.session?.requestKeyframe() } }
    if ProcessInfo.processInfo.arguments.contains("-demoSession") {
      cursor = CGPoint(x: 0.5, y: 0.45)
      identity = .session(code: "482913")
    }
  }

  /// `address` is `192.168.1.20` or `192.168.1.20:9446`; `pairCode` only for the first connection.
  func connect(address rawAddress: String, pairCode: String, screen: UIScreen, viewSize: CGSize) async {
    let address = rawAddress.contains(":") ? rawAddress : rawAddress + ":9446"
    guard let wsURL = URL(string: "ws://" + address), let httpURL = URL(string: "http://" + address + "/") else {
      phase = .failed("地址无效")
      return
    }
    do {
      let signer = try KeyStore.deviceSigner()
      var expected = KeyStore.pinnedHostKey(for: address)
      if !pairCode.trimmingCharacters(in: .whitespaces).isEmpty {
        phase = .working("配对中…")
        let host = try await LanPairing.claim(
          baseURL: httpURL, code: pairCode, signer: signer, deviceName: UIDevice.current.name, deviceOs: "ios")
        KeyStore.pinHostKey(host.publicKeyHex, for: address)
        expected = host.publicKeyHex
      }

      phase = .working("连接中…")
      let clientId = "ios_" + String(signer.publicKeyHex.prefix(16))
      let signaling = SignalingClient(
        url: wsURL, clientId: clientId, signer: signer,
        registerPayload: SignalingClient.defaultRegister(signer: signer, name: UIDevice.current.name))
      self.signaling = signaling
      guard let host = try await signaling.connect() else { throw E2EError("电脑上的 Polaris 没有运行") }
      hostName = host["name"]?.stringValue ?? address

      let session = RemoteSession(
        signaling: signaling, signer: signer, hostClientId: host["clientId"]?.stringValue ?? "",
        hostOS: host["os"]?.stringValue ?? "macos", expectedHostKey: expected)
      self.session = session
      session.log = { m in
        polarisLog.notice("\(m, privacy: .public)")
        print("[polaris] \(m)")
      }
      session.onPeerState = { [weak self] s in self?.peerState = s }
      session.onState = { [weak self] s in
        guard let self else { return }
        if case .ended(let reason) = s, self.phase == .live { self.phase = .failed("会话结束：\(reason)") }
      }
      session.onHostEvent = { [weak self] msg in
        guard let self, msg["type"]?.stringValue == "cursor:shape" else { return }
        self.hostCursor = Self.parseCursor(msg, previous: self.hostCursor)
      }
      session.onMediaPacket = { [weak self] p in
        guard let self, let codec = p.videoCodec else { return }
        self.decoder.decode(p.bytes, codec: codec, timestampMs: Int64(p.timestampMs))
      }

      phase = .working("等待电脑确认…")
      try await session.request()
      identity = session.identity
      if expected == nil, let key = session.hostPublicKeyHex { KeyStore.pinHostKey(key, for: address) }

      // A virtual display shaped like this phone (macOS hosts, Yosei-style): with mirrorHost the host desktop is
      // laid out for it and streamed, so the picture fills the screen without bars. The session view ignores the
      // safe area, so the whole screen is the shape. Needs the host fix from claude/vd-host-crash (older hosts
      // crashed adding/removing a display); `-noVirtualDisplay` turns it off.
      let bounds = screen.bounds.size
      _ = viewSize
      let spec = MobileDisplaySpec.compute(
        cssWidth: bounds.width, cssHeight: bounds.height, dpr: screen.scale, coarsePointer: true
      ).sized(displaySize)
      displayScale = screen.scale
      // The virtual display refreshes at least as fast as the stream (144 fps needs a 144 Hz display).
      refreshRate = max(60, frameRate)
      if session.hostOS == "macos", !ProcessInfo.processInfo.arguments.contains("-noVirtualDisplay") {
        phase = .working("创建虚拟显示器…")
        do {
          let vd = try await session.createVirtualDisplay(
            spec, refreshRate: refreshRate, extraModes: Self.otherShapes(of: spec, screen: bounds, scale: screen.scale))
          if vd["ok"]?.boolValue == true { displaySpec = spec }
          polarisLog.notice("virtual display \(JSONCodec.serialize(vd), privacy: .public)")
        } catch {
          polarisLog.error("virtual display failed: \(String(describing: error), privacy: .public)")
        }
      }

      phase = .working("建立直连…")
      let transport = WebRTCTransport()
      transport.onVideoTrack = { [weak self] t in
        print("[polaris] video track \(t.trackId) enabled=\(t.isEnabled)")
        self?.videoTrack = t
      }
      self.transport = transport
      try await session.connect(transport: transport)

      activeVideoPath = .rtp
      if videoPath == .native, session.hostOS == "macos" {
        // Host resolution (no virtual display yet), host cursor left out of the stream and drawn locally.
        phase = .working("启动原生 HEVC…")
        do {
          activeVideoPath = .native
          try await startNative(session)
          Task { await self.fallBackIfNoNativeFrames(after: 3) }
        } catch {
          polarisLog.error("native media failed: \(String(describing: error), privacy: .public)")
          activeVideoPath = .rtp
        }
      }
      trackpad.setCursor(CGPoint(x: 0.5, y: 0.5))
      cursor = trackpad.cursor
      phase = .live
      if ProcessInfo.processInfo.arguments.contains("-inputTest") { Task { await runInputTest() } }
    } catch {
      phase = .failed(Self.describe(error))
      await disconnect(keepPhase: true)
    }
  }

  func disconnect(keepPhase: Bool = false) async {
    await session?.close()
    signaling?.close()
    session = nil
    signaling = nil
    transport = nil
    videoTrack = nil
    videoSize = .zero
    hostCursor = nil
    activeVideoPath = .rtp
    displaySpec = nil
    reshapeTask?.cancel()
    reshapeTask = nil
    pendingShape = nil
    reshaping = false
    reshapeNote = nil
    peerState = "—"
    renderer.flush()
    decoder.invalidate()
    if !keepPhase { phase = .idle }
  }

  /// Every shape this session may switch to: each display size, portrait and landscape.
  static func otherShapes(of spec: MobileDisplaySpec, screen: CGSize, scale: Double) -> [MobileDisplaySpec] {
    let short = min(screen.width, screen.height), long = max(screen.width, screen.height)
    var out: [MobileDisplaySpec] = []
    for (w, h) in [(short, long), (long, short)] {
      let base = MobileDisplaySpec.compute(cssWidth: w, cssHeight: h, dpr: scale, coarsePointer: true)
      for size in DisplaySize.allCases {
        let s = base.sized(size)
        if (s.logicalWidth, s.logicalHeight) != (spec.logicalWidth, spec.logicalHeight),
          !out.contains(where: { $0.logicalWidth == s.logicalWidth && $0.logicalHeight == s.logicalHeight })
        {
          out.append(s)
        }
      }
    }
    return out
  }

  private func startNative(_ session: RemoteSession) async throws {
    // Host resolution follows the capture target, i.e. the phone-shaped display when there is one.
    try await session.startNativeMedia(
      codec: .hevc, width: nil, height: nil, fps: frameRate, bitrate: Self.bitrate(fps: frameRate), showsCursor: false)
  }

  /// Live frame-rate change (system:reconfigure_native_media); restart the engine if the host can't.
  private func applyFrameRate(_ session: RemoteSession) async {
    let fps = frameRate
    let r = try? await session.rpc(
      "system:reconfigure_native_media",
      payload: ["fps": .int(Int64(fps)), "bitrate": .int(Int64(Self.bitrate(fps: fps)))], timeout: 5)
    polarisLog.notice("frame rate \(fps): \(r.map { JSONCodec.serialize($0) } ?? "failed", privacy: .public)")
    if r?["ok"]?.boolValue != true {
      decoder.invalidate()
      try? await startNative(session)
    }
  }

  /// The session view changed size (rotation, iPhone Duo fold/unfold, iPad window resize). Debounced: rotation
  /// reports several sizes in a row, and the host should only re-lay out its desktop once.
  func surfaceResized(to size: CGSize) {
    guard size.width > 0, size.height > 0 else { return }
    surfaceSize = size
    guard phase == .live, displaySpec != nil else { return }
    pendingShape = size
    reshapeTask?.cancel()
    reshapeTask = Task { [weak self] in
      try? await Task.sleep(for: .milliseconds(350))
      guard !Task.isCancelled else { return }
      await self?.applyPendingShape()
    }
  }

  private func applyPendingShape() async {
    guard !reshaping, let size = pendingShape, let session, let current = displaySpec else { return }
    pendingShape = nil
    let spec = MobileDisplaySpec.compute(
      cssWidth: size.width, cssHeight: size.height, dpr: displayScale, coarsePointer: true
    ).sized(displaySize)
    guard spec.logicalWidth != current.logicalWidth || spec.logicalHeight != current.logicalHeight else { return }
    reshaping = true
    reshapeNote = "调整画面形状…"
    defer {
      reshaping = false
      reshapeNote = nil
      if pendingShape != nil { Task { await self.applyPendingShape() } }
    }
    polarisLog.notice("reshape \(current.logicalWidth)x\(current.logicalHeight) -> \(spec.logicalWidth)x\(spec.logicalHeight)")
    do {
      let vd = try await session.reshapeVirtualDisplay(
        spec, refreshRate: refreshRate, extraModes: Self.otherShapes(of: spec, screen: size, scale: displayScale))
      polarisLog.notice("reshaped \(JSONCodec.serialize(vd), privacy: .public)")
      displaySpec = spec
      if activeVideoPath == .native {
        if let resized = vd["nativeMedia"], let w = resized["width"]?.intValue, let h = resized["height"]?.intValue {
          // Newer hosts resize the running engine in place (new parameter sets + keyframe; the decoder rebuilds
          // itself). Watch that frames of the new size really arrive, else restart.
          Task { await self.restartIfNoResizedFrames(width: Int(w), height: Int(h), after: 2.0) }
        } else {
          // Older hosts: the engine was set up for the old size, restart it on the reshaped display. Start replaces
          // the running engine; no stop first (stopping un-pauses the host's WebRTC capture only to pause it again).
          decoder.invalidate()
          try await startNative(session)
        }
      }
      holdFramesUntil = ProcessInfo.processInfo.systemUptime + 0.35
    } catch {
      polarisLog.error("reshape failed: \(String(describing: error), privacy: .public)")
      // A failed switch can leave the host display in some other mode: ask for the shape we had (best effort,
      // never a recreate), so the picture and the cursor mapping stay consistent.
      _ = try? await session.reshapeVirtualDisplay(current, refreshRate: refreshRate)
      holdFramesUntil = ProcessInfo.processInfo.systemUptime + 0.35
    }
  }

  /// After an in-place engine resize: if no frame of the new size shows up in time (an SCStream that stopped after
  /// the display mode change), fall back to a full engine restart.
  private func restartIfNoResizedFrames(width: Int, height: Int, after seconds: Double) async {
    try? await Task.sleep(for: .seconds(seconds))
    guard phase == .live, activeVideoPath == .native, !reshaping, let session else { return }
    let size = renderer.stats.videoSize
    if Int(size.width.rounded()) == width && Int(size.height.rounded()) == height { return }
    polarisLog.error("no \(width)x\(height) frames after in-place resize (showing \(Int(size.width))x\(Int(size.height))); restarting the engine")
    decoder.invalidate()
    try? await startNative(session)
  }

  /// No decoded native frame in time (decoder, codec or host trouble): stop the native stream, show WebRTC.
  private func fallBackIfNoNativeFrames(after seconds: Double) async {
    try? await Task.sleep(for: .seconds(seconds))
    guard phase == .live, activeVideoPath == .native, renderer.stats.framesShown == 0, let session else { return }
    polarisLog.error("no native frames after \(seconds)s; falling back to WebRTC")
    activeVideoPath = .rtp
    videoSize = .zero
    await session.stopNativeMedia()
    stats = "原生 HEVC 无画面，已切回 WebRTC"
  }

  private static func parseCursor(_ msg: JSONValue, previous: HostCursor?) -> HostCursor {
    let visible = msg["visible"]?.boolValue != false
    let size = CGSize(width: msg["width"]?.doubleValue ?? 16, height: msg["height"]?.doubleValue ?? 16)
    let hotspot = CGPoint(x: msg["hotspotX"]?.doubleValue ?? 0, y: msg["hotspotY"]?.doubleValue ?? 0)
    guard let b64 = msg["pngBase64"]?.stringValue, !b64.isEmpty, let data = Data(base64Encoded: b64),
      let image = UIImage(data: data)
    else {
      // Hidden cursor updates carry no image: keep the last shape for when it reappears.
      var c = previous ?? HostCursor(image: nil, size: size, hotspot: hotspot, visible: visible)
      c.visible = visible
      return c
    }
    return HostCursor(image: image, size: size, hotspot: hotspot, visible: visible)
  }

  // MARK: - Input

  /// `-inputTest` (testing only): plays real gestures through TrackpadModel → data channels.
  /// Slide right, slide down, two-finger scroll, two-finger tap (right click), then Escape to close the menu.
  private func runInputTest() async {
    func log(_ s: String) { polarisLog.notice("inputTest: \(s, privacy: .public)") }
    let tp = trackpad
    tp.setViewSize(CGSize(width: 393, height: 852))
    var t = ProcessInfo.processInfo.systemUptime
    func step(_ ms: Int) async { try? await Task.sleep(for: .milliseconds(ms)); t += Double(ms) / 1000 }
    try? await Task.sleep(for: .seconds(2))
    log("start cursor \(tp.cursor)")
    // One finger: right 160 pt, then down 120 pt.
    tp.touch(id: 1, phase: .began, at: CGPoint(x: 100, y: 400), time: t); flushTrackpad()
    for i in 1...16 { await step(16); tp.touch(id: 1, phase: .moved, at: CGPoint(x: 100 + Double(i) * 10, y: 400), time: t); flushTrackpad() }
    for i in 1...12 { await step(16); tp.touch(id: 1, phase: .moved, at: CGPoint(x: 260, y: 400 + Double(i) * 10), time: t); flushTrackpad() }
    tp.touch(id: 1, phase: .ended, at: CGPoint(x: 260, y: 520), time: t); flushTrackpad()
    log("after slide cursor \(tp.cursor)")
    await step(600)
    // Two fingers: scroll up 80 pt.
    tp.touch(id: 1, phase: .began, at: CGPoint(x: 150, y: 500), time: t)
    tp.touch(id: 2, phase: .began, at: CGPoint(x: 220, y: 500), time: t); flushTrackpad()
    for i in 1...8 {
      await step(16)
      tp.touch(id: 1, phase: .moved, at: CGPoint(x: 150, y: 500 - Double(i) * 10), time: t)
      tp.touch(id: 2, phase: .moved, at: CGPoint(x: 220, y: 500 - Double(i) * 10), time: t); flushTrackpad()
    }
    tp.touch(id: 1, phase: .ended, at: CGPoint(x: 150, y: 420), time: t)
    tp.touch(id: 2, phase: .ended, at: CGPoint(x: 220, y: 420), time: t); flushTrackpad()
    log("scrolled")
    await step(600)
    // Two-finger tap: right click, then Escape closes the context menu.
    tp.touch(id: 1, phase: .began, at: CGPoint(x: 150, y: 500), time: t)
    tp.touch(id: 2, phase: .began, at: CGPoint(x: 220, y: 500), time: t)
    await step(80)
    tp.touch(id: 1, phase: .ended, at: CGPoint(x: 150, y: 500), time: t)
    tp.touch(id: 2, phase: .ended, at: CGPoint(x: 220, y: 500), time: t); flushTrackpad()
    log("right click")
    await step(1500)
    tapKey(code: "Escape")
    log("escape; done")
  }

  func toggleLatch(_ m: String) {
    if latchedModifiers.contains(m) { latchedModifiers.remove(m) } else { latchedModifiers.insert(m) }
  }

  /// On-screen mouse button (mouse mode).
  func virtualButton(_ button: InputMessage.Button, down: Bool) {
    trackpad.virtualButton(button, down: down, time: ProcessInfo.processInfo.systemUptime)
    flushTrackpad()
  }

  func flushTrackpad() {
    trackpad.modifiers = KeyCodes.modifiersForHost(Array(heldModifiers.union(latchedModifiers)), hostOS: hostOS)
    // 120 Hz touches with coalesced samples can yield several moves per flush: the host only needs the last.
    let msgs = trackpad.drain()
    let lastMove = msgs.lastIndex { $0["type"]?.stringValue == "mouse_move" }
    for (i, m) in msgs.enumerated() where m["type"]?.stringValue != "mouse_move" || i == lastMove || Self.nextIsButton(msgs, after: i) {
      session?.sendInput(m)
    }
    for h in trackpad.drainHaptics() { haptics.play(h) }
    // A latched ⌘ / ⇧ applies to one click (⌘-click, ⇧-click), released with the button.
    if !latchedModifiers.isEmpty, msgs.contains(where: { $0["type"]?.stringValue == "mouse_up" }) { latchedModifiers = [] }
    cursor = trackpad.cursor
    if zoom != trackpad.zoom { zoom = trackpad.zoom }
    if zoomCenter != trackpad.zoomCenter { zoomCenter = trackpad.zoomCenter }
  }

  func sendKey(code: String, down: Bool, key: String = "") {
    if KeyCodes.modifierCodes.contains(code) {
      let name = code.hasPrefix("Control") ? "ctrl" : code.hasPrefix("Shift") ? "shift" : code.hasPrefix("Alt") ? "alt" : "meta"
      if down { heldModifiers.insert(name) } else { heldModifiers.remove(name) }
    }
    let mods = KeyCodes.modifiersForHost(Array(heldModifiers), hostOS: hostOS)
    session?.sendInput(InputMessage.key(code: code, down: down, key: key, modifiers: mods))
  }

  func tapKey(code: String, modifiers: [String] = []) {
    let all = Set(modifiers).union(latchedModifiers)
    latchedModifiers = []
    let mods = KeyCodes.modifiersForHost(Array(all), hostOS: hostOS)
    session?.sendInput(InputMessage.key(code: code, down: true, modifiers: mods))
    session?.sendInput(InputMessage.key(code: code, down: false, modifiers: mods))
  }

  func sendText(_ text: String) { session?.sendInput(InputMessage.text(text)) }

  /// Soft keyboard input: with latched modifiers a character becomes a key combo (⌘ + c), otherwise text.
  func softKey(_ text: String) {
    if let code = KeyCodes.domCode(forSoftKey: text) {
      tapKey(code: code)
    } else if !latchedModifiers.isEmpty, let code = KeyCodes.domCode(forCharacter: text) {
      tapKey(code: code)
    } else {
      sendText(text)
    }
  }

  /// Keep the move right before a button press/release, so the click lands exactly where the cursor was.
  private static func nextIsButton(_ msgs: [JSONValue], after i: Int) -> Bool {
    guard i + 1 < msgs.count, let t = msgs[i + 1]["type"]?.stringValue else { return false }
    return t == "mouse_down" || t == "mouse_up"
  }

  private static func describe(_ error: Error) -> String {
    if let e = error as? E2EError {
      switch e.reason {
      case "unexpected-host-key": return "电脑的身份密钥变了，已中止（可能是中间人）。确认后重新配对。"
      case "rejected": return "电脑拒绝了连接"
      default: return e.reason
      }
    }
    return error.localizedDescription
  }
}

/// The click you feel on a real trackpad: a crisp tick per click, a firmer one for right click and drag.
@MainActor
final class TrackpadHaptics {
  private let rigid = UIImpactFeedbackGenerator(style: .rigid)
  private let medium = UIImpactFeedbackGenerator(style: .medium)
  private let soft = UIImpactFeedbackGenerator(style: .soft)

  init() {
    rigid.prepare()
    medium.prepare()
    soft.prepare()
  }

  func play(_ h: TrackpadModel.Haptic) {
    switch h {
    case .click: rigid.impactOccurred(intensity: 0.8)
    case .rightClick: medium.impactOccurred(intensity: 0.9)
    case .dragBegan: medium.impactOccurred(intensity: 1)
    case .dragEnded: soft.impactOccurred(intensity: 0.6)
    }
    rigid.prepare()
    medium.prepare()
  }
}
