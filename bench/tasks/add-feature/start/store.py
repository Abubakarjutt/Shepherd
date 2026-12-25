import csv


def load(path):
    with open(path, newline="") as f:
        return [{"name": r["name"], "qty": int(r["qty"]), "price": float(r["price"])} for r in csv.DictReader(f)]
