import AVFoundation
import CoreMedia
import Foundation
import QuartzCore

/// Shows decoded frames on an `AVSampleBufferDisplayLayer` as soon as they arrive (no playback clock), and keeps
/// simple frame-rate and latency statistics for the debug overlay.
@MainActor
public final class FrameRenderer {
  public let layer = AVSampleBufferDisplayLayer()
  public private(set) var stats = Stats()

  public struct Stats: Sendable {
    public var framesShown = 0
    public var fps: Double = 0
    public var lastDecodeMs: Double = 0
    public var videoSize: CGSize = .zero
  }

  private var windowStart = ProcessInfo.processInfo.systemUptime
  private var windowFrames = 0

  public init() {
    layer.videoGravity = .resizeAspect
    layer.preventsDisplaySleepDuringVideoPlayback = true
  }

  public func show(_ frame: AnnexBVideoDecoder.Frame) {
    guard let sample = Self.makeImmediateSample(frame.pixelBuffer) else { return }
    let renderer = layer.sampleBufferRenderer
    if renderer.status == .failed { renderer.flush() }
    renderer.enqueue(sample)

    stats.framesShown += 1
    stats.lastDecodeMs = frame.decodeLatency * 1000
    stats.videoSize = CGSize(
      width: CVPixelBufferGetWidth(frame.pixelBuffer), height: CVPixelBufferGetHeight(frame.pixelBuffer))
    windowFrames += 1
    let now = ProcessInfo.processInfo.systemUptime
    if now - windowStart >= 1 {
      stats.fps = Double(windowFrames) / (now - windowStart)
      windowFrames = 0
      windowStart = now
    }
  }

  public func flush() { layer.sampleBufferRenderer.flush() }

  nonisolated static func makeImmediateSample(_ pixelBuffer: CVPixelBuffer) -> CMSampleBuffer? {
    var format: CMVideoFormatDescription?
    guard
      CMVideoFormatDescriptionCreateForImageBuffer(
        allocator: kCFAllocatorDefault, imageBuffer: pixelBuffer, formatDescriptionOut: &format) == noErr,
      let format
    else { return nil }
    var timing = CMSampleTimingInfo(
      duration: .invalid, presentationTimeStamp: CMClockGetTime(CMClockGetHostTimeClock()), decodeTimeStamp: .invalid)
    var sample: CMSampleBuffer?
    guard
      CMSampleBufferCreateReadyWithImageBuffer(
        allocator: kCFAllocatorDefault, imageBuffer: pixelBuffer, formatDescription: format,
        sampleTiming: &timing, sampleBufferOut: &sample) == noErr, let sample
    else { return nil }
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true),
      CFArrayGetCount(attachments) > 0
    {
      let dict = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
      CFDictionarySetValue(
        dict, Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
        Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
    }
    return sample
  }
}
