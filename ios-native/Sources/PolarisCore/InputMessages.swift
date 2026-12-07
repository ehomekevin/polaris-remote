import Foundation

/// Controller → host input messages (JSON over data channels). Coordinates are normalised to the video frame,
/// origin top-left, in [0, 1]. `mouse_move*` goes on the unreliable MOUSE_MOVE channel, everything else on CONTROL.
public enum InputMessage {
  public enum Button: String, Sendable { case left, right, middle, back, forward }

  public enum Channel: Sendable { case mouseMove, control }

  public static func clamp01(_ v: Double) -> Double { min(1, max(0, v)) }

  public static func mouseMove(nx: Double, ny: Double, dragging: Button? = nil, modifiers: [String] = []) -> JSONValue {
    var o: [String: JSONValue] = [
      "type": "mouse_move", "nx": .double(clamp01(nx)), "ny": .double(clamp01(ny)),
      "modifiers": .array(modifiers.map { .string($0) }),
    ]
    if let dragging { o["dragging"] = .string(dragging.rawValue) }
    return .object(o)
  }

  /// Relative move in host pixels (in-process addon and Windows helper only, per the protocol notes).
  public static func mouseMoveRelative(dx: Int, dy: Int, dragging: Button? = nil) -> JSONValue {
    var o: [String: JSONValue] = ["type": "mouse_move_relative", "dx": .int(Int64(dx)), "dy": .int(Int64(dy))]
    if let dragging { o["dragging"] = .string(dragging.rawValue) }
    return .object(o)
  }

  public static func mouseButton(
    down: Bool, button: Button, nx: Double, ny: Double, clickCount: Int = 1, modifiers: [String] = []
  ) -> JSONValue {
    [
      "type": .string(down ? "mouse_down" : "mouse_up"), "button": .string(button.rawValue),
      "nx": .double(clamp01(nx)), "ny": .double(clamp01(ny)), "clickCount": .int(Int64(clickCount)),
      "modifiers": .array(modifiers.map { .string($0) }),
    ]
  }

  /// Integer pixel units; positive dy scrolls content down (the stock client negates DOM deltas).
  public static func wheel(dx: Int, dy: Int, nx: Double, ny: Double, modifiers: [String] = []) -> JSONValue {
    [
      "type": "mouse_wheel", "dx": .int(Int64(dx)), "dy": .int(Int64(dy)), "nx": .double(clamp01(nx)),
      "ny": .double(clamp01(ny)), "modifiers": .array(modifiers.map { .string($0) }),
    ]
  }

  public static func key(code: String, down: Bool, key: String = "", modifiers: [String] = []) -> JSONValue {
    [
      "type": "key_event", "action": .string(down ? "down" : "up"), "code": .string(code), "key": .string(key),
      "modifiers": .array(modifiers.map { .string($0) }),
    ]
  }

  public static func text(_ text: String) -> JSONValue { ["type": "text_input", "text": .string(text)] }

  public static func zoom(delta: Double, nx: Double, ny: Double) -> JSONValue {
    ["type": "gesture_zoom", "delta": .double(delta), "nx": .double(clamp01(nx)), "ny": .double(clamp01(ny))]
  }

  public static let requestKeyframe: JSONValue = ["type": "request_keyframe"]

  public static func channel(for message: JSONValue) -> Channel {
    let t = message["type"]?.stringValue ?? ""
    return t == "mouse_move" || t == "mouse_move_relative" ? .mouseMove : .control
  }
}

/// Keyboard mapping from USB HID usages (page 7, what `UIKey.keyCode` reports) to DOM `KeyboardEvent.code` strings,
/// which is what the host injectors understand (native/macos/EasyRemoteInputHelper.swift).
public enum KeyCodes {
  public static func domCode(hidUsage u: Int) -> String? {
    switch u {
    case 0x04...0x1D: return "Key" + String(UnicodeScalar(UInt8(0x41 + u - 0x04)))
    case 0x1E...0x26: return "Digit\(u - 0x1E + 1)"
    case 0x27: return "Digit0"
    case 0x3A...0x45: return "F\(u - 0x3A + 1)"
    case 0x59...0x61: return "Numpad\(u - 0x59 + 1)"
    default: return table[u]
    }
  }

  static let table: [Int: String] = [
    0x28: "Enter", 0x29: "Escape", 0x2A: "Backspace", 0x2B: "Tab", 0x2C: "Space", 0x2D: "Minus", 0x2E: "Equal",
    0x2F: "BracketLeft", 0x30: "BracketRight", 0x31: "Backslash", 0x32: "Backslash", 0x33: "Semicolon",
    0x34: "Quote", 0x35: "Backquote", 0x36: "Comma", 0x37: "Period", 0x38: "Slash", 0x39: "CapsLock",
    0x49: "Insert", 0x4A: "Home", 0x4B: "PageUp", 0x4C: "Delete", 0x4D: "End", 0x4E: "PageDown",
    0x4F: "ArrowRight", 0x50: "ArrowLeft", 0x51: "ArrowDown", 0x52: "ArrowUp", 0x53: "NumLock",
    0x54: "NumpadDivide", 0x55: "NumpadMultiply", 0x56: "NumpadSubtract", 0x57: "NumpadAdd", 0x58: "NumpadEnter",
    0x62: "Numpad0", 0x63: "NumpadDecimal", 0x64: "IntlBackslash", 0x67: "NumpadEqual",
    0xE0: "ControlLeft", 0xE1: "ShiftLeft", 0xE2: "AltLeft", 0xE3: "MetaLeft",
    0xE4: "ControlRight", 0xE5: "ShiftRight", 0xE6: "AltRight", 0xE7: "MetaRight",
  ]

  public static let modifierCodes: Set<String> = [
    "ControlLeft", "ShiftLeft", "AltLeft", "MetaLeft", "ControlRight", "ShiftRight", "AltRight", "MetaRight",
  ]

  /// A Mac-layout keyboard driving a Windows host: ⌘ acts as Ctrl so ⌘C / ⌘V do what the user expects.
  public static func modifiersForHost(_ mods: [String], hostOS: String) -> [String] {
    guard hostOS.lowercased().hasPrefix("win") else { return mods }
    var out: [String] = []
    for m in mods {
      let mapped = m == "meta" ? "ctrl" : (m == "ctrl" ? "meta" : m)
      if !out.contains(mapped) { out.append(mapped) }
    }
    return out
  }

  /// Physical key for a typed character (US layout), so a latched ⌘ / ⌃ + "c" can be sent as a key combo.
  public static func domCode(forCharacter text: String) -> String? {
    guard text.count == 1, let ch = text.lowercased().unicodeScalars.first, ch.isASCII else { return nil }
    let c = Character(ch)
    if c.isLetter { return "Key" + String(c).uppercased() }
    if c.isNumber { return "Digit" + String(c) }
    let map: [Character: String] = [
      " ": "Space", "-": "Minus", "=": "Equal", "[": "BracketLeft", "]": "BracketRight", "\\": "Backslash",
      ";": "Semicolon", "'": "Quote", ",": "Comma", ".": "Period", "/": "Slash", "`": "Backquote",
    ]
    return map[c]
  }

  /// The key the soft keyboard produced for characters that are not plain text.
  public static func domCode(forSoftKey text: String) -> String? {
    switch text {
    case "\n", "\r": return "Enter"
    case "\t": return "Tab"
    default: return nil
    }
  }
}
