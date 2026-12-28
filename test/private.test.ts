import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vitest";

import {
  isPrivateFile,
  isPrivateName,
  privateAtAddress,
  privateInside,
  privateInTitle,
} from "../src/private.ts";
import { tempDir } from "./helpers.ts";

const TEXTEDIT = { appId: "com.apple.TextEdit", name: "TextEdit" };
const CODE = { appId: "com.microsoft.VSCode", name: "Code" };
const TERMINAL = { appId: "com.apple.Terminal", name: "Terminal" };
const CHROME = { appId: "com.google.Chrome", name: "Google Chrome" };
const FINDER = { appId: "com.apple.finder", name: "Finder" };
const MAIL = { appId: "com.apple.mail", name: "Mail" };

describe("which files are private", () => {
  it.each([
    ".env .env.local .envrc .env.example prod.env server.pem tls.key id_rsa id_ed25519 id_rsa.old id_github",
    ".netrc .npmrc .pgpass .git-credentials credentials credentials.json secrets.yaml app.secrets.toml secret.txt",
    "kubeconfig prod.kubeconfig main.tfvars terraform.tfstate release.jks login.keychain-db vault.kdbx wallet.dat",
    "client_secret_123.json service-account.json master.key passwords.txt Passwords.numbers AuthKey_1.p8",
  ])("%s", (names) => {
    for (const name of names.split(" ")) expect([name, isPrivateName(name)]).toEqual([name, true]);
  });
  it.each([
    "github-recovery-codes.txt",
    "Backup codes.pdf",
    "Google backup codes (1).pdf",
    "Codes de récupération.txt",
    "seed phrase.md",
    "Mots de passe.txt",
    "1Password Emergency Kit.pdf",
    "Chrome Passwords.csv",
    "Firefox logins (2).csv",
    "Mots de passe Chrome.csv",
    "bitwarden_export_20261224.json",
    "keepassxc.csv",
    // Copies of one
    ".env copy",
    ".env copie 2",
    ".env~",
    "id_rsa 2",
  ])("%s", (name) => expect(isPrivateName(name)).toBe(true));
  it.each([
    "environment.ts env.d.ts README.md keyboard.md monkey.png tokens.css password-field.tsx secretary.docx",
    "credentials-form.tsx identity.pdf id.txt index.key.ts keynote.txt backup.zip recovery.log Budget.xlsx",
  ])("not %s", (names) => {
    for (const name of names.split(" ")) expect([name, isPrivateName(name)]).toEqual([name, false]);
  });
  it.each(["How to choose passwords.pdf", "Reset your password.html", "Bitwarden review.docx"])(
    "not %s",
    (name) => expect(isPrivateName(name)).toBe(false),
  );

  it("finds it at either end of a title of any length, at once", () => {
    const long = "[ ] ".repeat(25_000);
    const start = performance.now();
    for (const title of [`.env — ${long}`, `${long} — .env`])
      expect(privateInTitle(CODE, title)).toBe(".env");
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("goes by the folder where the name alone says nothing, and leaves a talk in Keynote", () => {
    const home = tempDir();
    for (const path of [
      "/Users/me/.aws/credentials",
      "/Users/me/.kube/config",
      "/Users/me/.ssh/work",
      "C:\\Users\\me\\.aws\\config",
    ])
      expect([path, isPrivateFile(path)]).toEqual([path, true]);
    for (const path of ["/Users/me/.ssh/config", "/Users/me/app/config", "/Users/me/notes.txt"])
      expect([path, isPrivateFile(path)]).toEqual([path, false]);
    const talk = NodePath.join(home, "Talk.key");
    NodeFS.writeFileSync(talk, "PK and more");
    expect(isPrivateFile(talk)).toBe(false);
    NodeFS.writeFileSync(talk, "-----BEGIN");
    expect(isPrivateFile(talk)).toBe(true);
  });
});

describe("which windows show one", () => {
  it.each([
    [TEXTEDIT, ".env", ".env"],
    [TEXTEDIT, ".env — Edited", ".env"],
    [TEXTEDIT, "credentials", "credentials"],
    [TEXTEDIT, "recovery codes.txt — Locked", "recovery codes.txt"],
    [CODE, "● .env — my-app", ".env"],
    [CODE, ".env.local - my-app - Visual Studio Code", ".env.local"],
    [CODE, ".env.local (Working Tree) — app", ".env.local"],
    [{ appId: "com.jetbrains.intellij" }, "my-app – ~/work/my-app/.env", ".env"],
    [{ appId: "com.jetbrains.WebStorm" }, "my-app – secrets.yml [my-app]", "secrets.yml"],
    [{ appId: "dev.zed.Zed" }, "my-app — .env", ".env"],
    [{ appId: "com.sublimetext.4" }, "~/my-app/.env • (my-app) - Sublime Text", ".env"],
    [{ appId: "com.apple.dt.Xcode" }, "MyApp — Secrets.xcconfig", "Secrets.xcconfig"],
    [{ appId: "gedit" }, "*.env (~/my-app) - gedit", ".env"],
    [{ appId: "org.gnome.TextEditor" }, "config (~/.kube) - Text Editor", "config"],
    [{ appId: "org.gnome.TextEditor" }, "• credentials (~/.aws/) - Text Editor", "credentials"],
    [TERMINAL, "config.json + (~/.docker) - VIM", "config.json"],
    [{ appId: "notepad.exe" }, "*.env - Notepad", ".env"],
    [{ appId: "notepad++.exe" }, "C:\\app\\.env - Notepad++", ".env"],
    [{ appId: "org.gnu.Emacs" }, ".env - GNU Emacs at mac", ".env"],
    [TERMINAL, "my-app — vim .env — 80×24", ".env"],
    [TERMINAL, ".env (~/my-app) - VIM", ".env"],
    [TERMINAL, "me@mac: nano ~/.aws/credentials", "credentials"],
    [TERMINAL, "less server.pem", "server.pem"],
    [TERMINAL, "less server.key", "server.key"],
    [{ appId: "WindowsTerminal.exe" }, "nvim id_ed25519", "id_ed25519"],
    [CHROME, ".env", ".env"],
    [FINDER, ".env", ".env"],
  ])("%j %s", (app, title, file) => expect(privateInTitle(app, title)).toBe(file));

  it.each([
    [TEXTEDIT, "Untitled"],
    [TEXTEDIT, "Shopping list.txt — Edited"],
    [{ appId: "org.gnome.TextEditor" }, "config (~/.ssh) - Text Editor"],
    [{ appId: "org.gnome.TextEditor" }, "config (~/my-app) - Text Editor"],
    [CODE, "environment.ts — my-app"],
    [CODE, "password-field.tsx — my-app"],
    [{ appId: "com.apple.iWork.Numbers" }, "Budget 2024"],
    [{ appId: "com.apple.iWork.Keynote", name: "Keynote" }, "Talk.key — Edited"],
    [TERMINAL, "my-app — -zsh — 80×24"],
    [TERMINAL, "git log --oneline"],
    [CHROME, "id_token - Google Search"],
    [CHROME, "process.env - Google Search"],
    [CHROME, "How to use a .env file in Node | Blog"],
    [CHROME, "Credentials – APIs & Services – Google Cloud"],
    [CHROME, "Keyboard shortcuts"],
    [FINDER, "credentials"],
    [FINDER, "my-app"],
    [MAIL, "Re: the .env file you sent"],
    [MAIL, "Inbox — Credentials"],
    [{ appId: "com.apple.systempreferences" }, "Wi-Fi"],
  ])("not %j %s", (app, title) => expect(privateInTitle(app, title)).toBeUndefined());

  it("goes by the address of a page", () => {
    for (const [address, file] of [
      ["file:///Users/me/app/.env", ".env"],
      ["file:///Users/me/credentials", "credentials"],
      ["https://github.com/me/app/blob/main/.env.production", ".env.production"],
      ["github.com/me/app/raw/main/server.pem?raw=true", "server.pem"],
      ["https://github.com/settings/auth/recovery-codes", "recovery-codes"],
    ])
      expect([address, privateAtAddress(address!)]).toEqual([address, file]);
    for (const address of [
      "https://nodejs.org/api/process.html#process.env",
      "https://console.example.com/apis/credentials",
      "https://example.com/blog/environment",
      "https://example.com",
      "chrome://settings/passwords",
      "about:blank",
      "",
    ])
      expect([address, privateAtAddress(address)]).toEqual([address, undefined]);
  });

  const inside = (app: { appId: string }, elements: unknown[]) =>
    privateInside(app, elements as any);
  const all = (parts: Array<Record<string, unknown>>) =>
    parts.map((part, i) => ({
      element_index: i,
      frame: { x: 0, y: i * 30, w: 100, h: 20 },
      ...part,
    }));

  it("goes by the tab in front, and not by the ones behind it or the list of files", () => {
    const tab = (label: string, selected: boolean) => ({
      role: "AXRadioButton",
      label,
      value: selected ? "1" : "0",
    });
    expect(inside(CODE, all([tab("main.ts", false), tab(".env", true)]))).toBe(".env");
    expect(inside(CODE, all([tab("main.ts", true), tab(".env", false)]))).toBeUndefined();
    expect(inside(CODE, all([{ role: "AXRow", label: ".env", selected: true }]))).toBeUndefined();
    expect(
      inside(CODE, all([{ role: "AXTextArea", label: ".env, Editor Group 1", value: "x" }])),
    ).toBe(".env");
    expect(
      inside(
        { appId: "com.apple.dt.Xcode" },
        all([{ role: "AXPopUpButton", value: "Secrets.xcconfig" }]),
      ),
    ).toBe("Secrets.xcconfig");
  });

  it("goes by what is in the address bar of a browser", () => {
    const bar = (value: string) =>
      all([{ role: "AXTextField", label: "Address and search bar", value }]);
    expect(inside(CHROME, bar("file:///Users/me/app/.env"))).toBe(".env");
    expect(inside(CHROME, bar("example.com/keys"))).toBeUndefined();
    expect(inside(CHROME, bar("how to read .env"))).toBeUndefined();
  });
});
