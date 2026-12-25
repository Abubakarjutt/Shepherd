import unittest

from billing import charge_customer
from customer import Customer
from repo import load_customers
from report import customer_report


class AppTest(unittest.TestCase):
    def test_report(self):
        self.assertEqual(customer_report(load_customers("data.json")), "2 customers, total balance 12")

    def test_charge(self):
        self.assertEqual(charge_customer(Customer("x"), 3).balance, 3)
