import argparse
import json
import sys

from render import table
from store import load


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("file")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--low", type=int)
    args = parser.parse_args(argv)
    try:
        items = load(args.file)
    except (OSError, KeyError, ValueError, TypeError) as err:
        print(f"error: {err}", file=sys.stderr)
        return 2
    if args.low is not None:
        items = [i for i in items if i["qty"] < args.low]
    print(json.dumps(items) if args.json else table(items))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
