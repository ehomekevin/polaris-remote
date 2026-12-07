import Foundation

/// A JSON value with exactly the shapes the protocol uses. Integers stay integers so they serialise like JavaScript
/// numbers (`1765000000000`, never `1.765e12` or `1765000000000.0`).
public enum JSONValue: Equatable, Sendable {
  case null
  case bool(Bool)
  case int(Int64)
  case double(Double)
  case string(String)
  case array([JSONValue])
  case object([String: JSONValue])

  public subscript(key: String) -> JSONValue? {
    if case .object(let o) = self { return o[key] }
    return nil
  }

  public var stringValue: String? {
    if case .string(let s) = self { return s }
    return nil
  }

  public var intValue: Int64? {
    switch self {
    case .int(let i): return i
    case .double(let d) where d.rounded() == d && abs(d) < 9.007_199_254_740_992e15: return Int64(d)
    default: return nil
    }
  }

  public var doubleValue: Double? {
    switch self {
    case .int(let i): return Double(i)
    case .double(let d): return d
    default: return nil
    }
  }

  public var boolValue: Bool? {
    if case .bool(let b) = self { return b }
    return nil
  }

  public var arrayValue: [JSONValue]? {
    if case .array(let a) = self { return a }
    return nil
  }

  public var objectValue: [String: JSONValue]? {
    if case .object(let o) = self { return o }
    return nil
  }
}

extension JSONValue: Codable {
  public init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() {
      self = .null
    } else if let b = try? c.decode(Bool.self) {
      self = .bool(b)
    } else if let i = try? c.decode(Int64.self) {
      self = .int(i)
    } else if let d = try? c.decode(Double.self) {
      self = .double(d)
    } else if let s = try? c.decode(String.self) {
      self = .string(s)
    } else if let a = try? c.decode([JSONValue].self) {
      self = .array(a)
    } else {
      self = .object(try c.decode([String: JSONValue].self))
    }
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .null: try c.encodeNil()
    case .bool(let b): try c.encode(b)
    case .int(let i): try c.encode(i)
    case .double(let d): try c.encode(d)
    case .string(let s): try c.encode(s)
    case .array(let a): try c.encode(a)
    case .object(let o): try c.encode(o)
    }
  }
}

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByBooleanLiteral,
  ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral, ExpressibleByNilLiteral, ExpressibleByFloatLiteral
{
  public init(stringLiteral value: String) { self = .string(value) }
  public init(integerLiteral value: Int64) { self = .int(value) }
  public init(booleanLiteral value: Bool) { self = .bool(value) }
  public init(floatLiteral value: Double) { self = .double(value) }
  public init(arrayLiteral elements: JSONValue...) { self = .array(elements) }
  public init(dictionaryLiteral elements: (String, JSONValue)...) {
    self = .object(Dictionary(elements, uniquingKeysWith: { _, b in b }))
  }
  public init(nilLiteral: ()) { self = .null }
}

public enum JSONCodec {
  public static func parse(_ data: Data) throws -> JSONValue {
    try JSONDecoder().decode(JSONValue.self, from: data)
  }

  public static func parse(_ text: String) throws -> JSONValue {
    try parse(Data(text.utf8))
  }

  /// Compact JSON for the wire (key order is not significant there).
  public static func serialize(_ value: JSONValue) -> String {
    canonicalStringify(value)
  }
}

/// Byte-for-byte port of `canonicalStringify` in shared/sessionBinding.mjs: keys sorted by UTF-16 code units (what
/// JavaScript's default sort does), strings escaped exactly like `JSON.stringify`.
public func canonicalStringify(_ value: JSONValue) -> String {
  var out = ""
  appendCanonical(value, to: &out)
  return out
}

public func canonicalBytes(_ value: JSONValue) -> Data {
  Data(canonicalStringify(value).utf8)
}

private func appendCanonical(_ value: JSONValue, to out: inout String) {
  switch value {
  case .null: out += "null"
  case .bool(let b): out += b ? "true" : "false"
  case .int(let i): out += String(i)
  case .double(let d): out += jsNumber(d)
  case .string(let s): appendJSString(s, to: &out)
  case .array(let a):
    out += "["
    for (i, v) in a.enumerated() {
      if i > 0 { out += "," }
      appendCanonical(v, to: &out)
    }
    out += "]"
  case .object(let o):
    out += "{"
    let keys = o.keys.sorted { Array($0.utf16).lexicographicallyPrecedes(Array($1.utf16)) }
    for (i, k) in keys.enumerated() {
      if i > 0 { out += "," }
      appendJSString(k, to: &out)
      out += ":"
      appendCanonical(o[k]!, to: &out)
    }
    out += "}"
  }
}

/// JSON.stringify number formatting for the values the protocol carries (integers and plain decimals).
private func jsNumber(_ d: Double) -> String {
  guard d.isFinite else { return "null" }
  if d.rounded() == d && abs(d) < 1e21 { return String(Int64(d)) }
  return String(d)
}

private func appendJSString(_ s: String, to out: inout String) {
  out += "\""
  for unit in s.unicodeScalars {
    switch unit {
    case "\"": out += "\\\""
    case "\\": out += "\\\\"
    case "\u{08}": out += "\\b"
    case "\u{0C}": out += "\\f"
    case "\n": out += "\\n"
    case "\r": out += "\\r"
    case "\t": out += "\\t"
    default:
      if unit.value < 0x20 {
        out += String(format: "\\u%04x", unit.value)
      } else {
        out.unicodeScalars.append(unit)
      }
    }
  }
  out += "\""
}
