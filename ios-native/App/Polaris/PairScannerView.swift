import PolarisCore
import SwiftUI
import VisionKit

/// Scans the QR code the host shows under 「添加手机」 (`polaris-pair://<ip>:<port>/<code>`).
/// The system Camera app also opens these links straight into Polaris (URL scheme in project.yml).
struct PairScannerSheet: View {
  var onLink: (PairLink) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var hint = "对准电脑上 设置 → 组网与连接 里的配对二维码"

  var body: some View {
    ZStack(alignment: .bottom) {
      if DataScannerViewController.isSupported && DataScannerViewController.isAvailable {
        QRScanner { text in
          if let link = PairLink.parse(text), !link.host.isEmpty {
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            onLink(link)
            dismiss()
          } else {
            hint = "这不是 Polaris 的配对码"
          }
        }
        .ignoresSafeArea()
      } else {
        ContentUnavailableView(
          "无法使用相机", systemImage: "camera.badge.ellipsis",
          description: Text("请在设置里允许 Polaris 使用相机，或手动输入地址和配对码。"))
      }

      VStack(spacing: 14) {
        Text(hint)
          .font(.callout.weight(.medium))
          .padding(.horizontal, 16)
          .padding(.vertical, 10)
          .glassEffect(.regular, in: .capsule)
        Button("取消") { dismiss() }
          .buttonStyle(.glass)
      }
      .padding(.bottom, 28)
    }
    .preferredColorScheme(.dark)
  }
}

private struct QRScanner: UIViewControllerRepresentable {
  var onCode: (String) -> Void

  func makeUIViewController(context: Context) -> DataScannerViewController {
    let vc = DataScannerViewController(
      recognizedDataTypes: [.barcode(symbologies: [.qr])], qualityLevel: .balanced,
      recognizesMultipleItems: false, isHighFrameRateTrackingEnabled: false, isHighlightingEnabled: true)
    vc.delegate = context.coordinator
    try? vc.startScanning()
    return vc
  }

  func updateUIViewController(_ vc: DataScannerViewController, context: Context) {}

  static func dismantleUIViewController(_ vc: DataScannerViewController, coordinator: Coordinator) {
    vc.stopScanning()
  }

  func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode) }

  final class Coordinator: NSObject, DataScannerViewControllerDelegate {
    let onCode: (String) -> Void
    private var last = ""
    init(onCode: @escaping (String) -> Void) { self.onCode = onCode }

    func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
      for case .barcode(let code) in items {
        guard let text = code.payloadStringValue, text != last else { continue }
        last = text
        onCode(text)
      }
    }
  }
}
