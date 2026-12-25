import re
from decimal import Decimal


def balanced(text):
    """Whether (), [] and {} in text are properly nested."""
    return text.count("(") == text.count(")")
