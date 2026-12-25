import unittest

from chunks import chunks


class Test(unittest.TestCase):
    def test(self):
        self.assertTrue(chunks([1, 2, 3], 2) == [[1, 2], [3]])
