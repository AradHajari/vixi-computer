#!/bin/zsh
# install.sh: in the VM image, installs every system under test from the files beside it and gives each the permissions its
# own setup asks for. The image has SIP off, so the answers to macOS's prompts can be written instead of clicked.
#   npm/vixi-computer-2.0.0.tgz   npm pack
#   npm/steipete-peekaboo-4.10.0.tgz   npm pack @steipete/peekaboo@4.10.0
#   cua/cua-driver-rs-0.83.0-darwin-arm64/   the unpacked release
set -e
here=${0:h}
export PATH=/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:$HOME/.npm-global/bin:$PATH

npm install -g --prefix ~/.npm-global $here/npm/*.tgz
sudo ditto $here/cua/cua-driver-rs-*/CuaDriver.app /Applications/CuaDriver.app
ln -sf /Applications/CuaDriver.app/Contents/MacOS/cua-driver ~/.npm-global/bin/cua-driver

# LibreOffice without its welcome window and tip of the day.
profile=~/Library/Application\ Support/LibreOffice/4/user
mkdir -p $profile
cat >$profile/registrymodifications.xcu <<'END'
<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="FirstRun" oor:op="fuse"><value>false</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="ShowTipOfTheDay" oor:op="fuse"><value>false</value></prop></item>
<item oor:path="/org.openoffice.Setup/Office"><prop oor:name="ooSetupInstCompleted" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Setup/Product"><prop oor:name="ooSetupLastVersion" oor:op="fuse"><value>26.8</value></prop></item>
</oor:items>
END

# A VM has OpenGL only in software, and with it Krita takes 0.1 seconds and more to repaint its window. So it does without, and
# without the two panels that need it.
print "[General]\nOpenGLRenderer=none" >~/Library/Preferences/kritadisplayrc
for panel in smallcolorselector textproperties; do
  rm -f /Applications/Krita.app/Contents/PlugIns/krita$panel.so
done

# An empty desktop: no widgets, and nothing opened again after a restart.
defaults write com.apple.WindowManager StandardHideWidgets -bool true
defaults write -g ApplePersistenceIgnoreState -bool true

# Peekaboo and `cua-driver mcp --direct` use the permissions of whatever starts them: here tart's guest agent, which has them.
db="/Library/Application Support/com.apple.TCC/TCC.db"
for app in dev.tavix.vixi.computer-use com.trycua.driver; do
  for service in kTCCServiceAccessibility kTCCServiceScreenCapture kTCCServicePostEvent; do
    sudo sqlite3 "$db" "insert or replace into access(service,client,client_type,auth_value,auth_reason,auth_version) values('$service','$app',0,2,4,1)"
  done
done
killall tccd 2>/dev/null || true
vixi-computer setup
cua-driver permissions grant
