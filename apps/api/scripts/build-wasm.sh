#!/bin/sh
# Builds the Swift program into src/swift/generated, which Git ignores.
set -eu
cd "$(dirname "$0")/.."
if [ -d "$HOME/.swiftly/bin" ]; then PATH="$HOME/.swiftly/bin:$PATH"; fi
# Without it the package plugin only warns, and the program is several times larger.
command -v wasm-opt >/dev/null || { echo "wasm-opt 134 (Binaryen) is required" >&2; exit 1; }
swift package --only-use-versions-from-resolved-file --swift-sdk swift-6.4.4-RELEASE_wasm-embedded \
  js --product NotificationRelay -c release
output=.build/plugins/PackageToJS/outputs/Package
rm -rf src/swift/generated
mkdir -p src/swift/generated
cp "$output/instantiate.js" "$output/runtime.js" "$output/NotificationRelay.wasm" src/swift/generated/
