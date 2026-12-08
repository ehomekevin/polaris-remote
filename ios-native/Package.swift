// swift-tools-version: 6.2
import PackageDescription

// PolarisCore: the platform-independent half of the native iOS controller (D7 crypto, wire formats, input encoding).
// It builds and self-tests on macOS with only the Command Line Tools; the iOS app in App/ links it.
let package = Package(
  name: "PolarisNative",
  platforms: [.iOS(.v26), .macOS(.v26)],
  products: [
    .library(name: "PolarisCore", targets: ["PolarisCore"]),
  ],
  targets: [
    .target(name: "PolarisCore"),
    // `swift run polaris-selftest`: checks PolarisCore byte-for-byte against tests/fixtures/e2e-vectors.json.
    .executableTarget(name: "polaris-selftest", dependencies: ["PolarisCore"]),
    // `swift run polaris-probe ws://<host>:9446`: registers on a host's LAN hub and runs the D7 handshake.
    .executableTarget(name: "polaris-probe", dependencies: ["PolarisCore"]),
  ]
)
