import re
from decimal import Decimal


def clamp(x, lo, hi):
    """x limited to the range lo..hi."""
    return max(lo, min(x, lo))
