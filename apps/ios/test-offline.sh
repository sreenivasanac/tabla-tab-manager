#!/bin/bash
# Pass the UDID of a dedicated iPhone Simulator with no Tabla installation.
set -euo pipefail
cd "$(dirname "$0")/../.."
device=${1:?Pass a dedicated booted iPhone Simulator UDID}
if xcrun simctl get_app_container "$device" com.pragnyalabs.tabla.ios app >/dev/null 2>&1; then
  echo "Choose a Simulator without an existing Tabla library." >&2
  exit 1
fi
scratch=$(mktemp -d)
echo "Test artifacts in $scratch"
export PORT=18746 PUBLIC_BASE_URL=http://127.0.0.1:18746
export DATABASE_URL="sqlite://$scratch/library.db"
export TABLA_AUTH_TOKEN_HASH=$(printf local-integration-only | shasum -a 256 | cut -d' ' -f1)
start_server() {
  apps/sync-server/target/debug/tabla-sync-server >>"$scratch/server.log" 2>&1 &
  pid=$!
  curl -fsS --retry 8 --retry-connrefused --retry-delay 1 "$PUBLIC_BASE_URL/healthz" >/dev/null
  kill -0 "$pid"
}
stop_server() {
  if [[ -n "${pid:-}" ]]; then
    kill "$pid" || true
    wait "$pid" || true
    pid=
  fi
}
trap stop_server EXIT
stage() {
  xcodebuild -project apps/ios/TablaIOS.xcodeproj -scheme TablaApp \
    -destination "platform=iOS Simulator,id=$device" -parallel-testing-enabled NO \
    -derivedDataPath "$scratch/Build" CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM="" \
    TABLA_LOCAL_FLOW=1 "${2:-test-without-building}" "-only-testing:TablaUITests/Flow/test$1" \
    -resultBundlePath "$scratch/$1.xcresult" >"$scratch/$1.log" 2>&1 || {
      tail -40 "$scratch/$1.log"
      exit 1
    }
  grep "test$1.*passed" "$scratch/$1.log"
  xcrun xcresulttool export attachments --path "$scratch/$1.xcresult" --output-path "$scratch/$1" >/dev/null
}
cargo build --locked --manifest-path apps/sync-server/Cargo.toml
start_server
TABLA_TEST_PORT=$PORT swift test --package-path packages/tabla-swift --filter roundTrip
stage Connect test
bundle=$(xcrun simctl get_app_container "$device" com.pragnyalabs.tabla.ios app)
test "$(plutil -extract UIDeviceFamily json -o - "$bundle/Info.plist")" = '[1]'
plutil -extract CFBundleIcons.CFBundlePrimaryIcon.CFBundleIconName raw -o - "$bundle/Info.plist" | grep -qx AppIcon
xcrun simctl openurl "$device" "$PUBLIC_BASE_URL/healthz"
stage SafariReady
stop_server
if curl -fsS "$PUBLIC_BASE_URL/healthz" >/dev/null 2>&1; then exit 1; fi
stage OfflineShare
start_server
stage Reconnect
TABLA_VERIFY_PHONE=1 swift test --package-path packages/tabla-swift --filter verifyPhoneFromSecondDevice
stage Undo
stage Light
group=$(xcrun simctl get_app_container "$device" com.pragnyalabs.tabla.ios group.com.pragnyalabs.tabla)
umask 077
TABLA_SAFARI_LINK="$scratch/link" TABLA_UI_GROUP="$group" TABLA_VERIFY_PHONE=1 swift test --package-path packages/tabla-swift --filter verifyPhoneFromSecondDevice
test ! -e "$group/pending-share.json"
xcrun simctl openurl "$device" "$(cat "$scratch/link")" >/dev/null 2>&1
: > "$scratch/link"
stage ShareDelivery
test -f "$group/pending-share.json"
stage PreviewAndDesktop
# Xcode may reinstall the app between stages and change its container path.
group=$(xcrun simctl get_app_container "$device" com.pragnyalabs.tabla.ios group.com.pragnyalabs.tabla)
data=$(xcrun simctl get_app_container "$device" com.pragnyalabs.tabla.ios data)
test ! -e "$group/pending-share.json"
for file in "$data/Library/Application Support/phone.json" "$group/spaces-index.json"; do
  test -s "$file"
  if grep -q '#k=' "$file"; then
    echo "A share key reached the library or extension index." >&2
    exit 1
  else
    test "$?" -eq 1
  fi
done
TABLA_UI_GROUP="$group" TABLA_UI_LOCK=1 TABLA_VERIFY_PHONE=1 swift test --package-path packages/tabla-swift --filter verifyPhoneFromSecondDevice
stage LockedAndFailed
