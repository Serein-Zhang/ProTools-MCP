#!/bin/zsh
# Builds the native helpers the MCP server uses for what PTSL cannot reach:
#   build/self-responsible          launcher that gives a helper its own privacy identity
#   build/PTUIBridge.app            Accessibility bridge, compiled from native/ui-bridge/
#   build/PTHuiBridge               virtual HUI control surface over CoreMIDI
#
# native/ui-bridge/ is the source of the UI bridge. The ProTools-Deck Stream Deck plugin compiles
# the same Swift files from this repository into its own PTDirectBridge.app, and copies the command
# list from native/ui-bridge/commands.json. Same implementation, two bundles with different
# identifiers, so each has its own Accessibility grant.
#
# --test also compiles and runs the bridge's window-visibility unit test.
#
# Signing: with a local code-signing certificate the Accessibility grant survives
# rebuilds. Set PT_MCP_SIGN_KEYCHAIN, PT_MCP_SIGN_IDENTITY and PT_MCP_SIGN_PASSWORD_FILE,
# or leave them unset to sign ad hoc (the grant must then be renewed after every build).
set -euo pipefail
ROOT="${0:A:h}"
BRIDGE_SRC="$ROOT/ui-bridge"
OUT="$ROOT/build"
STAGE="$(mktemp -d /tmp/pt-mcp-native-build.XXXXXX)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$OUT" "$STAGE/modcache"

if [[ "${1:-}" == "--test" ]]; then
  xcrun swiftc -swift-version 5 -O -target arm64-apple-macosx13.0 -module-cache-path "$STAGE/modcache" \
    "$BRIDGE_SRC/WindowVisibility.swift" "$BRIDGE_SRC/tests/window-visibility/main.swift" -o "$STAGE/window-visibility-test"
  "$STAGE/window-visibility-test"
  xcrun swiftc -swift-version 5 -O -target arm64-apple-macosx13.0 -module-cache-path "$STAGE/modcache" \
    "$BRIDGE_SRC/WorkflowCore.swift" "$BRIDGE_SRC/ClipGainWorkflow.swift" "$BRIDGE_SRC/SendWorkflow.swift" \
    "$BRIDGE_SRC/PluginWorkflow.swift" "$BRIDGE_SRC/TrackStructureWorkflow.swift" "$BRIDGE_SRC/AtmosWorkflow.swift" \
    "$BRIDGE_SRC/tests/workflow/main.swift" -o "$STAGE/workflow-test"
  "$STAGE/workflow-test"
fi

KEYCHAIN="${PT_MCP_SIGN_KEYCHAIN:-}"
IDENTITY="${PT_MCP_SIGN_IDENTITY:--}"
if [[ -n "$KEYCHAIN" ]]; then
  [[ -n "${PT_MCP_SIGN_PASSWORD_FILE:-}" ]] && security unlock-keychain -p "$(cat "$PT_MCP_SIGN_PASSWORD_FILE")" "$KEYCHAIN"
fi
sign() {
  local target="$1" identifier="$2"
  if [[ -n "$KEYCHAIN" && "$IDENTITY" != "-" ]]; then
    codesign --force --keychain "$KEYCHAIN" --sign "$IDENTITY" --identifier "$identifier" "$target"
  else
    codesign --force --sign - --identifier "$identifier" "$target"
  fi
  codesign --verify --strict "$target"
}

xcrun clang -O2 -arch arm64 -mmacosx-version-min=13.0 "$ROOT/self-responsible.c" -o "$STAGE/self-responsible"
sign "$STAGE/self-responsible" com.serein.protools-mcp.self-responsible
cp "$STAGE/self-responsible" "$OUT/self-responsible"

APP="$STAGE/PTUIBridge.app"
mkdir -p "$APP/Contents/MacOS"
cat "$BRIDGE_SRC/WindowVisibility.swift" "$BRIDGE_SRC/WorkflowCore.swift" \
  "$BRIDGE_SRC/ClipGainWorkflow.swift" "$BRIDGE_SRC/SendWorkflow.swift" "$BRIDGE_SRC/PluginWorkflow.swift" \
  "$BRIDGE_SRC/TrackStructureWorkflow.swift" "$BRIDGE_SRC/AtmosWorkflow.swift" "$BRIDGE_SRC/WorkflowAX.swift" \
  "$BRIDGE_SRC/PTDirectBridge.swift" > "$STAGE/PTUIBridgeCombined.swift"
xcrun swiftc -swift-version 5 -D PT_EXPERIMENTAL_WORKFLOWS -O -target arm64-apple-macosx13.0 -module-cache-path "$STAGE/modcache" \
  -framework AppKit -framework ApplicationServices "$STAGE/PTUIBridgeCombined.swift" -o "$APP/Contents/MacOS/PTUIBridge"
cp "$ROOT/UIBridge-Info.plist" "$APP/Contents/Info.plist"
sign "$APP" com.serein.protools-mcp.uibridge
rm -rf "$OUT/PTUIBridge.app"
COPYFILE_DISABLE=1 cp -X -R "$APP" "$OUT/PTUIBridge.app"
find "$OUT/PTUIBridge.app" -name '._*' -delete 2>/dev/null || true

# Virtual HUI control surface: CoreMIDI only, no privacy permission involved.
xcrun swiftc -swift-version 5 -O -target arm64-apple-macosx13.0 -module-cache-path "$STAGE/modcache" \
  -framework CoreMIDI "$ROOT/hui-bridge/PTHuiBridge.swift" -o "$STAGE/PTHuiBridge" 2> "$STAGE/hui-warnings.txt" || { cat "$STAGE/hui-warnings.txt"; exit 1; }
sign "$STAGE/PTHuiBridge" com.serein.protools-mcp.huibridge
cp "$STAGE/PTHuiBridge" "$OUT/PTHuiBridge"

# The command list the helper implements, shipped beside it for the server to read at run time.
cp "$BRIDGE_SRC/commands.json" "$OUT/ui-catalog.json"

echo "built: $OUT/self-responsible"
echo "built: $OUT/PTUIBridge.app"
echo "built: $OUT/PTHuiBridge"
codesign -d -r- "$OUT/PTUIBridge.app" 2>&1 | tail -1
[[ "$IDENTITY" == "-" || -z "$KEYCHAIN" ]] && echo "note: signed ad hoc; the Accessibility grant will not survive a rebuild"
exit 0
