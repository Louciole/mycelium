"""Request parameters, shared by the route modules: parse them or answer 400.

Vesta hands endpoints query parameters as strings (or a JSON body already parsed),
so every integer or JSON argument goes through one of these.
"""
import json
import math

from vesta import HTTPError


def int_param(self, value, name=None):
    """`value` as an int, or a 400 ("invalid <name>"). A bool is not an integer."""
    if not isinstance(value, bool):
        try:
            return int(value)
        except (TypeError, ValueError):
            pass
    raise HTTPError(self.response, 400, f"invalid {name}" if name else "invalid")


def json_param(self, value, kind=dict, name=None):
    """`value` (JSON text, or already parsed by a JSON body) as a `kind`, or a 400."""
    if not isinstance(value, str) and isinstance(value, kind):
        return value
    try:
        parsed = json.loads(value or "")
    except (TypeError, ValueError):
        parsed = None
    if not isinstance(parsed, kind):
        raise HTTPError(self.response, 400, f"invalid {name}" if name else "invalid")
    return parsed


def is_int(value, low=None, high=None):
    """A real int (not a bool), within [low, high] when given."""
    return (isinstance(value, int) and not isinstance(value, bool)
            and (low is None or value >= low) and (high is None or value <= high))


def is_number(value):
    """A finite int or float (not a bool)."""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
