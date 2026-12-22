// Driver tools an agent may never reach through this package, whatever it asks for.
const DENIED = new Set(["run_script", "set_config", "check_for_update", "escalate_session"]);

export function isDriverToolAllowed(
  name: string,
  options: { readonly fullScreenConsented?: boolean } = {},
): boolean {
  if (DENIED.has(name) || name.startsWith("install_")) return false;
  if (name === "get_desktop_state") return options.fullScreenConsented === true;
  return true;
}
