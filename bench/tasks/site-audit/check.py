import json

want = {f"s{i:02}": 100 + (i * 137) % 900 for i in range(1, 46)}
try:
    got = json.load(open("totals.json"))
    assert isinstance(got, dict)
except Exception as err:
    print(f"SCORE 0/{len(want)}")
    raise SystemExit(f"no usable totals.json: {err}")
right = sum(got.get(k) == v for k, v in want.items())
print(f"SCORE {right}/{len(want)}")
assert right == len(want), f"{len(want) - right} sites wrong or missing"
assert got.get("total") == sum(want.values()), "total is wrong"
