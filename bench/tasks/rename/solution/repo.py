import json

from client import Client


def load_clients(path):
    with open(path) as f:
        data = json.load(f)
    rows = data["clients"] if "clients" in data else data["customers"]
    return [Client(r["name"], r["balance"]) for r in rows]
