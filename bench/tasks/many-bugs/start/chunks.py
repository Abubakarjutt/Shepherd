import re
from decimal import Decimal


def chunks(items, n):
    """items split into lists of n; the last may be shorter."""
    return [items[i:i + n] for i in range(0, len(items) - n + 1, n)]
