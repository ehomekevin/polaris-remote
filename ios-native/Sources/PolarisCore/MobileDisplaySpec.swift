import Foundation

/// Port of `computeMobileControllerDisplaySpec` (shared/mobileResolution.mjs): the shape of the virtual display the
/// host creates for this device.
public struct MobileDisplaySpec: Equatable, Sendable {
  public var isMobile: Bool
  public var isPhone: Bool
  public var orientation: String
  public var aspect: Double
  public var hiDPI: Bool
  public var logicalWidth: Int
  public var logicalHeight: Int
  public var pixelWidth: Int
  public var pixelHeight: Int

  public var json: JSONValue {
    [
      "isMobile": .bool(isMobile), "isPhone": .bool(isPhone), "orientation": .string(orientation),
      "aspect": .double(aspect), "hiDPI": .bool(hiDPI), "logicalWidth": .int(Int64(logicalWidth)),
      "logicalHeight": .int(Int64(logicalHeight)), "pixelWidth": .int(Int64(pixelWidth)),
      "pixelHeight": .int(Int64(pixelHeight)),
    ]
  }

  /// `Math.round` (half rounds towards +infinity).
  static func jsRound(_ x: Double) -> Int { Int((x + 0.5).rounded(.down)) }
  static func even(_ x: Int) -> Int { x & ~1 }

  public static func compute(
    cssWidth: Double, cssHeight: Double, dpr: Double = 1, hiDPI: Bool = true, coarsePointer: Bool = false
  ) -> MobileDisplaySpec {
    let rw = jsRound(cssWidth), rh = jsRound(cssHeight)
    let cssW = max(320, rw == 0 ? 1280 : rw)
    let cssH = max(320, rh == 0 ? 720 : rh)
    let safeDpr = max(1, dpr)
    let shortCss = min(cssW, cssH)
    let longCss = max(cssW, cssH)
    let isLandscape = cssW >= cssH
    let orientation = isLandscape ? "landscape" : "portrait"
    let aspect = Double(longCss) / Double(max(1, shortCss))
    let isPhone = shortCss < 520
    let isTablet = !isPhone && shortCss < 900
    let isMobile = isPhone || shortCss < 600 || (coarsePointer && shortCss < 900)
    let effectiveHiDPI = hiDPI && safeDpr >= 1.5

    if !isPhone && !isTablet {
      return MobileDisplaySpec(
        isMobile: isMobile, isPhone: false, orientation: orientation, aspect: aspect, hiDPI: effectiveHiDPI,
        logicalWidth: max(320, min(3840, even(cssW))), logicalHeight: max(240, min(2400, even(cssH))),
        pixelWidth: max(320, min(3840, even(jsRound(Double(cssW) * safeDpr)))),
        pixelHeight: max(240, min(2400, even(jsRound(Double(cssH) * safeDpr)))))
    }

    var shortLogical = isPhone ? 540 : max(600, min(1200, even(jsRound(Double(shortCss)))))
    var longLogical = even(jsRound(Double(shortLogical) * aspect))
    if longLogical > 2048 {
      longLogical = 2048
      shortLogical = max(540, even(jsRound(Double(longLogical) / aspect)))
    }
    shortLogical = max(540, even(shortLogical))
    longLogical = max(540, even(longLogical))
    let logicalWidth = even(isLandscape ? longLogical : shortLogical)
    let logicalHeight = even(isLandscape ? shortLogical : longLogical)
    let scale = effectiveHiDPI ? 2 : 1
    return MobileDisplaySpec(
      isMobile: isMobile || isTablet, isPhone: isPhone, orientation: orientation, aspect: aspect,
      hiDPI: effectiveHiDPI, logicalWidth: logicalWidth, logicalHeight: logicalHeight,
      pixelWidth: min(3840, even(logicalWidth * scale)), pixelHeight: min(2400, even(logicalHeight * scale)))
  }
}

/// 显示大小 (docs/architecture/mobile.md §3, like Yosei's Display Size): the same shape, drawn bigger or smaller.
/// Larger Text makes buttons and menus easiest to touch; More Space fits more, smaller.
public enum DisplaySize: String, CaseIterable, Sendable, Identifiable {
  case largerText, standard, moreSpace
  public var id: String { rawValue }

  public var title: String {
    switch self {
    case .largerText: return "更大文字"
    case .standard: return "默认"
    case .moreSpace: return "更多空间"
    }
  }

  /// Multiplies the logical size (phone short side: 480 / 540 / 648 points). 480 is the host addon's smallest side,
  /// so every size is an exact mode there.
  public var factor: Double {
    switch self {
    case .largerText: return 0.889
    case .standard: return 1
    case .moreSpace: return 1.2
    }
  }
}

extension MobileDisplaySpec {
  /// This spec at another display size; the aspect ratio is kept.
  public func sized(_ size: DisplaySize) -> MobileDisplaySpec {
    guard size != .standard else { return self }
    var s = self
    let w = Self.even(Self.jsRound(Double(logicalWidth) * size.factor))
    let h = Self.even(Self.jsRound(Double(logicalHeight) * size.factor))
    let scale = hiDPI ? 2 : 1
    s.logicalWidth = max(320, w)
    s.logicalHeight = max(320, h)
    s.pixelWidth = min(3840, Self.even(s.logicalWidth * scale))
    s.pixelHeight = min(3840, Self.even(s.logicalHeight * scale))
    return s
  }
}
