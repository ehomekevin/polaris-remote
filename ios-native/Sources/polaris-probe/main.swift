import Foundation
import PolarisCore

// polaris-probe: drives PolarisCore's controller stack against a host's LAN hub, without WebRTC media.
//
//   swift run polaris-probe ws://192.168.1.20:9446 [--pair PLRS-XXXX-XXXX] [--key ~/.polaris-probe-key] [--name iPhone]
//
// Steps: optional LAN pairing claim → connect + register + register:auth → session:request with D7 → verify hostAuth
// → sealed RPC (create_virtual_display) → bound offer/answer (SDP only, no media) → input over the sealed relay
// fallback → session:close. Exit code 0 when every step succeeded. scripts/ios-probe-harness.mjs runs it against a
// real LocalLanHost with a reference-implementation host.

/// Stands in for WebRTC: produces a fixed offer SDP with a DTLS fingerprint, accepts any answer, has no open channels.
@MainActor
final class SdpOnlyTransport: PeerTransport {
  var onLocalCandidate: ((JSONValue) -> Void)?
  var onChannelText: ((String, String) -> Void)?
  var onChannelData: ((String, Data) -> Void)?
  var onConnectionState: ((String) -> Void)?
  var answerSdp = ""

  func open(iceServers: [JSONValue]) throws {}

  func createOffer(iceRestart: Bool) async throws -> String {
    [
      "v=0", "o=- 1 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0",
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
      "a=fingerprint:sha-256 0A:1B:2C:3D:4E:5F:60:71:82:93:A4:B5:C6:D7:E8:F9:0A:1B:2C:3D:4E:5F:60:71:82:93:A4:B5:C6:D7:E8:F9",
      "a=setup:actpass", "",
    ].joined(separator: "\r\n")
  }

  func setRemoteAnswer(_ sdp: String) async throws { answerSdp = sdp }
  func addRemoteCandidate(_ candidate: JSONValue) {}
  func sendText(_ text: String, on label: String) -> Bool { false }
  func bufferedAmount(on label: String) -> Int { 0 }
  func close() {}
}

func arg(_ name: String) -> String? {
  let a = CommandLine.arguments
  guard let i = a.firstIndex(of: name), i + 1 < a.count else { return nil }
  return a[i + 1]
}

func loadSigner(path: String) throws -> Ed25519Signer {
  let url = URL(fileURLWithPath: (path as NSString).expandingTildeInPath)
  if let hex = try? String(contentsOf: url, encoding: .utf8), let seed = Hex.decode(hex.trimmingCharacters(in: .whitespacesAndNewlines)) {
    return try Ed25519Signer(seed: seed)
  }
  let signer = Ed25519Signer()
  try Hex.encode(signer.seed).write(to: url, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
  return signer
}

@MainActor
func run() async -> Int32 {
  guard let wsArg = CommandLine.arguments.dropFirst().first, let wsURL = URL(string: wsArg), wsArg.hasPrefix("ws") else {
    print("usage: polaris-probe ws://<host>:<port> [--pair CODE] [--key PATH] [--name NAME] [--client-id ID]")
    return 2
  }
  func step(_ s: String) { print("[probe] \(s)") }
  do {
    let signer = try loadSigner(path: arg("--key") ?? "~/.polaris-probe-key")
    let clientId = arg("--client-id") ?? "ios_probe_" + String(signer.publicKeyHex.prefix(12))
    let name = arg("--name") ?? "Polaris Probe"
    step("device key \(signer.alg) \(PeerAuth.fingerprint(publicKeyHex: signer.publicKeyHex))")

    var expectedHostKey: String?
    if let code = arg("--pair") {
      var http = URLComponents(url: wsURL, resolvingAgainstBaseURL: false)!
      http.scheme = "http"
      http.path = "/"
      let host = try await LanPairing.claim(baseURL: http.url!, code: code, signer: signer, deviceName: name, deviceOs: "ios")
      expectedHostKey = host.publicKeyHex
      step("paired with \(host.name) (\(host.os)) \(host.fingerprint)")
    }

    let signaling = SignalingClient(
      url: wsURL, clientId: clientId, signer: signer,
      registerPayload: SignalingClient.defaultRegister(signer: signer, name: name))
    guard let host = try await signaling.connect() else {
      step("FAIL hub has no attached host app")
      return 1
    }
    for _ in 0..<20 where !signaling.registerAuthOk { try await Task.sleep(for: .milliseconds(50)) }
    let hostId = host["clientId"]?.stringValue ?? ""
    let hostOS = host["os"]?.stringValue ?? "macos"
    step("registered; register:auth \(signaling.registerAuthOk ? "ok" : "not confirmed"); host \(host["name"]?.stringValue ?? "?") [\(hostOS)] \(hostId)")

    let session = RemoteSession(
      signaling: signaling, signer: signer, hostClientId: hostId, hostOS: hostOS, expectedHostKey: expectedHostKey)
    session.log = { step("  \($0)") }
    step("session:request \(session.sessionId) (accept it on the host if prompted)")
    try await session.request()
    switch session.identity {
    case .verified?: step("accepted: identity verified (pinned host key)")
    case .session(let code)?: step("accepted: bound, first contact — verification code \(code)")
    case .unverified?: step("accepted: host has no D7 binding (unverified)")
    case nil: step("accepted")
    }
    step("granted mode: \(session.grantedMode)")

    let spec = MobileDisplaySpec.compute(cssWidth: 393, cssHeight: 852, dpr: 3, coarsePointer: true)
    if hostOS == "macos" {
      let vd = try await session.createVirtualDisplay(spec, refreshRate: 120)
      step("virtual display: \(JSONCodec.serialize(vd))")
    }

    let transport = SdpOnlyTransport()
    try await session.connect(transport: transport)
    step("bound offer/answer accepted (answer fingerprints \(SdpFingerprints.extract(transport.answerSdp)))")

    session.sendInput(InputMessage.mouseMove(nx: 0.5, ny: 0.5))
    session.sendInput(InputMessage.mouseButton(down: true, button: .left, nx: 0.5, ny: 0.5))
    session.sendInput(InputMessage.mouseButton(down: false, button: .left, nx: 0.5, ny: 0.5))
    session.sendInput(InputMessage.text("你好 probe"))
    step("sent 4 input messages over the hub fallback")
    try await Task.sleep(for: .milliseconds(300))

    await session.close()
    signaling.close()
    step("PASS")
    return 0
  } catch {
    step("FAIL \(error)")
    return 1
  }
}

let code = await run()
exit(code)
