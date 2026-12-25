import json
import socket

from daemon import serve


def snapshot(address):
    with socket.create_connection(address, timeout=5) as conn:
        conn.sendall(b'{"cmd":"snapshot"}\n')
        return json.loads(conn.recv(8192))["connections"]


if __name__ == "__main__":
    print(len(snapshot(serve())))
