#!/bin/sh
# Збирає й заливає прошивку.
#   ./flash.sh                         — по Wi-Fi (Mac у тій самій мережі), на power-detector.local
#   ./flash.sh 192.168.1.50            — по Wi-Fi на конкретну IP-адресу
#   ./flash.sh /dev/cu.wchusbserial210 — кабелем (потрібно, якщо змінилась розмітка флешу)
# Пароль OTA береться з secrets.h.
set -eu
cd "$(dirname "$0")"

# no_fs: два слоти по 2 МБ під прошивку (файлова система не потрібна). Розмітку змінює лише прошивка кабелем.
FQBN="esp32:esp32:esp32c3:PartitionScheme=no_fs"
TARGET="${1:-power-detector.local}"

arduino-cli compile --fqbn "$FQBN" --output-dir build . | grep -E "Sketch uses|Global variables"

case "$TARGET" in
  /dev/*)
    arduino-cli upload --fqbn "$FQBN" -p "$TARGET" --input-dir build .
    ;;
  *)
    PASSWORD=$(sed -n 's/^#define OTA_PASSWORD "\(.*\)"$/\1/p' secrets.h)
    ESPOTA=$(ls -d "$HOME"/Library/Arduino15/packages/esp32/hardware/esp32/*/tools/espota.py | tail -1)
    # Явно в IPv4: mDNS на macOS може віддати IPv6-адресу, а espota працює з IPv4
    case "$TARGET" in
      *.local) IP=$(dscacheutil -q host -a name "$TARGET" | awk '/^ip_address/ {print $2; exit}') ;;
      *) IP="$TARGET" ;;
    esac
    [ -n "$IP" ] || { echo "Не знайшов $TARGET у мережі. Плата увімкнена й у тій самій Wi-Fi?" >&2; exit 1; }
    echo "OTA → $TARGET ($IP)"
    python3 "$ESPOTA" -i "$IP" -a "$PASSWORD" -f build/power-detector.ino.bin
    ;;
esac
