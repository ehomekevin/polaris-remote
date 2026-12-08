import CoreMedia
import Foundation
import VideoToolbox

public enum VideoCodec: Sendable {
  case h264
  case hevc
}

/// Annex-B (start-code delimited) H.264 / HEVC access units in, decoded `CVPixelBuffer`s out, using the hardware
/// decoder. Parameter sets arrive inline with keyframes; a change in them rebuilds the session.
public final class AnnexBVideoDecoder: @unchecked Sendable {
  public struct Frame: @unchecked Sendable {
    public let pixelBuffer: CVPixelBuffer
    public let timestampMs: Int64
    public let decodeLatency: TimeInterval
  }

  public var onFrame: (@Sendable (Frame) -> Void)?
  public var onError: (@Sendable (String) -> Void)?
  /// Called when a frame cannot be decoded until the next keyframe (the caller asks the host for one).
  public var onNeedKeyframe: (@Sendable () -> Void)?

  private let queue = DispatchQueue(label: "polaris.video.decode")
  private var session: VTDecompressionSession?
  private var format: CMVideoFormatDescription?
  private var codec: VideoCodec = .h264
  private var parameterSets: [Data] = []
  private var waitingForKeyframe = true

  public init() {}

  deinit { invalidate() }

  public func invalidate() {
    if let s = session {
      VTDecompressionSessionWaitForAsynchronousFrames(s)
      VTDecompressionSessionInvalidate(s)
    }
    session = nil
    format = nil
    parameterSets = []
    waitingForKeyframe = true
  }

  /// Decode one access unit. Thread-safe; work happens on a private serial queue.
  public func decode(_ annexB: Data, codec: VideoCodec, timestampMs: Int64) {
    queue.async { self.decodeLocked(annexB, codec: codec, timestampMs: timestampMs) }
  }

  // MARK: - Internals

  static func splitNALUnits(_ data: Data) -> [Data] {
    let bytes = [UInt8](data)
    var starts: [(index: Int, codeLength: Int)] = []
    var i = 0
    while i + 3 <= bytes.count {
      if bytes[i] == 0, bytes[i + 1] == 0 {
        if bytes[i + 2] == 1 {
          starts.append((i, 3))
          i += 3
          continue
        }
        if i + 4 <= bytes.count, bytes[i + 2] == 0, bytes[i + 3] == 1 {
          starts.append((i, 4))
          i += 4
          continue
        }
      }
      i += 1
    }
    var out: [Data] = []
    for (n, s) in starts.enumerated() {
      let begin = s.index + s.codeLength
      let end = n + 1 < starts.count ? starts[n + 1].index : bytes.count
      if end > begin { out.append(Data(bytes[begin..<end])) }
    }
    return out
  }

  enum NALKind { case parameterSet, keyframe, frame, other }

  static func kind(of nal: Data, codec: VideoCodec) -> NALKind {
    guard let first = nal.first else { return .other }
    switch codec {
    case .h264:
      switch first & 0x1f {
      case 7, 8: return .parameterSet
      case 5: return .keyframe
      case 1: return .frame
      default: return .other
      }
    case .hevc:
      switch (first >> 1) & 0x3f {
      case 32, 33, 34: return .parameterSet
      case 16...21: return .keyframe
      case 0...9: return .frame
      default: return .other
      }
    }
  }

  private func decodeLocked(_ annexB: Data, codec: VideoCodec, timestampMs: Int64) {
    let nals = Self.splitNALUnits(annexB)
    let params = nals.filter { Self.kind(of: $0, codec: codec) == .parameterSet }
    let slices = nals.filter {
      let k = Self.kind(of: $0, codec: codec)
      return k == .keyframe || k == .frame
    }
    let isKeyframe = nals.contains { Self.kind(of: $0, codec: codec) == .keyframe }

    if !params.isEmpty && (params != parameterSets || codec != self.codec || session == nil) {
      invalidate()
      self.codec = codec
      parameterSets = params
      guard makeSession() else { return }
    }
    if waitingForKeyframe && !isKeyframe {
      onNeedKeyframe?()
      return
    }
    guard let session, let format, !slices.isEmpty else { return }
    waitingForKeyframe = false

    // AVCC / HVCC: each NAL prefixed by its 4-byte big-endian length.
    var avcc = Data(capacity: annexB.count + slices.count * 4)
    for nal in slices {
      var len = UInt32(nal.count).bigEndian
      withUnsafeBytes(of: &len) { avcc.append(contentsOf: $0) }
      avcc.append(nal)
    }
    guard let sample = makeSampleBuffer(avcc, format: format, timestampMs: timestampMs) else {
      onError?("sample-buffer")
      return
    }
    let started = CACurrentMediaTimeCompat()
    let status = VTDecompressionSessionDecodeFrame(
      session, sampleBuffer: sample, flags: [._EnableAsynchronousDecompression, ._1xRealTimePlayback],
      infoFlagsOut: nil
    ) { [weak self] status, _, imageBuffer, pts, _ in
      guard let self else { return }
      guard status == noErr, let imageBuffer else {
        self.onError?("decode-\(status)")
        self.queue.async {
          self.waitingForKeyframe = true
          self.onNeedKeyframe?()
        }
        return
      }
      let ms = pts.isValid ? Int64(CMTimeGetSeconds(pts) * 1000) : timestampMs
      self.onFrame?(Frame(pixelBuffer: imageBuffer, timestampMs: ms, decodeLatency: CACurrentMediaTimeCompat() - started))
    }
    if status != noErr {
      onError?("decode-submit-\(status)")
      if status == kVTInvalidSessionErr { invalidate() }
      waitingForKeyframe = true
      onNeedKeyframe?()
    }
  }

  private func makeSession() -> Bool {
    var fmt: CMFormatDescription?
    let status: OSStatus = parameterSets.withPointers { pointers, sizes in
      switch codec {
      case .h264:
        return CMVideoFormatDescriptionCreateFromH264ParameterSets(
          allocator: kCFAllocatorDefault, parameterSetCount: pointers.count, parameterSetPointers: pointers,
          parameterSetSizes: sizes, nalUnitHeaderLength: 4, formatDescriptionOut: &fmt)
      case .hevc:
        return CMVideoFormatDescriptionCreateFromHEVCParameterSets(
          allocator: kCFAllocatorDefault, parameterSetCount: pointers.count, parameterSetPointers: pointers,
          parameterSetSizes: sizes, nalUnitHeaderLength: 4, extensions: nil, formatDescriptionOut: &fmt)
      }
    }
    guard status == noErr, let fmt else {
      onError?("format-\(status)")
      return false
    }
    let attrs: [CFString: Any] = [
      kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
      kCVPixelBufferMetalCompatibilityKey: true,
      kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
    ]
    var s: VTDecompressionSession?
    let created = VTDecompressionSessionCreate(
      allocator: kCFAllocatorDefault, formatDescription: fmt, decoderSpecification: nil,
      imageBufferAttributes: attrs as CFDictionary, outputCallback: nil, decompressionSessionOut: &s)
    guard created == noErr, let s else {
      onError?("session-\(created)")
      return false
    }
    VTSessionSetProperty(s, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue)
    session = s
    format = fmt
    waitingForKeyframe = true
    return true
  }

  private func makeSampleBuffer(_ avcc: Data, format: CMVideoFormatDescription, timestampMs: Int64) -> CMSampleBuffer? {
    var block: CMBlockBuffer?
    let length = avcc.count
    guard
      CMBlockBufferCreateWithMemoryBlock(
        allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: length, blockAllocator: kCFAllocatorDefault,
        customBlockSource: nil, offsetToData: 0, dataLength: length, flags: kCMBlockBufferAssureMemoryNowFlag,
        blockBufferOut: &block) == noErr, let block
    else { return nil }
    let copied = avcc.withUnsafeBytes {
      CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: block, offsetIntoDestination: 0, dataLength: length)
    }
    guard copied == noErr else { return nil }
    var timing = CMSampleTimingInfo(
      duration: .invalid, presentationTimeStamp: CMTime(value: timestampMs, timescale: 1000), decodeTimeStamp: .invalid)
    var sizes = [length]
    var sample: CMSampleBuffer?
    guard
      CMSampleBufferCreateReady(
        allocator: kCFAllocatorDefault, dataBuffer: block, formatDescription: format, sampleCount: 1,
        sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleSizeEntryCount: 1, sampleSizeArray: &sizes,
        sampleBufferOut: &sample) == noErr
    else { return nil }
    return sample
  }
}

func CACurrentMediaTimeCompat() -> TimeInterval { ProcessInfo.processInfo.systemUptime }

extension Array where Element == Data {
  /// Stable pointers to every element for the duration of `body`.
  func withPointers<R>(_ body: ([UnsafePointer<UInt8>], [Int]) -> R) -> R {
    let buffers = map { d -> UnsafeMutableBufferPointer<UInt8> in
      let p = UnsafeMutableBufferPointer<UInt8>.allocate(capacity: Swift.max(1, d.count))
      _ = p.initialize(from: d)
      return p
    }
    defer { buffers.forEach { $0.deallocate() } }
    return body(buffers.map { UnsafePointer($0.baseAddress!) }, map(\.count))
  }
}
