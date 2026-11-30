#!/bin/bash
# Runs the extension in a throwaway headless GNOME Shell (own D-Bus session, private
# settings) and drives it with virtual pointer/keyboard devices. Does not touch your session.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
uuid=$(sed -n 's/.*"uuid": *"\([^"]*\)".*/\1/p' "$here/metadata.json")
ext=$work/data/gnome-shell/extensions/$uuid
mkdir -p "$ext" "$work/config/glib-2.0/settings" "$work/cache" "$work/run"
chmod 700 "$work/run"
cp -r "$here/extension.js" "$here/metadata.json" "$here/schemas" "$ext/"
glib-compile-schemas "$ext/schemas"
sed -i 's|^    // The shortcut stops an active recording.*|    testHook(editor, recordings);\n&|' "$ext/extension.js"
cat "$here/tests/hook.js" >> "$ext/extension.js"
printf "[org/gnome/shell]\nenabled-extensions=['%s']\ndisable-user-extensions=false\n" "$uuid" \
    > "$work/config/glib-2.0/settings/keyfile"
out=${ZENSHOT_TEST_OUT:-$here/tests/last-render.png}
# PipeWire for the screen recorder, with no device plugins: a private WirePlumber with empty
# state would otherwise take over the real sound card and apply its default volume/unmute.
spa=$work/spa
mkdir -p "$spa" "$work/config/wireplumber/wireplumber.conf.d"
for d in /usr/lib/x86_64-linux-gnu/spa-0.2/*; do
    case ${d##*/} in alsa|bluez5|v4l2|libcamera|avb) ;; *) ln -s "$d" "$spa/" ;; esac
done
cat > "$work/config/wireplumber/wireplumber.conf.d/no-devices.conf" <<'EOF2'
wireplumber.profiles = {
  main = {
    monitor.alsa = disabled
    monitor.alsa-midi = disabled
    monitor.bluez = disabled
    monitor.bluez-midi = disabled
    monitor.v4l2 = disabled
    monitor.libcamera = disabled
  }
}
EOF2
status=0
env -i PATH="$PATH" HOME="$work" GSETTINGS_BACKEND=keyfile XDG_CONFIG_HOME="$work/config" \
    XDG_DATA_HOME="$work/data" XDG_CACHE_HOME="$work/cache" XDG_RUNTIME_DIR="$work/run" \
    SPA_PLUGIN_DIR="$spa" \
    ZENSHOT_TEST_OUT="$out" ZENSHOT_TEST_UI="${ZENSHOT_TEST_UI:-}" \
    timeout 150 dbus-run-session -- bash -c '
        pipewire & wireplumber &
        gnome-shell --headless --wayland --no-x11 --virtual-monitor 1600x900 --virtual-monitor 1920x1080
        status=$?; kill $(jobs -p); exit $status' > "$work/shell.log" 2>&1 || status=$?
sed '/zenshot-test: QUIT/q' "$work/shell.log" | grep -E "zenshot|T: |CRITICAL|JS ERROR" | sed 's/.*Message: [0-9:.]* //'
check() { grep -q "$1" "$work/shell.log" && echo "PASS  $2" || { echo "FAIL  $2"; fail=1; }; }
fail=0
check 'T: crop scale 1, logical = \[600,300\]' "scale-1 monitor next to a scale-2 one captures at 1x"
check 'T: crop scale 2, logical = \[400,400\]' "scale-2 monitor captures at 2x (logical layout)"
check 'T: crop across monitors, logical = \[400,200\]' "selection across monitors uses the highest scale"
check 'T: crop scale 2, physical = \[200,200\]' "scale-2 monitor captures 1:1 (physical layout)"
check 'T: phase = "edit"' "selection enters edit phase"
check 'T: click selects window under pointer = \["edit",true\]' "click without dragging selects the window"
check 'T: click on overlap selects top window = \["edit",true\]' "overlapping windows: the top one wins"
check 'T: hover highlights window = true' "hovering highlights the window"
check 'T: overview open, windows offered = \[true,0\]' "no window capture while the overview is open"
check 'T: thin drag over window selects nothing = \["select",null\]' "a thin drag is not a click"
check 'T: hover outline inside the window = true' "hover outline is inside the window (visible when fullscreen)"
check 'T: double click: one editor = \[true,"edit",1\]' "double click opens one editor"
check 'T: window clipped to its monitor = \[true,true\]' "window rect is clipped to the monitors"
check 'T: drag over window selects area = \["edit",{"x":150,"y":150,"w":100,"h":70}\]' "dragging over a window still selects an area"
check 'T: resize corner = \["edit",{"x":200,"y":150,"w":500,"h":350},500,350\]' "dragging a corner resizes and re-crops"
check 'T: resize edge = \[{"x":100,"y":150,"w":600,"h":350},\[\[200,50,300,100\]\]\]' "dragging an edge resizes; annotations stay put"
check 'T: gif: screenshot mode first = \["edit","shot",false,true\]' "GIF: a selection opens in screenshot mode"
check 'T: gif: toolbar toggle = \["armed","gif",true,false,true,false,true,0\]' "GIF: the toolbar toggle shows the live screen and Record instead of the tools"
check 'T: gif: G toggles = \[\["edit","shot",true\],"armed","gif"\]' "GIF: G toggles screenshot and GIF"
check 'T: gif: blocked by annotations = \[1,"edit","shot","Undo the annotations (Ctrl+Z) to record a GIF"\]' "GIF: annotations block GIF mode, with a hint"
check 'T: gif: allowed after undo = \["armed","gif"\]' "GIF: allowed again after undo"
check 'T: gif: back to screenshot re-crops = \["edit","shot",450,320,true,true\]' "GIF: back to screenshot after a resize re-crops"
check 'T: gif: resize while armed = \["armed",{"x":300,"y":200,"w":500,"h":350}\]' "GIF: resizing while armed does not crop"
check 'T: gif: enter closes overlay and records = \[false,0,{"x":300,"y":200,"w":500,"h":350},4\]' "GIF: Enter closes the overlay and starts recording"
check 'T: gif: recording = "recording"' "GIF: recorder running"
check 'T: gif: shortcut stops = \[true,false\]' "GIF: the shortcut stops the recording"
check 'T: gif: finished = "done"' "GIF: encoded"
check 'T: gif: file = \["GIF89a",500,350\]' "GIF: output is a 500x350 GIF"
check 'T: gif: copied to clipboard = \[\["text/uri-list"\],true\]' "GIF: copied to the clipboard as a file"
check 'T: gif: no red frame in the gif = 0' "GIF: the red frame is not recorded"
check 'T: gif: cleaned up = \[false,false,0,0\]' "GIF: temp files, frame and session removed"
check 'T: gif: discard = \["recording","discarded",null,false,0,0\]' "GIF: discard leaves nothing behind"
check 'T: gif: stop while starting is applied = \["done",true\]' "GIF: a stop during startup is applied"
check 'T: gif: discard while starting = \["discarded",false,0\]' "GIF: discard during startup leaves nothing behind"
check 'T: gif: large = \["done",\[960,480\]\]' "GIF: recordings over 960 px are scaled down"
check 'T: gif: animated, keeps the still tail = \[true,true,' "GIF: motion is animated and the still tail is kept"
check 'T: gif: discard while the recorder starts = \[true,"discarded",false,null,false\]' "GIF: discard while the recorder starts stops it cleanly"
check 'T: gif: same-second recordings = \["done","done",true,true,true\]' "GIF: two recordings in the same second keep both files"
check 'T: gif: recorder crash = \["failed",0,false,0\]' "GIF: a recorder crash ends the recording and cleans up"
check 'T: gif: top-bar stop button = \["0:0[12]",true,"done",false\]' "GIF: the top-bar button shows the time and stops the recording"
check 'T: gif: time limit stops it = "done"' "GIF: the time limit stops the recording"
check 'T: gif: scale 2 = \["done",\[600,400\],0\]' "GIF: scale-2 monitor records at 2x without the frame"
check 'T: tooltip on hover = true' "tooltip shows on hover"
check 'T: tooltip gone after click = true' "tooltip hides on click"
check 'T: default colour = 0' "default colour is the first (red)"
check 'T: palette open = true' "colour button opens the palette"
check 'T: colour after pick = 5' "picking a swatch changes the colour"
check 'T: palette closed = true' "palette closes after picking"
check 'T: anns after palette clicks = 0' "palette clicks do not draw"
check 'T: esc closes palette only = \[true,false\]' "esc closes the palette before the editor"
check 'anns after text = \["line","blur","text:hi"\]' "line, blur and text annotations"
check 'T: anns after ctrl+z = 2' "undo"
check 'T: active after ctrl+c = false' "ctrl+c closes the editor"
check 'T: clipboard bytes = ' "clipboard receives a PNG"
check 'T: active after esc (select) = false' "esc cancels while selecting"
check 'T: active after esc (edit) = false' "esc cancels while editing"
check 'after esc w/ entry: active,entry = \[true,false\]' "esc closes the text box only"
check 'T: after 2nd esc active = false' "second esc closes the editor"
check 'T: reloaded code ran' "make install path runs new code without re-login"
check 'T: state after reload = \[1,true\]' "extension active after reload"
# Our own log up to the shutdown marker; the expected recorder-crash error is not a failure.
ours=$(sed '/zenshot-test: QUIT/q' "$work/shell.log" | grep -v 'recording failed: Error: the screen recorder stopped unexpectedly')
grep -q 'zenshot-test: QUIT' <<<"$ours" || { echo "FAIL  tests did not run to the end"; fail=1; }
[ "$status" = 0 ] || { echo "FAIL  shell exited with status $status"; fail=1; }
if grep -E "CRITICAL|JS ERROR" <<<"$ours" >/dev/null; then echo "FAIL  errors in shell log"; fail=1; fi
exit $fail
