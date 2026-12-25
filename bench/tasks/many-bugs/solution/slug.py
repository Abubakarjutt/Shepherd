import re
from decimal import Decimal


def slug(title):
    """Lower case words of letters and digits joined by single hyphens."""
    return "-".join(re.findall(r"[a-z0-9]+", title.lower()))
