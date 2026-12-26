#!/bin/sh
# Builds the probe app: android/app/build/outputs/apk/release/app-release.apk (package me.hans00.uniqlaw.spike,
# so it installs next to the real app, never over it). Needs a JDK 17+ and the Android SDK (ANDROID_HOME).
# Gradle's, Expo's and Android's own files go under ../../work, not the home directory.
set -eu
cd "$(dirname "$0")"
work=$(cd ../.. && pwd)/work
mkdir -p "$work/home"
export EXPO_NO_TELEMETRY=1 NODE_ENV=production CI=1 HOME="$work/home" GRADLE_USER_HOME="$work/gradle" BUN_INSTALL_CACHE_DIR="$work/bun-cache"
bun install --frozen-lockfile
./node_modules/.bin/expo prebuild --platform android --no-install --clean
(cd android && ./gradlew --no-daemon assembleRelease -PreactNativeArchitectures="${ABIS:-arm64-v8a}")
echo "android/app/build/outputs/apk/release/app-release.apk"
