#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WIDGET_SRC="$ROOT_DIR/sidecars/usage_monitor/widget/UsageWidget.swift"
WIDGET_BIN_DIR="$ROOT_DIR/sidecars/usage_monitor/bin"
WIDGET_BIN="$WIDGET_BIN_DIR/agy-usage-widget"
INSTALL_DIR="${HOME}/.gemini/config/plugins/agy-usage"

echo "==> Building native macOS floating HUD widget..."
if [[ "$(uname -s)" == "Darwin" ]]; then
  if ! command -v swiftc >/dev/null 2>&1; then
    echo "error: swiftc not found. Install Xcode Command Line Tools with: xcode-select --install" >&2
    exit 1
  fi
  mkdir -p "$WIDGET_BIN_DIR"
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT

  # Build a universal (arm64 + x86_64) binary when cross-compilation succeeds; fall back to host arch
  if command -v lipo >/dev/null 2>&1 && \
     swiftc -O -target arm64-apple-macos12.0 \
       -framework AppKit -framework CoreGraphics -framework Foundation \
       "$WIDGET_SRC" -o "$TMP_DIR/widget-arm64" 2>/dev/null && \
     swiftc -O -target x86_64-apple-macos12.0 \
       -framework AppKit -framework CoreGraphics -framework Foundation \
       "$WIDGET_SRC" -o "$TMP_DIR/widget-x86_64" 2>/dev/null; then
    lipo -create "$TMP_DIR/widget-arm64" "$TMP_DIR/widget-x86_64" -output "$WIDGET_BIN"
    echo "    Built universal binary (arm64 + x86_64)."
  else
    swiftc -O \
      -framework AppKit -framework CoreGraphics -framework Foundation \
      "$WIDGET_SRC" -o "$WIDGET_BIN"
    echo "    Built native host-architecture binary."
  fi
  chmod +x "$WIDGET_BIN"
  "$WIDGET_BIN" --check
else
  echo "    Skipping Swift HUD build (macOS only)."
fi

echo "==> Installing plugin to $INSTALL_DIR..."
mkdir -p "$INSTALL_DIR"
rsync -a --delete \
  --exclude '.git' \
  --exclude '.DS_Store' \
  --exclude '.gitignore' \
  --exclude 'README.md' \
  --exclude 'scripts' \
  --exclude 'assets/screenshots' \
  --exclude 'sidecars/usage_monitor/test' \
  "$ROOT_DIR/" "$INSTALL_DIR/"

if command -v agy >/dev/null 2>&1; then
  echo "==> Validating plugin manifest & structure..."
  agy plugin validate "$INSTALL_DIR"
fi

echo "==> Done! Installed agy-usage at $INSTALL_DIR"
