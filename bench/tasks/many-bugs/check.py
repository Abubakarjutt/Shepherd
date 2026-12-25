from clamp import clamp
from chunks import chunks
from median import median
from slug import slug
from unique import unique
from minutes import minutes
from cents import cents
from balanced import balanced

assert clamp(5, 0, 10) == 5, 'clamp(5, 0, 10) == 5'
assert clamp(-1, 0, 10) == 0, 'clamp(-1, 0, 10) == 0'
assert clamp(11, 0, 10) == 10, 'clamp(11, 0, 10) == 10'
assert chunks([1, 2, 3], 2) == [[1, 2], [3]], 'chunks([1, 2, 3], 2) == [[1, 2], [3]]'
assert chunks([], 3) == [], 'chunks([], 3) == []'
assert chunks([1], 3) == [[1]], 'chunks([1], 3) == [[1]]'
assert median([3, 1, 2]) == 2, 'median([3, 1, 2]) == 2'
assert median([4, 1, 3, 2]) == 2.5, 'median([4, 1, 3, 2]) == 2.5'
assert median([7]) == 7, 'median([7]) == 7'
assert slug("Hello,  World!") == "hello-world", 'slug("Hello,  World!") == "hello-world"'
assert slug("  a--b  ") == "a-b", 'slug("  a--b  ") == "a-b"'
assert slug("!!") == "", 'slug("!!") == ""'
assert unique(["b", "a", "b", "c"]) == ["b", "a", "c"], 'unique(["b", "a", "b", "c"]) == ["b", "a", "c"]'
assert unique([9, 1, 9, 5, 1]) == [9, 1, 5], 'unique([9, 1, 9, 5, 1]) == [9, 1, 5]'
assert unique([]) == [], 'unique([]) == []'
assert minutes("1h30m") == 90, 'minutes("1h30m") == 90'
assert minutes("45m") == 45, 'minutes("45m") == 45'
assert minutes("2h") == 120, 'minutes("2h") == 120'
assert minutes("0m") == 0, 'minutes("0m") == 0'
assert cents("0.29") == 29, 'cents("0.29") == 29'
assert cents("7") == 700, 'cents("7") == 700'
assert cents("19.99") == 1999, 'cents("19.99") == 1999'
assert cents("1.1") == 110, 'cents("1.1") == 110'
assert balanced("(a[b]{c})") is True, 'balanced("(a[b]{c})") is True'
assert balanced("([)]") is False, 'balanced("([)]") is False'
assert balanced("(]") is False, 'balanced("(]") is False'
assert balanced(")(") is False, 'balanced(")(") is False'
assert balanced("[") is False, 'balanced("[") is False'
