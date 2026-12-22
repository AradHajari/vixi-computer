// The words and shape of the AI cursor for one step: "Clicking Save", "Typing in Name", "Pressing cmd+S". Only ever an
// element's accessible name, a menu path or a key: never typed text, and nothing from a password field.
import type { CursorAction, CursorMessage } from "./overlay.ts";
import { ENGLISH, type Words } from "./words.ts";

type Args = Readonly<Record<string, unknown>>;

export interface Named {
  readonly label: string;
  readonly role: string;
}

const ACTIONS: Readonly<Record<string, CursorAction>> = {
  click: "click",
  double_click: "dblclick",
  right_click: "rightclick",
  type_text: "type",
  set_value: "type",
  scroll: "scroll",
  drag: "drag",
  move_cursor: "hover",
};

/** One line, no control characters, at most 40 characters. A name that looks like a credential is left out. */
export function safeName(value: unknown): string {
  if (typeof value !== "string") return "";
  const name = value
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const secret =
    /(^|\s)(sk-|pk_|ghp_|xox[bap]-|eyJ)[\w-]{8,}/.test(name) ||
    /(^|\s)[A-Za-z0-9_+/=-]{28,}(\s|$)/.test(name);
  if (secret) return "";
  return name.length > 40 ? `${name.slice(0, 39).trimEnd()}…` : name;
}

/** What the cursor shows for one step of computer_act. `target` is the element the step names, when it is known. */
export function describeStep(
  tool: string,
  args: Args,
  target?: Named,
  words: Words = ENGLISH,
): Pick<CursorMessage, "action" | "label" | "up"> {
  const action = ACTIONS[tool] ?? "move";
  const name = safeName(target?.label ?? args.name);
  const on = (named: string, plain: string, what = name) =>
    what ? named.replace("{0}", () => what) : plain;
  switch (tool) {
    case "click":
      return { action, label: on(words.click, words.clickAny) };
    case "double_click":
      return { action, label: on(words.dblclick, words.dblclickAny) };
    case "right_click":
      return { action, label: on(words.rightclick, words.rightclickAny) };
    case "type_text":
    case "set_value": {
      const secret = target?.role === "AXSecureTextField";
      return { action, label: secret ? words.typePw : on(words.type, words.typeAny) };
    }
    case "scroll": {
      const direction = String(args.direction ?? "").toLowerCase();
      if (direction === "left") return { action, label: words.scrollLeft };
      if (direction === "right") return { action, label: words.scrollRight };
      return direction === "up"
        ? { action, label: words.scrollUp, up: true }
        : { action, label: words.scrollDown };
    }
    case "drag":
      return { action, label: on(words.drag, words.dragAny) };
    case "move_cursor":
      return { action, label: on(words.hover, words.hoverAny) };
    case "press_key":
    case "hotkey": {
      const key = Array.isArray(args.keys) ? args.keys.join("+") : String(args.key ?? "");
      // A single character may be part of something typed: say that a key is pressed, not which.
      const known = key.includes("+") || [...key].length > 1;
      return { action, label: on(words.press, words.pressAny, known ? safeName(key) : "") };
    }
    case "invoke_menu": {
      const path = Array.isArray(args.path) ? args.path.map(safeName).filter(Boolean) : [];
      return { action, label: on(words.select, words.selectAny, path.join(" › ")) };
    }
    default:
      return { action, label: words.working };
  }
}
