import json

from customer import Customer


def load_customers(path):
    with open(path) as f:
        return [Customer(r["name"], r["balance"]) for r in json.load(f)["customers"]]
