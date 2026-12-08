import PolarisCore
import SwiftUI
import UIKit
import WebRTC

/// The remote screen: video (RTP via RTCMTLVideoView, or native frames via AVSampleBufferDisplayLayer), trackpad
/// touches, the soft keyboard (UIKeyInput, so IME composition and Chinese arrive as committed text) and the
/// hardware keyboard (pressesBegan → HID usage → DOM code).
struct RemoteSurface: UIViewRepresentable {
  let controller: SessionController
  @Binding var keyboardShown: Bool

  func makeUIView(context: Context) -> SurfaceView {
    let v = SurfaceView()
    v.controller = controller
    return v
  }

  func updateUIView(_ v: SurfaceView, context: Context) {
    v.attach(track: controller.videoTrack, native: controller.activeVideoPath == .native)
    _ = controller.videoSize  // observed: native frames resize the content rect
    v.videoSizeChanged()
    if keyboardShown, !v.isFirstResponder { v.becomeFirstResponder() }
    if !keyboardShown, v.isFirstResponder { v.resignFirstResponder() }
  }

  static func dismantleUIView(_ v: SurfaceView, coordinator: ()) { v.attach(track: nil, native: false) }
}

final class SurfaceView: UIView, UIKeyInput, RTCVideoViewDelegate {
  weak var controller: SessionController?
  private let rtpView = RTCMTLVideoView()
  private var track: RTCVideoTrack?
  private var nativeLayer: CALayer?
  private var link: CADisplayLink?
  private var rtpSize: CGSize = .zero
  private var touchIds: [ObjectIdentifier: Int] = [:]
  private var nextTouchId = 0

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .black
    isMultipleTouchEnabled = true
    rtpView.videoContentMode = .scaleAspectFit
    rtpView.isUserInteractionEnabled = false
    rtpView.delegate = self
    addSubview(rtpView)
  }

  required init?(coder: NSCoder) { fatalError() }

  // CADisplayLink retains its target: run it only while on screen.
  override func didMoveToWindow() {
    super.didMoveToWindow()
    link?.invalidate()
    link = nil
    guard window != nil else { return }
    link = CADisplayLink(target: self, selector: #selector(tick))
    link?.add(to: .main, forMode: .common)
  }

  func attach(track newTrack: RTCVideoTrack?, native: Bool) {
    if track !== newTrack {
      track?.remove(rtpView)
      track = newTrack
      newTrack?.add(rtpView)
    }
    if rtpView.isHidden != native, !native, rtpSize != .zero {  // fell back to RTP
      let size = rtpSize
      DispatchQueue.main.async { [weak self] in self?.controller?.videoSize = size }
    }
    rtpView.isHidden = native
    if native, nativeLayer == nil, let layer = controller?.renderer.layer {
      layer.videoGravity = .resizeAspect
      self.layer.addSublayer(layer)
      layer.setAffineTransform(appliedTransform)
      nativeLayer = layer
      setNeedsLayout()
    } else if !native, let l = nativeLayer {
      l.removeFromSuperlayer()
      nativeLayer = nil
    }
  }

  nonisolated func videoView(_ videoView: RTCVideoRenderer, didChangeVideoSize size: CGSize) {
    Task { @MainActor in
      print("[polaris] first frame / size \(size)")
      self.rtpSize = size
      guard self.controller?.activeVideoPath == .rtp else { return }
      self.controller?.videoSize = size
      self.updateContentSize()
    }
  }

  /// Native frames change the size too: keep the trackpad's content rect in step.
  func videoSizeChanged() { updateContentSize() }

  override func layoutSubviews() {
    super.layoutSubviews()
    // frame is undefined under a transform: set bounds/position instead.
    rtpView.bounds = CGRect(origin: .zero, size: bounds.size)
    rtpView.center = CGPoint(x: bounds.midX, y: bounds.midY)
    nativeLayer?.bounds = CGRect(origin: .zero, size: bounds.size)
    nativeLayer?.position = CGPoint(x: bounds.midX, y: bounds.midY)
    controller?.trackpad.setViewSize(bounds.size)
    updateContentSize()
    controller?.surfaceResized(to: bounds.size)
  }

  /// The aspect-fit rectangle the remote screen occupies, so finger travel maps 1:1 in both axes.
  func updateContentSize() {
    guard let c = controller else { return }
    let v = c.videoSize
    guard v.width > 0, v.height > 0, bounds.width > 0, bounds.height > 0 else { return c.trackpad.setContentSize(nil) }
    let scale = min(bounds.width / v.width, bounds.height / v.height)
    c.trackpad.setContentSize(CGSize(width: v.width * scale, height: v.height * scale))
  }

  @objc private func tick(_ link: CADisplayLink) {
    guard let c = controller else { return }
    c.trackpad.tick(time: link.timestamp)
    if !c.trackpad.output.isEmpty { c.flushTrackpad() }
    applyZoom()
  }

  // MARK: - Touches → TrackpadModel

  private func forward(_ touches: Set<UITouch>, _ phase: TrackpadModel.Phase, event: UIEvent? = nil) {
    guard let c = controller else { return }
    for t in touches {
      let key = ObjectIdentifier(t)
      if phase == .began {
        touchIds[key] = nextTouchId
        nextTouchId += 1
      }
      guard let id = touchIds[key] else { continue }
      if phase == .moved, let samples = event?.coalescedTouches(for: t), samples.count > 1 {
        // ProMotion delivers touches at 120 Hz+; feed every sample so slow moves stay smooth and precise.
        for s in samples { c.trackpad.touch(id: id, phase: .moved, at: s.location(in: self), time: s.timestamp) }
      } else {
        c.trackpad.touch(id: id, phase: phase, at: t.location(in: self), time: t.timestamp)
      }
      if phase == .ended || phase == .cancelled { touchIds[key] = nil }
    }
    c.flushTrackpad()
    applyZoom()
  }

  /// Pinch zoom is local: scale the video about the view centre, no animation.
  private var appliedTransform = CGAffineTransform.identity
  private func applyZoom() {
    guard let t = controller?.trackpad.viewTransform, t != appliedTransform else { return }
    appliedTransform = t
    rtpView.transform = t
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    nativeLayer?.setAffineTransform(t)
    CATransaction.commit()
  }

  override func touchesBegan(_ t: Set<UITouch>, with e: UIEvent?) { forward(t, .began) }
  override func touchesMoved(_ t: Set<UITouch>, with e: UIEvent?) { forward(t, .moved, event: e) }
  override func touchesEnded(_ t: Set<UITouch>, with e: UIEvent?) { forward(t, .ended) }
  override func touchesCancelled(_ t: Set<UITouch>, with e: UIEvent?) { forward(t, .cancelled) }

  // MARK: - Hardware keyboard

  override var canBecomeFirstResponder: Bool { true }

  private func handle(_ presses: Set<UIPress>, down: Bool) -> Bool {
    var handled = false
    for p in presses {
      guard let key = p.key, let code = KeyCodes.domCode(hidUsage: key.keyCode.rawValue) else { continue }
      controller?.sendKey(code: code, down: down, key: key.charactersIgnoringModifiers)
      handled = true
    }
    return handled
  }

  override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    if !handle(presses, down: true) { super.pressesBegan(presses, with: event) }
  }

  override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    if !handle(presses, down: false) { super.pressesEnded(presses, with: event) }
  }

  override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    if !handle(presses, down: false) { super.pressesCancelled(presses, with: event) }
  }

  // MARK: - Soft keyboard (UIKeyInput)

  var hasText: Bool { true }  // so Backspace is always delivered

  func insertText(_ text: String) {
    controller?.softKey(text)
  }

  func deleteBackward() { controller?.tapKey(code: "Backspace") }

  var autocorrectionType: UITextAutocorrectionType { get { .no } set {} }
  var autocapitalizationType: UITextAutocapitalizationType { get { .none } set {} }
  var smartQuotesType: UITextSmartQuotesType { get { .no } set {} }
  var smartDashesType: UITextSmartDashesType { get { .no } set {} }
}
