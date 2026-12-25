def conflicts(intervals):
    """Pairs of meetings that overlap. Touching is not a conflict."""
    ordered = sorted(intervals)
    return [(a, b) for i, a in enumerate(ordered) for b in ordered[i + 1:] if b[0] < a[1]]
