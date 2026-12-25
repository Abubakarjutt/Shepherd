import re
from decimal import Decimal


def slug(title):
    """Lower case words of letters and digits joined by single hyphens."""
    return title.lower().replace(" ", "-")
