import CoreMedia
import CoreVideo
import Foundation
import PolarisCore
import VideoToolbox

/// Encodes synthetic frames with VideoToolbox, rewrites them as Annex-B (parameter sets inline before keyframes, like
/// the host's encoder output), then decodes them with `AnnexBVideoDecoder`. Returns the number of decoded frames.
func videoRoundTrip(codec: VideoCodec, frames: Int = 30, width: Int32 = 640, height: Int32 = 360) throws -> (
  encoded: Int, decoded: Int, size: (Int, Int)
) {
  var encoder: VTCompressionSession?
  let codecType = codec == .h264 ? kCMVideoCodecType_H264 : kCMVideoCodecType_HEVC
  guard
    VTCompressionSessionCreate(
      allocator: nil, width: width, height: height, codecType: codecType, encoderSpecification: nil,
      imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil, refcon: nil,
      compressionSessionOut: &encoder) == noErr, let encoder
  else { throw E2EError("encoder-create") }
  VTSessionSetProperty(encoder, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
  VTSessionSetProperty(encoder, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
  VTSessionSetProperty(encoder, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: 10 as CFNumber)

  final class Box: @unchecked Sendable {
    var units: [(Data, Int64)] = []
    var decoded = 0
    var size = (0, 0)
    let lock = NSLock()
  }
  let box = Box()

  for i in 0..<frames {
    var pb: CVPixelBuffer?
    CVPixelBufferCreate(nil, Int(width), Int(height), kCVPixelFormatType_32BGRA, nil, &pb)
    guard let pb else { throw E2EError("pixel-buffer") }
    CVPixelBufferLockBaseAddress(pb, [])
    let base = CVPixelBufferGetBaseAddress(pb)!.assumingMemoryBound(to: UInt8.self)
    let stride = CVPixelBufferGetBytesPerRow(pb)
    for y in 0..<Int(height) {
      for x in 0..<Int(width) {
        let p = base + y * stride + x * 4
        p[0] = UInt8((x + i * 8) & 0xff)
        p[1] = UInt8((y + i * 4) & 0xff)
        p[2] = UInt8((x ^ y) & 0xff)
        p[3] = 255
      }
    }
    CVPixelBufferUnlockBaseAddress(pb, [])
    let pts = CMTime(value: Int64(i) * 16, timescale: 1000)
    VTCompressionSessionEncodeFrame(
      encoder, imageBuffer: pb, presentationTimeStamp: pts, duration: .invalid, frameProperties: nil,
      infoFlagsOut: nil
    ) { status, _, sample in
      guard status == noErr, let sample, let annexB = annexBFromSample(sample, codec: codec) else { return }
      box.lock.lock()
      box.units.append((annexB, Int64(i) * 16))
      box.lock.unlock()
    }
  }
  VTCompressionSessionCompleteFrames(encoder, untilPresentationTimeStamp: .invalid)
  VTCompressionSessionInvalidate(encoder)

  let decoder = AnnexBVideoDecoder()
  let done = DispatchSemaphore(value: 0)
  let expected = box.units.count
  decoder.onFrame = { frame in
    box.lock.lock()
    box.decoded += 1
    box.size = (CVPixelBufferGetWidth(frame.pixelBuffer), CVPixelBufferGetHeight(frame.pixelBuffer))
    let finished = box.decoded == expected
    box.lock.unlock()
    if finished { done.signal() }
  }
  decoder.onError = { print("  decoder error: \($0)") }
  for (unit, ts) in box.units { decoder.decode(unit, codec: codec, timestampMs: ts) }
  _ = done.wait(timeout: .now() + 10)
  decoder.invalidate()
  return (expected, box.decoded, box.size)
}

/// AVCC sample → Annex-B, prepending the parameter sets on keyframes.
private func annexBFromSample(_ sample: CMSampleBuffer, codec: VideoCodec) -> Data? {
  guard let block = CMSampleBufferGetDataBuffer(sample), let fmt = CMSampleBufferGetFormatDescription(sample) else {
    return nil
  }
  let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
  let notSync = (attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool) ?? false
  var out = Data()
  let startCode = Data([0, 0, 0, 1])
  if !notSync {
    var count = 0
    if codec == .h264 {
      CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        fmt, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil,
        parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil)
    } else {
      CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
        fmt, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil,
        parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil)
    }
    for i in 0..<count {
      var ptr: UnsafePointer<UInt8>?
      var size = 0
      if codec == .h264 {
        CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
          fmt, parameterSetIndex: i, parameterSetPointerOut: &ptr, parameterSetSizeOut: &size,
          parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil)
      } else {
        CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
          fmt, parameterSetIndex: i, parameterSetPointerOut: &ptr, parameterSetSizeOut: &size,
          parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil)
      }
      if let ptr { out += startCode + Data(bytes: ptr, count: size) }
    }
  }
  var length = 0
  var pointer: UnsafeMutablePointer<CChar>?
  guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &length, dataPointerOut: &pointer) == noErr,
    let pointer
  else { return nil }
  let bytes = Data(bytes: pointer, count: length)
  var offset = 0
  while offset + 4 <= bytes.count {
    let n = Int(bytes[offset]) << 24 | Int(bytes[offset + 1]) << 16 | Int(bytes[offset + 2]) << 8 | Int(bytes[offset + 3])
    offset += 4
    guard offset + n <= bytes.count else { break }
    out += startCode + bytes.subdata(in: offset..<(offset + n))
    offset += n
  }
  return out
}
