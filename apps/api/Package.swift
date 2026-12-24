// swift-tools-version:6.3
import PackageDescription

let settings: [SwiftSetting] = [
  .enableUpcomingFeature("NonisolatedNonsendingByDefault"),
  .enableUpcomingFeature("InternalImportsByDefault"),
]

// Embedded Swift keeps the Unicode tables that strings need in a separate library.
let linker: [LinkerSetting] = [.linkedLibrary("swiftUnicodeDataTables")]

let package = Package(
  name: "notification-service",
  platforms: [.macOS(.v15)],
  products: [
    .executable(name: "NotificationRelay", targets: ["NotificationRelay"]),
    .executable(name: "TestRelay", targets: ["TestRelay"]),
  ],
  dependencies: [
    .package(url: "https://github.com/swiftwasm/JavaScriptKit.git", branch: "main"),
    .package(url: "https://github.com/zunda-pixel/swift-webcrypto.git", from: "0.2.0"),
    // No tagged version has D1. A version cannot be tagged until JavaScriptKit releases what its main branch has.
    .package(
      url: "https://github.com/zunda-pixel/swift-cloudflare-workers.git",
      revision: "17d510fb503d368a0a06413d19dc1600b344f153"),
    // SwiftPM accepts it only by revision, because it pins a fork of swift-asn1. The trait selects
    // Web Crypto instead of swift-crypto, which is the default.
    .package(
      url: "https://github.com/zunda-pixel/appattest-swift.git",
      revision: "9b66e0cd560ca48a28fbc0bee6b39d14105d3e3d", traits: ["WebCrypto"]),
    // Without its default trait it has no dependencies, such as jwt-kit and swift-crypto.
    .package(
      url: "https://github.com/zunda-pixel/devicecheckkit.git",
      revision: "872e73df9948ae6f1cbd9b9ba5712cf6cb9382ca", traits: []),
  ],
  targets: [
    .target(
      name: "RelayCore",
      dependencies: [
        .product(name: "JavaScriptKit", package: "JavaScriptKit"),
        .product(name: "WebCrypto", package: "swift-webcrypto"),
        .product(name: "AppAttest", package: "appattest-swift"),
        .product(name: "DeviceCheckKit", package: "devicecheckkit"),
        .product(name: "CloudflareWorkers", package: "swift-cloudflare-workers"),
      ],
      swiftSettings: settings
    ),
    .executableTarget(
      name: "NotificationRelay",
      dependencies: [
        .target(name: "RelayCore"),
        .product(name: "CloudflareWorkers", package: "swift-cloudflare-workers"),
      ],
      swiftSettings: settings,
      linkerSettings: linker),
    // Lets tests decide what happens to a push and which App Attest roots to trust. A separate product keeps
    // this out of the deployed Wasm.
    .executableTarget(
      name: "TestRelay",
      dependencies: [
        .target(name: "RelayCore"),
        .product(name: "AppAttest", package: "appattest-swift"),
        .product(name: "CloudflareWorkers", package: "swift-cloudflare-workers"),
      ],
      swiftSettings: settings,
      linkerSettings: linker),
  ]
)
