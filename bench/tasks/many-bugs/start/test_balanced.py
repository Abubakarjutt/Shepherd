import unittest

from balanced import balanced


class Test(unittest.TestCase):
    def test(self):
        self.assertTrue(balanced("(a[b]{c})") is True)
        self.assertTrue(balanced("([)]") is False)
