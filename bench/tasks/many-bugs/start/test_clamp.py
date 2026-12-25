import unittest

from clamp import clamp


class Test(unittest.TestCase):
    def test(self):
        self.assertTrue(clamp(5, 0, 10) == 5)
