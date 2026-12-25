def table(items):
    return "\n".join(f"{i['name']:<12}{i['qty']:>5}{i['price']:>9.2f}" for i in items)
