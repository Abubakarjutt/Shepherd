import unittest

from unique import unique


class Test(unittest.TestCase):
    def test(self):
        self.assertTrue(unique(["b", "a", "b", "c"]) == ["b", "a", "c"])
