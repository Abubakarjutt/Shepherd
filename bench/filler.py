"""Deterministic prose that carries no figures, so the facts in a task file have to be read."""
import random

WHO = ["The operations group", "Facilities", "The platform team", "Procurement", "The review board", "Support", "The finance partner", "Network engineering"]
DID = ["revisited", "documented", "questioned", "deferred", "approved in principle", "raised concerns about", "asked for notes on", "compared options for"]
WHAT = ["the handover process", "the maintenance window", "the access list", "the incident playbook", "the supplier relationship", "the capacity plan", "the backup rotation", "the onboarding guide"]
WHY = ["after the last review", "ahead of the audit", "because ownership changed", "following user feedback", "while the migration was paused", "to keep the records consistent", "before the freeze", "at the request of the lead"]


def paragraphs(seed: int, count: int) -> list[str]:
    pick = random.Random(seed)
    return [
        " ".join(f"{pick.choice(WHO)} {pick.choice(DID)} {pick.choice(WHAT)} {pick.choice(WHY)}." for _ in range(6))
        for _ in range(count)
    ]
