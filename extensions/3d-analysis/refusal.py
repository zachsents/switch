"""Which ValueErrors are a no to the caller's arguments. This extension says no by raising ValueError (sbmcp.Refused in
the server, plain ValueError in a worker, which can't import sbmcp: it takes over stdout): one raised by its own code is
a refusal, the caller's to fix; one from a library under it (numpy's shapes not matching, a JSON parse) is a fault."""
import os

HERE = os.path.dirname(os.path.abspath(__file__))


def raised_here(e):
    """Whether this extension's own code raised the ValueError e, not a library under it."""
    if not isinstance(e, ValueError) or e.__traceback__ is None:
        return False
    tb = e.__traceback__
    while tb.tb_next:
        tb = tb.tb_next
    return os.path.dirname(os.path.abspath(tb.tb_frame.f_code.co_filename)) == HERE
