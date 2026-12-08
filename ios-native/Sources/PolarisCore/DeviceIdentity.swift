import CryptoKit
import Foundation

/// A device signing key. `alg` and the public key use the formats of `normalizeDeviceKey` in sessionBinding.mjs:
/// "ed25519" with 32 raw bytes, or "p256" with the 65-byte uncompressed point; signatures are 64 bytes (raw r||s for
/// P-256, i.e. IEEE-P1363), hex encoded.
public protocol DeviceSigner: Sendable {
  var alg: String { get }
  var publicKeyHex: String { get }
  func sign(_ message: Data) throws -> String
}

/// Software Ed25519 key. The prototype uses this because host trust stores accept only Ed25519 today
/// (shared/peerTrust.mjs); the product moves to `SecureEnclaveP256Signer` once P7 lands.
public struct Ed25519Signer: DeviceSigner {
  public let privateKey: Curve25519.Signing.PrivateKey
  public var alg: String { "ed25519" }
  public var publicKeyHex: String { Hex.encode(privateKey.publicKey.rawRepresentation) }

  public init(privateKey: Curve25519.Signing.PrivateKey = .init()) { self.privateKey = privateKey }

  public init(seed: Data) throws { privateKey = try .init(rawRepresentation: seed) }

  public var seed: Data { privateKey.rawRepresentation }

  public func sign(_ message: Data) throws -> String {
    Hex.encode(try privateKey.signature(for: message))
  }
}

#if os(iOS)
/// The product key: non-exportable P-256 in the Secure Enclave. `dataRepresentation` is an encrypted handle that only
/// this device's enclave can use; store it in the Keychain (ThisDeviceOnly, never synced or backed up).
public struct SecureEnclaveP256Signer: DeviceSigner {
  public let privateKey: SecureEnclave.P256.Signing.PrivateKey
  public var alg: String { "p256" }
  public var publicKeyHex: String { Hex.encode(privateKey.publicKey.x963Representation) }

  public init() throws {
    var error: Unmanaged<CFError>?
    guard
      let access = SecAccessControlCreateWithFlags(
        nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, &error)
    else { throw error!.takeRetainedValue() as Error }
    privateKey = try .init(accessControl: access)
  }

  public init(dataRepresentation: Data) throws {
    privateKey = try .init(dataRepresentation: dataRepresentation)
  }

  public func sign(_ message: Data) throws -> String {
    // CryptoKit hashes with SHA-256 first, matching crypto.sign('sha256', …, { dsaEncoding: 'ieee-p1363' }).
    Hex.encode(try privateKey.signature(for: message).rawRepresentation)
  }
}
#endif

public enum DeviceSignature {
  /// `verifyDeviceSignature` from sessionBinding.mjs.
  public static func verify(alg: String, publicKeyHex: String, message: Data, signatureHex: String) -> Bool {
    let sigHex = signatureHex.trimmingCharacters(in: .whitespaces).lowercased()
    guard sigHex.utf8.count == 128, let sig = Hex.decode(sigHex), let pub = Hex.decode(publicKeyHex.lowercased())
    else { return false }
    switch alg.lowercased() {
    case "ed25519":
      guard pub.count == 32, let key = try? Curve25519.Signing.PublicKey(rawRepresentation: pub) else { return false }
      return key.isValidSignature(sig, for: message)
    case "p256":
      guard pub.count == 65, pub.first == 0x04,
        let key = try? P256.Signing.PublicKey(x963Representation: pub),
        let s = try? P256.Signing.ECDSASignature(rawRepresentation: sig)
      else { return false }
      return key.isValidSignature(s, for: message)
    default:
      return false
    }
  }

  /// `normalizeDeviceKey`: nil when the algorithm or key shape is not one the protocol accepts.
  public static func normalize(alg: String?, publicKeyHex: String?) -> (alg: String, publicKeyHex: String)? {
    let a = (alg ?? "ed25519").lowercased()
    let pub = (publicKeyHex ?? "").trimmingCharacters(in: .whitespaces).lowercased()
    guard let bytes = Hex.decode(pub) else { return nil }
    if a == "ed25519" && bytes.count == 32 { return (a, pub) }
    if a == "p256" && bytes.count == 65 && bytes.first == 0x04 { return (a, pub) }
    return nil
  }
}
