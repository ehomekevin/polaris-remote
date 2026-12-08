import AVFoundation
import AppKit
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import ScreenCaptureKit
import VideoToolbox

struct EngineOptions {
  var displayId: CGDirectDisplayID = 0
  var width: Int = 1920
  var height: Int = 1080
  var fps: Int = 60
  var bitrate: Int = 8_000_000
  var codec: String = "h264"  // h264 | hevc | jpeg
  var colorMode: String = "normal"  // normal | truecolor
  var hdr: Bool = false
  var captureAudio: Bool = true
  var audioOnly: Bool = false
  var jpegQuality: Double = 0.72
  var stillSkip: Bool = true
  var showsCursor: Bool = false
  var probeOnly: Bool = false
  var screenshotOnly: Bool = false
  var listWindowsOnly: Bool = false
  var windowId: CGWindowID = 0
  var windowScreenshotOnly: Bool = false
}

func parseOptions() -> EngineOptions {
  var opts = EngineOptions()
  let args = CommandLine.arguments
  var i = 1
  while i < args.count {
    let arg = args[i]
    func nextVal() -> String? {
      if i + 1 < args.count {
        i += 1
        return args[i]
      }
      return nil
    }
    switch arg {
    case "--probe":
      opts.probeOnly = true
    case "--screenshot":
      opts.screenshotOnly = true
    case "--list-windows":
      opts.listWindowsOnly = true
    case "--window-screenshot":
      opts.windowScreenshotOnly = true
    case "--window-id":
      if let v = nextVal(), let n = UInt32(v) { opts.windowId = n }
    case "--display-id":
      if let v = nextVal(), let n = UInt32(v) { opts.displayId = n }
    case "--width":
      if let v = nextVal(), let n = Int(v) { opts.width = min(5120, max(320, n)) }
    case "--height":
      if let v = nextVal(), let n = Int(v) { opts.height = min(2880, max(240, n)) }
    case "--fps":
      if let v = nextVal(), let n = Int(v) { opts.fps = max(5, min(144, n)) }
    case "--bitrate":
      if let v = nextVal(), let n = Int(v) { opts.bitrate = min(120_000_000, max(500_000, n)) }
    case "--codec":
      if let v = nextVal() { opts.codec = v.lowercased() }
    case "--color-mode":
      if let v = nextVal() { opts.colorMode = v.lowercased() }
    case "--hdr":
      if let v = nextVal() { opts.hdr = (v == "1" || v.lowercased() == "true") }
    case "--audio":
      if let v = nextVal() { opts.captureAudio = (v == "1" || v.lowercased() == "true") }
    case "--audio-only":
      if let v = nextVal() {
        opts.audioOnly = (v == "1" || v.lowercased() == "true")
        if opts.audioOnly { opts.captureAudio = true }
      }
    case "--quality":
      if let v = nextVal(), let d = Double(v) { opts.jpegQuality = min(0.95, max(0.2, d)) }
    case "--still-skip":
      if let v = nextVal() { opts.stillSkip = (v != "0" && v.lowercased() != "false") }
    case "--shows-cursor":
      if let v = nextVal() { opts.showsCursor = (v == "1" || v.lowercased() == "true") }
    default:
      break
    }
    i += 1
  }
  return opts
}

final class FrameEmitter: @unchecked Sendable {
  private let lock = NSLock()
  private let startNs = DispatchTime.now().uptimeNanoseconds

  var elapsedTime: CMTime {
    CMTimeMake(value: Int64(DispatchTime.now().uptimeNanoseconds - startNs), timescale: 1_000_000_000)
  }

  func emit(packetType: UInt8, codecId: UInt8, payload: Data, pts: CMTime? = nil) {
    let ms = CMTimeConvertScale(pts ?? elapsedTime, timescale: 1000, method: .roundTowardZero)
    let tsMs = UInt32(truncatingIfNeeded: ms.value)
    var header = Data(count: 12)
    header[0] = 0x45  // 'E'
    header[1] = 0x52  // 'R'
    header[2] = packetType
    header[3] = codecId
    var tsBE = tsMs.bigEndian
    withUnsafeBytes(of: &tsBE) { header.replaceSubrange(4..<8, with: $0) }
    var lenBE = UInt32(payload.count).bigEndian
    withUnsafeBytes(of: &lenBE) { header.replaceSubrange(8..<12, with: $0) }

    lock.lock()
    defer { lock.unlock() }
    do {
      try FileHandle.standardOutput.write(contentsOf: header)
      if !payload.isEmpty {
        try FileHandle.standardOutput.write(contentsOf: payload)
      }
    } catch {
      // Parent closed the stdout pipe (e.g. Electron crashed or exited): exit cleanly instead of looping.
      exit(0)
    }
  }

  func emitStatus(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict) {
      emit(packetType: 5, codecId: 0, payload: data)
    }
  }
}

final class VideoToolboxEncoder {
  private var session: VTCompressionSession?
  private let emitter: FrameEmitter
  private let codec: String
  private let colorMode: String
  private let hdr: Bool
  private(set) var codecId: UInt8
  private(set) var trueColorActive: Bool = false
  private(set) var hdrActive: Bool = false
  private var forceKeyframeNext = true
  private let sessionLock = NSLock()
  private var encWidth: Int32
  private var encHeight: Int32
  private var frameRate: Int32
  private var bitrate: Int32

  init(
    width: Int32,
    height: Int32,
    fps: Int32,
    bitrate: Int32,
    codec: String,
    colorMode: String,
    hdr: Bool,
    emitter: FrameEmitter
  ) {
    self.emitter = emitter
    self.encWidth = max(64, width & ~1)
    self.encHeight = max(64, height & ~1)
    self.frameRate = max(5, min(144, fps))
    self.bitrate = min(120_000_000, max(500_000, bitrate))
    self.colorMode = colorMode
    self.hdr = hdr
    let effectiveHevc = hdr || colorMode == "truecolor" || codec == "hevc"
    self.codec = effectiveHevc ? "hevc" : codec
    if hdr {
      self.codecId = 5  // HEVC Main10 BT.2020 HDR10
    } else if colorMode == "truecolor" {
      self.codecId = 6  // HEVC 4:4:4 TrueColor
    } else {
      self.codecId = (self.codec == "hevc") ? 2 : 1
    }
    sessionLock.lock()
    createSessionLocked()
    sessionLock.unlock()
  }

  private func createSessionLocked() {
    if let old = session {
      VTCompressionSessionCompleteFrames(old, untilPresentationTimeStamp: .invalid)
      VTCompressionSessionInvalidate(old)
      session = nil
    }
    let vtCodec: CMVideoCodecType = (self.codec == "hevc") ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264

    var sessOut: VTCompressionSession?
    let refcon = Unmanaged.passUnretained(self).toOpaque()
    let status = VTCompressionSessionCreate(
      allocator: kCFAllocatorDefault,
      width: encWidth,
      height: encHeight,
      codecType: vtCodec,
      encoderSpecification: nil,
      imageBufferAttributes: nil,
      compressedDataAllocator: nil,
      outputCallback: VideoToolboxEncoder.encodeCallback,
      refcon: refcon,
      compressionSessionOut: &sessOut
    )
    if status == noErr, let sess = sessOut {
      VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
      VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
      VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_MaxFrameDelayCount, value: 0 as CFNumber)
      VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality, value: kCFBooleanTrue)
      VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_AverageBitRate, value: bitrate as CFNumber)
      let bytesPerSec = max(250_000, Int(Double(bitrate) * 1.5 / 8.0))
      VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_DataRateLimits, value: [bytesPerSec, 1] as CFArray)
      VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: frameRate as CFNumber)
      VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: (frameRate * 4) as CFNumber)
      VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: 4.0 as CFNumber)
      if hdr {
        if VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_HEVC_Main10_AutoLevel) == noErr {
          self.hdrActive = true
        } else {
          VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_HEVC_Main_AutoLevel)
          self.codecId = 2
        }
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ColorPrimaries, value: kCVImageBufferColorPrimaries_ITU_R_2020)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_TransferFunction, value: kCVImageBufferTransferFunction_SMPTE_ST_2084_PQ)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_YCbCrMatrix, value: kCVImageBufferYCbCrMatrix_ITU_R_2020)
      } else if colorMode == "truecolor" {
        if VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ProfileLevel, value: "HEVC_Main444_AutoLevel" as CFString) == noErr {
          self.trueColorActive = true
        } else {
          VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_HEVC_Main_AutoLevel)
          self.codecId = 2
        }
      } else {
        let profile = (self.codec == "hevc") ? kVTProfileLevel_HEVC_Main_AutoLevel : kVTProfileLevel_H264_High_AutoLevel
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ProfileLevel, value: profile)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ColorPrimaries, value: kCVImageBufferColorPrimaries_ITU_R_709_2)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_TransferFunction, value: kCVImageBufferTransferFunction_ITU_R_709_2)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_YCbCrMatrix, value: kCVImageBufferYCbCrMatrix_ITU_R_709_2)
      }
      VTCompressionSessionPrepareToEncodeFrames(sess)
      self.session = sess
      self.forceKeyframeNext = true
    }
  }

  func reconfigureSize(width: Int32, height: Int32) {
    let nextW = max(64, width & ~1)
    let nextH = max(64, height & ~1)
    sessionLock.lock()
    defer { sessionLock.unlock() }
    if nextW != encWidth || nextH != encHeight || session == nil {
      encWidth = nextW
      encHeight = nextH
      createSessionLocked()
    } else {
      forceKeyframeNext = true
    }
  }

  func updateBitrateAndFps(bitrate: Int32?, fps: Int32?) {
    sessionLock.lock()
    defer { sessionLock.unlock() }
    guard let sess = session else { return }
    if let br = bitrate {
      let clampedBr = min(120_000_000, max(500_000, br))
      self.bitrate = clampedBr
      VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_AverageBitRate, value: clampedBr as CFNumber)
      let bytesPerSec = max(250_000, Int(Double(clampedBr) * 1.5 / 8.0))
      VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_DataRateLimits, value: [bytesPerSec, 1] as CFArray)
    }
    if let fr = fps {
      let clamped = max(5, min(144, fr))
      frameRate = clamped
      VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: clamped as CFNumber)
      VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: (clamped * 4) as CFNumber)
    }
    forceKeyframeNext = true
  }

  func requestKeyframe() {
    sessionLock.lock()
    defer { sessionLock.unlock() }
    forceKeyframeNext = true
  }

  func encode(pixelBuffer: CVPixelBuffer) {
    sessionLock.lock()
    defer { sessionLock.unlock() }
    let pbW = Int32(CVPixelBufferGetWidth(pixelBuffer)) & ~1
    let pbH = Int32(CVPixelBufferGetHeight(pixelBuffer)) & ~1
    if pbW >= 64 && pbH >= 64 && (pbW != encWidth || pbH != encHeight || session == nil) {
      encWidth = pbW
      encHeight = pbH
      createSessionLocked()
    }
    guard let sess = session else { return }
    let pts = emitter.elapsedTime
    let dur = CMTimeMake(value: 1, timescale: frameRate)

    var frameProps: CFDictionary?
    if forceKeyframeNext {
      forceKeyframeNext = false
      frameProps = [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue] as CFDictionary
    }
    VTCompressionSessionEncodeFrame(
      sess,
      imageBuffer: pixelBuffer,
      presentationTimeStamp: pts,
      duration: dur,
      frameProperties: frameProps,
      sourceFrameRefcon: nil,
      infoFlagsOut: nil
    )
  }

  func invalidate() {
    sessionLock.lock()
    defer { sessionLock.unlock() }
    if let sess = session {
      VTCompressionSessionCompleteFrames(sess, untilPresentationTimeStamp: .invalid)
      VTCompressionSessionInvalidate(sess)
      session = nil
    }
  }

  private static let encodeCallback: VTCompressionOutputCallback = {
    (outputCallbackRefCon, _, status, _, sampleBuffer) in
    guard status == noErr,
          let refcon = outputCallbackRefCon,
          let sb = sampleBuffer,
          CMSampleBufferDataIsReady(sb)
    else { return }

    let encoder = Unmanaged<VideoToolboxEncoder>.fromOpaque(refcon).takeUnretainedValue()
    let attachments = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[CFString: Any]]
    let notSync = (attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool) ?? false
    let isKey = !notSync

    var out = Data()
    let startCode = Data([0x00, 0x00, 0x00, 0x01])

    if isKey, let fmt = CMSampleBufferGetFormatDescription(sb) {
      var paramCount = 0
      if encoder.codec == "hevc" {
        CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(fmt, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil, parameterSetCountOut: &paramCount, nalUnitHeaderLengthOut: nil)
        for idx in 0..<paramCount {
          var ptr: UnsafePointer<UInt8>?
          var size = 0
          if CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(fmt, parameterSetIndex: idx, parameterSetPointerOut: &ptr, parameterSetSizeOut: &size, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil) == noErr, let p = ptr {
            out.append(startCode)
            out.append(p, count: size)
          }
        }
      } else {
        CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil, parameterSetCountOut: &paramCount, nalUnitHeaderLengthOut: nil)
        for idx in 0..<paramCount {
          var ptr: UnsafePointer<UInt8>?
          var size = 0
          if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: idx, parameterSetPointerOut: &ptr, parameterSetSizeOut: &size, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil) == noErr, let p = ptr {
            out.append(startCode)
            out.append(p, count: size)
          }
        }
      }
    }

    guard let dataBuf = CMSampleBufferGetDataBuffer(sb) else { return }
    var totalLen = 0
    var dataPtr: UnsafeMutablePointer<Int8>?
    guard CMBlockBufferGetDataPointer(dataBuf, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &totalLen, dataPointerOut: &dataPtr) == kCMBlockBufferNoErr,
          let rawPtr = dataPtr
    else { return }

    var offset = 0
    while offset + 4 <= totalLen {
      var nalLenBE: UInt32 = 0
      memcpy(&nalLenBE, rawPtr.advanced(by: offset), 4)
      let nalLen = Int(UInt32(bigEndian: nalLenBE))
      offset += 4
      guard nalLen > 0, offset + nalLen <= totalLen else { break }
      out.append(startCode)
      let bytes = UnsafeRawPointer(rawPtr.advanced(by: offset)).assumingMemoryBound(to: UInt8.self)
      out.append(bytes, count: nalLen)
      offset += nalLen
    }

    encoder.emitter.emit(packetType: isKey ? 1 : 2, codecId: encoder.codecId, payload: out, pts: CMSampleBufferGetPresentationTimeStamp(sb))
  }
}

final class CaptureDelegate: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
  private let opts: EngineOptions
  private let emitter: FrameEmitter
  private let vtEncoder: VideoToolboxEncoder?
  private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
  private let jpegColorSpace = CGColorSpaceCreateDeviceRGB()
  private let lastJpegLock = NSLock()
  private var lastJpegPayload: Data?
  private var emittedFrameCount: Int = 0
  private let encodeBusyLock = NSLock()
  private var isEncodingJpeg = false
  private var lastJpegEmitNs: UInt64 = 0
  private var sharpWorkItem: DispatchWorkItem?
  private var videoStillRefineItem: DispatchWorkItem?
  private var lastVideoPixelBuffer: CVPixelBuffer?
  private var lastAudioActiveNs: UInt64 = 0
  private var displayAsleep: Bool = false
  var onNeedSharpRefresh: (() -> Void)?

  init(opts: EngineOptions, emitter: FrameEmitter, vtEncoder: VideoToolboxEncoder?) {
    self.opts = opts
    self.emitter = emitter
    self.vtEncoder = vtEncoder
  }

  func setDisplayAsleep(_ asleep: Bool) {
    lastJpegLock.lock()
    displayAsleep = asleep
    if asleep {
      videoStillRefineItem?.cancel()
      videoStillRefineItem = nil
      lastVideoPixelBuffer = nil
    }
    lastJpegLock.unlock()
    if !asleep {
      vtEncoder?.requestKeyframe()
    }
  }

  func releaseCachedBuffers() {
    lastJpegLock.lock()
    videoStillRefineItem?.cancel()
    videoStillRefineItem = nil
    lastVideoPixelBuffer = nil
    lastJpegPayload = nil
    lastJpegLock.unlock()
    sharpWorkItem?.cancel()
    sharpWorkItem = nil
  }

  func needsKeyframeSnapshot() -> Bool {
    lastJpegLock.lock()
    defer { lastJpegLock.unlock() }
    return !displayAsleep && (emittedFrameCount == 0 || (vtEncoder != nil && lastVideoPixelBuffer == nil))
  }

  func emitCachedVideoKeyframe() -> Bool {
    lastJpegLock.lock()
    let asleepNow = displayAsleep
    let cachedPb = lastVideoPixelBuffer
    lastJpegLock.unlock()
    if asleepNow { return false }
    guard let pb = cachedPb, let vt = vtEncoder else { return false }
    vt.encode(pixelBuffer: pb)
    return true
  }

  func hasEmittedFrame() -> Bool {
    lastJpegLock.lock()
    let has = emittedFrameCount > 0
    lastJpegLock.unlock()
    return has
  }

  func reemitLastJpeg() {
    lastJpegLock.lock()
    let cached = lastJpegPayload
    lastJpegLock.unlock()
    if let jpg = cached {
      emitter.emit(packetType: 3, codecId: 3, payload: jpg)
    }
  }

  func emitJpegFromCGImage(_ cgImg: CGImage) {
    var img = CIImage(cgImage: cgImg)
    let maxAllowed = Double(max(1920, min(3840, max(opts.width, opts.height))))
    if img.extent.width > maxAllowed || img.extent.height > maxAllowed {
      let scale = maxAllowed / max(img.extent.width, img.extent.height)
      img = img.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
    }
    let sharpQuality = max(opts.jpegQuality, 0.78)
    if let jpg = ciContext.jpegRepresentation(
      of: img,
      colorSpace: jpegColorSpace,
      options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: sharpQuality]
    ) {
      lastJpegLock.lock()
      lastJpegPayload = jpg
      emittedFrameCount += 1
      lastJpegLock.unlock()
      emitter.emit(packetType: 3, codecId: 3, payload: jpg)
    }
  }

  func emitCGImage(_ cgImg: CGImage) {
    if opts.codec == "jpeg" {
      emitJpegFromCGImage(cgImg)
      return
    }
    guard let vt = vtEncoder else { return }
    let w = opts.width
    let h = opts.height
    var pbOut: CVPixelBuffer?
    let attrs: [CFString: Any] = [
      kCVPixelBufferCGImageCompatibilityKey: true,
      kCVPixelBufferCGBitmapContextCompatibilityKey: true,
      kCVPixelBufferIOSurfacePropertiesKey: [:] as [String: Any],
    ]
    let status = CVPixelBufferCreate(
      kCFAllocatorDefault,
      w,
      h,
      kCVPixelFormatType_32BGRA,
      attrs as CFDictionary,
      &pbOut
    )
    guard status == kCVReturnSuccess, let pb = pbOut else { return }
    CVPixelBufferLockBaseAddress(pb, [])
    if let base = CVPixelBufferGetBaseAddress(pb) {
      let bpr = CVPixelBufferGetBytesPerRow(pb)
      let bitmapInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
      if let ctx = CGContext(
        data: base,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: bpr,
        space: jpegColorSpace,
        bitmapInfo: bitmapInfo
      ) {
        ctx.interpolationQuality = .high
        ctx.draw(cgImg, in: CGRect(x: 0, y: 0, width: w, height: h))
      }
    }
    CVPixelBufferUnlockBaseAddress(pb, [])
    lastJpegLock.lock()
    emittedFrameCount += 1
    lastJpegLock.unlock()
    vt.encode(pixelBuffer: pb)
  }

  private func isIdleOrEmptyScreenSample(_ sampleBuffer: CMSampleBuffer) -> Bool {
    guard opts.stillSkip else { return false }
    lastJpegLock.lock()
    let hasFirstFrame = emittedFrameCount > 0
    lastJpegLock.unlock()
    if !hasFirstFrame { return false }

    guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
          let info = attachments.first
    else {
      return false
    }
    if let rawStatus = info[.status] as? Int, let frameStatus = SCFrameStatus(rawValue: rawStatus) {
      if frameStatus == .idle || frameStatus == .blank || frameStatus == .suspended {
        return true
      }
    }
    return false
  }

  private func isFloatAudioSilent(_ buffers: UnsafeMutableAudioBufferListPointer, frameCount: Int, isNonInterleaved: Bool, channels: Int) -> Bool {
    var peak: Float = 0.0
    if isNonInterleaved && buffers.count >= 2,
       let pL = buffers[0].mData?.assumingMemoryBound(to: Float.self),
       let pR = buffers[1].mData?.assumingMemoryBound(to: Float.self) {
      var idx = 0
      while idx < frameCount {
        let aL = fabsf(pL[idx])
        let aR = fabsf(pR[idx])
        let m = aL > aR ? aL : aR
        if m > peak { peak = m }
        if peak >= 0.0004 { break }
        idx += 4
      }
    } else if let p = buffers.first?.mData?.assumingMemoryBound(to: Float.self) {
      let total = frameCount * channels
      var idx = 0
      while idx < total {
        let a = fabsf(p[idx])
        if a > peak { peak = a }
        if peak >= 0.0004 { break }
        idx += 4 * channels
      }
    }
    let nowNs = DispatchTime.now().uptimeNanoseconds
    if peak >= 0.0004 {
      lastAudioActiveNs = nowNs
      return false
    }
    if lastAudioActiveNs > 0 && nowNs >= lastAudioActiveNs && (nowNs - lastAudioActiveNs) <= 350_000_000 {
      return false
    }
    return true
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    guard CMSampleBufferIsValid(sampleBuffer) else { return }
    if type == .screen {
      lastJpegLock.lock()
      let isAsleep = displayAsleep
      lastJpegLock.unlock()
      if isAsleep || isIdleOrEmptyScreenSample(sampleBuffer) { return }
      guard let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
      if opts.codec == "jpeg" {
        encodeBusyLock.lock()
        if isEncodingJpeg {
          encodeBusyLock.unlock()
          return
        }
        isEncodingJpeg = true
        let prevNs = lastJpegEmitNs
        let nowNs = DispatchTime.now().uptimeNanoseconds
        let elapsedMs = prevNs > 0 ? (nowNs - prevNs) / 1_000_000 : 1000
        let inMotion = elapsedMs < 120
        sharpWorkItem?.cancel()
        if inMotion {
          let work = DispatchWorkItem { [weak self] in
            self?.onNeedSharpRefresh?()
          }
          sharpWorkItem = work
          DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + 0.16, execute: work)
        } else {
          sharpWorkItem = nil
        }
        encodeBusyLock.unlock()
        defer {
          encodeBusyLock.lock()
          isEncodingJpeg = false
          encodeBusyLock.unlock()
        }

        let targetQuality = inMotion ? min(opts.jpegQuality, 0.48) : max(opts.jpegQuality, 0.76)
        let img = CIImage(cvPixelBuffer: pb)
        if let jpg = ciContext.jpegRepresentation(
          of: img,
          colorSpace: jpegColorSpace,
          options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: targetQuality]
        ) {
          encodeBusyLock.lock()
          lastJpegEmitNs = DispatchTime.now().uptimeNanoseconds
          encodeBusyLock.unlock()
          lastJpegLock.lock()
          lastJpegPayload = jpg
          emittedFrameCount += 1
          lastJpegLock.unlock()
          emitter.emit(packetType: 3, codecId: 3, payload: jpg)
        }
      } else {
        lastJpegLock.lock()
        emittedFrameCount += 1
        lastVideoPixelBuffer = pb
        videoStillRefineItem?.cancel()
        let refineWork = DispatchWorkItem { [weak self] in
          guard let self = self else { return }
          self.lastJpegLock.lock()
          let cachedPb = self.lastVideoPixelBuffer
          self.lastVideoPixelBuffer = nil
          let asleepNow = self.displayAsleep
          self.lastJpegLock.unlock()
          if !asleepNow, let latest = cachedPb {
            self.vtEncoder?.encode(pixelBuffer: latest)
          }
        }
        videoStillRefineItem = refineWork
        DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + 0.18, execute: refineWork)
        lastJpegLock.unlock()
        vtEncoder?.encode(pixelBuffer: pb)
      }
    } else if type == .audio {
      if let pcmData = extractPcmInt16IfAudible(sampleBuffer),
         let adpcmData = encodeStereoImaAdpcm(pcmData) {
        emitter.emit(packetType: 4, codecId: 7, payload: adpcmData)
      }
    }
  }

  private static let imaIndexTable: [Int32] = [
    -1, -1, -1, -1, 2, 4, 6, 8,
    -1, -1, -1, -1, 2, 4, 6, 8,
  ]

  private static let imaStepTable: [Int32] = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31,
    34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
    157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658,
    724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024,
    3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
    15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
  ]

  @inline(__always)
  private func encodeImaSample(_ sample: Int32, predictor: inout Int32, index: inout Int32) -> UInt8 {
    let step = Self.imaStepTable[Int(index)]
    var diff = sample - predictor
    var code: Int32 = 0
    if diff < 0 {
      code = 8
      diff = -diff
    }
    var delta = step >> 3
    if diff >= step {
      code |= 4
      diff -= step
      delta += step
    }
    let step2 = step >> 1
    if diff >= step2 {
      code |= 2
      diff -= step2
      delta += step2
    }
    let step4 = step >> 2
    if diff >= step4 {
      code |= 1
      delta += step4
    }
    if (code & 8) != 0 {
      predictor -= delta
    } else {
      predictor += delta
    }
    if predictor > 32767 { predictor = 32767 }
    else if predictor < -32768 { predictor = -32768 }
    index += Self.imaIndexTable[Int(code)]
    if index < 0 { index = 0 }
    else if index > 88 { index = 88 }
    return UInt8(code & 0x0F)
  }

  /// Compresses interleaved stereo Int16 PCM (1.54 Mbps) into 4:1 stereo IMA-ADPCM (384 kbps).
  private func encodeStereoImaAdpcm(_ pcm: Data) -> Data? {
    let frameCount = pcm.count / 4
    guard frameCount >= 1 else { return nil }
    var out = Data(count: 12 + (frameCount - 1))
    pcm.withUnsafeBytes { rawIn in
      let samples = rawIn.bindMemory(to: Int16.self)
      var leftPred = Int32(samples[0])
      var rightPred = Int32(samples[1])
      var leftIdx: Int32 = 0
      var rightIdx: Int32 = 0
      out.withUnsafeMutableBytes { rawOut in
        guard let p = rawOut.baseAddress else { return }
        p.storeBytes(of: Int16(leftPred).littleEndian, toByteOffset: 0, as: Int16.self)
        p.storeBytes(of: UInt8(0), toByteOffset: 2, as: UInt8.self)
        p.storeBytes(of: UInt8(0), toByteOffset: 3, as: UInt8.self)
        p.storeBytes(of: Int16(rightPred).littleEndian, toByteOffset: 4, as: Int16.self)
        p.storeBytes(of: UInt8(0), toByteOffset: 6, as: UInt8.self)
        p.storeBytes(of: UInt8(0), toByteOffset: 7, as: UInt8.self)
        p.storeBytes(of: UInt32(frameCount).littleEndian, toByteOffset: 8, as: UInt32.self)
        for i in 1..<frameCount {
          let lCode = encodeImaSample(Int32(samples[i * 2]), predictor: &leftPred, index: &leftIdx)
          let rCode = encodeImaSample(Int32(samples[i * 2 + 1]), predictor: &rightPred, index: &rightIdx)
          p.storeBytes(of: lCode | (rCode << 4), toByteOffset: 12 + (i - 1), as: UInt8.self)
        }
      }
    }
    return out
  }

  private func extractPcmInt16IfAudible(_ sb: CMSampleBuffer) -> Data? {
    guard let fmt = CMSampleBufferGetFormatDescription(sb),
          let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(fmt)
    else { return nil }
    let asbd = asbdPtr.pointee
    let frameCount = CMSampleBufferGetNumSamples(sb)
    guard frameCount > 0 else { return nil }

    var bufferListSize = 0
    CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
      sb,
      bufferListSizeNeededOut: &bufferListSize,
      bufferListOut: nil,
      bufferListSize: 0,
      blockBufferAllocator: nil,
      blockBufferMemoryAllocator: nil,
      flags: 0,
      blockBufferOut: nil
    )
    let rawBuf = UnsafeMutableRawPointer.allocate(byteCount: max(bufferListSize, MemoryLayout<AudioBufferList>.size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { rawBuf.deallocate() }
    let ablPtr = rawBuf.assumingMemoryBound(to: AudioBufferList.self)
    var blockOut: CMBlockBuffer?
    let st = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
      sb,
      bufferListSizeNeededOut: nil,
      bufferListOut: ablPtr,
      bufferListSize: bufferListSize,
      blockBufferAllocator: kCFAllocatorDefault,
      blockBufferMemoryAllocator: kCFAllocatorDefault,
      flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
      blockBufferOut: &blockOut
    )
    guard st == noErr else { return nil }

    let buffers = UnsafeMutableAudioBufferListPointer(ablPtr)
    let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
    let isNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0

    if isFloat {
      let ch = max(1, Int(asbd.mChannelsPerFrame))
      if isFloatAudioSilent(buffers, frameCount: frameCount, isNonInterleaved: isNonInterleaved, channels: ch) {
        return nil
      }
      var out = Data(count: frameCount * 2 * MemoryLayout<Int16>.size)
      out.withUnsafeMutableBytes { outRaw in
        let dst = outRaw.bindMemory(to: Int16.self)
        if isNonInterleaved && buffers.count >= 2,
           let pL = buffers[0].mData?.assumingMemoryBound(to: Float.self),
           let pR = buffers[1].mData?.assumingMemoryBound(to: Float.self) {
          for i in 0..<frameCount {
            dst[i * 2] = Int16(max(-1.0, min(1.0, pL[i])) * 32767.0)
            dst[i * 2 + 1] = Int16(max(-1.0, min(1.0, pR[i])) * 32767.0)
          }
        } else if let p = buffers.first?.mData?.assumingMemoryBound(to: Float.self) {
          let ch = max(1, Int(asbd.mChannelsPerFrame))
          for i in 0..<frameCount {
            let l = p[i * ch]
            let r = (ch >= 2) ? p[i * ch + 1] : l
            dst[i * 2] = Int16(max(-1.0, min(1.0, l)) * 32767.0)
            dst[i * 2 + 1] = Int16(max(-1.0, min(1.0, r)) * 32767.0)
          }
        }
      }
      return out
    }
    return nil
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    emitter.emitStatus(["ok": false, "event": "stream_stopped", "error": error.localizedDescription])
    exit(0)
  }
}

@main
struct EasyRemoteMediaEngineMain {
  static func captureInitialFrame(
    display: SCDisplay,
    filter: SCContentFilter,
    cfg: SCStreamConfiguration,
    delegate: CaptureDelegate
  ) async {
    if #available(macOS 14.0, *) {
      do {
        let cgImg = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
        delegate.emitCGImage(cgImg)
      } catch {
        FileHandle.standardError.write(
          Data("captureInitialFrame failed: \(error.localizedDescription)\n".utf8)
        )
      }
    }
  }

  static func printJson(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict),
       let str = String(data: data, encoding: .utf8) {
      print(str)
    }
  }

  static func privacyExcludedWindows(from content: SCShareableContent) -> [SCWindow] {
    return content.windows.filter { win in
      guard let title = win.title else { return false }
      return title.contains("PolarisPrivacyCurtain")
    }
  }

  static func runOneShotScreenshot(opts: EngineOptions) async {
    guard CGPreflightScreenCaptureAccess() else {
      printJson(["ok": false, "error": "screen_recording_permission_denied"])
      return
    }
    do {
      let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
      let matchedDisplay =
        (opts.displayId != 0 ? content.displays.first(where: { $0.displayID == opts.displayId }) : nil) ??
        content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ??
        content.displays.first
      guard let display = matchedDisplay else {
        printJson(["ok": false, "error": "no_sc_display_available"])
        return
      }
      let maxEdge = max(240, min(1920, opts.width))
      let dw = max(1, display.width)
      let dh = max(1, display.height)
      let scale = Double(maxEdge) / Double(max(dw, dh))
      let thumbW = max(2, Int(Double(dw) * min(1.0, scale)) & ~1)
      let thumbH = max(2, Int(Double(dh) * min(1.0, scale)) & ~1)

      let excluded = privacyExcludedWindows(from: content)
      let filter = SCContentFilter(display: display, excludingWindows: excluded)
      let cfg = SCStreamConfiguration()
      cfg.width = thumbW
      cfg.height = thumbH
      cfg.showsCursor = false
      cfg.capturesAudio = false
      if #available(macOS 14.0, *) {
        let cgImg = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
        let ciCtx = CIContext(options: [.useSoftwareRenderer: false])
        let img = CIImage(cgImage: cgImg)
        let q = min(0.92, max(0.35, opts.jpegQuality))
        if let jpg = ciCtx.jpegRepresentation(
          of: img,
          colorSpace: CGColorSpaceCreateDeviceRGB(),
          options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: q]
        ) {
          printJson([
            "ok": true,
            "dataUrl": "data:image/jpeg;base64,\(jpg.base64EncodedString())",
            "width": Int(img.extent.width),
            "height": Int(img.extent.height),
            "matchedTarget": opts.displayId != 0 && display.displayID == opts.displayId,
          ])
          return
        }
      }
      printJson(["ok": false, "error": "screenshot_unsupported"])
    } catch {
      printJson(["ok": false, "error": error.localizedDescription])
    }
  }

  static func runListWindows() async {
    let preflight = CGPreflightScreenCaptureAccess()
    let excludedApps: Set<String> = [
      "Window Server", "WindowServer", "Dock", "Control Center", "ControlCenter",
      "SystemUIServer", "NotificationCenter", "Spotlight", "Wallpaper", "loginwindow"
    ]
    if preflight {
      do {
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        var out: [[String: Any]] = []
        for win in content.windows {
          let frame = win.frame
          if frame.width < 120 || frame.height < 80 { continue }
          if win.windowLayer != 0 { continue }
          let appName = win.owningApplication?.applicationName ?? ""
          if appName.isEmpty || excludedApps.contains(appName) { continue }
          let bundleId = win.owningApplication?.bundleIdentifier ?? ""
          let title = win.title ?? ""
          out.append([
            "windowId": Int(win.windowID),
            "pid": Int(win.owningApplication?.processID ?? 0),
            "appName": appName,
            "bundleId": bundleId,
            "title": title.isEmpty ? appName : title,
            "x": Int(round(frame.origin.x)),
            "y": Int(round(frame.origin.y)),
            "width": Int(round(frame.size.width)),
            "height": Int(round(frame.size.height)),
            "onScreen": win.isOnScreen,
          ])
        }
        printJson(["ok": true, "screenCapturePreflight": true, "windows": out])
        return
      } catch {
        // fallback to CGWindowList below
      }
    }

    var fallbackOut: [[String: Any]] = []
    if let list = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
      for w in list {
        let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
        if layer != 0 { continue }
        let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
        if owner.isEmpty || excludedApps.contains(owner) { continue }
        let bounds = (w[kCGWindowBounds as String] as? [String: Any]) ?? [:]
        let width = (bounds["Width"] as? Double) ?? 0
        let height = (bounds["Height"] as? Double) ?? 0
        if width < 120 || height < 80 { continue }
        let x = (bounds["X"] as? Double) ?? 0
        let y = (bounds["Y"] as? Double) ?? 0
        let wid = (w[kCGWindowNumber as String] as? Int) ?? 0
        let pid = (w[kCGWindowOwnerPID as String] as? Int) ?? 0
        let title = (w[kCGWindowName as String] as? String) ?? ""
        let onScreen = (w[kCGWindowIsOnscreen as String] as? Bool) ?? false
        fallbackOut.append([
          "windowId": wid,
          "pid": pid,
          "appName": owner,
          "bundleId": "",
          "title": title.isEmpty ? owner : title,
          "x": Int(round(x)),
          "y": Int(round(y)),
          "width": Int(round(width)),
          "height": Int(round(height)),
          "onScreen": onScreen,
        ])
      }
    }
    printJson(["ok": true, "screenCapturePreflight": preflight, "windows": fallbackOut])
  }

  static func runOneShotWindowScreenshot(opts: EngineOptions) async {
    guard CGPreflightScreenCaptureAccess() else {
      printJson(["ok": false, "error": "screen_recording_permission_denied"])
      return
    }
    guard opts.windowId != 0 else {
      printJson(["ok": false, "error": "missing_window_id"])
      return
    }
    do {
      let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
      guard let scWin = content.windows.first(where: { $0.windowID == opts.windowId }) else {
        printJson(["ok": false, "error": "window_not_found"])
        return
      }
      let frame = scWin.frame
      let maxEdge = max(240, min(1920, opts.width))
      let dw = max(1.0, frame.size.width)
      let dh = max(1.0, frame.size.height)
      let scale = Double(maxEdge) / max(dw, dh)
      let thumbW = max(2, Int(dw * min(1.0, scale)) & ~1)
      let thumbH = max(2, Int(dh * min(1.0, scale)) & ~1)
      let filter = SCContentFilter(desktopIndependentWindow: scWin)
      let cfg = SCStreamConfiguration()
      cfg.width = thumbW
      cfg.height = thumbH
      cfg.showsCursor = false
      cfg.capturesAudio = false
      if #available(macOS 14.0, *) {
        let cgImg = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
        let ciCtx = CIContext(options: [.useSoftwareRenderer: false])
        let img = CIImage(cgImage: cgImg)
        let q = min(0.92, max(0.35, opts.jpegQuality))
        if let jpg = ciCtx.jpegRepresentation(
          of: img,
          colorSpace: CGColorSpaceCreateDeviceRGB(),
          options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: q]
        ) {
          printJson([
            "ok": true,
            "windowId": Int(scWin.windowID),
            "dataUrl": "data:image/jpeg;base64,\(jpg.base64EncodedString())",
            "width": Int(img.extent.width),
            "height": Int(img.extent.height),
            "x": Int(round(frame.origin.x)),
            "y": Int(round(frame.origin.y)),
            "boundsWidth": Int(round(frame.size.width)),
            "boundsHeight": Int(round(frame.size.height)),
          ])
          return
        }
      }
      printJson(["ok": false, "error": "window_screenshot_unsupported"])
    } catch {
      printJson(["ok": false, "error": error.localizedDescription])
    }
  }

  private static var parentExitSource: DispatchSourceProcess?

  private static func installParentExitWatchdog() {
    let ppid = getppid()
    if ppid <= 1 {
      // Already reparented to launchd before startup finished.
      exit(0)
    }
    let src = DispatchSource.makeProcessSource(
      identifier: ppid,
      eventMask: .exit,
      queue: DispatchQueue.global(qos: .utility)
    )
    src.setEventHandler {
      // Parent host died (SIGKILL / native crash): exit immediately instead of remaining an orphan capture process.
      exit(0)
    }
    parentExitSource = src
    src.resume()
  }

  static func main() async {
    signal(SIGPIPE, SIG_IGN)
    // Before CoreGraphics init and before every mode (one-shot screenshot / window listing included): if
    // CGMainDisplayID() or ScreenCaptureKit hangs, a killed host must still reap this child.
    installParentExitWatchdog()
    // Window capture (SCContentFilter(desktopIndependentWindow:)) asserts CGS_REQUIRE_INIT in a plain CLI unless
    // CoreGraphics has opened its window-server connection; the display path did that by accident via CGMainDisplayID.
    _ = CGMainDisplayID()
    let opts = parseOptions()
    if opts.listWindowsOnly {
      await runListWindows()
      return
    }
    if opts.windowScreenshotOnly {
      await runOneShotWindowScreenshot(opts: opts)
      return
    }
    if opts.screenshotOnly {
      await runOneShotScreenshot(opts: opts)
      return
    }
    if opts.probeOnly {
      let granted = CGPreflightScreenCaptureAccess()
      var count: UInt32 = 0
      CGGetActiveDisplayList(0, nil, &count)
      let payload: [String: Any] = [
        "ok": true,
        "engine": "ScreenCaptureKit+VideoToolbox",
        "screenCapturePreflight": granted,
        "activeDisplayCount": Int(count),
        "codecs": ["h264", "hevc", "hevc_444", "hevc_hdr10", "jpeg", "pcm_s16le_48k_2ch"]
      ]
      printJson(payload)
      return
    }

    let emitter = FrameEmitter()
    do {
      var content = try await SCShareableContent.excludingDesktopWindows(opts.windowId != 0, onScreenWindowsOnly: opts.windowId == 0)
      var scDisplay: SCDisplay? = nil
      var scWindow: SCWindow? = nil

      if opts.windowId != 0 {
        scWindow = content.windows.first(where: { $0.windowID == opts.windowId })
        if scWindow == nil {
          emitter.emitStatus(["ok": false, "error": "window_not_found", "windowId": Int(opts.windowId)])
          exit(1)
        }
      } else {
        if opts.displayId != 0 && !content.displays.contains(where: { $0.displayID == opts.displayId }) {
          for _ in 0..<12 {
            try await Task.sleep(nanoseconds: 150_000_000)
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            if content.displays.contains(where: { $0.displayID == opts.displayId }) {
              break
            }
          }
        }
        scDisplay =
          content.displays.first(where: { $0.displayID == opts.displayId }) ??
          content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ??
          content.displays.first
        if scDisplay == nil {
          emitter.emitStatus(["ok": false, "error": "no_sc_display_available"])
          exit(1)
        }
      }

      let filter: SCContentFilter
      var resolvedCapW = opts.width
      var resolvedCapH = opts.height
      if let targetWin = scWindow {
        filter = SCContentFilter(desktopIndependentWindow: targetWin)
        let f = targetWin.frame
        let winW = max(2.0, f.size.width * 2.0)
        let winH = max(2.0, f.size.height * 2.0)
        let maxW = Double(max(320, opts.width))
        let maxH = Double(max(240, opts.height))
        let scale = min(1.0, min(maxW / winW, maxH / winH))
        resolvedCapW = max(2, Int(winW * scale) & ~1)
        resolvedCapH = max(2, Int(winH * scale) & ~1)
      } else {
        let excluded = privacyExcludedWindows(from: content)
        filter = SCContentFilter(display: scDisplay!, excludingWindows: excluded)
      }

      let cfg = SCStreamConfiguration()
      if opts.audioOnly {
        cfg.width = 64
        cfg.height = 64
        cfg.minimumFrameInterval = CMTimeMake(value: 1, timescale: 2)
        cfg.showsCursor = false
        cfg.capturesAudio = true
      } else {
        var capW = resolvedCapW
        var capH = resolvedCapH
        if opts.codec == "jpeg" {
          let maxEdge = max(capW, capH)
          if maxEdge > 3840 {
            let scale = 3840.0 / Double(maxEdge)
            capW = max(2, Int(Double(capW) * scale) & ~1)
            capH = max(2, Int(Double(capH) * scale) & ~1)
          }
        }
        resolvedCapW = capW
        resolvedCapH = capH
        cfg.width = capW
        cfg.height = capH
        cfg.minimumFrameInterval = CMTimeMake(value: 1, timescale: Int32(opts.fps))
        cfg.showsCursor = opts.showsCursor
        cfg.capturesAudio = scWindow != nil ? false : opts.captureAudio
        if #available(macOS 14.0, *), opts.codec != "jpeg" {
          cfg.captureResolution = .best
          cfg.scalesToFit = true
        }
      }
      if !opts.audioOnly && opts.hdr {
        cfg.pixelFormat = kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange
        cfg.colorSpaceName = CGColorSpace.itur_2020
      } else if !opts.audioOnly && opts.colorMode == "truecolor" {
        cfg.pixelFormat = kCVPixelFormatType_444YpCbCr8BiPlanarFullRange
      } else if !opts.audioOnly && opts.codec != "jpeg" {
        // Native NV12 avoids extra 4K BGRA -> YUV GPU conversion before VideoToolbox encoding
        cfg.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
      } else {
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
      }
      cfg.queueDepth = 4
      cfg.excludesCurrentProcessAudio = true
      cfg.sampleRate = 48000
      cfg.channelCount = 2

      let vtEncoder = (opts.audioOnly || opts.codec == "jpeg")
        ? nil
        : VideoToolboxEncoder(
            width: Int32(opts.width),
            height: Int32(opts.height),
            fps: Int32(opts.fps),
            bitrate: Int32(opts.bitrate),
            codec: opts.codec,
            colorMode: opts.colorMode,
            hdr: opts.hdr,
            emitter: emitter
          )

      let delegate = CaptureDelegate(opts: opts, emitter: emitter, vtEncoder: vtEncoder)
      if !opts.audioOnly {
        let targetDisplayForInit = scDisplay ?? content.displays.first
        delegate.onNeedSharpRefresh = {
          Task {
            if let d = targetDisplayForInit {
              await captureInitialFrame(display: d, filter: filter, cfg: cfg, delegate: delegate)
            }
          }
        }
      }
      let stream = SCStream(filter: filter, configuration: cfg, delegate: delegate)
      let videoQueue = DispatchQueue(label: "com.easyremote.sck.video", qos: .userInteractive)
      let audioQueue = DispatchQueue(label: "com.easyremote.sck.audio", qos: .userInteractive)
      if !opts.audioOnly {
        try stream.addStreamOutput(delegate, type: .screen, sampleHandlerQueue: videoQueue)
      }
      if scWindow == nil && (opts.captureAudio || opts.audioOnly) {
        try stream.addStreamOutput(delegate, type: .audio, sampleHandlerQueue: audioQueue)
      }
      let wsCenter = NSWorkspace.shared.notificationCenter
      let sleepObs = wsCenter.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: nil) { _ in
        delegate.setDisplayAsleep(true)
      }
      let wakeObs = wsCenter.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: nil) { _ in
        delegate.setDisplayAsleep(false)
      }
      defer {
        wsCenter.removeObserver(sleepObs)
        wsCenter.removeObserver(wakeObs)
      }

      try await stream.startCapture()

      var startedPayload: [String: Any] = [
        "ok": true,
        "event": "started",
        "displayId": Int(scDisplay?.displayID ?? 0),
        "windowId": Int(scWindow?.windowID ?? 0),
        "width": resolvedCapW,
        "height": resolvedCapH,
        "pixelWidth": resolvedCapW,
        "pixelHeight": resolvedCapH,
        "fps": opts.fps,
        "bitrate": opts.bitrate,
        "codec": opts.codec,
        "colorMode": opts.colorMode,
        "trueColorActive": vtEncoder?.trueColorActive ?? false,
        "hdr": opts.hdr,
        "hdrActive": vtEncoder?.hdrActive ?? false,
        "maxGopSec": 10,
        "showsCursor": opts.showsCursor,
        "audio": scWindow == nil && opts.captureAudio,
        "audioOnly": opts.audioOnly
      ]
      if let targetWin = scWindow {
        startedPayload["windowX"] = Int(round(targetWin.frame.origin.x))
        startedPayload["windowY"] = Int(round(targetWin.frame.origin.y))
        startedPayload["windowW"] = Int(round(targetWin.frame.size.width))
        startedPayload["windowH"] = Int(round(targetWin.frame.size.height))
      }
      emitter.emitStatus(startedPayload)

      if !opts.audioOnly, let initDisplay = scDisplay ?? content.displays.first {
        Task {
          await captureInitialFrame(display: initDisplay, filter: filter, cfg: cfg, delegate: delegate)
          try? await Task.sleep(nanoseconds: 400_000_000)
          if !delegate.hasEmittedFrame() {
            await captureInitialFrame(display: initDisplay, filter: filter, cfg: cfg, delegate: delegate)
          }
        }
      }

      while let line = readLine() {
        guard let data = line.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let cmd = json["cmd"] as? String
        else { continue }

        if cmd == "keyframe" {
          vtEncoder?.requestKeyframe()
          if opts.codec == "jpeg" {
            delegate.reemitLastJpeg()
          } else if !opts.audioOnly && delegate.emitCachedVideoKeyframe() {
            continue
          }
          if !opts.audioOnly && delegate.needsKeyframeSnapshot() {
            if let kd = scDisplay ?? content.displays.first {
              await captureInitialFrame(display: kd, filter: filter, cfg: cfg, delegate: delegate)
            }
          }
        } else if cmd == "reconfigure" {
          let newBr = (json["bitrate"] as? NSNumber)?.int32Value
          let newFps = (json["fps"] as? NSNumber)?.int32Value
          let newW = (json["width"] as? NSNumber)?.intValue
          let newH = (json["height"] as? NSNumber)?.intValue
          vtEncoder?.updateBitrateAndFps(bitrate: newBr, fps: newFps)
          var needStreamUpdate = false
          if let f = newFps, !opts.audioOnly {
            cfg.minimumFrameInterval = CMTimeMake(value: 1, timescale: max(5, min(144, f)))
            needStreamUpdate = true
          }
          if let rw = newW, let rh = newH, rw > 0, rh > 0, !opts.audioOnly {
            var capW = rw
            var capH = rh
            if opts.codec == "jpeg" {
              let maxEdge = max(capW, capH)
              if maxEdge > 3840 {
                let scale = 3840.0 / Double(maxEdge)
                capW = max(2, Int(Double(capW) * scale) & ~1)
                capH = max(2, Int(Double(capH) * scale) & ~1)
              }
            }
            cfg.width = capW & ~1
            cfg.height = capH & ~1
            vtEncoder?.reconfigureSize(width: Int32(cfg.width), height: Int32(cfg.height))
            needStreamUpdate = true
          }
          if let sc = (json["showsCursor"] as? NSNumber)?.boolValue, !opts.audioOnly {
            if cfg.showsCursor != sc {
              cfg.showsCursor = sc
              needStreamUpdate = true
            }
          }
          if needStreamUpdate {
            try? await stream.updateConfiguration(cfg)
            if !opts.audioOnly, let rd = scDisplay ?? content.displays.first {
              await captureInitialFrame(display: rd, filter: filter, cfg: cfg, delegate: delegate)
            }
          }
          emitter.emitStatus([
            "ok": true,
            "event": "reconfigured",
            "width": cfg.width,
            "height": cfg.height,
            "bitrate": Int(newBr ?? Int32(opts.bitrate)),
            "fps": Int(newFps ?? Int32(opts.fps)),
            "showsCursor": cfg.showsCursor
          ])
        } else if cmd == "stop" {
          break
        }
      }
      // Always stop capture and release VideoToolbox resources whether exited via "stop" or stdin EOF.
      try? await stream.stopCapture()
      delegate.releaseCachedBuffers()
      vtEncoder?.invalidate()
    } catch {
      emitter.emitStatus(["ok": false, "error": error.localizedDescription])
      exit(1)
    }
  }
}
