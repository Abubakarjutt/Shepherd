import re
from decimal import Decimal


def cents(amount):
    """A money string such as "12.34" or "7" as a whole number of cents."""
    return int(Decimal(amount) * 100)
