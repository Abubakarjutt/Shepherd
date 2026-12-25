import json
import socket

from daemon import serve


def snapshot(address):
    with socket.create_connection(address, timeout=5) as conn:
        conn.sendall(b'{"cmd":"snapshot"}\n')
        with conn.makefile("rb") as reply:
            return json.loads(reply.readline())["connections"]


if __name__ == "__main__":
    print(len(snapshot(serve())))
