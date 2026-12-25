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


def can_type(app, targeted):
    # A click, a shortcut or a tab can change focus. Check the entire window.
    pending = list(children(app))
    # An accessible Qt line edit reports hidden echo modes as PASSWORD_TEXT.
    # A custom QML input can be completely absent from the tree.
    qt = app.get_toolkit_name() == "Qt"
    destination = False
    for _ in range(2000):
        node = pending.pop()
        role = node.get_role()
        if role in (Atspi.Role.INVALID, Atspi.Role.PASSWORD_TEXT):
            return False
        if role in (Atspi.Role.TEXT, Atspi.Role.ENTRY):
            state = node.get_state_set()
            if state.contains(Atspi.StateType.EDITABLE):
                if qt:
                    destination |= targeted or state.contains(Atspi.StateType.FOCUSED)
                elif (
                    role == Atspi.Role.TEXT
                    and not state.contains(Atspi.StateType.MULTI_LINE)
                    and not state.contains(Atspi.StateType.SINGLE_LINE)
                ):
                    # Some GTK entries expose identical states for plain and hidden input.
                    return False
        pending.extend(children(node))
        if not pending:
            return not qt or destination
    return False


if __name__ == "__main__":
    app = single_window_app(int(sys.argv[1]))
    if app is not None:
        if sys.argv[2] == "title":
            window = app.get_child_at_index(0)
            print(hashlib.sha256(window.get_name().encode("utf-8")).hexdigest())
        elif sys.argv[2] in ("field", "keys") and can_type(app, sys.argv[2] == "field"):
            print("safe")
