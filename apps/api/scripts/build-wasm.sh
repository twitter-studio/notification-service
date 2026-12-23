#!/bin/sh
# Builds the Swift programs, which Git ignores. TestRelay is only for vitest.
set -eu
cd "$(dirname "$0")/.."
if [ -d "$HOME/.swiftly/bin" ]; then PATH="$HOME/.swiftly/bin:$PATH"; fi
# Without it the package plugin only warns, and the program is several times larger.
command -v wasm-opt >/dev/null || { echo "wasm-opt 134 (Binaryen) is required" >&2; exit 1; }

build() {
  product=$1 destination=$2
  swift package --only-use-versions-from-resolved-file --swift-sdk swift-6.4.4-RELEASE_wasm-embedded \
    js --product "$product" -c release
  output=.build/plugins/PackageToJS/outputs/Package
  rm -rf "$destination"
  mkdir -p "$destination"
  cp "$output/instantiate.js" "$output/runtime.js" "$output/$product.wasm" "$destination/"
}

build NotificationRelay src/swift/generated
build TestRelay test-swift/generated
