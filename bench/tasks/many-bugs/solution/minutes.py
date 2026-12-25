import re
from decimal import Decimal


def minutes(text):
    """Minutes in a duration such as "1h30m", "2h" or "45m"."""
    found = re.fullmatch(r"(?:(\d+)h)?(?:(\d+)m)?", text)
    return int(found[1] or 0) * 60 + int(found[2] or 0)
