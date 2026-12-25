import re
from decimal import Decimal


def median(values):
    """The median of a non-empty list in any order."""
    s = sorted(values)
    m = len(s) // 2
    return s[m] if len(s) % 2 else (s[m - 1] + s[m]) / 2
