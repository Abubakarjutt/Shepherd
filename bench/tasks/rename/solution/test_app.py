import unittest

from billing import charge_client
from client import Client
from repo import load_clients
from report import client_report


class AppTest(unittest.TestCase):
    def test_report(self):
        self.assertEqual(client_report(load_clients("data.json")), "2 clients, total balance 12")

    def test_charge(self):
        self.assertEqual(charge_client(Client("x"), 3).balance, 3)
