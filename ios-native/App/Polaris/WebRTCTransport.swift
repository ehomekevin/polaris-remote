import Foundation
import PolarisCore
import WebRTC

/// `PeerTransport` on Google WebRTC (stasel/WebRTC): recvonly video + audio, the six Polaris data channels.
/// The RTP video track is handed to `onVideoTrack` for an `RTCMTLVideoView`; native media arrives on
/// MEDIA_VIDEO_CHANNEL and is reassembled by RemoteSession.
@MainActor
final class WebRTCTransport: NSObject, PeerTransport {
  var onLocalCandidate: ((JSONValue) -> Void)?
  var onChannelText: ((String, String) -> Void)?
  var onChannelData: ((String, Data) -> Void)?
  var onConnectionState: ((String) -> Void)?
  var onVideoTrack: ((RTCVideoTrack) -> Void)?

  private static let factory: RTCPeerConnectionFactory = {
    RTCInitializeSSL()
    return RTCPeerConnectionFactory(
      encoderFactory: RTCDefaultVideoEncoderFactory(), decoderFactory: RTCDefaultVideoDecoderFactory())
  }()

  private var pc: RTCPeerConnection?
  private var channels: [String: RTCDataChannel] = [:]

  func open(iceServers: [JSONValue]) throws {
    let config = RTCConfiguration()
    config.sdpSemantics = .unifiedPlan
    config.bundlePolicy = .maxBundle
    config.rtcpMuxPolicy = .require
    config.continualGatheringPolicy = .gatherContinually
    config.iceServers = iceServers.compactMap { s in
      let urls = s["urls"]?.arrayValue?.compactMap(\.stringValue) ?? s["urls"]?.stringValue.map { [$0] } ?? []
      guard !urls.isEmpty else { return nil }
      return RTCIceServer(urlStrings: urls, username: s["username"]?.stringValue, credential: s["credential"]?.stringValue)
    }
    let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    guard let pc = Self.factory.peerConnection(with: config, constraints: constraints, delegate: self) else {
      throw E2EError("peer-connection-failed")
    }
    self.pc = pc
    let recv = RTCRtpTransceiverInit()
    recv.direction = .recvOnly
    pc.addTransceiver(of: .video, init: recv)
    pc.addTransceiver(of: .audio, init: recv)
    for spec in DataChannelLabel.all {
      let c = RTCDataChannelConfiguration()
      c.isOrdered = spec.ordered
      if let r = spec.maxRetransmits { c.maxRetransmits = Int32(r) }
      if let ch = pc.dataChannel(forLabel: spec.label, configuration: c) {
        ch.delegate = self
        channels[spec.label] = ch
      }
    }
  }

  func createOffer(iceRestart: Bool) async throws -> String {
    guard let pc else { throw E2EError("no-peer-connection") }
    let constraints = RTCMediaConstraints(
      mandatoryConstraints: iceRestart ? [kRTCMediaConstraintsIceRestart: kRTCMediaConstraintsValueTrue] : nil,
      optionalConstraints: nil)
    let offer = try await pc.offer(for: constraints)
    try await pc.setLocalDescription(offer)
    return offer.sdp
  }

  func setRemoteAnswer(_ sdp: String) async throws {
    guard let pc else { throw E2EError("no-peer-connection") }
    try await pc.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp))
  }

  func addRemoteCandidate(_ candidate: JSONValue) {
    guard let sdp = candidate["candidate"]?.stringValue else { return }
    let c = RTCIceCandidate(
      sdp: sdp, sdpMLineIndex: Int32(candidate["sdpMLineIndex"]?.intValue ?? 0), sdpMid: candidate["sdpMid"]?.stringValue)
    pc?.add(c) { _ in }
  }

  func sendText(_ text: String, on label: String) -> Bool {
    guard let ch = channels[label], ch.readyState == .open else { return false }
    return ch.sendData(RTCDataBuffer(data: Data(text.utf8), isBinary: false))
  }

  func bufferedAmount(on label: String) -> Int { Int(channels[label]?.bufferedAmount ?? 0) }

  func close() {
    channels.values.forEach { $0.close() }
    channels = [:]
    pc?.close()
    pc = nil
  }
}

// Delegate callbacks arrive on WebRTC's signaling / network threads: hop to the main actor.
extension WebRTCTransport: RTCPeerConnectionDelegate {
  nonisolated func peerConnection(_ pc: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
  nonisolated func peerConnection(_ pc: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
  nonisolated func peerConnection(_ pc: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
  nonisolated func peerConnectionShouldNegotiate(_ pc: RTCPeerConnection) {}
  nonisolated func peerConnection(_ pc: RTCPeerConnection, didChange newState: RTCIceConnectionState) {}
  nonisolated func peerConnection(_ pc: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
  nonisolated func peerConnection(_ pc: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
  nonisolated func peerConnection(_ pc: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}

  nonisolated func peerConnection(_ pc: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
    let json: JSONValue = [
      "candidate": .string(candidate.sdp), "sdpMid": candidate.sdpMid.map { .string($0) } ?? .null,
      "sdpMLineIndex": .int(Int64(candidate.sdpMLineIndex)),
    ]
    Task { @MainActor in self.onLocalCandidate?(json) }
  }

  nonisolated func peerConnection(_ pc: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
    let name: String
    switch newState {
    case .new: name = "new"
    case .connecting: name = "checking"
    case .connected: name = "connected"
    case .disconnected: name = "disconnected"
    case .failed: name = "failed"
    case .closed: name = "closed"
    @unknown default: name = "new"
    }
    Task { @MainActor in self.onConnectionState?(name) }
  }

  nonisolated func peerConnection(
    _ pc: RTCPeerConnection, didAdd rtpReceiver: RTCRtpReceiver, streams mediaStreams: [RTCMediaStream]
  ) {
    guard let track = rtpReceiver.track as? RTCVideoTrack else { return }
    nonisolated(unsafe) let t = track
    Task { @MainActor in self.onVideoTrack?(t) }
  }
}

extension WebRTCTransport: RTCDataChannelDelegate {
  nonisolated func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {}

  nonisolated func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
    let label = dataChannel.label
    let data = buffer.data
    if buffer.isBinary {
      Task { @MainActor in self.onChannelData?(label, data) }
    } else if let text = String(data: data, encoding: .utf8) {
      Task { @MainActor in self.onChannelText?(label, text) }
    }
  }
}
