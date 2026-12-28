// The one list of files that Vixi never reads by itself: keys, passwords, and the settings of programs that have both in
// them. And how a window shows that it has one of them open: by its document, its title, the tab in front, or its address.
import * as NodeFS from "node:fs";

import { plainRole } from "./outline.ts";
import type { RawElement } from "./passwords.ts";
import { plainName, type AppIdentity } from "./policy.ts";

/** What everybody hears in place of its name. */
export const PRIVATE_TITLE = "a private file";

/** Known as such wherever the name is, also in the middle of a title. */
const FILES = [
  // Settings of programs
  /^\.env(?:rc|[._-]\S*)?$/,
  // Not the one that code reads them from
  /^(?!(?:process|import\.meta|deno|bun)\.)[\w.-]+\.env$/,
  /^(?:\.netrc|_netrc|\.npmrc|\.yarnrc|\.pypirc|\.pgpass|pgpass\.conf|\.my\.cnf|\.mylogin\.cnf|\.git-credentials|\.htpasswd|\.dockercfg|\.vault-token|\.s3cfg|\.boto|\.terraformrc|\.gem_credentials|\.cargo-credentials|rclone\.conf|\.authinfo(?:\.gpg)?|\.smbcredentials|\.kubeconfig)$/,
  /\.(?:tfvars|tfvars\.json|tfstate|tfstate\.backup|kubeconfig)$/,
  /^(?:[\w.-]*[-_.])?secrets?\.[a-z][\w.]{1,15}$/,
  /^(?:[\w.-]*[-_.])?credentials?\.[a-z][\w.]{1,15}$/,
  /^(?:client_secret|service[-_]?account)[\w.-]*\.json$/,
  // Keys and safes
  /^id_(?:rsa|dsa|ecdsa|ed25519|xmss)(?:[._-]\S*)?$/,
  /^(?:authorized_keys|known_hosts|wallet\.dat|master\.key)$/,
  /\.(?:pem|key|p12|pfx|p8|ppk|jks|bks|keystore|keychain|keychain-db|kdbx?|1pux|1pif|opvault|agilekeychain|psafe3|ovpn|mobileconfig|asc|gpg|pgp)$/,
] as const;

/** So common as words that only a whole name counts. */
const NAMES = [
  // What browsers and password managers give out: "Chrome Passwords.csv", "bitwarden_export_2026.json"
  /^[\p{L}\d@. _-]{1,40}[-_ ](?:pass ?words?|logins|mots de passe|passw[oö]rter|contrase[nñ]as)(?:[-_ ]?\(?[\d-]+\)?)?\.(?:csv|tsv|json|txt|xlsx?|numbers)$/u,
  /^(?:passwords|mots de passe|passw[oö]rter|contrase[nñ]as)[-_ ][\p{L}\d@. _()-]{1,40}\.(?:csv|tsv|json|xlsx?|numbers)$/u,
  /^(?:bitwarden|1password|lastpass|dashlane|keepass\w*|nordpass|proton ?pass|enpass|roboform)[\w. -]*\.(?:csv|json|xml|html|txt|zip)$/,
  /^(?:[\w-]*[-_ .])?(?:credentials|secrets|kubeconfig|kube-config)$/,
  /^id_[a-z\d][\w-]*$/,
  /^(?:my |mes |all )?(?:pass ?words?|passwords? list|mots? de passe|passw[oö]rter|contrase[nñ]as|logins)(?:[-_ ]?\d+)?(?:\.\w{2,8})?$/,
  /^(?:[\w@. -]{1,40}[-_ ])?(?:recovery|backup|2fa|mfa|two[-_ ]factor|scratch|emergency)[-_ ]?(?:codes?|keys?|phrase|kit)(?:[-_ ]?\(?\d+\)?)?(?:\.\w{2,8})?$/,
  /^(?:[\w@. -]{1,40}[-_ ])?(?:seed|recovery)[-_ ]?phrase(?:\.\w{2,8})?$/,
  /^(?:[\p{L}\d@. -]{1,40}[-_ ])?codes?[-_ ](?:de[-_ ])?(?:secours|r[eé]cup[eé]ration|sauvegarde)(?:[-_ ]?\(?\d+\)?)?(?:\.\w{2,8})?$/u,
] as const;

/** The same names mean something else where these folders are not above them. */
const PLACES =
  /(?:^|\/)(?:\.ssh\/(?!config$|environment$)[^/]+|\.aws\/(?:credentials|config)|\.kube\/config|\.docker\/config\.json|\.gnupg\/.+|\.config\/(?:gh\/hosts\.yml|gcloud\/.+)|\.azure\/.+|\.password-store\/.+|\.local\/share\/keyrings\/.+|\.cargo\/credentials(?:\.toml)?|\.gem\/credentials|Library\/Keychains\/.+|etc\/(?:shadow|sudoers|master\.passwd))$/i;

const isOneOf = (list: ReadonlyArray<RegExp>, name: string) => list.some((one) => one.test(name));
const lastPart = (path: string) => path.split(/[\\/]/).findLast(Boolean) ?? "";

/** What the system or an editor puts after the name of a copy. */
const COPY = /(?: (?:copy|copie|kopie|copia)(?: \d{1,3})?| \d{1,3}|~)$/;
const flatName = (name: string) => name.normalize("NFC").trim().toLowerCase().replace(COPY, "");

/** What a file is called says that it is one. A document of Keynote ends like a key. */
export function isPrivateName(name: string): boolean {
  const flat = flatName(name);
  return isOneOf(FILES, flat) || isOneOf(NAMES, flat);
}

/** A document of Keynote is a ZIP or a folder, and a key is text. Avoids blocking on FIFOs/devices. */
function isKeynote(path: string): boolean {
  try {
    const stat = NodeFS.lstatSync(path);
    if (stat.isSymbolicLink()) return false;
    if (stat.isDirectory()) return true;
    if (!stat.isFile()) return false;
    const flags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0);
    const file = NodeFS.openSync(path, flags);
    try {
      const head = Buffer.alloc(2);
      NodeFS.readSync(file, head, 0, 2, 0);
      return head.toString() === "PK";
    } finally {
      NodeFS.closeSync(file);
    }
  } catch {
    return false;
  }
}

export function isPrivateFile(path: string): boolean {
  const normalized = path.replaceAll("\\", "/").replace(/\/+/g, "/").replace(/\/+$/, "");
  const name = lastPart(normalized);
  if (PLACES.test(normalized)) return true;
  return isPrivateName(name) && !(/\.key$/i.test(name) && isKeynote(path));
}

// In a window

const SEPARATORS = /\s+[—–\-•●|·›»:]\s+|\s*[●•]\s*|\s+[—–]|[—–]\s+|:\s+/;
/** What an editor puts around the name of a file: that it is changed, its folder, how many more there are. */
const AROUND = /^[*●•+\s"“«']+|(?:\s*[+*●•"”»']|\s+\[[^\]]*\]|\s+\([^)]*\))+$/g;

const BROWSERS =
  /^(?:com\.apple\.safari.*|com\.google\.chrome.*|org\.mozilla\.(?:firefox|nightly).*|company\.thebrowser\..*|com\.microsoft\.edge.*|com\.brave\..*|com\.operasoftware\..*|com\.vivaldi\..*|org\.chromium\..*|com\.duckduckgo\..*|com\.kagi\..*|safari|google chrome|google-chrome.*|chrome|msedge|microsoft edge|firefox.*|brave.*|opera|vivaldi.*|chromium.*|arc|dia|zen|orion|epiphany|org\.gnome\.epiphany)$/;
/** What is listed there has names, and none of it is open. */
const LISTS =
  /^(?:com\.apple\.finder|finder|explorer|windows explorer|file explorer|org\.gnome\.nautilus|nautilus|org\.kde\.dolphin|dolphin|thunar|nemo|pcmanfm(?:-qt)?)$/;
const TERMINALS =
  /term(?:inal)?(?:\d|$|[-._])|iterm|ghostty|warp|kitty|alacritty|konsole|ptyxis|tilix|^foot$|console|powershell|pwsh|^cmd$/;
/** Subjects and people are what these have in their titles. */
const LETTERS =
  /(?:^|[.\s_-])(?:mail|outlook|thunderbird|spark|mimestream|slack|discord|teams|telegram|whatsapp|signal|messages|mobilesms|calendar|notion|linear|jira)(?:$|[.\s_-])/;

const TALKS = /^(?:com\.apple\.(?:iwork\.)?keynote|keynote)$/;

type Kind = "browser" | "list" | "terminal" | "letters" | "other";

const idsOf = ({ appId, name = "" }: AppIdentity): string[] => {
  const out: string[] = [];
  for (const raw of [appId, name]) {
    if (!raw) continue;
    const base = raw.replace(/^.*[\\/]/, "");
    for (const candidate of [raw, base]) {
      const normalized = plainName(candidate)
        .toLowerCase()
        .replace(/\.exe$/, "");
      if (normalized && !out.includes(normalized)) out.push(normalized);
    }
  }
  return out;
};

/** In Keynote, what ends like a key is a talk. */
const unlessTalk = (app: AppIdentity, file: string | undefined): string | undefined =>
  file && /\.key$/i.test(file) && idsOf(app).some((id) => TALKS.test(id)) ? undefined : file;

export function kindOf(app: AppIdentity): Kind {
  const ids = idsOf(app);
  const is = (pattern: RegExp) => ids.some((id) => pattern.test(id));
  if (is(BROWSERS)) return "browser";
  if (is(LISTS)) return "list";
  if (is(TERMINALS)) return "terminal";
  return is(LETTERS) ? "letters" : "other";
}

/** A page may call itself anything, at any length. The name of a file is where a title begins or ends. */
const MOST_TITLE = 600;
const ends = (title: string): string =>
  title.length > 2 * MOST_TITLE
    ? `${title.slice(0, MOST_TITLE)} — ${title.slice(-MOST_TITLE)}`
    : title;

/** GNOME's editors, and Vim's own window: "config (~/.kube) - Text Editor". */
const IN_FOLDER = /^[*●•\s]*(\S(?:.*?\S)?)(?:\s+[+*])?\s+\(([~/][^)]*?)\/?\)/;

/** A name on its own, or the way to it: `~/app/.env`, `C:\app\.env`. */
function fileIn(part: string, isExact: boolean): string | undefined {
  const said = part.replace(AROUND, "").trim();
  const name = /[\\/]/.test(said) && !/^\w+:\/\//.test(said) ? lastPart(said) : said;
  if (!name || name.length > 120) return undefined;
  if (PLACES.test(said.replaceAll("\\", "/"))) return name;
  const flat = flatName(name);
  return isOneOf(FILES, flat) || (!isExact && isOneOf(NAMES, flat)) ? name : undefined;
}

/** The one that a path or a bare name is of. */
export function privateInPath(path: string): string | undefined {
  if (path.length > 1000 || path.includes("\n")) return undefined;
  const file = fileIn(path, !/[\\/]/.test(path));
  return file && /\.key$/i.test(file) && isKeynote(path) ? undefined : file;
}

/** The one that a command is about: `cat ~/app/.env | grep PORT`. */
export const privateInWords = (command: string): string | undefined =>
  command
    .split(/[\s"'`;|&<>()=,:]+/)
    .flatMap((word) => fileIn(word, true) ?? [])
    .at(0);

/** The private file that a title says is open. */
export function privateInTitle(app: AppIdentity, whole: string): string | undefined {
  if (!whole) return undefined;
  const title = ends(whole);
  const kind = kindOf(app);
  // Never let an agent operate Vixi's own consent approval page in a browser.
  if (
    kind === "browser" &&
    title
      .split(SEPARATORS)
      .some((part) => part.replace(AROUND, "").trim().toLowerCase() === "vixi computer use")
  ) {
    return "Vixi Computer Use";
  }
  // "id_token" is a file in an editor and a subject in a browser.
  const isExact = kind !== "other" && kind !== "terminal";
  const [, name, folder] = (!isExact && IN_FOLDER.exec(title)) || [];
  const file =
    (name && PLACES.test(`${folder}/${name}`) ? name : undefined) ??
    // `vim -R .env`: whatever a command is about.
    (kind === "terminal" ? privateInWords(title) : undefined) ??
    // The name may have such a sign in it itself.
    [...title.split(SEPARATORS), title].flatMap((part) => fileIn(part, isExact) ?? []).at(0);
  return unlessTalk(app, file);
}

const CODES_PAGE = /^(?:recovery|backup|scratch|emergency)[-_]?codes?$/i;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const CONSENT_TOKEN = /^[0-9a-f]{48}$/;

/** The same for an address, of a page or of a document. */
export function privateAtAddress(address: string): string | undefined {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:/i.test(address) ? address : `https://${address}`);
  } catch {
    return undefined;
  }
  // Refuse Vixi's own loopback consent page URL so agents cannot self-approve prompts via a browser.
  const token = url.searchParams.get("t");
  if (
    (url.protocol === "http:" || url.protocol === "https:") &&
    LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) &&
    token !== null &&
    CONSENT_TOKEN.test(token)
  ) {
    return "Vixi Computer Use";
  }
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // As it is, then.
  }
  const normalized = path.replace(/\/+/g, "/").replace(/\/+$/, "");
  const name = lastPart(normalized);
  if (!name) return undefined;
  if (url.protocol === "file:") return isPrivateFile(normalized) ? name : undefined;
  if (PLACES.test(normalized)) return name;
  const flat = flatName(name);
  const isFileExport = name.includes(".") && isOneOf(NAMES, flat);
  return isOneOf(FILES, flat) || isFileExport || CODES_PAGE.test(name) ? name : undefined;
}

const TAB = /^(?:tab|radiobutton|tabitem|pagetab)$/;
const ADDRESS_BAR =
  /address|search|adresse|recherche|url|location|omnibox|direcci[oó]n|buscar|アドレス|検索|地址|搜索|주소/i;
/** The file in front, where an editor says so beside the text instead of in its title. */
const PATH_BAR = /^(?:popupbutton|menubutton)$/;

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** The same for what is in a window: the tab in front of an editor, the name of its text, the address of a page. */
export function privateInside(
  app: AppIdentity,
  elements: ReadonlyArray<RawElement>,
  observations: ReadonlyArray<RawElement> = [],
): string | undefined {
  const kind = kindOf(app);
  if (kind === "letters") return undefined;
  const privateListName = (raw: RawElement) => {
    const label = [raw.label, raw.title, raw.description].map(text).find(Boolean) ?? "";
    const value = text(raw.value);
    return (
      (label && isPrivateName(label) ? label : undefined) ??
      (value && isPrivateName(value) ? value : undefined) ??
      privateInTitle(app, label) ??
      privateInTitle(app, value) ??
      privateAtAddress(value) ??
      privateAtAddress(label)
    );
  };
  for (const raw of elements) {
    const role = plainRole(text(raw.role));
    const label = [raw.label, raw.title, raw.description].map(text).find(Boolean) ?? "";
    const value = text(raw.value);
    if (kind === "list") {
      // File managers (e.g. Finder): catch selected private files and Quick Look / Preview pane titles.
      if (raw.selected === true || value === "1") {
        const file = privateListName(raw);
        if (file) return file;
      }
      if (
        (role === "text" || role === "statictext") &&
        label &&
        /preview|quick look/i.test(text(raw.description))
      ) {
        const file = privateListName(raw);
        if (file) return file;
      }
      continue;
    }
    if (kind === "browser") {
      const isBar = !raw.in_web_content && /^(?:textfield|combobox|searchfield|edit)$/.test(role);
      const looksLikeAddress =
        /^(?:https?|file):\/\//i.test(value) || (/^\S*(?:\/|\\)/.test(value) && !/\n/.test(value));
      const isAddress = isBar && ADDRESS_BAR.test(label) && looksLikeAddress;
      const file = isAddress ? privateAtAddress(value) : undefined;
      if (file) return file;
      continue;
    }
    const isFront = TAB.test(role) && (raw.selected === true || value === "1");
    const isText =
      /^(?:textarea|edit|document)$/.test(role) && label !== value && label.length < 200;
    if (!isFront && !isText && !(PATH_BAR.test(role) && kind === "other")) continue;
    // VS Code: ".env, Editor Group 1", ".env, preview"
    const names = isText || isFront ? [label, label.split(", ")[0]!] : [value || label];
    const file = names.flatMap((name) => privateInTitle(app, name) ?? []).at(0);
    if (file) return file;
  }
  if (kind === "list") {
    // Finder's preview pane surfaces the selected file's name as plain observation text even when the row drops `selected`.
    for (const raw of observations) {
      const role = plainRole(text(raw.role));
      if (role !== "" && role !== "text" && role !== "statictext") continue;
      const file = privateListName(raw);
      if (file) return file;
    }
  }
  return undefined;
}

/** The private file that is open in a window, by everything that a read of it says. */
export function privateIn(
  app: AppIdentity,
  state: Readonly<Record<string, unknown>>,
): string | undefined {
  const document = text(state.document);
  return (
    privateInTitle(app, text(state.window_title)) ??
    // Of a list of files it is the folder.
    (document && kindOf(app) !== "list"
      ? unlessTalk(app, privateAtAddress(document))
      : undefined) ??
    privateInside(
      app,
      (Array.isArray(state.elements) ? state.elements : []) as RawElement[],
      (Array.isArray(state.observations) ? state.observations : []) as RawElement[],
    )
  );
}
