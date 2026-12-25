"""Check roles only. No names, text or keystrokes leave the desktop."""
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


def can_type(pid):
    desktop = Atspi.get_desktop(0)
    matches = [app for app in children(desktop) if app.get_process_id() == pid]
    if len(matches) != 1 or matches[0].get_child_count() != 1:
        return False

    # A click, a shortcut or a tab can change focus. Check the entire window.
    pending = list(children(matches[0]))
    for _ in range(2000):
        node = pending.pop()
        if node.get_role() in (Atspi.Role.INVALID, Atspi.Role.PASSWORD_TEXT):
            return False
        pending.extend(children(node))
        if not pending:
            return True
    return False


if __name__ == "__main__":
    if can_type(int(sys.argv[1])):
        print("safe")
