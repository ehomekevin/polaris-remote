import Foundation
import PolarisCore
import Security

/// Device identity and remembered hosts, in the Keychain (this device only, after first unlock).
/// The trust store on the host accepts Ed25519 today, so the device key is a software Ed25519 key; the Secure Enclave
/// P-256 signer in PolarisCore is ready for when hosts accept "p256" (ios-plan.md, P7).
enum KeyStore {
  private static let service = "app.polaris.device"

  static func deviceSigner() throws -> Ed25519Signer {
    if let seed = read(account: "ed25519-seed") { return try Ed25519Signer(seed: seed) }
    let signer = Ed25519Signer()
    try write(signer.seed, account: "ed25519-seed")
    return signer
  }

  /// Host key pinned by pairing or a first verified session, keyed by host address.
  static func pinnedHostKey(for address: String) -> String? {
    read(account: "host:" + address).flatMap { String(data: $0, encoding: .utf8) }
  }

  static func pinHostKey(_ hex: String, for address: String) {
    try? write(Data(hex.utf8), account: "host:" + address)
  }

  static func forgetHost(_ address: String) { delete(account: "host:" + address) }

  // MARK: - Keychain

  private static func base(_ account: String) -> [String: Any] {
    [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
  }

  private static func read(account: String) -> Data? {
    var q = base(account)
    q[kSecReturnData as String] = true
    q[kSecMatchLimit as String] = kSecMatchLimitOne
    var out: CFTypeRef?
    guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess else { return nil }
    return out as? Data
  }

  private static func write(_ data: Data, account: String) throws {
    delete(account: account)
    var q = base(account)
    q[kSecValueData as String] = data
    q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    let status = SecItemAdd(q as CFDictionary, nil)
    guard status == errSecSuccess else { throw E2EError("keychain-\(status)") }
  }

  private static func delete(account: String) {
    SecItemDelete(base(account) as CFDictionary)
  }
}
