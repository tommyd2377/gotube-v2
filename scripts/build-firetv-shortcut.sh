#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SHORTCUT_DIR="$ROOT_DIR/apps/firetv-shortcut"
RESOURCE_DIR="$ROOT_DIR/apps/firetv/src/main/res"
BUILD_DIR="$ROOT_DIR/apps/firetv/build/shortcut"
ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/Library/Android/sdk}}"
ANDROID_PLATFORM="${ANDROID_PLATFORM:-$(find "$ANDROID_SDK_ROOT/platforms" -maxdepth 1 -type d -name 'android-*' | sort | tail -1 | xargs basename)}"
ANDROID_BUILD_TOOLS_VERSION="${ANDROID_BUILD_TOOLS_VERSION:-$(find "$ANDROID_SDK_ROOT/build-tools" -maxdepth 1 -type d | sort | tail -1 | xargs basename)}"
BUILD_TOOLS="$ANDROID_SDK_ROOT/build-tools/$ANDROID_BUILD_TOOLS_VERSION"
ANDROID_JAR="$ANDROID_SDK_ROOT/platforms/$ANDROID_PLATFORM/android.jar"
DEBUG_KEYSTORE="${DEBUG_KEYSTORE:-$HOME/.android/debug.keystore}"

mkdir -p "$BUILD_DIR/resources" "$BUILD_DIR/classes" "$BUILD_DIR/dex" "$BUILD_DIR/generated"
"$BUILD_TOOLS/aapt2" compile -o "$BUILD_DIR/resources" "$SHORTCUT_DIR/res/drawable-nodpi/gotube_launcher_blended.png"
for density in mdpi hdpi xhdpi xxhdpi xxxhdpi; do
  "$BUILD_TOOLS/aapt2" compile -o "$BUILD_DIR/resources" "$RESOURCE_DIR/drawable-$density/gotube_leanback_banner.png"
done
"$BUILD_TOOLS/aapt2" link -o "$BUILD_DIR/unsigned.apk" -I "$ANDROID_JAR" \
  --manifest "$SHORTCUT_DIR/AndroidManifest.xml" -R "$BUILD_DIR/resources/"*.flat \
  --java "$BUILD_DIR/generated" --min-sdk-version 22 --target-sdk-version 34
javac -source 8 -target 8 -bootclasspath "$ANDROID_JAR" -d "$BUILD_DIR/classes" \
  "$SHORTCUT_DIR/src/me/thomasdevito/gotube/shortcut/LauncherActivity.java"
"$BUILD_TOOLS/d8" --lib "$ANDROID_JAR" --min-api 22 --output "$BUILD_DIR/dex" \
  "$BUILD_DIR/classes/me/thomasdevito/gotube/shortcut/LauncherActivity.class"
cp "$BUILD_DIR/unsigned.apk" "$BUILD_DIR/unaligned.apk"
(cd "$BUILD_DIR/dex" && zip -q -u "$BUILD_DIR/unaligned.apk" classes.dex)
"$BUILD_TOOLS/zipalign" -f 4 "$BUILD_DIR/unaligned.apk" "$BUILD_DIR/aligned.apk"
"$BUILD_TOOLS/apksigner" sign --ks "$DEBUG_KEYSTORE" --ks-key-alias androiddebugkey \
  --ks-pass pass:android --key-pass pass:android \
  --out "$BUILD_DIR/gotube-shortcut.apk" "$BUILD_DIR/aligned.apk"
"$BUILD_TOOLS/apksigner" verify "$BUILD_DIR/gotube-shortcut.apk"
echo "Built $BUILD_DIR/gotube-shortcut.apk"
