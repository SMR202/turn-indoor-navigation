#!/usr/bin/env bash
# Installs a release APK on the connected emulator, opens the demo venue through a turnapp:// link
# and fails when the app stops. Screenshots and the log go to smoke/.
set -euo pipefail
apk=$1
id=$2
mkdir -p smoke
adb install -r "$apk"
adb logcat -c
adb shell monkey -p "$id" -c android.intent.category.LAUNCHER 1 >/dev/null
sleep 20
adb exec-out screencap -p > smoke/start.png
adb shell am start -W -a android.intent.action.VIEW -d "turnapp://v/turn-demo-centre?anchor=entrance-qr" "$id"
sleep 25
adb exec-out screencap -p > smoke/venue.png
# The words on the screen. The dump fails while something moves, so it gets a few tries.
for _ in 1 2 3 4 5; do
  adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1 || true
  adb shell cat /sdcard/ui.xml > smoke/venue.xml 2>/dev/null || true
  grep -q 'text="[^"]' smoke/venue.xml && break
  sleep 3
done
echo "On screen:"
grep -oE '(text|content-desc)="[^"]+"' smoke/venue.xml | sort -u || true
adb logcat -d > smoke/log.txt
if grep -E "FATAL EXCEPTION|ReactNativeJS.*(Error|Unhandled)" smoke/log.txt; then
  echo "The app reported an error."
  exit 1
fi
adb shell pidof "$id" >/dev/null || { echo "The app is not running any more."; exit 1; }
for words in "TURN Demo Centre" "You are at Main Entrance"; do
  grep -q "$words" smoke/venue.xml || { echo "The venue screen does not show: $words"; exit 1; }
done
echo "The app started and opened the demo venue."
