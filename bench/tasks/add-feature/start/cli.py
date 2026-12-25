import argparse

from render import table
from store import load


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("file")
    args = parser.parse_args(argv)
    print(table(load(args.file)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
