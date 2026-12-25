def charge_customer(customer, amount):
    if amount < 0:
        raise ValueError("a customer cannot be charged a negative amount")
    customer.balance += amount
    return customer
