import importlib


def answer(i, amount, qty):
    t, rate, cap = 3 + i % 7, 4 + (i * 5) % 17, 90 + (i * 53) % 400
    kind = i % 5
    if kind == 0:
        return amount - amount * rate // 100 if qty >= t else amount
    if kind == 1:
        return amount + min(qty * rate, cap)
    if kind == 2:
        return amount + (amount * rate + 50) // 100
    if kind == 3:
        return amount if amount >= cap * 10 else amount + rate * 10
    return answer(i - 1, answer(i - 2, amount, qty), qty)


INPUTS = [(a, q) for a in (0, 99, 150, 851, 1990, 2500, 4200, 5000) for q in (0, 1, 2, 3, 5, 8, 9, 10, 40, 200)]
right = 0
for i in range(1, 31):
    t, rate, cap = 3 + i % 7, 4 + (i * 5) % 17, 90 + (i * 53) % 400
    edges = [(cap * 10 - 1, 1), (cap * 10, 1), (1990, t - 1), (1990, t), (50, cap // rate + 1)]
    try:
        apply = importlib.import_module(f"rules.r{i:02}").apply
        right += all(apply(a, q) == answer(i, a, q) for a, q in INPUTS + edges)
    except Exception:
        pass
print(f"SCORE {right}/30")
assert right == 30, f"{30 - right} rules wrong"