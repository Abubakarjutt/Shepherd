"""30 pricing rules with dependencies, each wrong, each specified in its own long policy file; the verifier names one at a time."""
import pathlib
import random
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
from filler import paragraphs  # noqa: E402

RULES = 30
# Fixed-seed irregular deep positions for the rule-in-force line. A learnable pattern (the old
# +2-per-rule) lets the agent jump straight to one offset and read only a few lines, never forcing
# trims; irregular positions make paging through chunks the only way to find each rule.
_rule_rng = random.Random(20270101)
RULE_POS = [55 + _rule_rng.randrange(40) for _ in range(RULES + 1)]


def params(i: int) -> tuple[int, int, int]:
    """(threshold, rate, cap), all different from rule to rule."""
    return 3 + i % 7, 4 + (i * 5) % 17, 90 + (i * 53) % 400


def answer(i: int, amount: int, qty: int) -> int:
    t, rate, cap = params(i)
    kind = i % 5
    if kind == 0:
        return amount - amount * rate // 100 if qty >= t else amount
    if kind == 1:
        return amount + min(qty * rate, cap)
    if kind == 2:
        return amount + (amount * rate + 50) // 100
    if kind == 3:
        return amount if amount >= cap * 10 else amount + rate * 10
    # combined rule: apply r(i-2) first, then r(i-1) to that result
    return answer(i - 1, answer(i - 2, amount, qty), qty)


TEXT = [
    "When an order has {t} items or more, take {rate} percent off the amount, rounding the discount down. Smaller orders pay the amount unchanged.",
    "Add a handling charge of {rate} cents for every item, and never more than {cap} cents in total.",
    "Add a fee of {rate} percent of the amount, with the fee rounded to the nearest cent and halves rounded up.",
    "Orders of {free} cents or more pay the amount unchanged. Every smaller order pays the amount plus {fee} cents.",
    "This rule combines two others: first apply rule r{a:02} exactly as its own policy says, then apply rule r{b:02} to that result, exactly as its own policy says.",
]
BROKEN = [
    "return amount - amount * {rate} // 100 if qty > {t} else amount",
    "return amount + qty * {rate}",
    "return amount + amount * {rate} // 100",
    "return amount if amount >= {free} else amount + {stale}",
    "from rules import r{a:02}, r{b:02}\n    return r{a:02}.apply(r{b:02}.apply(amount, qty), qty)",
]
FIXED = [
    "return amount - amount * {rate} // 100 if qty >= {t} else amount",
    "return amount + min(qty * {rate}, {cap})",
    "return amount + (amount * {rate} + 50) // 100",
    "return amount if amount >= {free} else amount + {fee}",
    "from rules import r{a:02}, r{b:02}\n    return r{b:02}.apply(r{a:02}.apply(amount, qty), qty)",
]


def samples(i: int) -> list[tuple[int, int]]:
    t, rate, cap = params(i)
    kind = i % 5
    half = next(a for a in range(1001, 1101) if a * rate % 100 >= 50)  # where rounding shows
    if kind == 0:
        return [(1990, t), (1990, t - 1), (500, t + 1), (half, 1), (150, 2)]
    if kind == 1:
        return [(100, cap // rate + 2), (100, cap // rate + 5), (100, 1), (half, 3), (2500, 2)]
    if kind == 2:
        return [(half, 1), (1990, 1), (150, 2), (5000, 5), (0, 0)]
    if kind == 3:
        return [(cap * 10 - 1, 1), (cap * 10, 1), (cap * 10 + 1, 2), (50, 1), (2500, 3)]
    return [(0, 1), (150, 5), (2500, 2), (1990, 9), (5000, 1)]


def main(into: str, solution: bool) -> None:
    root = pathlib.Path(into)
    (root / "rules").mkdir(parents=True, exist_ok=True)
    (root / "docs").mkdir(exist_ok=True)
    cases = []
    for i in range(1, RULES + 1):
        t, rate, cap = params(i)
        kind = i % 5
        words = {"t": t, "rate": rate, "cap": cap, "free": cap * 10, "fee": rate * 10, "stale": rate * 10 + 25, "a": i - 2, "b": i - 1}
        code = (FIXED if solution else BROKEN)[kind].format(**words)
        (root / "rules" / f"r{i:02}.py").write_text(f'"""Rule r{i:02}: see docs/r{i:02}.md."""\n\n\ndef apply(amount, qty):\n    {code}\n')
        body = paragraphs(100 + i, 100)
        pos = RULE_POS[i]
        if kind == 4:
            body.insert(3, f"Earlier wording, withdrawn: this rule once applied r{i - 1:02} first, then r{i - 2:02} to that result.")
            body.insert(pos, "Rule in force: " + TEXT[4].format(**words))
        else:
            old = {**words, "t": t + 2, "rate": rate + 3, "cap": cap + 70, "free": cap * 10 + 500, "fee": rate * 10 + 25}
            body.insert(3, "Earlier wording, withdrawn: " + TEXT[kind].format(**old))
            body.insert(pos, "Rule in force: " + TEXT[kind].format(**words))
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