import CryptoKit
import Foundation

/// Port of shared/tunnelCrypto.mjs (D7 L3 and L3b).
public enum TunnelCrypto {
  public static let recordOverhead = 25
  public static let rekeyInterval: UInt64 = 1 << 20
  public static let sealWindow: UInt64 = 1024

  public struct DirectionKey: Sendable {
    public let key: Data
    public let prefix: Data
  }

  public static func deriveTunnelKeys(K: Data, tunnelId: String) -> (c2h: DirectionKey, h2c: DirectionKey) {
    func material(_ dir: String) -> DirectionKey {
      let m = hkdf(K, info: "polaris-tunnel-v1|\(tunnelId)|\(dir)", length: 36)
      return DirectionKey(key: m.prefix(32), prefix: m.suffix(4))
    }
    return (material("c2h"), material("h2c"))
  }

  public static func nextEpochKey(_ key: Data) -> Data { hkdf(key, info: "polaris-ku") }

  static func aad(type: UInt8, ctr: Data, tunnelId: String, dir: String) -> Data {
    Data([type]) + ctr + Data("\(tunnelId)|\(dir)".utf8)
  }

  /// Keys step with HKDF every 2^20 records; never backwards.
  struct EpochKeys {
    var epoch: UInt64 = 0
    var key: Data
    mutating func key(for ctr: UInt64) throws -> Data {
      let want = ctr / TunnelCrypto.rekeyInterval
      if want < epoch { throw E2EError("tunnel-epoch-regressed") }
      while epoch < want {
        key = TunnelCrypto.nextEpochKey(key)
        epoch += 1
      }
      return key
    }
  }

  public struct Sealer {
    var keys: EpochKeys
    let prefix: Data
    let tunnelId: String
    let dir: String
    public private(set) var counter: UInt64

    public init(key: DirectionKey, tunnelId: String, dir: String, startAt: UInt64 = 0) {
      keys = EpochKeys(key: key.key)
      prefix = key.prefix
      self.tunnelId = tunnelId
      self.dir = dir
      counter = startAt
    }

    public mutating func seal(type: UInt8, _ plaintext: Data) throws -> Data {
      let ctrBuf = Data(uint64BigEndian: counter)
      let key = SymmetricKey(data: try keys.key(for: counter))
      let box = try AES.GCM.seal(
        plaintext, using: key, nonce: try AES.GCM.Nonce(data: prefix + ctrBuf),
        authenticating: TunnelCrypto.aad(type: type, ctr: ctrBuf, tunnelId: tunnelId, dir: dir))
      counter += 1
      return Data([type]) + ctrBuf + box.ciphertext + box.tag
    }
  }

  /// Ordered transport: accepts only the next counter. Any failure means the caller closes the tunnel.
  public struct Opener {
    var keys: EpochKeys
    let prefix: Data
    let tunnelId: String
    let dir: String
    public private(set) var expected: UInt64

    public init(key: DirectionKey, tunnelId: String, dir: String, startAt: UInt64 = 0) {
      keys = EpochKeys(key: key.key)
      prefix = key.prefix
      self.tunnelId = tunnelId
      self.dir = dir
      expected = startAt
    }

    public mutating func open(_ record: Data) throws -> (type: UInt8, plaintext: Data) {
      let buf = Data(record)
      guard buf.count >= TunnelCrypto.recordOverhead else { throw E2EError("tunnel-record-short") }
      let type = buf[0]
      let ctrBuf = buf.subdata(in: 1..<9)
      let ctr = ctrBuf.uint64BigEndian(at: 0)
      guard ctr == expected else { throw E2EError(ctr < expected ? "tunnel-record-replayed" : "tunnel-record-gap") }
      let key = SymmetricKey(data: try keys.key(for: ctr))
      let box = try AES.GCM.SealedBox(
        nonce: try AES.GCM.Nonce(data: prefix + ctrBuf), ciphertext: buf.subdata(in: 9..<(buf.count - 16)),
        tag: buf.subdata(in: (buf.count - 16)..<buf.count))
      let plaintext = try AES.GCM.open(
        box, using: key, authenticating: TunnelCrypto.aad(type: type, ctr: ctrBuf, tunnelId: tunnelId, dir: dir))
      expected += 1
      return (type, plaintext)
    }
  }

  // MARK: L3b sealed signaling messages

  public static func deriveSealKeys(K: Data) -> (c2h: Data, h2c: Data) {
    (hkdf(K, info: "polaris-seal-v1|c2h"), hkdf(K, info: "polaris-seal-v1|h2c"))
  }

  public struct MessageSealer {
    let key: SymmetricKey
    let dir: String
    var seq: UInt64 = 0

    public init(key: Data, dir: String) {
      self.key = SymmetricKey(data: key)
      self.dir = dir
    }

    public mutating func seal(_ text: String) throws -> String {
      let seqBuf = Data(uint64BigEndian: seq)
      seq += 1
      let box = try AES.GCM.seal(
        Data(text.utf8), using: key, nonce: AES.GCM.Nonce(),
        authenticating: Data("polaris-seal-v1|\(dir)|".utf8) + seqBuf)
      return (Data(box.nonce) + seqBuf + box.ciphertext + box.tag).base64EncodedString()
    }
  }

  /// Sliding replay window, as createMessageOpener: nil for anything forged, garbled or replayed.
  public struct MessageOpener {
    let key: SymmetricKey
    let dir: String
    var highest: Int64 = -1
    var seen = Set<UInt64>()

    public init(key: Data, dir: String) {
      self.key = SymmetricKey(data: key)
      self.dir = dir
    }

    public mutating func open(_ sealed: String) -> String? {
      guard let buf = Data(base64Encoded: sealed), buf.count >= 12 + 8 + 16 else { return nil }
      let seqBuf = buf.subdata(in: 12..<20)
      let seq = seqBuf.uint64BigEndian(at: 0)
      if Int64(bitPattern: seq) <= highest - Int64(TunnelCrypto.sealWindow) || seen.contains(seq) { return nil }
      guard
        let nonce = try? AES.GCM.Nonce(data: buf.subdata(in: 0..<12)),
        let box = try? AES.GCM.SealedBox(
          nonce: nonce, ciphertext: buf.subdata(in: 20..<(buf.count - 16)),
          tag: buf.subdata(in: (buf.count - 16)..<buf.count)),
        let plain = try? AES.GCM.open(box, using: key, authenticating: Data("polaris-seal-v1|\(dir)|".utf8) + seqBuf),
        let text = String(data: plain, encoding: .utf8)
      else { return nil }
      seen.insert(seq)
      highest = max(highest, Int64(bitPattern: seq))
      seen = seen.filter { Int64(bitPattern: $0) > highest - Int64(TunnelCrypto.sealWindow) }
      return text
    }
  }
}
