#!/bin/bash
# 本番ファームをビルドし、OTA 用に cloudflare/firmware-assets/ へ置く（ADR-027）。
#
#   firmware/release.sh            ビルドして配置する。続けて cloudflare/ で npm run deploy すると ESP32 が更新される
#   firmware/release.sh --usb PORT ビルド・配置のあと、USB でも書き込む（初回、または Wi-Fi 設定を変えた時）
#
# 置かれるファームには secrets.h の Wi-Fi パスワードと DEVICE_TOKEN が含まれる。git には入れない（.gitignore 済み）。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SKETCH="$ROOT/firmware/aircon_bridge"
OUT="$SKETCH/build/release"
ASSETS="$ROOT/cloudflare/firmware-assets"
FQBN="esp32:esp32:esp32:PartitionScheme=min_spiffs,UploadSpeed=115200"
CLI="${ARDUINO_CLI:-$(command -v arduino-cli || echo "/Applications/Arduino IDE.app/Contents/Resources/app/lib/backend/resources/arduino-cli")}"

"$CLI" compile --fqbn "$FQBN" --output-dir "$OUT" "$SKETCH"

BIN="$OUT/aircon_bridge.ino.bin"
SIZE=$(stat -f%z "$BIN" 2>/dev/null || stat -c%s "$BIN")
SHA=$(shasum -a 256 "$BIN" | cut -d' ' -f1)
# ESP32 が hello で名乗る識別子: イメージ末尾に付く SHA-256（32バイト）の先頭16桁
FW=$(tail -c 32 "$BIN" | xxd -p -c 32 | cut -c1-16)

mkdir -p "$ASSETS"
cp "$BIN" "$ASSETS/firmware.bin"
printf '{"fw":"%s","sha256":"%s","size":%s}\n' "$FW" "$SHA" "$SIZE" > "$ASSETS/manifest.json"
echo "release fw=$FW size=$SIZE sha256=$SHA"

if [ "${1:-}" = "--usb" ]; then
  "$CLI" upload -p "${2:?port を指定してください}" --fqbn "$FQBN" --input-dir "$OUT" "$SKETCH"
fi
