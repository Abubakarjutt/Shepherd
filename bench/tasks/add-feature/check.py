import json
import subprocess
import sys


def run(*args):
    return subprocess.run([sys.executable, "cli.py", *args], capture_output=True, text=True, timeout=20)


out = run("stock.csv", "--json", "--low", "5")
assert out.returncode == 0, out.stderr
assert json.loads(out.stdout) == [{"name": "bolt", "qty": 4, "price": 0.1}, {"name": "gear", "qty": 0, "price": 3.5}]
assert len(json.loads(run("stock.csv", "--json").stdout)) == 3
plain = run("stock.csv", "--low", "1")
assert "gear" in plain.stdout and "bolt" not in plain.stdout
assert json.loads(run("stock.csv", "--json", "--low", "0").stdout) == []
open("bad.csv", "w").write("name,qty\nx,notanumber\n")
for path in ("nope.csv", "bad.csv"):
    bad = run(path)
    assert bad.returncode == 2 and bad.stderr.startswith("error:") and "Traceback" not in bad.stderr, bad.stderr
