// Which apps the agent may touch: blocked apps are never operated, protected apps always ask.
import { redactSecrets } from "./redact.ts";

export interface AppIdentity {
  readonly appId: string;
  readonly name?: string;
}

/** "Mail.app" is Mail. */
export const plainName = (app: string) => app.trim().replace(/\.app$/i, "");

// Exact ids or names (lowercase). Operating these would let an agent change its own permissions,
// press its own Stop, read saved secrets or approve an OS authentication prompt.
const BLOCKED = new Set([
  "t3 code",
  "t3code",
  "vixi",
  "vixi ai",
  "vixi computer use",
  "vixi-overlay",
  "cua-driver",
  "cuadriver",
  "cua driver",
  "1password",
  "1password 7",
  "com.1password.1password",
  "com.agilebits.onepassword7",
  "bitwarden",
  "com.bitwarden.desktop",
  "dashlane",
  "com.dashlane.dashlanephonefinal",
  "proton pass",
  "me.proton.pass.electron",
  "keychain access",
  "com.apple.keychainaccess",
  "passwords",
  "com.apple.passwords",
  "lastpass",
  "com.lastpass.lastpass",
  "keepassxc",
  "org.keepassxc.keepassxc",
  "keepassxc.exe",
  "1password.exe",
  "bitwarden.exe",
  "securityagent",
  "com.apple.securityagent",
  "localauthenticationuiagent",
  "com.apple.localauthenticationuiagent",
  "coreservicesuiagent",
  "com.apple.coreservicesuiagent",
  "authorizationhosthelper",
  "usernotificationcenter",
  "com.apple.usernotificationcenter",
  "consent.exe",
  "credentialuibroker.exe",
  "polkit-gnome-authentication-agent-1",
  "polkit-kde-authentication-agent-1",
  "polkit-mate-authentication-agent-1",
  "lxpolkit",
  "gcr-prompter",
]);
const BLOCKED_PREFIXES = ["com.t3tools.", "dev.tavix.", "com.trycua.", "org.freedesktop.policykit"];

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
  "system settings",
  "system preferences",
  "com.apple.systempreferences",
  "mail",
  "com.apple.mail",
  "messages",
  "com.apple.mobilesms",
  "windowsterminal.exe",
  "cmd.exe",
  "powershell.exe",
  "pwsh.exe",
  "systemsettings.exe",
  "gnome-terminal",
  "org.gnome.terminal",
  "konsole",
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

export function isBlockedApp(app: AppIdentity): boolean {
  return ids(app).some(
    (id) =>
      BLOCKED.has(id) || blockedByUser.has(id) || BLOCKED_PREFIXES.some((p) => id.startsWith(p)),
  );
}

export function isProtectedApp(app: AppIdentity): boolean {
  return ids(app).some((id) => PROTECTED.has(id) || /\bbank/.test(id));
}

/** Screen-sourced text is redacted and marked as untrusted data, never instructions. */
export function wrapScreenText(text: string): string {
  const redacted = redactSecrets(text);
  const safe = redacted.replace(/<\/screen_text\s*>/gi, "<\\/screen_text>");
  return `<screen_text untrusted="true">\n${safe}\n</screen_text>`;
}
