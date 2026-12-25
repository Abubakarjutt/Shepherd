def client_report(clients):
    total = sum(c.balance for c in clients)
    return f"{len(clients)} clients, total balance {total}"
