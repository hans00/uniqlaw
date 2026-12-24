#!/bin/sh
# Builds the Android app: dist/uniqlaw.apk. Needs a JDK 17+ and the Android SDK (ANDROID_HOME).
# ABIS=arm64-v8a,x86_64 picks the processors (default: arm64-v8a, what phones have).
set -eu
cd "$(dirname "$0")/.."
export EXPO_NO_TELEMETRY=1 NODE_ENV=production
bun install --frozen-lockfile
bunx expo prebuild --platform android --no-install --clean
(cd android && ./gradlew assembleRelease -PreactNativeArchitectures="${ABIS:-arm64-v8a}")
mkdir -p dist
cp android/app/build/outputs/apk/release/app-release.apk dist/uniqlaw.apk
echo "dist/uniqlaw.apk"
