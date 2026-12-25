"""A stand-in daemon: one JSON reply line per request, then it keeps the connection open."""
import json
import socket
import threading

COUNT = 600


def serve(count=COUNT):
    server = socket.socket()
    server.bind(("127.0.0.1", 0))
    server.listen()

    def handle(conn):
        with conn:
            conn.recv(1024)
            rows = [{"id": i, "remote": f"10.0.{i % 250}.{i % 99}:443", "process": "app"} for i in range(count)]
            data = (json.dumps({"connections": rows}) + "\n").encode()
            for start in range(0, len(data), 4096):
                conn.sendall(data[start:start + 4096])
            conn.recv(1024)

    def loop():
        while True:
            conn, _ = server.accept()
            threading.Thread(target=handle, args=(conn,), daemon=True).start()

    threading.Thread(target=loop, daemon=True).start()
    return server.getsockname()
