import CryptoKit
import Foundation

/// shared/peerTrust.mjs and shared/pairingProof.mjs: the Ed25519 challenge signature used by `register:auth` and
/// `peerAuth`, the human-readable fingerprint, and the LAN pairing-code proof.
public enum PeerAuth {
  public static let registerTarget = "polaris-hub-register-v1"

  /// `buildPeerChallengePayload`.
  public static func challengePayload(sessionId: String, fromClientId: String, targetClientId: String, timestampMs: Int64)
    -> Data
  {
    Data("polaris-peer-auth-v1\n\(sessionId)\n\(fromClientId)\n\(targetClientId)\n\(timestampMs)".utf8)
  }

  /// "POLARIS-XXXX-XXXX-XXXX-XXXX" from sha256(raw public key).
  public static func fingerprint(publicKeyHex: String) -> String {
    guard let raw = Hex.decode(publicKeyHex.lowercased()), raw.count == 32 else { return "" }
    let d = Array(Digest.sha256Hex(raw).uppercased().prefix(16))
    return "POLARIS-\(String(d[0..<4]))-\(String(d[4..<8]))-\(String(d[8..<12]))-\(String(d[12..<16]))"
  }

  /// The `registerAuth` object for `register:auth`, answering the hub's `welcome.registerNonce`.
  public static func registerAuth(signer: DeviceSigner, registerNonce: String, clientId: String, nowMs: Int64) throws
    -> JSONValue
  {
    let payload = challengePayload(
      sessionId: "register:\(registerNonce)", fromClientId: clientId, targetClientId: registerTarget,
      timestampMs: nowMs)
    return [
      "publicKeyHex": .string(signer.publicKeyHex), "signatureHex": .string(try signer.sign(payload)),
      "timestampMs": .int(nowMs),
    ]
  }

  /// The `peerAuth` object for `session:request` (without the `e2e` block).
  public static func sessionPeerAuth(
    signer: DeviceSigner, sessionId: String, controllerClientId: String, hostClientId: String, nowMs: Int64
  ) throws -> [String: JSONValue] {
    let payload = challengePayload(
      sessionId: sessionId, fromClientId: controllerClientId, targetClientId: hostClientId, timestampMs: nowMs)
    return [
      "publicKeyHex": .string(signer.publicKeyHex), "fingerprint": .string(fingerprint(publicKeyHex: signer.publicKeyHex)),
      "signatureHex": .string(try signer.sign(payload)), "timestampMs": .int(nowMs), "deviceCert": .null, "crl": .null,
      "accountCert": .null,
    ]
  }
}

/// LAN pairing (pair v2): proves knowledge of the host's one-time code without sending it.
public enum LanPairing {
  public static func normalize(code: String) -> String {
    code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
  }

  public static func pairKey(code: String) -> Data {
    hkdf(Data(normalize(code: code).utf8), salt: Data("polaris-pair-v2".utf8), info: "pair-key")
  }

  public static func claimMac(code: String, devicePublicKeyHex: String, nonce: String) -> String {
    Hex.encode(hmacSHA256(key: pairKey(code: code), Data("claim|\(devicePublicKeyHex.lowercased())|\(nonce)".utf8)))
  }

  public static func confirmMac(
    code: String, hostPublicKeyHex: String, devicePublicKeyHex: String, nonce: String, inviteBundle: String
  ) -> String {
    let bundleHash = Digest.sha256Hex(inviteBundle)
    let text = "confirm|\(hostPublicKeyHex.lowercased())|\(devicePublicKeyHex.lowercased())|\(nonce)|\(bundleHash)"
    return Hex.encode(hmacSHA256(key: pairKey(code: code), Data(text.utf8)))
  }

  public struct HostIdentity: Sendable {
    public let name: String
    public let os: String
    public let publicKeyHex: String
    public let fingerprint: String
  }

  /// POST /api/v1/lan/pair/claim. On success the host has stored this device's key with full control.
  public static func claim(
    baseURL: URL, code: String, signer: DeviceSigner, deviceName: String, deviceOs: String = "ios",
    session: URLSession = .shared
  ) async throws -> HostIdentity {
    var nonceBytes = [UInt8](repeating: 0, count: 16)
    for i in nonceBytes.indices { nonceBytes[i] = UInt8.random(in: 0...255) }
    let nonce = Hex.encode(nonceBytes)
    let body: JSONValue = [
      "v": 2, "devicePublicKeyHex": .string(signer.publicKeyHex), "nonce": .string(nonce),
      "mac": .string(claimMac(code: code, devicePublicKeyHex: signer.publicKeyHex, nonce: nonce)),
      "deviceName": .string(String(deviceName.prefix(64))), "deviceOs": .string(String(deviceOs.prefix(16))),
    ]
    var req = URLRequest(url: baseURL.appendingPathComponent("api/v1/lan/pair/claim"))
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = Data(JSONCodec.serialize(body).utf8)
    req.timeoutInterval = 8
    let (data, _) = try await session.data(for: req)
    let res = try JSONCodec.parse(data)
    guard res["ok"]?.boolValue == true else {
      throw E2EError(res["code"]?.stringValue ?? res["error"]?.stringValue ?? "pair-claim-failed")
    }
    let hostPub = res["hostPublicKeyHex"]?.stringValue ?? ""
    let expected = confirmMac(
      code: code, hostPublicKeyHex: hostPub, devicePublicKeyHex: signer.publicKeyHex, nonce: nonce,
      inviteBundle: res["inviteBundle"]?.stringValue ?? "")
    guard let got = res["mac2"]?.stringValue, constantTimeEqual(Data(got.utf8), Data(expected.utf8)) else {
      throw E2EError("pair-confirm-mismatch")
    }
    return HostIdentity(
      name: res["hostName"]?.stringValue ?? "", os: res["hostOs"]?.stringValue ?? "", publicKeyHex: hostPub,
      fingerprint: res["hostFingerprint"]?.stringValue ?? "")
  }
}

/// What the host's "添加手机" QR code (and a pasted pairing string) carries; same rules as `parsePairingInput`
/// in shared/directConnect.mjs: `polaris-pair://<host>:<port>/<code>`, `<host>:<port>/<code>` or a bare code.
public struct PairLink: Equatable, Sendable {
  public var host: String
  public var port: Int
  public var code: String

  /// `host:port` for the connect form (IPv6 hosts in brackets).
  public var address: String { host.isEmpty ? "" : (host.contains(":") ? "[\(host)]" : host) + ":\(port)" }

  public init(host: String, port: Int, code: String) {
    self.host = host
    self.port = port
    self.code = code
  }

  public static func parse(_ raw: String) -> PairLink? {
    let input = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !input.isEmpty else { return nil }
    if input.lowercased().hasPrefix("polaris-pair://") {
      guard let u = URLComponents(string: input), let h = u.host else { return nil }
      let host = h.trimmingCharacters(in: CharacterSet(charactersIn: "[]")).trimmingCharacters(in: .whitespaces)
      let code = u.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).trimmingCharacters(in: .whitespaces).uppercased()
      guard !host.isEmpty, !code.isEmpty else { return nil }
      return PairLink(host: host, port: u.port ?? 9446, code: code)
    }
    if let slash = input.firstIndex(of: "/"), slash > input.startIndex {
      let hostPort = String(input[..<slash]).trimmingCharacters(in: .whitespaces)
      let code = String(input[input.index(after: slash)...]).trimmingCharacters(in: .whitespaces).uppercased()
      let hostPortPattern = #"^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.\-]+)(:[0-9]{1,5})?$"#
      if hostPort.range(of: hostPortPattern, options: .regularExpression) != nil, !code.contains("/"),
        let u = URLComponents(string: "polaris-pair://" + hostPort), let h = u.host, !h.isEmpty, !code.isEmpty
      {
        return PairLink(host: h.trimmingCharacters(in: CharacterSet(charactersIn: "[]")), port: u.port ?? 9446, code: code)
      }
    }
    let clean = input.uppercased()
    if clean.range(of: #"^(?:PLRS-)?[A-Z0-9]{4}-[A-Z0-9]{4}$"#, options: .regularExpression) != nil {
      return PairLink(host: "", port: 9446, code: clean.hasPrefix("PLRS-") ? clean : "PLRS-" + clean)
    }
    return nil
  }
}
