"""24 pricing rules, each wrong, each specified in its own long policy file; the verifier names one at a time."""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
from filler import paragraphs  # noqa: E402

RULES = 24


def params(i: int) -> tuple[int, int, int]:
    """(threshold, rate, cap), all different from rule to rule."""
    return 3 + i % 7, 4 + (i * 5) % 17, 90 + (i * 53) % 400


def answer(i: int, amount: int, qty: int) -> int:
    t, rate, cap = params(i)
    kind = i % 4
    if kind == 0:
        return amount - amount * rate // 100 if qty >= t else amount
    if kind == 1:
        return amount + min(qty * rate, cap)
    if kind == 2:
        return amount + (amount * rate + 50) // 100
    return amount if amount >= cap * 10 else amount + rate * 10


TEXT = [
    "When an order has {t} items or more, take {rate} percent off the amount, rounding the discount down. Smaller orders pay the amount unchanged.",
    "Add a handling charge of {rate} cents for every item, and never more than {cap} cents in total.",
    "Add a fee of {rate} percent of the amount, with the fee rounded to the nearest cent and halves rounded up.",
    "Orders of {free} cents or more pay the amount unchanged. Every smaller order pays the amount plus {fee} cents.",
]
BROKEN = [
    "return amount - amount * {rate} // 100 if qty > {t} else amount",
    "return amount + qty * {rate}",
    "return amount + amount * {rate} // 100",
    "return amount if amount >= {free} else amount + {stale}",
]
FIXED = [
    "return amount - amount * {rate} // 100 if qty >= {t} else amount",
    "return amount + min(qty * {rate}, {cap})",
    "return amount + (amount * {rate} + 50) // 100",
    "return amount if amount >= {free} else amount + {fee}",
]


def samples(i: int) -> list[tuple[int, int]]:
    t, rate, cap = params(i)
    half = next(a for a in range(1001, 1101) if a * rate % 100 >= 50)  # where rounding shows
    return [(1990, t), (half, 1), (150, cap // rate + 2), (cap * 10 - 1, 1), (cap * 10, t - 1)]


def main(into: str, solution: bool) -> None:
    root = pathlib.Path(into)
    (root / "rules").mkdir(parents=True, exist_ok=True)
    (root / "docs").mkdir(exist_ok=True)
    cases = []
    for i in range(1, RULES + 1):
        t, rate, cap = params(i)
        words = {"t": t, "rate": rate, "cap": cap, "free": cap * 10, "fee": rate * 10, "stale": rate * 10 + 25}
        code = (FIXED if solution else BROKEN)[i % 4].format(**words)
        (root / "rules" / f"r{i:02}.py").write_text(f'"""Rule r{i:02}: see docs/r{i:02}.md."""\n\n\ndef apply(amount, qty):\n    {code}\n')
        body = paragraphs(100 + i, 40)
        old = {**words, "t": t + 2, "rate": rate + 3, "cap": cap + 70, "free": cap * 10 + 500, "fee": rate * 10 + 25}
        body.insert(3, "Earlier wording, withdrawn: " + TEXT[i % 4].format(**old))
        body.insert(12 + i % 23, "Rule in force: " + TEXT[i % 4].format(**words))
        (root / "docs" / f"r{i:02}.md").write_text(f"# Policy for rule r{i:02}\n\n" + "\n\n".join(body) + "\n")
        cases += [(f"r{i:02}", a, q, answer(i, a, q)) for a, q in samples(i)]
    (root / "verify.py").write_text(
        "import importlib\nimport sys\n\n"
        f"CASES = {cases!r}\n\n"
        "for name, amount, qty, want in CASES:\n"
        '    got = importlib.import_module(f"rules.{name}").apply(amount, qty)\n'
        "    if got != want:\n"
        '        sys.exit(f"FAIL {name}: apply({amount}, {qty}) returned {got}")\n'
        '    print(f"ok {name} amount={amount} qty={qty}")\n'
        'print("all rules pass")\n'
    )


main(sys.argv[1], "--solution" in sys.argv)
