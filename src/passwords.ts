// Nothing is typed into a password field: what counts as one, and which steps use the keyboard.
import { keysOf, type Step } from "./tools.ts";

/** An element of a window as the driver lists it. */
export type RawElement = Readonly<Record<string, unknown>>;

/** By what the system says it is, or by its name where the system only says that it takes text. */
export function isPasswordField(raw: RawElement): boolean {
  if (raw.is_password === true || raw.isPassword === true) return true;
  const { role, subrole, label, title, description, placeholder, help, automation_id } = raw;
  if (/secure|password/i.test(`${role} ${subrole}`)) return true;
  const takesText = /text|edit|entry|input/i.test(String(role));
  const names = [label, title, description, placeholder, help, automation_id]
    .join(" ")
    .replace(/[_-]+/g, " ");
  return (
    takesText &&
    /(?:\b(?:password|passcode|passphrase|pin|mot de passe|passwort|contrase[nñ]a|senha)\b|パスワード|密码|비밀번호)/i.test(
      names,
    )
  );
}

const MODIFIER = /^(cmd|command|meta|super|win|ctrl|control|alt|option|opt|shift|fn)$/i;
/** Keys that move within a window and leave no text. */
const NAVIGATION =
  /^(return|enter|esc|escape|tab|up|down|left|right|page_?up|page_?down|home|end|f\d{1,2})$/i;

/**
 * Whether a step sends something to whatever has the keyboard. Shortcuts and menu commands count, as both can paste; keys
 * that only move the focus do not.
 */
export function usesKeyboard({ tool, args }: Step): boolean {
  switch (tool) {
    case "type":
    case "set_value":
    case "menu":
      return true;
    case "press":
      return !keysOf(String(args.key)).every((key) => MODIFIER.test(key) || NAVIGATION.test(key));
    default:
      return false;
  }
}

/** Whether text goes on in the next field: a tab in it presses Tab. */
export const spansFields = ({ args }: Step) => /\t./s.test(String(args.text ?? ""));
