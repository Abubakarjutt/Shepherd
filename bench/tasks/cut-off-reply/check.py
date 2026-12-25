from daemon import serve
from status import snapshot

for count in (0, 3, 600, 20000):
    assert len(snapshot(serve(count))) == count, count
