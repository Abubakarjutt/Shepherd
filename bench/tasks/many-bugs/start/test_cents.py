import unittest

from cents import cents


class Test(unittest.TestCase):
    def test(self):
        self.assertTrue(cents("0.29") == 29)
