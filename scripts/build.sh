#!/usr/bin/env bash
# Build the deliverables into build/.
# Usage: scripts/build.sh [all|plugin|win|extension|docs]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/build"
if [ -z "${npm_config_cache:-}" ]; then
  export npm_config_cache="$ROOT/.npm-cache"
fi
mkdir -p "$OUT"
target="${1:-all}"

log() { printf '\n=== %s ===\n' "$*"; }

# Use the repo-local toolchain when present (development sandboxes), otherwise
# rely on a .NET SDK 10 in PATH.
dotnet_bin() {
  if [ -x "$ROOT/.tools/dotnet/dotnet" ]; then
    export DOTNET_ROOT="$ROOT/.tools/dotnet"
    export PATH="$DOTNET_ROOT:$PATH"
    export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
    export DOTNET_CLI_HOME="$ROOT/.tools/dotnet-home"
    export NUGET_PACKAGES="$ROOT/.tools/nuget-packages"
    export TMPDIR="$ROOT/.tmp/tmp" XDG_RUNTIME_DIR="$ROOT/.tmp/runtime"
    export DOTNET_BUNDLE_EXTRACT_BASE_DIR="$ROOT/.tmp/bundle"
    mkdir -p "$TMPDIR" "$DOTNET_BUNDLE_EXTRACT_BASE_DIR" "$DOTNET_CLI_HOME" "$NUGET_PACKAGES" "$XDG_RUNTIME_DIR"
    chmod 700 "$XDG_RUNTIME_DIR" 2>/dev/null || true
    printf '%s' "$DOTNET_ROOT/dotnet"
    return
  fi
  local found
  found="$(command -v dotnet || true)"
  if [ -z "$found" ]; then
    echo "error: .NET SDK 10 not found. Install it or set PATH, or keep a local SDK in .tools/dotnet." >&2
    exit 1
  fi
  printf '%s' "$found"
}

build_plugin() {
  log "DSH plugin"
  local src="$ROOT/host-plugin"
  ( cd "$src" && node --test test/ )
  ( cd "$src" && npm pack --pack-destination "$OUT" >/dev/null )
  rm -rf "$OUT/dsh-remote-nodes-plugin"
  mkdir -p "$OUT/dsh-remote-nodes-plugin"
  cp -r "$src/package.json" "$src/cordis.patch.yml" "$src/index.js" "$src/client.js" \
    "$src/README.md" "$src/lib" "$src/skills" "$src/locale" "$src/docs" "$src/icon.svg" \
    "$OUT/dsh-remote-nodes-plugin/"
  ( cd "$OUT" && rm -f dsh-remote-nodes-plugin.zip && python3 - <<'PY'
import os
import zipfile

root = os.path.abspath('dsh-remote-nodes-plugin')
with zipfile.ZipFile('dsh-remote-nodes-plugin.zip', 'w', zipfile.ZIP_DEFLATED) as archive:
    for dirpath, _dirnames, filenames in os.walk(root):
        for name in filenames:
            full = os.path.join(dirpath, name)
            archive.write(full, os.path.relpath(full, root))
PY
  )
  echo "plugin artifacts: $OUT/dsh-remote-nodes-*.tgz, $OUT/dsh-remote-nodes-plugin.zip"
}

build_win() {
  local dotnet
  dotnet="$(dotnet_bin)"
  log "Windows node app"
  local proj="$ROOT/windows-node/src/DshRemoteNode"
  "$dotnet" publish "$proj" -c Release -r win-x64 --self-contained true \
    -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true \
    -p:EnableCompressionInSingleFile=true -p:DebugType=None -p:DebugSymbols=false
  local pub="$proj/bin/Release/net10.0-windows/win-x64/publish"
  cp "$pub/DshRemoteNode.exe" "$OUT/DshRemoteNode.exe"
  log "Windows installer"
  local setup="$ROOT/windows-node/src/DshRemoteNodeSetup"
  "$dotnet" publish "$setup" -c Release -r win-x64 --self-contained true \
    -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true \
    -p:EnableCompressionInSingleFile=true -p:DebugType=None -p:DebugSymbols=false \
    -p:AppExePath="$OUT/DshRemoteNode.exe"
  cp "$setup/bin/Release/net10.0-windows/win-x64/publish/DshRemoteNodeSetup.exe" "$OUT/DshRemoteNodeSetup.exe"
  ls -la "$OUT/DshRemoteNode.exe" "$OUT/DshRemoteNodeSetup.exe"
}

build_extension() {
  log "Chrome extension"
  local src="$ROOT/chrome-extension"
  ( cd "$src" && node scripts/make-icons.mjs >/dev/null )
  ( cd "$src" && node --test test/unit/ )
  rm -f "$OUT/dsh-browser-bridge.zip"
  ( cd "$ROOT" && python3 - <<'PY'
import os
import zipfile

root = os.path.abspath('chrome-extension')
skip_dirs = {'test', 'scripts', 'node_modules'}
skip_files = {'package.json', 'package-lock.json', 'test-override.json', 'bridge-config.json'}
with zipfile.ZipFile('build/dsh-browser-bridge.zip', 'w', zipfile.ZIP_DEFLATED) as archive:
    for dirpath, dirnames, filenames in os.walk(root):
        rel = os.path.relpath(dirpath, root)
        if rel == '.':
            dirnames[:] = [d for d in dirnames if d not in skip_dirs]
        for name in filenames:
            if rel == '.' and name in skip_files:
                continue
            full = os.path.join(dirpath, name)
            archive.write(full, os.path.relpath(full, root))
PY
  )
  rm -rf "$OUT/dsh-browser-bridge"
  mkdir -p "$OUT/dsh-browser-bridge"
  ( cd "$src" && tar -cf - --exclude=test --exclude=scripts --exclude=node_modules \
      --exclude=test-override.json --exclude=bridge-config.json --exclude=package.json . ) \
    | tar -xf - -C "$OUT/dsh-browser-bridge"
  log "signed CRX"
  ( cd "$ROOT" && node scripts/make-crx.mjs )
  echo "extension artifacts: $OUT/dsh-browser-bridge.zip, $OUT/dsh-browser-bridge.crx, $OUT/dsh-browser-bridge/"
}

copy_docs() {
  log "docs"
  mkdir -p "$OUT/docs"
  cp "$ROOT/README.md" "$ROOT/LICENSE" "$OUT/"
  cp "$ROOT/docs/design.md" "$ROOT/docs/protocol.md" "$OUT/docs/"
  # Remove documents produced by the old flat layout.
  rm -f "$OUT/PROTOCOL.md" "$OUT/SECURITY.md" "$OUT/CONTRIBUTING.md" \
    "$OUT/install.md" "$OUT/crx.md" "$OUT/architecture.md" "$OUT/testing.md"
}

case "$target" in
  all) build_plugin; build_win; build_extension; copy_docs ;;
  plugin) build_plugin ;;
  win) build_win ;;
  extension) build_extension ;;
  docs) copy_docs ;;
  *) echo "usage: $0 [all|plugin|win|extension|docs]" >&2; exit 2 ;;
esac
log "done -> $OUT"
