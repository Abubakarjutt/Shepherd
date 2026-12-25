"""45 long site reports, each stating its current monthly cost once, among superseded and proposed ones."""
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
from filler import paragraphs  # noqa: E402

SITES = 45
CURRENT = [
    "The renewal signed this spring set the hosting at {v} credits a month.",
    "Finance now pays {v} credits each month for this site.",
    "The monthly figure in force today is {v} credits.",
    "Since the contract change the invoice has read {v} credits per month.",
    "Hosting is billed at {v} credits monthly under the signed agreement.",
]
DECOY = [
    "Before the renewal the site cost {v} credits a month, which no longer applies.",
    "A proposal to move to {v} credits a month was approved in principle and then withdrawn.",
    "The draft budget for next year assumes {v} credits monthly, but nothing is signed.",
]


def value(i: int) -> int:
    return 100 + (i * 137) % 900


def main(into: str, solution: bool) -> None:
    root = pathlib.Path(into)
    (root / "sites").mkdir(parents=True, exist_ok=True)
    for i in range(1, SITES + 1):
        body = paragraphs(i, 28)
        body.insert(2, DECOY[i % 3].format(v=value(i) + 41))
        body.insert(8 + i % 17, CURRENT[i % 5].format(v=value(i)))
        body.insert(27, DECOY[(i + 1) % 3].format(v=value(i) - 23))
        (root / "sites" / f"s{i:02}.md").write_text(f"# Site s{i:02}\n\n" + "\n\n".join(body) + "\n")
    if solution:
        totals = {f"s{i:02}": value(i) for i in range(1, SITES + 1)}
        totals["total"] = sum(totals.values())
        (root / "totals.json").write_text(json.dumps(totals))


main(sys.argv[1], "--solution" in sys.argv)
