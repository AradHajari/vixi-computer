"""Check window ownership and field roles without requesting field values."""
import hashlib
import sys

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi


def children(node):
    count = node.get_child_count()
    if not 0 <= count <= 2000:
        raise ValueError("Incomplete accessibility tree")
    for index in range(count):
        yield node.get_child_at_index(index)


def single_window_app(pid):
    desktop = Atspi.get_desktop(0)
    matches = [app for app in children(desktop) if app.get_process_id() == pid]
    if len(matches) != 1 or matches[0].get_child_count() != 1:
        return None
    return matches[0]


def can_type(app):
    # A click, a shortcut or a tab can change focus. Check the entire window.
    pending = list(children(app))
    # Qt reports every hidden echo mode as PASSWORD_TEXT. Its ordinary line
    # edits, like some hidden GTK entries, can lack both line-count states.
    qt = app.get_toolkit_name() == "Qt"
    for _ in range(2000):
        node = pending.pop()
        role = node.get_role()
        if role in (Atspi.Role.INVALID, Atspi.Role.PASSWORD_TEXT):
            return False
        if not qt and role == Atspi.Role.TEXT:
            # Some GTK entries expose identical states for plain and hidden input.
            state = node.get_state_set()
            if (
                state.contains(Atspi.StateType.EDITABLE)
                and not state.contains(Atspi.StateType.MULTI_LINE)
                and not state.contains(Atspi.StateType.SINGLE_LINE)
            ):
                return False
        pending.extend(children(node))
        if not pending:
            return True
    return False


if __name__ == "__main__":
    app = single_window_app(int(sys.argv[1]))
    if app is not None:
        if sys.argv[2] == "title":
            window = app.get_child_at_index(0)
            print(hashlib.sha256(window.get_name().encode("utf-8")).hexdigest())
        elif sys.argv[2] == "input" and can_type(app):
            print("safe")
