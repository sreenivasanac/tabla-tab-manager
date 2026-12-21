#!/bin/bash
# Build, bundle, sign and install "Tabla Companion.app", and register it as the Native Messaging
# host for the Tabla extension in Comet, Google Chrome and Brave.
#
#   packaging/package_app.sh            build and install to /Applications
#   packaging/package_app.sh --launch   …and start the app
#   APP_DIR=/some/folder packaging/package_app.sh --no-manifests   build elsewhere, touch no browser (tests)
#   SIGN_IDENTITY=- packaging/package_app.sh                       sign ad hoc even when a certificate exists
#
# Signing, first match wins:
#   1. a "Developer ID Application" certificate, with the hardened runtime;
#   2. any other code-signing certificate in the login keychain (an "Apple Development" one, say),
#      without the hardened runtime: the signature still names the same signer on every rebuild,
#      so Keychain items stay readable without a prompt;
#   3. ad hoc: macOS may ask for the Keychain password the first time a rebuilt app reads a saved key.
# Each codesign call can raise a Keychain prompt until you click "Always Allow"; this script
# signs three items (the two helpers, then the app).
#
# Keep APP_NAME, BUNDLE_ID and VERSION in step with packages/tabla-swift/Sources/TablaCore/Constants.swift and packaging/Info.plist.
set -euo pipefail

APP_NAME="Tabla Companion"
BUNDLE_ID="com.pragnyalabs.tabla"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$REPO/../.." && pwd)"
APP="${APP_DIR:-/Applications}/$APP_NAME.app"
LAUNCH=0; MANIFESTS=1
for arg in "$@"; do
    case "$arg" in
        --launch) LAUNCH=1 ;;
        --no-manifests) MANIFESTS=0 ;;
        *) echo "Unknown option: $arg" >&2; exit 2 ;;
    esac
done

# The extension id Chrome derives from the public key in the extension's manifest: the first 16
# bytes of the SHA-256 of the DER key, written with the letters a to p. Computed from the source so
# a changed key can never leave a stale id in the host manifests.
KEY="$(sed -n "s/^const MANIFEST_KEY = '\(.*\)';$/\1/p" "$ROOT/apps/extension/wxt.config.ts")"
[ -n "$KEY" ] || { echo "MANIFEST_KEY not found in apps/extension/wxt.config.ts" >&2; exit 1; }
EXT_ID="$(printf '%s' "$KEY" | base64 -D | shasum -a 256 | cut -c1-32 | tr '0-9a-f' 'a-p')"
EXPECTED="$(sed -n 's/.*pinnedExtensionId = "\(.*\)"/\1/p' "$ROOT/packages/tabla-swift/Sources/TablaCore/Constants.swift")"
[ "$EXT_ID" = "$EXPECTED" ] || { echo "Extension id $EXT_ID does not match TablaCore's $EXPECTED" >&2; exit 1; }
echo "==> Extension id $EXT_ID"

echo "==> Building (release)"
cd "$REPO"
swift build -c release --product TablaCompanion
swift build -c release --product tabla-bridge
swift build -c release --product tabla-mcp
BUILD="$(swift build -c release --show-bin-path)"

# A copy running from the bundle about to be replaced holds its files; stop that one. A copy
# running from anywhere else (the installed app while a test builds elsewhere) is left alone.
for PID in $(pgrep -x TablaCompanion 2>/dev/null || true); do
    if [ "$(ps -o comm= -p "$PID" 2>/dev/null)" = "$APP/Contents/MacOS/TablaCompanion" ]; then kill "$PID" 2>/dev/null || true; fi
done

echo "==> Assembling $APP"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
for BIN in TablaCompanion tabla-bridge tabla-mcp; do cp "$BUILD/$BIN" "$APP/Contents/MacOS/$BIN"; done
cp "$REPO/packaging/Info.plist" "$APP/Contents/Info.plist"

# The shipped binaries carry no way to approve an MCP change other than the approval window.
for BIN in TablaCompanion tabla-bridge tabla-mcp; do
    if strings "$APP/Contents/MacOS/$BIN" | grep -qiE 'confirmToken|AUTO_APPROVE|autoApprove'; then echo "$BIN contains an approval bypass" >&2; exit 1; fi
done

echo "==> Signing (inside out)"
IDENTITIES="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(.*\)".*/\1/p')"
IDENTITY="${SIGN_IDENTITY:-$(printf '%s\n' "$IDENTITIES" | grep '^Developer ID Application: ' | head -1 || true)}"
[ -n "$IDENTITY" ] || IDENTITY="$(printf '%s\n' "$IDENTITIES" | sed -n '/./{p;q;}')"
case "$IDENTITY" in
    "Developer ID Application: "*)
        echo "    with $IDENTITY, hardened runtime"
        FLAGS=(--force --options runtime --timestamp --sign "$IDENTITY") ;;
    ""|"-") IDENTITY="" ;;
    *)
        echo "    with $IDENTITY (no Developer ID Application certificate found; no hardened runtime)"
        FLAGS=(--force --sign "$IDENTITY") ;;
esac
if [ -z "$IDENTITY" ]; then
    echo "    WARNING: signing ad hoc (no code-signing certificate found, or SIGN_IDENTITY=-)."
    echo "    macOS may ask for your Keychain password when a rebuilt app first reads a saved key."
    FLAGS=(--force --sign -)
fi
codesign "${FLAGS[@]}" --identifier "$BUNDLE_ID.bridge" "$APP/Contents/MacOS/tabla-bridge"
codesign "${FLAGS[@]}" --identifier "$BUNDLE_ID.mcp" "$APP/Contents/MacOS/tabla-mcp"
codesign "${FLAGS[@]}" --identifier "$BUNDLE_ID" "$APP"
codesign --verify --deep --strict "$APP"
echo "    signature verified"

if [ "$MANIFESTS" = "1" ]; then
    echo "==> Installing Native Messaging host manifests"
    for BROWSER_DIR in "Comet" "Google/Chrome" "BraveSoftware/Brave-Browser"; do
        BASE="$HOME/Library/Application Support/$BROWSER_DIR"
        [ -d "$BASE" ] || { echo "    $BROWSER_DIR is not installed; skipped"; continue; }
        mkdir -p "$BASE/NativeMessagingHosts"
        cat > "$BASE/NativeMessagingHosts/$BUNDLE_ID.json" <<JSON
{
  "name": "$BUNDLE_ID",
  "description": "Tabla Companion native messaging host",
  "path": "$APP/Contents/MacOS/tabla-bridge",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
JSON
        echo "    $BASE/NativeMessagingHosts/$BUNDLE_ID.json"
    done
fi

echo "==> To let Claude Code use Tabla, run:"
echo "    claude mcp add tabla -- \"$APP/Contents/MacOS/tabla-mcp\""

if [ "$LAUNCH" = "1" ]; then
    echo "==> Launching"
    open "$APP"
fi
echo "==> Done."
