import CoreGraphics
import CryptoKit
import Foundation
import PolarisCore

// Checks PolarisCore against tests/fixtures/e2e-vectors.json (generated from shared/*.mjs).
// Usage: swift run polaris-selftest [path/to/e2e-vectors.json]

var failures = 0
var checks = 0
@MainActor func expect(_ ok: Bool, _ what: String, _ detail: @autoclosure () -> String = "") {
  checks += 1
  if !ok {
    failures += 1
    print("FAIL \(what) \(detail())")
  }
}
@MainActor func expectEqual<T: Equatable>(_ a: T, _ b: T, _ what: String) {
  expect(a == b, what, "\n  got:  \(a)\n  want: \(b)")
}
@MainActor func expectThrows(_ reason: String, _ what: String, _ body: () throws -> Void) {
  do {
    try body()
    expect(false, what, "did not throw")
  } catch let e as E2EError {
    expectEqual(e.reason, reason, what)
  } catch {
    expect(false, what, "threw \(error)")
  }
}

let here = URL(fileURLWithPath: #filePath)
let defaultPath = here.deletingLastPathComponent().appendingPathComponent("../../../tests/fixtures/e2e-vectors.json")
  .standardized.path
let path = CommandLine.arguments.dropFirst().first ?? defaultPath
let v = try JSONCodec.parse(try Data(contentsOf: URL(fileURLWithPath: path)))
func s(_ value: JSONValue?) -> String { value?.stringValue ?? "<missing>" }
func hex(_ value: JSONValue?) -> Data { Hex.decode(s(value)) ?? Data() }

// Canonical JSON
for (i, c) in (v["canonical"]?.arrayValue ?? []).enumerated() {
  expectEqual(canonicalStringify(c["value"]!), s(c["canonical"]), "canonical[\(i)]")
}

// Fingerprints
let fp = v["fingerprints"]!
expectEqual(SdpFingerprints.extract(s(fp["offerSdp"])), fp["offerFps"]!.arrayValue!.map(s), "offer fps")
expectEqual(SdpFingerprints.extract(s(fp["answerSdp"])), fp["answerFps"]!.arrayValue!.map(s), "answer fps")
expectEqual(
  SdpFingerprints.normalizeList(fp["normalizeInput"]!.arrayValue!.map(s)), fp["normalizeOutput"]!.arrayValue!.map(s),
  "normalize list")

// HKDF
for (i, c) in (v["hkdf"]?.arrayValue ?? []).enumerated() {
  let out = hkdf(hex(c["ikmHex"]), salt: hex(c["saltHex"]), info: s(c["info"]), length: Int(c["length"]!.intValue!))
  expectEqual(Hex.encode(out), s(c["okmHex"]), "hkdf[\(i)]")
}

// L1 handshake
let h = v["handshake"]!
let ctlSigner = try Ed25519Signer(seed: hex(h["controllerSeedHex"]))
let hostSigner = try Ed25519Signer(seed: hex(h["hostSeedHex"]))
let ctlEph = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: hex(h["controllerEphSeedHex"]))
let hostEph = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: hex(h["hostEphSeedHex"]))
expectEqual(ctlSigner.publicKeyHex, s(h["controllerPub"]), "controller pub")
expectEqual(hostSigner.publicKeyHex, s(h["hostPub"]), "host pub")
expectEqual(Hex.encode(ctlEph.publicKey.rawRepresentation), s(h["controllerEphPub"]), "controller eph pub")
expectEqual(Hex.encode(hostEph.publicKey.rawRepresentation), s(h["hostEphPub"]), "host eph pub")

let sessionId = s(h["sessionId"]), ctlId = s(h["controllerClientId"]), hostId = s(h["hostClientId"])
let ts = h["ts"]!.intValue!
let pending = try E2E.beginControllerHandshake(
  signer: ctlSigner, sessionId: sessionId, controllerClientId: ctlId, hostClientId: hostId, ts: ts, ephemeral: ctlEph)
let ctlTranscript = E2E.controllerTranscript(
  sessionId: sessionId, controllerClientId: ctlId, hostClientId: hostId, controllerPub: ctlSigner.publicKeyHex,
  controllerEphPub: pending.ephPub, ts: ts)
expectEqual(String(decoding: ctlTranscript, as: UTF8.self), s(h["controllerTranscript"]), "controller transcript")
// CryptoKit Ed25519 signatures are randomised, so check that ours verify and that the reference one verifies here.
expect(
  DeviceSignature.verify(alg: "ed25519", publicKeyHex: ctlSigner.publicKeyHex, message: ctlTranscript, signatureHex: pending.sig),
  "own controller signature verifies")
expect(
  DeviceSignature.verify(
    alg: "ed25519", publicKeyHex: ctlSigner.publicKeyHex, message: ctlTranscript, signatureHex: s(h["controllerSig"])),
  "reference controller signature verifies")

// Re-run the host side with the reference controller signature, so every derived value is deterministic.
let refPending = E2E.PendingHandshake(
  sessionId: sessionId, controllerClientId: ctlId, hostClientId: hostId, controllerPub: ctlSigner.publicKeyHex,
  controllerAlg: "ed25519", ts: ts, ephPrivate: ctlEph,
  e2e: ["v": 1, "kex": "x25519", "ephPub": .string(pending.ephPub), "sig": h["controllerSig"]!])
let hostTranscript = E2E.hostTranscript(
  sessionId: sessionId, controllerClientId: ctlId, hostClientId: hostId, controllerPub: ctlSigner.publicKeyHex,
  controllerEphPub: refPending.ephPub, controllerSig: refPending.sig, hostPub: hostSigner.publicKeyHex,
  hostEphPub: Hex.encode(hostEph.publicKey.rawRepresentation), ts: ts)
expectEqual(String(decoding: hostTranscript, as: UTF8.self), s(h["hostTranscript"]), "host transcript")
let hostAuth: JSONValue = [
  "v": 1, "alg": "ed25519", "publicKeyHex": h["hostPub"]!, "kex": "x25519", "ephPub": h["hostEphPub"]!,
  "ts": .int(ts), "sig": h["hostSig"]!,
]
let verified = try E2E.verifyHostAuth(hostAuth, pending: refPending, nowMs: ts + 1000)
expectEqual(Hex.encode(try E2E.x25519(ctlEph, peerPublicKeyHex: s(h["hostEphPub"]))), s(h["sharedSecretHex"]), "x25519")
expectEqual(verified.keys.hs, s(h["hs"]), "hs")
expectEqual(Hex.encode(verified.keys.K), s(h["KHex"]), "K")
expectEqual(verified.sas, s(h["sas"]), "sas")
expectThrows("timestamp-expired", "stale host auth") {
  _ = try E2E.verifyHostAuth(hostAuth, pending: refPending, nowMs: ts + 200_000)
}
var forged = hostAuth.objectValue!
forged["ephPub"] = .string(String(repeating: "1", count: 64))
expectThrows("bad-host-signature", "forged host eph") {
  _ = try E2E.verifyHostAuth(.object(forged), pending: refPending, nowMs: ts)
}

// L2 binding
let b = v["binding"]!
let keys = verified.keys
expectEqual(Hex.encode(E2E.bindingKey(K: keys.K, role: "controller")), s(b["controllerBindKeyHex"]), "bind key ctl")
expectEqual(Hex.encode(E2E.bindingKey(K: keys.K, role: "host")), s(b["hostBindKeyHex"]), "bind key host")
let offerSdp = s(fp["offerSdp"]), answerSdp = s(fp["answerSdp"])
let offerBind = E2E.signBinding(keys: keys, sessionId: sessionId, role: "controller", kind: "offer", seq: 1, sdp: offerSdp)
expectEqual(canonicalStringify(offerBind), canonicalStringify(b["offer"]!), "offer bind")
let restart = E2E.signBinding(
  keys: keys, sessionId: sessionId, role: "controller", kind: "offer", seq: 2, iceRestart: true, sdp: offerSdp)
expectEqual(canonicalStringify(restart), canonicalStringify(b["restartOffer"]!), "restart bind")
let answerBind = E2E.signBinding(
  keys: keys, sessionId: sessionId, role: "host", kind: "answer", seq: 1, sdp: answerSdp, peerSdp: offerSdp)
expectEqual(canonicalStringify(answerBind), canonicalStringify(b["answer"]!), "answer bind")
let accepted = try E2E.verifyBinding(
  keys: keys, sessionId: sessionId, peerRole: "host", kind: "answer", bind: b["answer"], sdp: answerSdp,
  localSdp: offerSdp)
expectEqual(accepted.seq, 1, "answer accepted seq")
expectThrows("binding-replayed", "replayed answer") {
  try E2E.verifyBinding(
    keys: keys, sessionId: sessionId, peerRole: "host", kind: "answer", bind: b["answer"], sdp: answerSdp,
    localSdp: offerSdp, lastSeq: 1)
}
expectThrows("fingerprint-not-bound", "rewritten answer fingerprint") {
  let tampered = answerSdp.replacingOccurrences(of: "11:22:33", with: "99:22:33")
  try E2E.verifyBinding(
    keys: keys, sessionId: sessionId, peerRole: "host", kind: "answer", bind: b["answer"], sdp: tampered,
    localSdp: offerSdp)
}
expectThrows("bad-binding-mac", "answer checked as offer") {
  try E2E.verifyBinding(keys: keys, sessionId: sessionId, peerRole: "host", kind: "offer", bind: b["answer"], sdp: answerSdp)
}

// L3 tunnel records
let t = v["tunnel"]!
let tunnelId = s(t["tunnelId"])
let tk = TunnelCrypto.deriveTunnelKeys(K: keys.K, tunnelId: tunnelId)
expectEqual(Hex.encode(tk.c2h.key), s(t["c2hKeyHex"]), "c2h key")
expectEqual(Hex.encode(tk.c2h.prefix), s(t["c2hPrefixHex"]), "c2h prefix")
expectEqual(Hex.encode(tk.h2c.key), s(t["h2cKeyHex"]), "h2c key")
expectEqual(Hex.encode(tk.h2c.prefix), s(t["h2cPrefixHex"]), "h2c prefix")
var sealer = TunnelCrypto.Sealer(key: tk.h2c, tunnelId: tunnelId, dir: "h2c")
var opener = TunnelCrypto.Opener(key: tk.h2c, tunnelId: tunnelId, dir: "h2c")
let records = t["h2cRecords"]!.arrayValue!
for (i, r) in records.enumerated() {
  let type = UInt8(r["type"]!.intValue!)
  expectEqual(Hex.encode(try sealer.seal(type: type, hex(r["plaintextHex"]))), s(r["recordHex"]), "seal record \(i)")
  let opened = try opener.open(hex(r["recordHex"]))
  expectEqual(opened.type, type, "open record \(i) type")
  expectEqual(Hex.encode(opened.plaintext), s(r["plaintextHex"]), "open record \(i)")
}
var replay = TunnelCrypto.Opener(key: tk.h2c, tunnelId: tunnelId, dir: "h2c")
expectThrows("tunnel-record-gap", "out-of-order record") { _ = try replay.open(hex(records[1]["recordHex"])) }

let sealKeys = TunnelCrypto.deriveSealKeys(K: keys.K)
expectEqual(Hex.encode(sealKeys.c2h), s(t["sealC2hKeyHex"]), "seal c2h key")
expectEqual(Hex.encode(sealKeys.h2c), s(t["sealH2cKeyHex"]), "seal h2c key")
var msgOpener = TunnelCrypto.MessageOpener(key: sealKeys.h2c, dir: "h2c")
expectEqual(msgOpener.open(s(t["sealedH2cMessage"])) ?? "<nil>", s(t["sealedH2cPlaintext"]), "open sealed message")
expect(msgOpener.open(s(t["sealedH2cMessage"])) == nil, "sealed message replay rejected")
var msgSealer = TunnelCrypto.MessageSealer(key: sealKeys.c2h, dir: "c2h")
var c2hOpener = TunnelCrypto.MessageOpener(key: sealKeys.c2h, dir: "c2h")
expectEqual(c2hOpener.open(try msgSealer.seal("hello host")) ?? "<nil>", "hello host", "sealed message round trip")

// Display spec
for (i, c) in (v["displaySpecs"]?.arrayValue ?? []).enumerated() {
  let input = c["input"]!, want = c["output"]!
  let got = MobileDisplaySpec.compute(
    cssWidth: input["cssWidth"]!.doubleValue!, cssHeight: input["cssHeight"]!.doubleValue!,
    dpr: input["dpr"]?.doubleValue ?? 1, hiDPI: input["hiDPI"]?.boolValue ?? true,
    coarsePointer: input["coarsePointer"]?.boolValue ?? false)
  expectEqual(canonicalStringify(got.json), canonicalStringify(want), "display spec[\(i)]")
}

// Peer challenge, fingerprint, LAN pairing
let pc = v["peerChallenge"]!
let payload = PeerAuth.challengePayload(
  sessionId: s(pc["sessionId"]), fromClientId: s(pc["fromClientId"]), targetClientId: s(pc["targetClientId"]),
  timestampMs: pc["timestampMs"]!.intValue!)
expectEqual(String(decoding: payload, as: UTF8.self), s(pc["payload"]), "peer challenge payload")
expect(
  DeviceSignature.verify(alg: "ed25519", publicKeyHex: ctlSigner.publicKeyHex, message: payload, signatureHex: s(pc["signatureHex"])),
  "reference peer challenge signature verifies")
expectEqual(PeerAuth.fingerprint(publicKeyHex: ctlSigner.publicKeyHex), s(pc["fingerprint"]), "fingerprint")
let pr = v["pairing"]!
expectEqual(Hex.encode(LanPairing.pairKey(code: s(pr["code"]))), s(pr["pairKeyHex"]), "pair key")
expectEqual(
  LanPairing.claimMac(code: s(pr["code"]), devicePublicKeyHex: s(pr["devicePublicKeyHex"]), nonce: s(pr["nonce"])),
  s(pr["claimMac"]), "claim mac")
expectEqual(
  LanPairing.confirmMac(
    code: s(pr["code"]), hostPublicKeyHex: s(pr["hostPublicKeyHex"]), devicePublicKeyHex: s(pr["devicePublicKeyHex"]),
    nonce: s(pr["nonce"]), inviteBundle: s(pr["inviteBundle"])), s(pr["confirmMac"]), "confirm mac")

// Media fragments + FEC
let media = v["media"]!
let frags = media["fragmentsHex"]!.arrayValue!.map(hex)
let parities = media["parityHex"]!.arrayValue!.map(hex)
let frameData = hex(media["frameHex"])
do {
  let r = VideoFrameReassembler()
  var out: MediaPacket?
  for f in frags { out = r.push(f) ?? out }
  expectEqual(out?.bytes ?? Data(), frameData, "reassemble all fragments")
  expectEqual(out?.timestampMs ?? 0, UInt32(media["timestampMs"]!.intValue!), "fragment timestamp")
  expectEqual(out?.videoCodec, .h264, "fragment codec")
}
do {
  let r = VideoFrameReassembler()
  var losses = 0
  r.onVideoLoss = { losses += 1 }
  var out: MediaPacket?
  for f in [frags[0], frags[2]] + parities { out = r.push(f) ?? out }
  expectEqual(out?.bytes ?? Data(), frameData, "FEC recovers a dropped fragment")
  expectEqual(r.fecRecoveredFrames, 1, "FEC recovered count")
  expectEqual(losses, 0, "no loss reported when FEC recovers")
}
do {
  var clock: TimeInterval = 0
  let r = VideoFrameReassembler(now: { clock })
  var losses = 0
  r.onVideoLoss = { losses += 1 }
  _ = r.push(frags[0])
  clock = 0.2
  r.tick()
  expectEqual(losses, 1, "stalled frame declared lost after 120 ms")
  // A delta frame with the next seq is dropped while waiting for a keyframe.
  var delta = frags[0]
  delta[2] = 2
  delta[5] = 1
  delta[6] = 0
  delta[7] = 0
  expect(r.push(delta) == nil, "delta dropped while waiting for keyframe")
  expectEqual(losses, 2, "keyframe requested again")
}

// Input encoding
expectEqual(KeyCodes.domCode(hidUsage: 0x04), "KeyA", "hid a")
expectEqual(KeyCodes.domCode(hidUsage: 0x27), "Digit0", "hid 0")
expectEqual(KeyCodes.domCode(hidUsage: 0x45), "F12", "hid F12")
expectEqual(KeyCodes.domCode(hidUsage: 0xE3), "MetaLeft", "hid cmd")
expectEqual(KeyCodes.modifiersForHost(["meta", "shift"], hostOS: "windows"), ["ctrl", "shift"], "mac -> win mods")
expectEqual(
  canonicalStringify(InputMessage.mouseButton(down: true, button: .left, nx: 1.2, ny: 0.25)),
  #"{"button":"left","clickCount":1,"modifiers":[],"nx":1,"ny":0.25,"type":"mouse_down"}"#, "mouse_down json")

// Pairing QR / link parsing (shared/directConnect.mjs parsePairingInput)
do {
  expectEqual(PairLink.parse("polaris-pair://192.0.2.50:9446/plrs-test-abcd"), PairLink(host: "192.0.2.50", port: 9446, code: "PLRS-TEST-ABCD"), "pair URI")
  expectEqual(PairLink.parse("polaris-pair://10.0.0.5/PLRS-AAAA-BBBB")?.port, 9446, "pair URI default port")
  expectEqual(PairLink.parse("polaris-pair://[fe80::1]:9500/PLRS-AAAA-BBBB"), PairLink(host: "fe80::1", port: 9500, code: "PLRS-AAAA-BBBB"), "pair URI IPv6")
  expectEqual(PairLink.parse("polaris-pair://[fe80::1]:9500/PLRS-AAAA-BBBB")?.address, "[fe80::1]:9500", "IPv6 address in brackets")
  expectEqual(PairLink.parse("192.168.1.20:9446/plrs-cccc-dddd"), PairLink(host: "192.168.1.20", port: 9446, code: "PLRS-CCCC-DDDD"), "host:port/code")
  expectEqual(PairLink.parse(" eeee-ffff "), PairLink(host: "", port: 9446, code: "PLRS-EEEE-FFFF"), "bare code")
  expectEqual(PairLink.parse("https://example.com/x"), nil, "other URLs rejected")
  expectEqual(PairLink.parse("polaris-pair://1.2.3.4:9446/"), nil, "missing code rejected")
}

// Display size: same shape, bigger or smaller.
do {
  let base = MobileDisplaySpec.compute(cssWidth: 430, cssHeight: 932, dpr: 3, coarsePointer: true)
  expectEqual(base.logicalWidth, 540, "phone short side 540")
  let big = base.sized(.largerText), more = base.sized(.moreSpace)
  expectEqual(big.logicalWidth, 480, "larger text: 480 wide (host minimum side)")
  expectEqual(more.logicalWidth, 648, "more space: 648 wide")
  expect(abs(Double(more.logicalHeight) / Double(more.logicalWidth) - base.aspect) < 0.01, "sizes keep the aspect ratio")
  expectEqual(more.pixelWidth, 1296, "pixels follow @2x")
}

// Trackpad gestures
do {
  func types(_ msgs: [JSONValue]) -> [String] { msgs.map { s($0["type"]) + ($0["button"]?.stringValue.map { ":" + $0 } ?? "") } }
  let tp = TrackpadModel()
  tp.setViewSize(CGSize(width: 400, height: 800))
  tp.touch(id: 1, phase: .began, at: CGPoint(x: 100, y: 100), time: 0)
  tp.touch(id: 1, phase: .moved, at: CGPoint(x: 140, y: 100), time: 0.05)
  expect(tp.cursor.x > 0.5, "slide moves the cursor right", "\(tp.cursor)")
  tp.touch(id: 1, phase: .ended, at: CGPoint(x: 140, y: 100), time: 0.4)
  expectEqual(types(tp.drain()), ["mouse_move"], "slide sends only moves")

  tp.touch(id: 1, phase: .began, at: CGPoint(x: 10, y: 10), time: 1)
  tp.touch(id: 1, phase: .ended, at: CGPoint(x: 11, y: 10), time: 1.1)
  expectEqual(types(tp.drain()), ["mouse_down:left", "mouse_up:left"], "tap clicks")
  tp.touch(id: 1, phase: .began, at: CGPoint(x: 10, y: 10), time: 1.25)
  tp.touch(id: 1, phase: .ended, at: CGPoint(x: 10, y: 10), time: 1.3)
  let dbl = tp.drain()
  expectEqual(dbl.first?["clickCount"]?.intValue ?? 0, 2, "second quick tap is a double click")

  tp.touch(id: 1, phase: .began, at: CGPoint(x: 10, y: 10), time: 3)
  tp.touch(id: 2, phase: .began, at: CGPoint(x: 60, y: 10), time: 3.02)
  tp.touch(id: 1, phase: .ended, at: CGPoint(x: 10, y: 10), time: 3.1)
  tp.touch(id: 2, phase: .ended, at: CGPoint(x: 60, y: 10), time: 3.1)
  expectEqual(types(tp.drain()), ["mouse_down:right", "mouse_up:right"], "two-finger tap right-clicks")

  tp.touch(id: 1, phase: .began, at: CGPoint(x: 10, y: 300), time: 5)
  tp.touch(id: 2, phase: .began, at: CGPoint(x: 60, y: 300), time: 5)
  for i in 1...4 {  // real touch events come every ~8–16 ms
    let t = 5 + Double(i) * 0.016
    tp.touch(id: 1, phase: .moved, at: CGPoint(x: 10, y: 300 - Double(i) * 10), time: t)
    tp.touch(id: 2, phase: .moved, at: CGPoint(x: 60, y: 300 - Double(i) * 10), time: t)
  }
  tp.touch(id: 1, phase: .ended, at: CGPoint(x: 10, y: 260), time: 5.5)
  tp.touch(id: 2, phase: .ended, at: CGPoint(x: 60, y: 260), time: 5.5)
  let wheel = tp.drain()
  expect(!wheel.isEmpty && wheel.allSatisfy { s($0["type"]) == "mouse_wheel" }, "two-finger slide scrolls", "\(types(wheel))")
  expect((wheel.compactMap { $0["dy"]?.intValue }.reduce(0, +)) > 0, "natural scrolling: fingers up scroll content down")

  // Two-finger flick keeps coasting after lift, and a new touch stops it.
  tp.touch(id: 1, phase: .began, at: CGPoint(x: 10, y: 600), time: 7)
  tp.touch(id: 2, phase: .began, at: CGPoint(x: 60, y: 600), time: 7)
  for i in 1...6 {
    let t = 7 + Double(i) * 0.016
    tp.touch(id: 1, phase: .moved, at: CGPoint(x: 10, y: 600 - Double(i) * 20), time: t)
    tp.touch(id: 2, phase: .moved, at: CGPoint(x: 60, y: 600 - Double(i) * 20), time: t)
  }
  tp.touch(id: 1, phase: .ended, at: CGPoint(x: 10, y: 480), time: 7.1)
  tp.touch(id: 2, phase: .ended, at: CGPoint(x: 60, y: 480), time: 7.1)
  _ = tp.drain()
  expect(tp.isCoasting, "flick starts momentum")
  for f in 1...10 { tp.tick(time: 7.1 + Double(f) / 60) }
  let coast = tp.drain()
  expect(!coast.isEmpty && coast.allSatisfy { s($0["type"]) == "mouse_wheel" && ($0["dy"]?.intValue ?? 0) > 0 }, "momentum keeps scrolling the same way", "\(coast.count)")
  tp.touch(id: 1, phase: .began, at: CGPoint(x: 10, y: 10), time: 7.4)
  expect(!tp.isCoasting, "touch stops momentum")
  tp.touch(id: 1, phase: .cancelled, at: CGPoint(x: 10, y: 10), time: 7.45)
  _ = tp.drain()
  expect(TrackpadModel.pointerGain(speed: 20) < 1 && TrackpadModel.pointerGain(speed: 3000) > 3, "slow is fine, fast is coarse")

  tp.touch(id: 1, phase: .began, at: CGPoint(x: 200, y: 200), time: 10)
  tp.tick(time: 10.5)
  tp.touch(id: 1, phase: .moved, at: CGPoint(x: 230, y: 200), time: 10.6)
  tp.touch(id: 1, phase: .ended, at: CGPoint(x: 230, y: 200), time: 10.8)
  let hold = types(tp.drain())
  expectEqual(Array(hold.prefix(2)), ["mouse_down:right", "mouse_up:right"], "touch and hold right-clicks")
  expect(!hold.contains("mouse_down:left"), "and the slide after it only moves", "\(hold)")
  expectEqual(tp.drainHaptics(), [.click, .click, .rightClick, .rightClick], "every click gives a haptic")

  // Tap, then touch again and slide: drags (Mac "tap to drag").
  tp.touch(id: 1, phase: .began, at: CGPoint(x: 100, y: 100), time: 20)
  tp.touch(id: 1, phase: .ended, at: CGPoint(x: 100, y: 100), time: 20.08)
  tp.touch(id: 1, phase: .began, at: CGPoint(x: 100, y: 100), time: 20.2)
  tp.touch(id: 1, phase: .moved, at: CGPoint(x: 130, y: 100), time: 20.25)
  tp.touch(id: 1, phase: .ended, at: CGPoint(x: 130, y: 100), time: 20.4)
  let tapDrag = types(tp.drain())
  expectEqual(Array(tapDrag.prefix(3)), ["mouse_down:left", "mouse_up:left", "mouse_down:left"], "tap then slide presses the button")
  expectEqual(tapDrag.last, "mouse_up:left", "tap-drag ends on lift")
  expectEqual(tp.drainHaptics(), [.click, .dragBegan, .dragEnded], "drags give a haptic")

  // Pinch: zooms the picture locally about the fingers; nothing is sent to the host.
  let z = TrackpadModel()
  z.setViewSize(CGSize(width: 400, height: 800))
  z.touch(id: 1, phase: .began, at: CGPoint(x: 150, y: 400), time: 0)
  z.touch(id: 2, phase: .began, at: CGPoint(x: 250, y: 400), time: 0)
  for i in 1...10 {
    let t = Double(i) * 0.016
    z.touch(id: 1, phase: .moved, at: CGPoint(x: 150 - Double(i) * 5, y: 400), time: t)
    z.touch(id: 2, phase: .moved, at: CGPoint(x: 250 + Double(i) * 5, y: 400), time: t)
  }
  expect(abs(z.zoom - 2) < 0.05, "spreading two fingers to twice the distance zooms 2×", "\(z.zoom)")
  let mid = z.viewPoint(CGPoint(x: 0.5, y: 0.5))
  expect(abs(mid.x - 200) < 1 && abs(mid.y - 400) < 1, "zoom stays anchored under the fingers", "\(mid)")
  z.touch(id: 1, phase: .ended, at: CGPoint(x: 100, y: 400), time: 0.3)
  z.touch(id: 2, phase: .ended, at: CGPoint(x: 300, y: 400), time: 0.3)
  expect(z.drain().isEmpty, "a pinch sends nothing (no scroll, no right click)")
  // A two-finger scroll whose second finger starts a few frames late is still a scroll, not a pinch.
  let late = TrackpadModel()
  late.setViewSize(CGSize(width: 400, height: 800))
  late.touch(id: 1, phase: .began, at: CGPoint(x: 160, y: 500), time: 0)
  late.touch(id: 2, phase: .began, at: CGPoint(x: 230, y: 500), time: 0)
  for i in 1...4 { late.touch(id: 1, phase: .moved, at: CGPoint(x: 160, y: 500 - Double(i) * 6), time: Double(i) * 0.016) }
  for i in 5...12 {
    let t = Double(i) * 0.016
    late.touch(id: 1, phase: .moved, at: CGPoint(x: 160, y: 500 - Double(i) * 6), time: t)
    late.touch(id: 2, phase: .moved, at: CGPoint(x: 230, y: 500 - Double(i - 4) * 6), time: t)
  }
  let lateMsgs = late.drain()
  expect(!lateMsgs.isEmpty && lateMsgs.allSatisfy { s($0["type"]) == "mouse_wheel" }, "late second finger still scrolls", "\(lateMsgs.count)")
  expect(late.zoom == 1, "and does not zoom", "\(late.zoom)")
  // Moving the cursor to the edge pans the zoomed view to keep it visible.
  z.touch(id: 1, phase: .began, at: CGPoint(x: 200, y: 400), time: 1)
  for i in 1...30 { z.touch(id: 1, phase: .moved, at: CGPoint(x: 200 + Double(i) * 6, y: 400), time: 1 + Double(i) * 0.016) }
  z.touch(id: 1, phase: .ended, at: CGPoint(x: 380, y: 400), time: 1.6)
  let cv = z.viewPoint(z.cursor)
  expect(cv.x <= 400 - 47 && z.zoomCenter.x > 0.5, "zoomed view follows the cursor", "\(cv) \(z.zoomCenter)")

  expectEqual([KeyCodes.domCode(forCharacter: "C"), KeyCodes.domCode(forCharacter: "3"), KeyCodes.domCode(forCharacter: " ")],
    ["KeyC", "Digit3", "Space"], "typed characters map to keys for latched combos")
  // Touch mode: the finger is the pointer.
  let t = TrackpadModel()
  t.mode = .touch
  t.setViewSize(CGSize(width: 400, height: 800))
  t.touch(id: 1, phase: .began, at: CGPoint(x: 100, y: 200), time: 0)
  t.touch(id: 1, phase: .ended, at: CGPoint(x: 102, y: 200), time: 0.1)
  let tTap = t.drain()
  expectEqual(types(tTap), ["mouse_move", "mouse_down:left", "mouse_up:left"], "touch tap moves there and clicks")
  expect(abs((tTap[1]["nx"]?.doubleValue ?? 0) - 0.25) < 0.001 && abs((tTap[1]["ny"]?.doubleValue ?? 0) - 0.25) < 0.001,
    "touch tap clicks under the finger", "\(tTap[1])")
  t.touch(id: 1, phase: .began, at: CGPoint(x: 100, y: 200), time: 1)
  t.touch(id: 1, phase: .moved, at: CGPoint(x: 104, y: 200), time: 1.02)
  t.touch(id: 1, phase: .moved, at: CGPoint(x: 200, y: 400), time: 1.1)
  t.touch(id: 1, phase: .ended, at: CGPoint(x: 200, y: 400), time: 1.2)
  let tDrag = t.drain()
  expectEqual(types(tDrag), ["mouse_move", "mouse_down:left", "mouse_move", "mouse_up:left"], "touch slide drags from the start point")
  expect(abs((tDrag[1]["nx"]?.doubleValue ?? 0) - 0.25) < 0.001, "drag presses where the finger came down", "\(tDrag[1])")
  expect(abs(t.cursor.x - 0.5) < 0.001 && abs(t.cursor.y - 0.5) < 0.001, "drag ends under the finger", "\(t.cursor)")
  t.touch(id: 1, phase: .began, at: CGPoint(x: 300, y: 600), time: 3)
  t.tick(time: 3.5)
  t.touch(id: 1, phase: .ended, at: CGPoint(x: 300, y: 600), time: 3.7)
  expectEqual(types(t.drain()), ["mouse_move", "mouse_down:right", "mouse_up:right"], "touch and hold right-clicks")
  _ = t.drainHaptics()

  // On-screen buttons (mouse mode): click at the cursor; hold left and slide to drag.
  let b = TrackpadModel()
  b.setViewSize(CGSize(width: 400, height: 800))
  b.virtualButton(.right, down: true, time: 0)
  b.virtualButton(.right, down: false, time: 0.1)
  expectEqual(types(b.drain()), ["mouse_down:right", "mouse_up:right"], "right button clicks")
  b.virtualButton(.left, down: true, time: 1)
  b.virtualButton(.left, down: false, time: 1.05)
  b.virtualButton(.left, down: true, time: 1.2)
  b.virtualButton(.left, down: false, time: 1.25)
  expectEqual(b.drain().last?["clickCount"]?.intValue ?? 0, 2, "two quick presses double-click")
  b.virtualButton(.left, down: true, time: 3)
  b.touch(id: 1, phase: .began, at: CGPoint(x: 100, y: 100), time: 3.1)
  b.touch(id: 1, phase: .moved, at: CGPoint(x: 160, y: 100), time: 3.15)
  b.touch(id: 1, phase: .ended, at: CGPoint(x: 160, y: 100), time: 3.3)
  b.virtualButton(.left, down: false, time: 3.4)
  let bDrag = b.drain()
  expectEqual(types(bDrag), ["mouse_down:left", "mouse_move", "mouse_up:left"], "hold left and slide drags, lift of the finger does not click")
  expectEqual(bDrag[1]["dragging"]?.stringValue, "left", "moves carry the held button")
}

// Video: hardware encode -> Annex-B -> AnnexBVideoDecoder
for codec in [VideoCodec.h264, .hevc] {
  do {
    let r = try videoRoundTrip(codec: codec)
    expect(r.encoded > 0 && r.decoded == r.encoded, "video round trip \(codec)", "encoded \(r.encoded) decoded \(r.decoded)")
    expect(r.size == (640, 360), "video size \(codec)", "\(r.size)")
  } catch {
    expect(false, "video round trip \(codec)", "\(error)")
  }
}

print(failures == 0 ? "polaris-selftest: \(checks) checks passed" : "polaris-selftest: \(failures)/\(checks) FAILED")
exit(failures == 0 ? 0 : 1)
