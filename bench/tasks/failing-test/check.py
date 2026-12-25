from blocks import merge
from conflicts import conflicts

assert merge([(1, 2), (2, 3)]) == [(1, 3)]
assert merge([(1, 10), (2, 3)]) == [(1, 10)]
assert merge([(8, 9), (1, 4), (3, 5)]) == [(1, 5), (8, 9)]
assert merge([]) == []
assert conflicts([(1, 2), (2, 3)]) == []
assert conflicts([(1, 5), (2, 3)]) == [((1, 5), (2, 3))]
