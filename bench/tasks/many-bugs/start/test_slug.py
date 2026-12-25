import unittest

from slug import slug


class Test(unittest.TestCase):
    def test(self):
        self.assertTrue(slug("Hello,  World!") == "hello-world")
