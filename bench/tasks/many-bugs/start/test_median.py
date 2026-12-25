import unittest

from median import median


class Test(unittest.TestCase):
    def test(self):
        self.assertTrue(median([3, 1, 2]) == 2)
