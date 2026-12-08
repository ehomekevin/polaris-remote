import CryptoKit
import Foundation

/// Port of the controller side of shared/sessionBinding.mjs (networking.md D7). The transcripts are built here from
/// typed fields, never from bytes handed in by UI code, so this module cannot be used as a signing oracle.
public enum E2E {
  public static let version: Int64 = 1
  public static let maxSkewMs: Int64 = 120_000

  // MARK: L1 transcripts

  public static func controllerTranscript(
    sessionId: String, controllerClientId: String, hostClientId: String, controllerPub: String,
    controllerAlg: String = "ed25519", controllerEphPub: String, ts: Int64
  ) -> Data {
    canonicalBytes([
      "p": "polaris-e2e-hs-v1",
      "role": "controller",
      "sessionId": .string(sessionId),
      "controllerClientId": .string(controllerClientId),
      "hostClientId": .string(hostClientId),
      "controllerPub": .string(controllerPub.lowercased()),
      "controllerAlg": .string(controllerAlg),
      "controllerEphPub": .string(controllerEphPub.lowercased()),
      "ts": .int(ts),
    ])
  }

  public static func hostTranscript(
    sessionId: String, controllerClientId: String, hostClientId: String, controllerPub: String,
    controllerAlg: String = "ed25519", controllerEphPub: String, controllerSig: String, hostPub: String,
    hostAlg: String = "ed25519", hostEphPub: String, ts: Int64
  ) -> Data {
    canonicalBytes([
      "p": "polaris-e2e-hs-v1",
      "role": "host",
      "sessionId": .string(sessionId),
      "controllerClientId": .string(controllerClientId),
      "hostClientId": .string(hostClientId),
      "controllerPub": .string(controllerPub.lowercased()),
      "controllerAlg": .string(controllerAlg),
      "controllerEphPub": .string(controllerEphPub.lowercased()),
      "controllerSigHash": .string(Digest.sha256Hex(controllerSig.lowercased())),
      "hostPub": .string(hostPub.lowercased()),
      "hostAlg": .string(hostAlg),
      "hostEphPub": .string(hostEphPub.lowercased()),
      "ts": .int(ts),
    ])
  }

  public struct SessionKeys: Sendable {
    public let K: Data
    /// sha256(host transcript), hex. Salts K, feeds the binding transcripts and the 6-digit code.
    public let hs: String
  }

  public static func deriveSessionKeys(sharedSecret: Data, hostTranscript: Data) -> SessionKeys {
    let hsBuf = Digest.sha256(hostTranscript)
    return SessionKeys(K: hkdf(sharedSecret, salt: hsBuf, info: "polaris-e2e-k-v1"), hs: Hex.encode(hsBuf))
  }

  /// Six digits both people can compare out loud.
  public static func verificationCode(hs: String) -> String {
    let d = Digest.sha256(Data("polaris-sas-v1|\(hs)".utf8))
    let n = UInt32(d[0]) << 24 | UInt32(d[1]) << 16 | UInt32(d[2]) << 8 | UInt32(d[3])
    return String(format: "%06u", n % 1_000_000)
  }

  public static func x25519(_ priv: Curve25519.KeyAgreement.PrivateKey, peerPublicKeyHex: String) throws -> Data {
    let hex = Hex.hex32(peerPublicKeyHex)
    guard !hex.isEmpty, let raw = Hex.decode(hex) else { throw E2EError("invalid-ephemeral-key") }
    let pub = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: raw)
    let secret = try priv.sharedSecretFromKeyAgreement(with: pub).withUnsafeBytes { Data($0) }
    if secret.allSatisfy({ $0 == 0 }) { throw E2EError("weak-ephemeral-key") }
    return secret
  }

  // MARK: L1 controller flow

  /// State the controller keeps between session:request and session:accept.
  public struct PendingHandshake: Sendable {
    public let sessionId: String
    public let controllerClientId: String
    public let hostClientId: String
    public let controllerPub: String
    public let controllerAlg: String
    public let ts: Int64
    public let ephPrivate: Curve25519.KeyAgreement.PrivateKey
    /// The `peerAuth.e2e` block: `{ v, kex, ephPub, sig }`.
    public let e2e: JSONValue

    public init(
      sessionId: String, controllerClientId: String, hostClientId: String, controllerPub: String,
      controllerAlg: String, ts: Int64, ephPrivate: Curve25519.KeyAgreement.PrivateKey, e2e: JSONValue
    ) {
      self.sessionId = sessionId
      self.controllerClientId = controllerClientId
      self.hostClientId = hostClientId
      self.controllerPub = controllerPub
      self.controllerAlg = controllerAlg
      self.ts = ts
      self.ephPrivate = ephPrivate
      self.e2e = e2e
    }

    public var ephPub: String { e2e["ephPub"]?.stringValue ?? "" }
    public var sig: String { e2e["sig"]?.stringValue ?? "" }
  }

  /// `createControllerE2e`.
  public static func beginControllerHandshake(
    signer: DeviceSigner, sessionId: String, controllerClientId: String, hostClientId: String, ts: Int64,
    ephemeral: Curve25519.KeyAgreement.PrivateKey = .init()
  ) throws -> PendingHandshake {
    let ephPub = Hex.encode(ephemeral.publicKey.rawRepresentation)
    let transcript = controllerTranscript(
      sessionId: sessionId, controllerClientId: controllerClientId, hostClientId: hostClientId,
      controllerPub: signer.publicKeyHex, controllerAlg: signer.alg, controllerEphPub: ephPub, ts: ts)
    let sig = try signer.sign(transcript)
    return PendingHandshake(
      sessionId: sessionId, controllerClientId: controllerClientId, hostClientId: hostClientId,
      controllerPub: signer.publicKeyHex, controllerAlg: signer.alg, ts: ts, ephPrivate: ephemeral,
      e2e: ["v": .int(version), "kex": "x25519", "ephPub": .string(ephPub), "sig": .string(sig)])
  }

  public struct VerifiedHost: Sendable {
    public let hostPub: String
    public let hostAlg: String
    public let keys: SessionKeys
    public var sas: String { E2E.verificationCode(hs: keys.hs) }
  }

  /// `verifyHostAuth`. Whether `hostPub` is the key this controller expects is the caller's decision.
  public static func verifyHostAuth(_ hostAuth: JSONValue?, pending: PendingHandshake, nowMs: Int64) throws
    -> VerifiedHost
  {
    guard let auth = hostAuth?.objectValue else { throw E2EError("missing-host-auth") }
    guard auth["v"]?.intValue == version, auth["kex"]?.stringValue == "x25519" else {
      throw E2EError("unsupported-e2e")
    }
    guard let key = DeviceSignature.normalize(alg: auth["alg"]?.stringValue, publicKeyHex: auth["publicKeyHex"]?.stringValue)
    else { throw E2EError("invalid-public-key") }
    let hostEphPub = auth["ephPub"]?.stringValue ?? ""
    guard !Hex.hex32(hostEphPub).isEmpty else { throw E2EError("invalid-ephemeral-key") }
    guard let ts = auth["ts"]?.intValue, abs(nowMs - ts) <= maxSkewMs else { throw E2EError("timestamp-expired") }
    let transcript = hostTranscript(
      sessionId: pending.sessionId, controllerClientId: pending.controllerClientId,
      hostClientId: pending.hostClientId, controllerPub: pending.controllerPub, controllerAlg: pending.controllerAlg,
      controllerEphPub: pending.ephPub, controllerSig: pending.sig, hostPub: key.publicKeyHex, hostAlg: key.alg,
      hostEphPub: hostEphPub, ts: ts)
    guard
      DeviceSignature.verify(
        alg: key.alg, publicKeyHex: key.publicKeyHex, message: transcript,
        signatureHex: auth["sig"]?.stringValue ?? "")
    else { throw E2EError("bad-host-signature") }
    let secret = try x25519(pending.ephPrivate, peerPublicKeyHex: hostEphPub)
    return VerifiedHost(
      hostPub: key.publicKeyHex, hostAlg: key.alg,
      keys: deriveSessionKeys(sharedSecret: secret, hostTranscript: transcript))
  }

  // MARK: L2 offer/answer binding

  public static func bindingKey(K: Data, role: String) -> Data {
    hkdf(K, info: "polaris-bind-v1|\(role == "host" ? "host" : "controller")")
  }

  public static func bindingTranscript(
    hs: String, sessionId: String, role: String, kind: String, epoch: Int64, seq: Int64, iceRestart: Bool,
    fps: [String], peerFps: [String]
  ) -> Data {
    canonicalBytes([
      "p": "polaris-e2e-bind-v1",
      "hs": .string(hs),
      "sessionId": .string(sessionId),
      "role": .string(role == "host" ? "host" : "controller"),
      "kind": .string(kind == "answer" ? "answer" : "offer"),
      "epoch": .int(epoch),
      "seq": .int(seq),
      "iceRestart": .bool(iceRestart),
      "fps": .array(SdpFingerprints.normalizeList(fps).map { .string($0) }),
      "peerFps": .array(SdpFingerprints.normalizeList(peerFps).map { .string($0) }),
    ])
  }

  /// `signBinding`: the `bind` block for an outgoing offer or answer.
  public static func signBinding(
    keys: SessionKeys, sessionId: String, role: String, kind: String, epoch: Int64 = 0, seq: Int64,
    iceRestart: Bool = false, sdp: String, peerSdp: String = ""
  ) -> JSONValue {
    let fps = SdpFingerprints.extract(sdp).filter { $0 != "invalid" }
    let peerFps = kind == "answer" ? SdpFingerprints.extract(peerSdp).filter { $0 != "invalid" } : []
    let mac = hmacSHA256(
      key: bindingKey(K: keys.K, role: role),
      bindingTranscript(
        hs: keys.hs, sessionId: sessionId, role: role, kind: kind, epoch: epoch, seq: seq, iceRestart: iceRestart,
        fps: fps, peerFps: peerFps))
    var out: [String: JSONValue] = [
      "v": .int(version), "epoch": .int(epoch), "seq": .int(seq), "iceRestart": .bool(iceRestart),
      "fps": .array(fps.map { .string($0) }), "mac": .string(Hex.encode(mac)),
    ]
    if kind == "answer" { out["peerFps"] = .array(peerFps.map { .string($0) }) }
    return .object(out)
  }

  /// `verifyBinding`. Returns the accepted seq and fingerprints, or throws with the reference reason string.
  @discardableResult
  public static func verifyBinding(
    keys: SessionKeys, sessionId: String, peerRole: String, kind: String, bind: JSONValue?, sdp: String,
    localSdp: String = "", lastSeq: Int64 = -1, pinnedFps: [String]? = nil
  ) throws -> (seq: Int64, fps: [String]) {
    guard let b = bind?.objectValue else { throw E2EError("missing-binding") }
    guard b["v"]?.intValue == version else { throw E2EError("unsupported-binding") }
    guard let seq = b["seq"]?.intValue, seq > lastSeq else { throw E2EError("binding-replayed") }
    let fps = SdpFingerprints.normalizeList((b["fps"]?.arrayValue ?? []).compactMap(\.stringValue))
    let peerFps = SdpFingerprints.normalizeList((b["peerFps"]?.arrayValue ?? []).compactMap(\.stringValue))
    let expected = hmacSHA256(
      key: bindingKey(K: keys.K, role: peerRole),
      bindingTranscript(
        hs: keys.hs, sessionId: sessionId, role: peerRole, kind: kind, epoch: b["epoch"]?.intValue ?? 0, seq: seq,
        iceRestart: b["iceRestart"]?.boolValue ?? false, fps: fps, peerFps: peerFps))
    guard let got = Hex.decode(b["mac"]?.stringValue ?? ""), constantTimeEqual(got, expected) else {
      throw E2EError("bad-binding-mac")
    }
    let covered = SdpFingerprints.covered(sdpFps: SdpFingerprints.extract(sdp), authenticated: fps)
    guard covered.ok else { throw E2EError(covered.reason ?? "fingerprint-not-bound") }
    if kind == "answer" && !SdpFingerprints.sameSet(peerFps, SdpFingerprints.extract(localSdp)) {
      throw E2EError("answer-saw-other-offer")
    }
    if let pinned = pinnedFps, !SdpFingerprints.sameSet(pinned, fps) {
      throw E2EError("fingerprint-changed-on-restart")
    }
    return (seq, fps)
  }
}

public struct E2EError: Error, CustomStringConvertible, Equatable {
  public let reason: String
  public init(_ reason: String) { self.reason = reason }
  public var description: String { reason }
}
