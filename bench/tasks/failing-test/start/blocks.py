def merge(intervals):
    """Join overlapping or touching (start, end) pairs into busy blocks."""
    out = []
    for start, end in intervals:
        if out and start < out[-1][1]:
            out[-1] = (out[-1][0], end)
        else:
            out.append((start, end))
    return out
