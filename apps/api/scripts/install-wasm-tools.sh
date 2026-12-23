#!/bin/sh
# Installs the Wasm SDK for Swift and Binaryen in the Swift container of GitHub Actions.
set -eu
cd "$(mktemp -d)"
apt-get update
apt-get install -y --no-install-recommends curl
# Download separately because `swift sdk install <URL>` crashes intermittently on Linux.
sdk="swift-6.4.4-RELEASE_wasm.artifactbundle.tar.gz"
curl -fsSLO "https://download.swift.org/swift-6.4.4-release/wasm-sdk/swift-6.4.4-RELEASE/$sdk"
echo "01e9c7af493f398d545050d5279901fff0fd9f3d0bd2fb345fd5ea862063a734  $sdk" | sha256sum -c
swift sdk install "$sdk"
binaryen="binaryen-version_134.a-x86_64-linux.tar.gz"
curl -fsSLO "https://github.com/WebAssembly/binaryen/releases/download/version_134.a/$binaryen"
echo "1d36402f83ccef82f7d53ed5cc4a1f55b73b4e9e141e469397cdcdc33d46f6dd  $binaryen" | sha256sum -c
tar -xzf "$binaryen" -C /opt
rm "$sdk" "$binaryen"
echo "/opt/binaryen-version_134.a/bin" >> "$GITHUB_PATH"
