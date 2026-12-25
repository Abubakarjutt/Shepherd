def charge_client(client, amount):
    if amount < 0:
        raise ValueError("a client cannot be charged a negative amount")
    client.balance += amount
    return client
