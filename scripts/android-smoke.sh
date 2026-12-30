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
adb logcat -d > smoke/log.txt
if grep -E "FATAL EXCEPTION|ReactNativeJS.*(Error|Unhandled)" smoke/log.txt; then
  echo "The app reported an error."
  exit 1
fi
adb shell pidof "$id" >/dev/null || { echo "The app is not running any more."; exit 1; }
echo "The app started and opened the demo venue."
