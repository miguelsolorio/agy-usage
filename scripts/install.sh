#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WIDGET_SRC="$ROOT_DIR/sidecars/usage_monitor/widget/UsageWidget.swift"
WIDGET_BIN_DIR="$ROOT_DIR/sidecars/usage_monitor/bin"
WIDGET_BIN="$WIDGET_BIN_DIR/agy-usage-widget"
INSTALL_DIR="${HOME}/.gemini/config/plugins/agy-usage"

echo "==> Building native macOS floating HUD widget..."
if [[ "$(uname -s)" == "Darwin" ]]; then
  mkdir -p "$WIDGET_BIN_DIR"
  swiftc -O \
    -framework AppKit -framework CoreGraphics -framework Foundation \
    "$WIDGET_SRC" -o "$WIDGET_BIN"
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
  --exclude 'scripts' \
  "$ROOT_DIR/" "$INSTALL_DIR/"

if command -v agy >/dev/null 2>&1; then
  echo "==> Validating plugin manifest & structure..."
  agy plugin validate "$INSTALL_DIR"
fi

echo "==> Done! Installed agy-usage at $INSTALL_DIR"
