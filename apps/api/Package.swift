// swift-tools-version:6.3
import PackageDescription

let settings: [SwiftSetting] = [
  .enableUpcomingFeature("NonisolatedNonsendingByDefault"),
  .enableUpcomingFeature("InternalImportsByDefault"),
]

let package = Package(
  name: "notification-service",
  platforms: [.macOS(.v15)],
  products: [
    .executable(name: "NotificationRelay", targets: ["NotificationRelay"])
  ],
  dependencies: [
    .package(url: "https://github.com/swiftwasm/JavaScriptKit.git", branch: "main"),
    .package(url: "https://github.com/zunda-pixel/swift-webcrypto.git", from: "0.2.0"),
    // No tagged version has D1. A version cannot be tagged until JavaScriptKit releases what its main branch has.
    .package(
      url: "https://github.com/zunda-pixel/swift-cloudflare-workers.git",
      revision: "ed639a7c9c6a4c4ec3b279b5cf07626608a088c0"),
  ],
  targets: [
    .target(
      name: "RelayCore",
      dependencies: [
        .product(name: "JavaScriptKit", package: "JavaScriptKit"),
        .product(name: "WebCrypto", package: "swift-webcrypto"),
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
      // Embedded Swift keeps the Unicode tables that strings need in a separate library.
      linkerSettings: [.linkedLibrary("swiftUnicodeDataTables")]),
  ]
)
