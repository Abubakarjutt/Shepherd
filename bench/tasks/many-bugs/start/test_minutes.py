import unittest

from minutes import minutes


class Test(unittest.TestCase):
    def test(self):
        self.assertTrue(minutes("1h30m") == 90)
        self.assertTrue(minutes("45m") == 45)
