import re
from decimal import Decimal


def unique(items):
    """items without repeats, keeping first-seen order."""
    return list(dict.fromkeys(items))
