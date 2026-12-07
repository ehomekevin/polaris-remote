import CryptoKit
import Foundation

public enum Hex {
  public static func encode<D: DataProtocol>(_ data: D) -> String {
    let digits = Array("0123456789abcdef".utf8)
    var out = [UInt8]()
    out.reserveCapacity(data.count * 2)
    for b in data {
      out.append(digits[Int(b >> 4)])
      out.append(digits[Int(b & 0x0f)])
    }
    return String(decoding: out, as: UTF8.self)
  }

  public static func decode(_ hex: String) -> Data? {
    let chars = Array(hex.utf8)
    guard chars.count % 2 == 0 else { return nil }
    var out = Data(capacity: chars.count / 2)
    var i = 0
    while i < chars.count {
      guard let hi = nibble(chars[i]), let lo = nibble(chars[i + 1]) else { return nil }
      out.append(hi << 4 | lo)
      i += 2
    }
    return out
  }

  private static func nibble(_ c: UInt8) -> UInt8? {
    switch c {
    case 0x30...0x39: return c - 0x30
    case 0x61...0x66: return c - 0x61 + 10
    case 0x41...0x46: return c - 0x41 + 10
    default: return nil
    }
  }

  /// Exactly 64 lowercase hex characters, like `hex32` in sessionBinding.mjs; "" otherwise.
  public static func hex32(_ value: String) -> String {
    let v = value.trimmingCharacters(in: .whitespaces).lowercased()
    guard v.utf8.count == 64, decode(v) != nil else { return "" }
    return v
  }
}

public enum Digest {
  public static func sha256(_ data: Data) -> Data { Data(SHA256.hash(data: data)) }
  public static func sha256Hex(_ data: Data) -> String { Hex.encode(Data(SHA256.hash(data: data))) }
  public static func sha256Hex(_ text: String) -> String { sha256Hex(Data(text.utf8)) }
}

/// `hkdf(ikm, salt, info, length)` from sessionBinding.mjs (HKDF-SHA256; a missing salt is the empty string, which
/// RFC 5869 treats the same as HashLen zero bytes).
public func hkdf(_ ikm: Data, salt: Data? = nil, info: String, length: Int = 32) -> Data {
  let key = HKDF<SHA256>.deriveKey(
    inputKeyMaterial: SymmetricKey(data: ikm),
    salt: salt ?? Data(),
    info: Data(info.utf8),
    outputByteCount: length
  )
  return key.withUnsafeBytes { Data($0) }
}

public func hmacSHA256(key: Data, _ message: Data) -> Data {
  Data(HMAC<SHA256>.authenticationCode(for: message, using: SymmetricKey(data: key)))
}

/// Constant-time comparison for MACs.
public func constantTimeEqual(_ a: Data, _ b: Data) -> Bool {
  guard a.count == b.count else { return false }
  var diff: UInt8 = 0
  for (x, y) in zip(a, b) { diff |= x ^ y }
  return diff == 0
}

extension Data {
  init(uint64BigEndian v: UInt64) {
    var be = v.bigEndian
    self = Swift.withUnsafeBytes(of: &be) { Data($0) }
  }

  func uint64BigEndian(at offset: Int) -> UInt64 {
    var v: UInt64 = 0
    for i in 0..<8 { v = v << 8 | UInt64(self[self.startIndex + offset + i]) }
    return v
  }
}
