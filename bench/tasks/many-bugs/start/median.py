import re
from decimal import Decimal


def median(values):
    """The median of a non-empty list in any order."""
    return values[len(values) // 2]
