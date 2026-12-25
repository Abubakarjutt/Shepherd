def customer_report(customers):
    total = sum(c.balance for c in customers)
    return f"{len(customers)} customers, total balance {total}"
