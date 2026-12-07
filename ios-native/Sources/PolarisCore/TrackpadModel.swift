import CoreGraphics
import Foundation

/// Trackpad mode (docs/architecture/mobile.md §4): the finger moves a cursor instead of pointing at the screen.
/// Pure state machine: feed touches in view points with timestamps, get input messages out. The UIKit view only
/// forwards touches; this type is compiled and tested on macOS (polaris-selftest).
///
/// | gesture                         | result                                   |
/// |---------------------------------|------------------------------------------|
/// | one finger slide                | move cursor (accelerated, relative)      |
/// | one finger tap / double tap     | click / double click at the cursor       |
/// | two finger tap                  | right click at the cursor                |
/// | touch and hold (no slide)       | right click at the cursor                |
/// | tap, then touch again and slide | drag (Mac "tap to drag")                 |
/// | hold the on-screen left button  | drag while sliding                       |
/// | two finger slide                | scroll                                   |
/// | pinch                           | zoom the picture here (1–4×), pan with it |
///
/// Touch mode (`mode = .touch`, like UU's 屏幕触控): the cursor jumps to the finger. Tap clicks there, slide drags
/// from there, touch and hold right-clicks there; two fingers scroll / pinch as above.
///
/// On-screen buttons (`virtualButton`): press and release a mouse button at the cursor; sliding a finger while the
/// left button is held drags.
public final class TrackpadModel {
  public enum Mode: String, Sendable, CaseIterable { case mouse, touch }
  public struct Settings: Sendable {
    /// Multiplies the whole pointer curve (1 = default).
    public var trackingSpeed: Double = 1.0
    public var scrollSpeed: Double = 1.0
    public var naturalScrolling = true
    /// Keep scrolling after a two-finger flick, like a Mac trackpad.
    public var momentumScrolling = true
    public init() {}
  }

  public enum Phase { case began, moved, ended, cancelled }

  /// Feedback a real trackpad gives through your finger: play one per event (drain after every call).
  public enum Haptic: Sendable, Equatable { case click, rightClick, dragBegan, dragEnded }

  public var settings = Settings()
  public var mode = Mode.mouse
  /// Cursor position in normalised video coordinates; draw the local cursor here.
  public private(set) var cursor = CGPoint(x: 0.5, y: 0.5)
  public private(set) var dragging = false
  /// Messages ready to send (drain after every call).
  public private(set) var output: [JSONValue] = []
  public private(set) var haptics: [Haptic] = []
  /// Local magnification of the picture (not sent to the host), and the normalised content point at the view centre.
  public private(set) var zoom: CGFloat = 1
  public private(set) var zoomCenter = CGPoint(x: 0.5, y: 0.5)
  static let maxZoom: CGFloat = 4
  public var modifiers: [String] = []

  static let tapMaxDuration: TimeInterval = 0.25
  static let tapMaxTravel: CGFloat = 10
  static let doubleTapWindow: TimeInterval = 0.3
  static let holdDelay: TimeInterval = 0.45

  private var viewSize = CGSize(width: 1, height: 1)
  /// The rectangle (in view points) the remote screen is drawn in; finger travel maps to it 1:1 in both axes.
  private var contentSize: CGSize?
  private var touches: [Int: (start: CGPoint, last: CGPoint, began: TimeInterval, lastTime: TimeInterval)] = [:]
  /// Two-finger scroll velocity in points per second (smoothed), and the momentum left after lift.
  private var scrollVelocity = CGPoint.zero
  private var lastScrollTime: TimeInterval = 0
  private var momentum = CGPoint.zero
  private var lastTick: TimeInterval?
  private var maxTouches = 0
  private var travel: CGFloat = 0
  private var gestureBegan: TimeInterval = 0
  private var lastTapAt: TimeInterval = -10
  private var lastTapCount = 0
  private var scrollRemainder = CGPoint.zero
  private var holdArmed = false
  /// The finger came down again right after a tap: sliding now drags instead of moving.
  private var tapDragArmed = false
  /// Touch mode: the hold already right-clicked; the lift is not a tap.
  private var longPressFired = false
  /// On-screen mouse button currently held, and the last release (for double clicks on the button).
  private var virtualHeld: InputMessage.Button?
  private var virtualCount = 1
  private var lastVirtualUp: (button: InputMessage.Button, time: TimeInterval, count: Int)?
  /// Two-finger gesture kind, decided by whichever moves first: the spread (pinch) or the midpoint (scroll).
  private enum TwoFinger { case undecided, scroll, pinch }
  private var twoFinger = TwoFinger.undecided
  private var pinchStart: (dist: CGFloat, mid: CGPoint, zoom: CGFloat, center: CGPoint)?

  public init() {}

  public func drain() -> [JSONValue] {
    defer { output = [] }
    return output
  }

  public func drainHaptics() -> [Haptic] {
    defer { haptics = [] }
    return haptics
  }

  /// The size of the area that shows the video, so finger travel scales to the screen.
  public func setViewSize(_ size: CGSize) {
    viewSize = CGSize(width: max(1, size.width), height: max(1, size.height))
  }

  /// Size of the remote screen as drawn (aspect-fit inside the view). Nil = the whole view.
  public func setContentSize(_ size: CGSize?) {
    contentSize = size.map { CGSize(width: max(1, $0.width), height: max(1, $0.height)) }
  }

  public var isCoasting: Bool { momentum != .zero }

  public func setCursor(_ p: CGPoint) {
    cursor = CGPoint(x: min(1, max(0, p.x)), y: min(1, max(0, p.y)))
  }

  public func touch(id: Int, phase: Phase, at point: CGPoint, time: TimeInterval) {
    switch phase {
    case .began:
      momentum = .zero  // any new touch stops a coasting scroll
      if touches.isEmpty {
        maxTouches = 0
        scrollVelocity = .zero
        travel = 0
        gestureBegan = time
        holdArmed = true
        longPressFired = false
        tapDragArmed = mode == .mouse && virtualHeld == nil && time - lastTapAt <= Self.doubleTapWindow
        scrollRemainder = .zero
        if mode == .touch {
          // The finger is the pointer: move there first, so a tap, hold or drag acts on what is under it.
          setCursor(contentPoint(point))
          output.append(InputMessage.mouseMove(nx: cursor.x, ny: cursor.y, dragging: virtualHeld, modifiers: modifiers))
        }
      }
      touches[id] = (point, point, time, time)
      maxTouches = max(maxTouches, touches.count)
      if touches.count > 1 {
        holdArmed = false
        tapDragArmed = false
      }
      if touches.count == 2 {
        twoFinger = .undecided
        pinchStart = twoFingerGeometry().map { ($0.dist, $0.mid, zoom, zoomCenter) }
      }
    case .moved:
      guard let t = touches[id] else { return }
      let d = CGPoint(x: point.x - t.last.x, y: point.y - t.last.y)
      let dt = max(1.0 / 240, time - t.lastTime)
      touches[id] = (t.start, point, t.began, time)
      travel += hypot(d.x, d.y)
      if travel > Self.tapMaxTravel { holdArmed = false }
      if touches.count == 1 && maxTouches == 1, mode == .touch {
        // Below the tap threshold the finger is still "on" its start point (jitter must not drag).
        guard travel > Self.tapMaxTravel else { return }
        if !dragging, !longPressFired, virtualHeld == nil { beginDrag() }
        setCursor(contentPoint(point))
        output.append(
          InputMessage.mouseMove(nx: cursor.x, ny: cursor.y, dragging: dragging ? .left : virtualHeld, modifiers: modifiers))
      } else if touches.count == 1 && maxTouches == 1 {
        if tapDragArmed, !dragging, travel > Self.tapMaxTravel { beginDrag() }
        moveCursor(by: d, dt: dt)
      } else if touches.count == 2 {
        // Touches of one event arrive one finger at a time: judge the pair once both are up to date (same
        // timestamp), or when the other finger has rested for a few frames (one-finger-anchored pinch).
        let times = touches.values.map(\.lastTime)
        let synced = times.count == 2 && (times[0] == times[1] || abs(times[0] - times[1]) > 0.03)
        if twoFinger == .undecided, synced { classifyTwoFinger() }
        if twoFinger == .pinch {
          if synced { pinch() }
        } else if twoFinger == .scroll {
          // Average of the two fingers: each finger reports its own delta, so halve.
          let half = CGPoint(x: d.x / 2, y: d.y / 2)
          trackScrollVelocity(half, time: time)
          scroll(by: half)
        }
      }
    case .ended, .cancelled:
      guard touches.removeValue(forKey: id) != nil else { return }
      if touches.count < 2, twoFinger == .pinch, zoom < 1.08 { setZoom(1, center: CGPoint(x: 0.5, y: 0.5)) }
      if touches.isEmpty { finishGesture(at: time, cancelled: phase == .cancelled) }
    }
  }

  /// Call from a display link: right-clicks when a single finger has rested long enough, and coasts a flicked scroll.
  public func tick(time: TimeInterval) {
    let dt = min(0.05, max(0, time - (lastTick ?? time)))
    lastTick = time
    if momentum != .zero, touches.isEmpty, dt > 0 {
      scroll(by: CGPoint(x: momentum.x * dt, y: momentum.y * dt))
      // Exponential decay close to macOS: about 0.95 per 60 Hz frame, i.e. a flick coasts for ~1–2 s.
      let k = pow(0.95, dt * 60)
      momentum = CGPoint(x: momentum.x * k, y: momentum.y * k)
      if hypot(momentum.x, momentum.y) < 12 { momentum = .zero }
    }
    guard holdArmed, !dragging, virtualHeld == nil, touches.count == 1, maxTouches == 1,
      time - gestureBegan >= Self.holdDelay
    else { return }
    // Touch and hold is a right click in both modes (as on UU and iPadOS).
    holdArmed = false
    longPressFired = true
    click(.right, count: 1)
  }

  /// An on-screen mouse button went down or up. Clicks at the cursor; holding left while sliding drags.
  public func virtualButton(_ button: InputMessage.Button, down: Bool, time: TimeInterval) {
    if down {
      guard virtualHeld == nil, !dragging else { return }
      virtualHeld = button
      if let last = lastVirtualUp, last.button == button, time - last.time <= Self.doubleTapWindow {
        virtualCount = min(3, last.count + 1)
      } else {
        virtualCount = 1
      }
      output.append(
        InputMessage.mouseButton(down: true, button: button, nx: cursor.x, ny: cursor.y, clickCount: virtualCount, modifiers: modifiers))
      haptics.append(button == .right ? .rightClick : .click)
    } else {
      guard virtualHeld == button else { return }
      virtualHeld = nil
      output.append(
        InputMessage.mouseButton(down: false, button: button, nx: cursor.x, ny: cursor.y, clickCount: virtualCount, modifiers: modifiers))
      lastVirtualUp = (button, time, virtualCount)
    }
  }

  private func beginDrag() {
    holdArmed = false
    tapDragArmed = false
    lastTapAt = -10  // the lift ends the drag; it is not the next tap of a double click
    dragging = true
    output.append(InputMessage.mouseButton(down: true, button: .left, nx: cursor.x, ny: cursor.y, modifiers: modifiers))
    haptics.append(.dragBegan)
  }

  /// Pointer acceleration by finger speed (points per second), independent of the touch sample rate:
  /// slow moves are finer than 1:1 for precise targeting, fast flicks cross the screen with little travel.
  public static func pointerGain(speed v: Double) -> Double {
    let lo = 0.6, hi = 3.4, v0 = 40.0, v1 = 1600.0
    let x = min(1, max(0, (v - v0) / (v1 - v0)))
    let s = x * x * (3 - 2 * x)  // smoothstep
    return lo + (hi - lo) * s
  }

  private func moveCursor(by d: CGPoint, dt: TimeInterval) {
    let speed = Double(hypot(d.x, d.y)) / dt
    let gain = CGFloat(settings.trackingSpeed * Self.pointerGain(speed: speed))
    var area = contentSize ?? viewSize
    area = CGSize(width: area.width * zoom, height: area.height * zoom)  // zoomed in: finer pointer
    setCursor(
      CGPoint(
        x: cursor.x + d.x / area.width * gain,
        y: cursor.y + d.y / area.height * gain))
    output.append(InputMessage.mouseMove(nx: cursor.x, ny: cursor.y, dragging: dragging ? .left : virtualHeld, modifiers: modifiers))
    followCursor()
  }

  // MARK: - Zoom (local only)

  /// The rectangle the unzoomed picture fills (aspect-fit, centred).
  private var baseRect: CGRect {
    let c = contentSize ?? viewSize
    return CGRect(x: (viewSize.width - c.width) / 2, y: (viewSize.height - c.height) / 2, width: c.width, height: c.height)
  }

  /// Normalised content point → view point, with the current zoom. Draw the local cursor here.
  public func viewPoint(_ p: CGPoint) -> CGPoint {
    let r = baseRect
    return CGPoint(
      x: viewSize.width / 2 + (p.x - zoomCenter.x) * r.width * zoom,
      y: viewSize.height / 2 + (p.y - zoomCenter.y) * r.height * zoom)
  }

  /// View point → normalised content point (inverse of `viewPoint`).
  public func contentPoint(_ v: CGPoint) -> CGPoint {
    let r = baseRect
    return CGPoint(
      x: zoomCenter.x + (v.x - viewSize.width / 2) / (r.width * zoom),
      y: zoomCenter.y + (v.y - viewSize.height / 2) / (r.height * zoom))
  }

  /// Transform for the video layer (anchored at the view centre) that shows the zoomed picture.
  public var viewTransform: CGAffineTransform {
    let r = baseRect
    return CGAffineTransform(translationX: (0.5 - zoomCenter.x) * r.width * zoom, y: (0.5 - zoomCenter.y) * r.height * zoom)
      .scaledBy(x: zoom, y: zoom)
  }

  private func twoFingerGeometry() -> (dist: CGFloat, mid: CGPoint)? {
    let pts = touches.values.map(\.last)
    guard pts.count == 2 else { return nil }
    return (hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y), CGPoint(x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2))
  }

  /// Spread vs. travel: the distance between the fingers changing (relative to how far the pair moved) is a pinch;
  /// the pair moving together is a scroll. Fingers rarely start on the same frame, so a lone moving finger is judged
  /// by what it does to the spread, not treated as a pinch by itself.
  private func classifyTwoFinger() {
    guard let start = pinchStart, let g = twoFingerGeometry(), start.dist > 0 else { return }
    let spreadPts = abs(g.dist - start.dist)
    let shift = hypot(g.mid.x - start.mid.x, g.mid.y - start.mid.y)
    if spreadPts / start.dist > 0.12, spreadPts > shift * 0.8 {
      twoFinger = .pinch
    } else if shift > 10 {
      twoFinger = .scroll
    }
  }

  /// Zoom about the fingers: the content point under the starting midpoint stays under the fingers, which also pans.
  private func pinch() {
    guard let start = pinchStart, let g = twoFingerGeometry(), start.dist > 0 else { return }
    let r = baseRect
    let newZoom = min(Self.maxZoom, max(1, start.zoom * g.dist / start.dist))
    let anchor = CGPoint(
      x: start.center.x + (start.mid.x - viewSize.width / 2) / (r.width * start.zoom),
      y: start.center.y + (start.mid.y - viewSize.height / 2) / (r.height * start.zoom))
    setZoom(
      newZoom,
      center: CGPoint(
        x: anchor.x - (g.mid.x - viewSize.width / 2) / (r.width * newZoom),
        y: anchor.y - (g.mid.y - viewSize.height / 2) / (r.height * newZoom)))
  }

  public func setZoom(_ z: CGFloat, center: CGPoint) {
    zoom = min(Self.maxZoom, max(1, z))
    let r = baseRect
    // Keep the zoomed picture covering the view (or centred when it is smaller than the view).
    func clamp(_ c: CGFloat, view: CGFloat, content: CGFloat) -> CGFloat {
      let half = view / (content * zoom) / 2
      return half >= 0.5 ? 0.5 : min(1 - half, max(half, c))
    }
    zoomCenter = CGPoint(
      x: clamp(center.x, view: viewSize.width, content: r.width),
      y: clamp(center.y, view: viewSize.height, content: r.height))
  }

  /// While zoomed, the view pans to keep the cursor visible (like UU / Screen Sharing).
  private func followCursor() {
    guard zoom > 1, mode == .mouse else { return }
    let margin: CGFloat = 48
    let v = viewPoint(cursor)
    let r = baseRect
    var c = zoomCenter
    if v.x < margin { c.x -= (margin - v.x) / (r.width * zoom) }
    if v.x > viewSize.width - margin { c.x += (v.x - viewSize.width + margin) / (r.width * zoom) }
    if v.y < margin { c.y -= (margin - v.y) / (r.height * zoom) }
    if v.y > viewSize.height - margin { c.y += (v.y - viewSize.height + margin) / (r.height * zoom) }
    if c != zoomCenter { setZoom(zoom, center: c) }
  }

  private func scroll(by d: CGPoint) {
    let sign: CGFloat = settings.naturalScrolling ? 1 : -1
    // Host wheel units are pixels; positive dy scrolls content down, so a finger moving up (natural) is +dy.
    scrollRemainder.x += -d.x * sign * CGFloat(settings.scrollSpeed) * 2
    scrollRemainder.y += -d.y * sign * CGFloat(settings.scrollSpeed) * 2
    let dx = Int(scrollRemainder.x), dy = Int(scrollRemainder.y)
    guard dx != 0 || dy != 0 else { return }
    scrollRemainder.x -= CGFloat(dx)
    scrollRemainder.y -= CGFloat(dy)
    output.append(InputMessage.wheel(dx: dx, dy: dy, nx: cursor.x, ny: cursor.y, modifiers: modifiers))
  }

  private func trackScrollVelocity(_ d: CGPoint, time: TimeInterval) {
    let dt = max(1.0 / 240, time - lastScrollTime)
    lastScrollTime = time
    let v = CGPoint(x: d.x / dt, y: d.y / dt)
    // Smooth over the last few samples so the release velocity is not one noisy frame.
    scrollVelocity = CGPoint(x: scrollVelocity.x * 0.6 + v.x * 0.4, y: scrollVelocity.y * 0.6 + v.y * 0.4)
  }

  private func finishGesture(at time: TimeInterval, cancelled: Bool) {
    holdArmed = false
    tapDragArmed = false
    // A two-finger slide that was still moving at lift keeps coasting.
    defer { twoFinger = .undecided }
    if twoFinger == .pinch { return }  // a pinch is never a tap or a scroll
    if settings.momentumScrolling, !cancelled, maxTouches == 2, travel > Self.tapMaxTravel,
      time - lastScrollTime < 0.08, hypot(scrollVelocity.x, scrollVelocity.y) > 120
    {
      momentum = scrollVelocity
      lastTick = time
      return
    }
    if dragging {
      dragging = false
      output.append(InputMessage.mouseButton(down: false, button: .left, nx: cursor.x, ny: cursor.y, modifiers: modifiers))
      haptics.append(.dragEnded)
      return
    }
    guard !cancelled, !longPressFired, virtualHeld == nil, time - gestureBegan <= Self.tapMaxDuration,
      travel <= Self.tapMaxTravel
    else { return }
    if maxTouches == 2 {
      click(.right, count: 1)
    } else if maxTouches == 1 {
      let count = time - lastTapAt <= Self.doubleTapWindow ? min(3, lastTapCount + 1) : 1
      lastTapAt = time
      lastTapCount = count
      click(.left, count: count)
    }
  }

  private func click(_ button: InputMessage.Button, count: Int) {
    output.append(InputMessage.mouseButton(down: true, button: button, nx: cursor.x, ny: cursor.y, clickCount: count, modifiers: modifiers))
    output.append(InputMessage.mouseButton(down: false, button: button, nx: cursor.x, ny: cursor.y, clickCount: count, modifiers: modifiers))
    haptics.append(button == .right ? .rightClick : .click)
  }
}
