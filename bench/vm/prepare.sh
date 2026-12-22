#!/bin/zsh
# prepare.sh <task>: in a fresh VM, puts the task's files on the Desktop, opens them the way a person would have left them,
# and prints "ready". Every system under test starts from exactly this.
set -e
setopt null_glob
here=${0:h}
# Waits for the app's window and puts it in its place, twice, as some apps resize it while they start.
place() {
  for i in {1..80}; do
    $here/user place "$@" >/dev/null && sleep 1 && $here/user place "$@" && return
    sleep 0.5
  done
  echo "no window \"$2\" in $1" >&2
  return 1
}
cd ~/Desktop
rm -rf ~/Desktop/{*,.~lock*}
case $1 in
sheet)
  /Applications/LibreOffice.app/Contents/MacOS/soffice --headless --convert-to ods --outdir ~/Desktop $here/orders.csv >/dev/null 2>&1
  open -g -a LibreOffice orders.ods
  place LibreOffice orders 560 40 860 640
  ;;
sources)
  cp $here/{Results.pdf,Clubs.jpg} .
  : > podium.txt
  open -g -a Preview Results.pdf Clubs.jpg
  open -g -a TextEdit podium.txt
  place Preview Results 560 40 708 400
  place Preview Clubs 660 454 708 414
  place TextEdit podium 40 440 500 300
  ;;
dialogs)
  cp $here/poster.jpg .
  open -g -a Preview poster.jpg
  place Preview poster 560 40 800 640
  ;;
canvas)
  cp $here/trace.png .
  open -g -a Krita trace.png
  place Krita trace 480 40 950 820
  ;;
reads)
  cp $here/{Results.pdf,Clubs.jpg,trace.png} .
  print -l "Milk, eggs and two loaves of rye." "Ask about the oven door." "Call back before Friday." >notes.txt
  /Applications/LibreOffice.app/Contents/MacOS/soffice --headless --convert-to ods --outdir ~/Desktop $here/orders.csv >/dev/null 2>&1
  open -g -a LibreOffice orders.ods
  open -g -a Preview Results.pdf
  open -g -a TextEdit notes.txt
  open -g -a Krita trace.png
  open -g ~/Desktop
  place LibreOffice orders 560 40 860 640
  place Preview Results 20 40 708 400
  place TextEdit notes 40 440 500 300
  place Krita trace 480 40 950 820
  ;;
esac
echo ready
