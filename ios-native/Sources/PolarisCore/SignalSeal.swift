import Foundation

/// shared/signalSeal.mjs for one bound peer: after a D7-bound accept, `relay:*`, `channel:rpc*`, `channel:event` and
/// `negotiate:info` travel as `{type, toClientId?, sessionId?, requestId?, sv:1, sealed}` with the routing header
/// repeated inside the sealed body. Plaintext copies of those types from the peer are dropped (except a failed
/// `channel:rpc_response`, which the hub itself may send).
public struct SignalSeal {
  public static let sealedTypes: Set<String> = [
    "relay:frame", "relay:channel", "channel:rpc", "channel:rpc_response", "channel:event", "negotiate:info",
  ]
  static let clearFields: Set<String> = ["type", "toClientId", "sessionId", "requestId"]

  public let sessionId: String
  var sealer: TunnelCrypto.MessageSealer
  var opener: TunnelCrypto.MessageOpener

  /// Controller side: seals c2h, opens h2c.
  public init(K: Data, sessionId: String) {
    let keys = TunnelCrypto.deriveSealKeys(K: K)
    self.sessionId = sessionId
    sealer = TunnelCrypto.MessageSealer(key: keys.c2h, dir: "c2h")
    opener = TunnelCrypto.MessageOpener(key: keys.h2c, dir: "h2c")
  }

  static func header(_ msg: [String: JSONValue]) -> JSONValue {
    [
      "type": .string(msg["type"]?.stringValue ?? ""), "sessionId": .string(msg["sessionId"]?.stringValue ?? ""),
      "requestId": .string(msg["requestId"]?.stringValue ?? ""),
    ]
  }

  /// Returns the message to put on the wire (sealed if its type is sealable).
  public mutating func outgoing(_ message: JSONValue) throws -> JSONValue {
    guard let msg = message.objectValue, Self.sealedTypes.contains(msg["type"]?.stringValue ?? "") else {
      return message
    }
    var clear: [String: JSONValue] = [:]
    var body: [String: JSONValue] = [:]
    for (k, v) in msg {
      if Self.clearFields.contains(k) { clear[k] = v } else { body[k] = v }
    }
    let plain: JSONValue = ["h": Self.header(msg), "b": .object(body)]
    clear["sv"] = 1
    clear["sealed"] = .string(try sealer.seal(JSONCodec.serialize(plain)))
    return .object(clear)
  }

  public enum Incoming {
    case deliver(JSONValue)
    case drop(String)
  }

  /// Opens a sealed message from the peer, passes non-sealable types through, drops downgrades and forgeries.
  public mutating func incoming(_ message: JSONValue) -> Incoming {
    guard let msg = message.objectValue else { return .drop("not-object") }
    let type = msg["type"]?.stringValue ?? ""
    if let sealed = msg["sealed"]?.stringValue {
      guard let text = opener.open(sealed), let parsed = try? JSONCodec.parse(text) else {
        return .drop("seal-open-failed")
      }
      let h = parsed["h"]?.objectValue ?? [:]
      let want = Self.header(msg).objectValue!
      guard h["type"] == want["type"], h["sessionId"] == want["sessionId"], h["requestId"] == want["requestId"] else {
        return .drop("seal-header-mismatch")
      }
      var out = parsed["b"]?.objectValue ?? [:]
      for (k, v) in msg where k != "sealed" && k != "sv" { out[k] = v }
      return .deliver(.object(out))
    }
    if Self.sealedTypes.contains(type) {
      if type == "channel:rpc_response" && msg["ok"]?.boolValue != true { return .deliver(message) }
      return .drop("plaintext-on-bound-session")
    }
    return .deliver(message)
  }
}
