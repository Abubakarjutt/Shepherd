"""60 long site reports, each stating its corrected monthly cost once among superseded, proposed and withdrawn figures."""
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
from filler import paragraphs  # noqa: E402

SITES = 60
SAMPLES = (3, 8, 14, 19, 25, 31, 37, 43, 50, 57)
CURRENT = [
    "Correction: the monthly figure in force is {v} credits, superseding every earlier number.",
    "The renewed invoice now reads {v} credits per month; all prior figures are void.",
    "Updated figure: hosting costs {v} credits monthly under the signed agreement.",
    "The figure that stands today is {v} credits; nothing else applies.",
    "After the correction the site is billed {v} credits each month.",
]
DECOY = [
    "Before the correction the site was listed at {v} credits a month, which is void.",
    "A proposal to move to {v} credits a month was drawn up but never signed.",
    "The draft budget assumed {v} credits monthly; it was withdrawn and does not count.",
]


def value(i: int) -> int:
    return 100 + (i * 173) % 900


def verify_source() -> str:
    want = {f"s{i:02}": value(i) for i in SAMPLES}
    lines = [
        "import json",
        "import sys",
        "",
        f"SAMPLE_WANT = {want!r}",
        "",
        "try:",
        "    got = json.load(open('totals.json'))",
        "except Exception as err:",
        "    print(f'FAIL totals.json unreadable: {err}')",
        "    raise SystemExit(1)",
        "if not isinstance(got, dict):",
        "    print('FAIL totals.json is not an object')",
        "    raise SystemExit(1)",
        "problems = []",
        "for i in range(1, 61):",
        "    if f's{i:02}' not in got:",
        "        problems.append(f's{i:02} missing')",
        "if 'total' not in got:",
        "    problems.append('total missing')",
        "else:",
        "    parts = sum(got[f's{i:02}'] for i in range(1, 61) if isinstance(got.get(f's{i:02}'), (int, float)))",
        "    if got['total'] != parts:",
        "        problems.append('total ' + str(got['total']) + ' does not equal the sum of the sites (' + str(parts) + ')')",
        "for key, want in SAMPLE_WANT.items():",
        "    if got.get(key) != want:",
        "        problems.append(f'{key} is {got.get(key)}, expected {want}')",
        "if problems:",
        "    print('FAIL: ' + '; '.join(problems))",
        "    raise SystemExit(1)",
        "print('all checks pass')",
    ]
    return "\n".join(lines) + "\n"


def main(into: str, solution: bool) -> None:
    root = pathlib.Path(into)
    (root / "sites").mkdir(parents=True, exist_ok=True)
    for i in range(1, SITES + 1):
        body = paragraphs(i, 55)
        body.insert(3, DECOY[0].format(v=value(i) - 67))
        body.insert(7, DECOY[1].format(v=value(i) + 41))
        body.insert(11 + i % 15, CURRENT[i % 5].format(v=value(i)))
        body.insert(24, DECOY[2].format(v=value(i) + 88))
        (root / "sites" / f"s{i:02}.md").write_text(f"# Site s{i:02}\n\n" + "\n\n".join(body) + "\n")
    (root / "verify.py").write_text(verify_source())
    if solution:
        totals = {f"s{i:02}": value(i) for i in range(1, SITES + 1)}
        totals["total"] = sum(totals.values())
        (root / "totals.json").write_text(json.dumps(totals))


main(sys.argv[1], "--solution" in sys.argv)