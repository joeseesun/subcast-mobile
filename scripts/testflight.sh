#!/usr/bin/env bash
# Builds the iOS store edition, uploads it to TestFlight, and distributes to both 内部测试 and 公开测试.
#   scripts/testflight.sh <build-number> [whats-new-zh] [whats-new-en]
# Set SKIP_EXTERNAL=1 to skip submitting to the external 公开测试 group.
# Needs ~/.appstoreconnect/subcast.env (ASC_KEY_ID, ASC_ISSUER_ID, ASC_PROFILE_UUID), the key at
# ~/.appstoreconnect/private_keys/AuthKey_<ASC_KEY_ID>.p8, and an Apple Distribution certificate in the keychain.
# Nothing secret lives in the repo.
set -euo pipefail
BUILD="${1:?usage: scripts/testflight.sh <build-number> [whats-new-zh] [whats-new-en]}"
WHATS_NEW_ZH="${2:-}"
WHATS_NEW_EN="${3:-}"
source "$HOME/.appstoreconnect/subcast.env"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APPLE_PROJECT="$ROOT/src-tauri/gen/apple"
ARCHIVE="$APPLE_PROJECT/build/subcast-mobile_iOS.xcarchive"
OPTS="$(mktemp -t subcast-export).plist"
EXPORT_DIR="$(mktemp -d)"
# Keep CFBundleShortVersionString pinned to the open, approved TestFlight train (1.0.2; 1.0.0 is already live on the App Store) so external 公开测试 avoids Beta App Review.
TESTFLIGHT_VERSION="${TESTFLIGHT_VERSION:-1.0.2}"
cd "$ROOT"
ORIG_VERSION=$(node -p 'require("./src-tauri/tauri.conf.json").version')
restore_version() {
  local status=$?
  rm -rf "$OPTS" "$EXPORT_DIR"
  node -e "const f='src-tauri/tauri.conf.json',c=require('./'+f);if(c.version!==process.argv[1]){c.version=process.argv[1];require('fs').writeFileSync(f,JSON.stringify(c,null,2)+'\n')}" "$ORIG_VERSION"
  if command -v xcodegen >/dev/null 2>&1; then
    xcodegen generate --spec "$APPLE_PROJECT/project.yml" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap restore_version EXIT

node -e "const f='src-tauri/tauri.conf.json',c=require('./'+f);c.version=process.argv[1];c.bundle.iOS.bundleVersion=process.argv[2];require('fs').writeFileSync(f,JSON.stringify(c,null,2)+'\n')" "$TESTFLIGHT_VERSION" "$BUILD"
# The store edition: YouTube only through YouTube's own player, never downloaded (see src/lib/edition.ts).
xcodegen generate --spec "$APPLE_PROJECT/project-base.yml"
VITE_STORE=1 npx tauri ios build --archive-only --export-method app-store-connect --features store

ARCHIVE_PLIST="$ARCHIVE/Products/Applications/SubCast.app/Info.plist"
ACTUAL_VER=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$ARCHIVE_PLIST")
ACTUAL_BUILD=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$ARCHIVE_PLIST")
if [[ "$ACTUAL_VER" != "$TESTFLIGHT_VERSION" || "$ACTUAL_BUILD" != "$BUILD" ]]; then
  echo "Refusing TestFlight upload: archive has version=$ACTUAL_VER build=$ACTUAL_BUILD, expected version=$TESTFLIGHT_VERSION build=$BUILD" >&2
  exit 1
fi

cat > "$OPTS" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>export</string>
  <key>teamID</key><string>BRCU3DPFH4</string>
  <key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>Apple Distribution</string>
  <key>provisioningProfiles</key><dict><key>ai.qiaomu.subcast.mobile</key><string>$ASC_PROFILE_UUID</string></dict>
  <key>uploadSymbols</key><true/>
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict></plist>
PLIST

xcodebuild -exportArchive -archivePath "$ARCHIVE" -exportOptionsPlist "$OPTS" -exportPath "$EXPORT_DIR"
xcrun altool --upload-package "$EXPORT_DIR/SubCast.ipa" \
  --api-key "$ASC_KEY_ID" \
  --api-issuer "$ASC_ISSUER_ID" \
  --p8-file-path "$HOME/.appstoreconnect/private_keys/AuthKey_$ASC_KEY_ID.p8" \
  --show-progress
echo "Uploaded build $BUILD. It reaches 内部测试 automatically once Apple finishes processing."
if [[ "${SKIP_EXTERNAL:-0}" != "1" ]]; then
  echo "Waiting for build $BUILD processing and submitting to external TestFlight (公开测试)..."
  TESTFLIGHT_VERSION="$TESTFLIGHT_VERSION" node "$ROOT/scripts/testflight-external.mjs" "$BUILD" "$WHATS_NEW_ZH" "$WHATS_NEW_EN"
fi
