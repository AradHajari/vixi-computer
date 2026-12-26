// Which apps the agent may touch: blocked apps are never operated, protected apps always ask.
import { redactSecrets } from "./redact.ts";

export interface AppIdentity {
  readonly appId: string;
  readonly name?: string;
}

/** "Mail.app" is Mail; "notepad.exe" is notepad. */
export const plainName = (app: string) => app.trim().replace(/\.(?:app|exe)$/i, "");

// Host and driver apps: operating them would let an agent change its own permissions or press its own Stop.
const SELF_BLOCKED = new Set([
  "t3 code",
  "t3code",
  "vixi",
  "vixi ai",
  "vixi computer use",
  "vixi-overlay",
  "cua-driver",
  "cuadriver",
  "cua driver",
]);

// Password managers and OS authentication prompts: never operated AND never captured in full-screen shots.
const SENSITIVE_BLOCKED = new Set([
  "1password",
  "1password 7",
  "com.1password.1password",
  "com.agilebits.onepassword7",
  "bitwarden",
  "com.bitwarden.desktop",
  "dashlane",
  "com.dashlane.dashlanephonefinal",
  "proton pass",
  "protonpass",
  "me.proton.pass.electron",
  "keychain access",
  "com.apple.keychainaccess",
  "passwords",
  "com.apple.passwords",
  "lastpass",
  "com.lastpass.lastpass",
  "keepassxc",
  "org.keepassxc.keepassxc",
  "enpass",
  "in.sinew.enpass-desktop",
  "in.sinew.enpass-desktop-mac",
  "in.sinew.enpass",
  "nordpass",
  "com.nordsec.nordpass",
  "com.nordpass.macos.nordpass",
  "keeper",
  "keeper password manager",
  "com.keepersecurity.passwordmanager",
  "com.callpod.keeper.mac",
  "loginwindow",
  "com.apple.loginwindow",
  "securityagent",
  "com.apple.securityagent",
  "localauthenticationuiagent",
  "com.apple.localauthenticationuiagent",
  "coreservicesuiagent",
  "com.apple.coreservicesuiagent",
  "authorizationhosthelper",
  "com.apple.accessibility.universalaccessauthwarn",
  "universalaccessauthwarn",
  "usernotificationcenter",
  "com.apple.usernotificationcenter",
  "consent",
  "credentialuibroker",
  "polkit-gnome-authentication-agent-1",
  "polkit-kde-authentication-agent-1",
  "polkit-mate-authentication-agent-1",
  "lxpolkit",
  "gcr-prompter",
  "gnome-shell",
  "gnome shell",
  "org.gnome.shell",
  "plasmashell",
  "plasma desktop",
  "org.kde.plasmashell",
  "kwin",
  "kwin_x11",
  "kwin_wayland",
  "org.kde.kwin",
  "kscreenlocker_greet",
  // Linux process names may be truncated to 15 bytes when there is no desktop entry.
  "kscreenlocker_g",
  "xdg-desktop-por",
  "polkit-gnome-au",
  "polkit-kde-auth",
  "polkit-mate-aut",
]);
const SELF_BLOCKED_PREFIXES = ["com.t3tools.", "dev.tavix.", "com.trycua."];
const SENSITIVE_BLOCKED_PREFIXES = [
  "org.freedesktop.policykit",
  "org.freedesktop.portal.",
  "org.freedesktop.impl.portal.",
  "xdg-desktop-portal",
];

const PROTECTED = new Set([
  "terminal",
  "com.apple.terminal",
  "iterm",
  "iterm2",
  "com.googlecode.iterm2",
  "warp",
  "dev.warp.warp-stable",
  "ghostty",
  "com.mitchellh.ghostty",
  "alacritty",
  "org.alacritty",
  "kitty",
  "net.kovidgoyal.kitty",
  "wezterm",
  "com.github.wez.wezterm",
  "hyper",
  "co.zeit.hyper",
  "tabby",
  "script editor",
  "com.apple.scripteditor2",
  "automator",
  "com.apple.automator",
  "shortcuts",
  "com.apple.shortcuts",
  "system settings",
  "system preferences",
  "com.apple.systempreferences",
  "mail",
  "com.apple.mail",
  "messages",
  "com.apple.mobilesms",
  "windowsterminal",
  "cmd",
  "powershell",
  "pwsh",
  "console",
  "systemsettings",
  "gnome-terminal",
  "org.gnome.terminal",
  "konsole",
  "ptyxis",
  "tilix",
  "foot",
  "xfce4-terminal",
  "xterm",
  "org.gnome.settings",
]);

/** What the user has blocked besides, by id and name. */
let blockedByUser: ReadonlySet<string> = new Set();

export function blockApps(names: Iterable<string>): void {
  blockedByUser = new Set([...names].map((name) => plainName(name).toLowerCase()));
}

const ids = (app: AppIdentity) =>
  [app.appId, app.name ?? ""].map((v) => plainName(v).toLowerCase()).filter(Boolean);

/** Vixi and the app it works for are blocked too, and mostly on the screen: this is for what the user does not want seen. */
export const isBlockedByUser = (app: AppIdentity): boolean =>
  ids(app).some((id) => blockedByUser.has(id));

/** Password managers, OS authentication prompts, and user-blocked apps: never shown in full-screen captures. */
export const isSensitiveBlocked = (app: AppIdentity): boolean =>
  ids(app).some(
    (id) =>
      SENSITIVE_BLOCKED.has(id) ||
      blockedByUser.has(id) ||
      SENSITIVE_BLOCKED_PREFIXES.some((p) => id.startsWith(p)),
  );

export function isBlockedApp(app: AppIdentity): boolean {
  return ids(app).some(
    (id) =>
      SELF_BLOCKED.has(id) ||
      SENSITIVE_BLOCKED.has(id) ||
      blockedByUser.has(id) ||
      SELF_BLOCKED_PREFIXES.some((p) => id.startsWith(p)) ||
      SENSITIVE_BLOCKED_PREFIXES.some((p) => id.startsWith(p)),
  );
}

export function isProtectedApp(app: AppIdentity): boolean {
  return ids(app).some((id) => PROTECTED.has(id) || /\bbank/.test(id));
}

/** Screen-sourced text is redacted and marked as untrusted data, never instructions. */
export function wrapScreenText(text: string): string {
  const redacted = redactSecrets(text);
  const safe = redacted.replace(/<\/screen_text[^>]*>/gi, "<\\/screen_text>");
  return `<screen_text untrusted="true">\n${safe}\n</screen_text>`;
}
