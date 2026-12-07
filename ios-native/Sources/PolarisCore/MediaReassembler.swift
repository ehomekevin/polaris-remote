import Foundation

/// One reassembled media frame from the native media path (`system:start_native_media`).
public struct MediaPacket: Sendable, Equatable {
  /// 1 = key, 2 = delta, 3 = JPEG, 4 = audio.
  public let packetType: UInt8
  /// 1 = H.264, 2 = HEVC, 3 = JPEG, 4 = PCM, 5 = HEVC HDR10, 6 = HEVC 4:4:4, 7 = IMA ADPCM.
  public let codecId: UInt8
  public let timestampMs: UInt32
  public let bytes: Data

  public var videoCodec: VideoCodec? {
    switch codecId {
    case 1: return .h264
    case 2, 5, 6: return .hevc
    default: return nil
    }
  }
}

/// shared/fecCodec.mjs: striped XOR parity. Stripe p covers data shards i where i % k == p; one loss per stripe.
public enum FEC {
  public static let headerBytes = 16

  public struct Parity: Sendable {
    public let packetType: UInt8
    public let codecId: UInt8
    public let parityIdx: Int
    public let parityCount: Int
    public let dataCount: Int
    public let seq: UInt16
    public let timestampMs: UInt32
    public let lenXor: UInt16
    public let payload: Data
  }

  public static func unpack(_ raw: Data) -> Parity? {
    let v = [UInt8](raw)
    guard v.count >= headerBytes, v[0] == 0xE5, v[1] == 0x53 else { return nil }
    return Parity(
      packetType: v[2], codecId: v[3], parityIdx: Int(v[4]), parityCount: max(1, Int(v[5])),
      dataCount: max(1, Int(v[6])), seq: UInt16(v[8]) << 8 | UInt16(v[9]),
      timestampMs: UInt32(v[10]) << 24 | UInt32(v[11]) << 16 | UInt32(v[12]) << 8 | UInt32(v[13]),
      lenXor: UInt16(v[14]) << 8 | UInt16(v[15]), payload: Data(v[headerBytes...]))
  }

  /// `decodeFecBlock`: fills in missing shards where a stripe lacks exactly one.
  public static func recover(_ shards: [Data?], parities: [Parity]) -> (shards: [Data?], recovered: Int) {
    var out = shards
    let n = out.count
    var recovered = 0
    for parity in parities where parity.dataCount == n {
      let k = max(1, parity.parityCount)
      let p = parity.parityIdx
      guard p < k else { continue }
      var missing = -1
      var missingCount = 0
      for i in stride(from: p, to: n, by: k) where out[i] == nil {
        missing = i
        missingCount += 1
      }
      guard missingCount == 1, missing >= 0 else { continue }
      var length = Int(parity.lenXor)
      for i in stride(from: p, to: n, by: k) where i != missing {
        if let s = out[i] { length ^= s.count & 0xffff }
      }
      guard length > 0, length <= parity.payload.count + 16, length <= 65535 else { continue }
      var bytes = [UInt8](repeating: 0, count: length)
      let payload = [UInt8](parity.payload)
      for b in 0..<min(length, payload.count) { bytes[b] = payload[b] }
      for i in stride(from: p, to: n, by: k) where i != missing {
        guard let s = out[i] else { continue }
        let shard = [UInt8](s)
        for b in 0..<min(length, shard.count) { bytes[b] ^= shard[b] }
      }
      out[missing] = Data(bytes)
      recovered += 1
    }
    return (out, recovered)
  }
}

/// Port of `WebRtcBinaryMediaReassembler` in unordered mode (the `MEDIA_VIDEO_CHANNEL`): 12-byte fragment header
/// `E5 52 | type | codec | fragIdx | fragTotal | seq u16 BE | ts u32 BE`, one frame in flight, 120 ms deadline,
/// a gap or a lost frame waits for the next keyframe.
public final class VideoFrameReassembler {
  public static let headerBytes = 12
  public static let deadline: TimeInterval = 0.120

  /// Called whenever the decoder needs a keyframe (send `{"type":"request_keyframe"}`).
  public var onVideoLoss: (() -> Void)?
  public private(set) var fecRecoveredFrames = 0

  private struct Pending {
    var packetType: UInt8
    var codecId: UInt8
    var timestampMs: UInt32
    var parts: [Data?]
    var parities: [Int: FEC.Parity] = [:]
    var received = 0
    var deadline: TimeInterval
  }

  private var sequence: UInt16?
  private var pending: Pending?
  private var waitingForKey = true
  private let now: () -> TimeInterval

  public init(now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
    self.now = now
  }

  public func reset() {
    sequence = nil
    pending = nil
    waitingForKey = true
  }

  /// Call periodically (or before each push) so a stalled frame is declared lost on time.
  public func tick() {
    if let p = pending, now() >= p.deadline { lostFrame() }
  }

  private func lostFrame() {
    pending = nil
    waitingForKey = true
    onVideoLoss?()
  }

  private func merge(_ p: Pending) -> MediaPacket {
    var data = Data()
    for part in p.parts { data.append(part ?? Data()) }
    return MediaPacket(packetType: p.packetType, codecId: p.codecId, timestampMs: p.timestampMs, bytes: data)
  }

  private func tryRecover() -> MediaPacket? {
    guard var p = pending, !p.parities.isEmpty else { return nil }
    let r = FEC.recover(p.parts, parities: Array(p.parities.values))
    if r.recovered > 0 {
      p.parts = r.shards
      p.received = p.parts.filter { $0 != nil }.count
      pending = p
    }
    if p.parts.allSatisfy({ $0 != nil }) {
      pending = nil
      waitingForKey = false
      fecRecoveredFrames += 1
      return merge(p)
    }
    return nil
  }

  public func push(_ raw: Data) -> MediaPacket? {
    tick()
    let v = [UInt8](raw)

    if v.count >= FEC.headerBytes, v[0] == 0xE5, v[1] == 0x53 {
      guard let parity = FEC.unpack(raw), let p = pending, sequence == parity.seq, p.parts.count == parity.dataCount
      else { return nil }
      pending?.parities[parity.parityIdx] = parity
      return tryRecover()
    }

    guard v.count >= Self.headerBytes, v[0] == 0xE5, v[1] == 0x52 else { return nil }
    let packetType = v[2], codecId = v[3], index = Int(v[4]), total = Int(v[5])
    guard total > 0, index < total else { return nil }
    let seq = UInt16(v[6]) << 8 | UInt16(v[7])
    let ts = UInt32(v[8]) << 24 | UInt32(v[9]) << 16 | UInt32(v[10]) << 8 | UInt32(v[11])
    let body = Data(v[Self.headerBytes...])

    if seq != sequence {
      if let current = sequence {
        let distance = seq &- current
        if distance >= 0x8000 { return nil }  // late, including across the 16-bit wrap
        if distance > 1 || pending != nil { waitingForKey = true }
      }
      pending = nil
      sequence = seq
      if waitingForKey && packetType == 2 {
        onVideoLoss?()
        return nil
      }
      if total == 1 {
        waitingForKey = false
        return MediaPacket(packetType: packetType, codecId: codecId, timestampMs: ts, bytes: body)
      }
      pending = Pending(
        packetType: packetType, codecId: codecId, timestampMs: ts, parts: Array(repeating: nil, count: total),
        deadline: now() + Self.deadline)
    }

    guard var p = pending, p.parts[index] == nil else { return nil }
    guard p.parts.count == total, p.timestampMs == ts, p.packetType == packetType, p.codecId == codecId else {
      lostFrame()
      return nil
    }
    p.parts[index] = body
    p.received += 1
    pending = p
    if p.received < total, !p.parities.isEmpty, let done = tryRecover() { return done }
    guard p.received == total else { return nil }
    pending = nil
    waitingForKey = false
    return merge(p)
  }
}
