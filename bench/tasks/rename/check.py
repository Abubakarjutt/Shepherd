import json
import os
import re
import subprocess
import sys

assert not os.path.exists("customer.py")
from billing import charge_client
from client import Client
from repo import load_clients
from report import client_report

assert client_report(load_clients("data.json")) == "2 clients, total balance 12"
json.dump({"clients": [{"name": "n", "balance": 1}]}, open("new.json", "w"))
assert client_report(load_clients("new.json")) == "1 clients, total balance 1"
assert charge_client(Client("x"), 2).balance == 2
try:
    charge_client(Client("x"), -1)
except ValueError as err:
    assert "client" in str(err)
else:
    raise AssertionError("negative charge accepted")
for name in os.listdir("."):
    if name.endswith(".py") and name not in ("repo.py", "check.py"):
        assert not re.search("customer", open(name).read(), re.I), name
assert subprocess.run([sys.executable, "-m", "unittest", "-q"], capture_output=True, timeout=30).returncode == 0
