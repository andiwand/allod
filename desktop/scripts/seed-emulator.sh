#!/bin/sh
# Puts the test files the ignored tests read onto an emulator (never a real phone):
#   desktop/scripts/seed-emulator.sh emulator-5554
#   cd desktop/src-tauri && ALLOD_TEST_PHONE=emulator-5554 cargo test -- --ignored
set -eu
serial="${1:?the emulator, e.g. emulator-5554}"
case "$serial" in emulator-*) ;; *) echo "only an emulator, not $serial" >&2; exit 1 ;; esac
adb="${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools/adb"
[ -x "$adb" ] || adb=adb
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
head -c 5000000 /dev/urandom >"$tmp/big.mp4"
head -c 1234 /dev/urandom >"$tmp/crypt"
head -c 300 /dev/urandom >"$tmp/main"
echo hi >"$tmp/photo.jpg"
wa=/sdcard/Android/media/com.whatsapp/WhatsApp
signal=/sdcard/SignalBackups/signal-backup-2026-12-21-10-00-00
"$adb" -s "$serial" shell mkdir -p "$wa/Databases" "'$wa/Media/WhatsApp Images'" /sdcard/DCIM/Camera "$signal/files/ab"
"$adb" -s "$serial" push "$tmp/crypt" "$wa/Databases/msgstore.db.crypt15"
"$adb" -s "$serial" push "$tmp/photo.jpg" "$wa/Media/WhatsApp Images/IMG-1.jpg"
"$adb" -s "$serial" push "$tmp/photo.jpg" "/sdcard/DCIM/Camera/my photo.jpg"
"$adb" -s "$serial" push "$tmp/big.mp4" /sdcard/DCIM/Camera/big.mp4
"$adb" -s "$serial" push "$tmp/main" "$signal/main"
