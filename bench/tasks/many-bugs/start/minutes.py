import re
from decimal import Decimal


def minutes(text):
    """Minutes in a duration such as "1h30m", "2h" or "45m"."""
    h, m = text.split("h")
    return int(h) * 60 + int(m.rstrip("m"))
