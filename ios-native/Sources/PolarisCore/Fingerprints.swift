import Foundation

/// Port of shared/sdpFingerprint.mjs. A normalised fingerprint is "<alg lowercase> <HEX:UPPER>".
public enum SdpFingerprints {
  static let strongAlgs: Set<String> = ["sha-256", "sha-384", "sha-512"]
  static let knownAlgs: Set<String> = ["sha-1", "sha-224", "sha-256", "sha-384", "sha-512", "md5", "md2"]

  public static func normalize(_ value: String) -> String {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let space = trimmed.firstIndex(where: { $0 == " " || $0 == "\t" }) else { return "" }
    let alg = String(trimmed[..<space])
    let hex = trimmed[space...].trimmingCharacters(in: .whitespaces)
    guard !alg.isEmpty, alg.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }) else { return "" }
    let pairs = hex.split(separator: ":", omittingEmptySubsequences: false)
    guard pairs.count >= 2, pairs.allSatisfy({ $0.count == 2 && $0.allSatisfy(\.isHexDigit) }) else { return "" }
    let lowerAlg = alg.lowercased()
    guard knownAlgs.contains(lowerAlg) else { return "" }
    return "\(lowerAlg) \(hex.uppercased())"
  }

  public static func normalizeList(_ list: [String]) -> [String] {
    Array(Set(list.map(normalize).filter { !$0.isEmpty })).sorted(by: jsLess)
  }

  /// Every a=fingerprint line, normalised; a malformed line yields "invalid" so it can never be covered.
  public static func extract(_ sdp: String) -> [String] {
    var out = Set<String>()
    for raw in sdp.split(omittingEmptySubsequences: false, whereSeparator: { $0 == "\n" || $0 == "\r\n" }) {
      let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard line.lowercased().hasPrefix("a=fingerprint:") else { continue }
      let fp = normalize(String(line.dropFirst("a=fingerprint:".count)))
      out.insert(fp.isEmpty ? "invalid" : fp)
    }
    return out.sorted(by: jsLess)
  }

  public static func hasStrong(_ fps: [String]) -> Bool {
    fps.contains { strongAlgs.contains(String($0.split(separator: " ").first ?? "")) }
  }

  public static func covered(sdpFps: [String], authenticated: [String]) -> (ok: Bool, reason: String?) {
    let allowed = Set(normalizeList(authenticated))
    if sdpFps.isEmpty { return (false, "no-fingerprint") }
    if sdpFps.contains("invalid") { return (false, "malformed-fingerprint") }
    if !hasStrong(sdpFps) { return (false, "weak-fingerprint") }
    for fp in sdpFps where !allowed.contains(fp) { return (false, "fingerprint-not-bound") }
    return (true, nil)
  }

  public static func sameSet(_ a: [String], _ b: [String]) -> Bool {
    normalizeList(a) == normalizeList(b)
  }

  static func jsLess(_ a: String, _ b: String) -> Bool {
    Array(a.utf16).lexicographicallyPrecedes(Array(b.utf16))
  }
}
