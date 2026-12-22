#!/bin/zsh
# stage.sh sheet|painting: in the VM, the desktop a demo starts from. The files the agent needs are open, and somebody's
# notes are in front with the insertion point in them.
setopt null_glob
export PATH=/opt/homebrew/opt/node@24/bin:$HOME/.npm-global/bin:$PATH
here=${0:h}
# Waits for the app's window and puts it in its place.
place() {
  for i in {1..80}; do
    "$here/user" place "$@" >/dev/null && return
    sleep 0.5
  done
  echo "no window \"$2\" in $1" >&2
  exit 1
}
menu() { node "$here/menu.mjs" "$@" }

defaults write com.apple.dock autohide -bool true
killall Dock
# The person's text appears as it is typed: no corrections and no suggestions.
for feature in AutomaticSpellingCorrection AutomaticInlinePrediction AutomaticCapitalization; do
  defaults write -g NS${feature}Enabled -bool false
done

case $1 in
sheet)
  # Without tips, and with new windows in the free part of the screen.
  profile=~/Library/Application\ Support/LibreOffice/4/user
  mkdir -p $profile
  cp "$here/registrymodifications.xcu" $profile/
  cp "$here/Q3 sales.pdf" "$here/Whiteboard.jpg" ~/Desktop/
  open -g -a Preview ~/Desktop/"Q3 sales.pdf" ~/Desktop/Whiteboard.jpg
  notes=(572 694 858 174)
  ;;
painting)
  cp "$here/The Starry Night.jpg" "$here/Night.png" ~/Desktop/
  open -g -a Preview ~/Desktop/"The Starry Night.jpg"
  open -g -a Krita ~/Desktop/Night.png
  notes=(12 412 408 456)
  ;;
esac
: >~/Documents/"Monday notes.txt"
open -a TextEdit ~/Documents/"Monday notes.txt"

case $1 in
sheet)
  place Preview "Q3 sales" 12 42 708 400
  place Preview Whiteboard 12 454 708 414
  for file in "Q3 sales" Whiteboard; do menu Preview $file View "Hide Toolbar"; done
  ;;
painting)
  # Preview has no narrower window: its empty left margin goes over the edge of the screen.
  place Preview "The Starry Night" -138 42 708 356
  menu Preview "The Starry Night" View "Hide Toolbar"
  place Krita Night 432 42 996 826
  sleep 2
  for panel in Layers "Advanced Color Selector" "Tool Options" "Specific Color Selector"; do
    menu Krita Night Settings Dockers $panel
  done
  place Krita Night 432 42 996 826
  ;;
esac
place TextEdit Monday $notes
vixi-computer stop >/dev/null
echo staged
