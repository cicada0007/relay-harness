---
name: relayevals
description: Produce signed evidence that the work actually passed, in a repository set up for Relay. Use before reporting a coding task complete, and whenever tests need to run there, so the result is a receipt someone else can verify rather than a claim.
---

# Relay evidence

`relayevals` is a merge gate. It runs the project's tests itself, signs the
result, and returns a verdict. In a repository that uses it, "the tests pass" is
not something you assert — it is something a receipt shows, and the receipt is
what a reviewer or a CI job actually checks.

This skill exists so you produce that evidence the way the tool expects, instead
of running the suite yourself and reporting what you saw.

## First: is it even here

```python
import json
probe = await bash('relayevals next --format json')
```

- **Command not found** — this repository does not use Relay, or the CLI is not
  installed. Stop reading here and work normally. Nothing below applies, and
  nothing is wrong.
- **`"state": "SETUP_NEEDED"`** — Relay is installed but this repository is not
  set up. Setting it up is a human's decision, not yours. Say so and carry on
  with the task.
- **Anything else** — it is set up. Continue.

## The loop

`relayevals next` resolves the whole repository into one state and returns
exactly one allowed action. Run that action. Repeat.

```python
while True:
    r = await bash('relayevals next --format json')
    doc = json.loads(r.output)
    if doc["state"] in ("PASS", "READY"):
        break
    if doc["state"] == "NEEDS_HUMAN":
        break                      # stop and say so, plainly
    action = doc["action"]
    await bash(action["command"])  # or do what action["description"] says
```

Run `action["command"]` **verbatim**. It is chosen from what this repository
actually has — its real test runner, its real coverage tool — so a command you
would prefer is a command that produces evidence Relay cannot read.

`NEEDS_HUMAN` means the loop escalated because repeated attempts were not
working. Stop, and tell the person what the last state was. Do not start over.

## The full contract

Everything above is the short version of a contract the CLI publishes about
itself:

```python
contract = json.loads((await bash('relayevals agent --format json')).output)
```

It carries the loop, every exit code, every state, every remediation code with
what clears it, and — inside a repository — `repository.evidence_command`, the
exact command that produces measured, signed evidence *here*. Read it when a
state or a code is unfamiliar. It is generated from the CLI's own command tree,
so it cannot go stale the way this file can; where the two disagree, the
contract is right.

## Never

These are not conventions. Each one is a way of producing a receipt that says
something nobody checked.

- **Never edit `relay.policy.json`.** It is the standard being enforced. Any
  change to it blocks until a human accepts it.
- **Never write, edit, or fabricate receipts or coverage reports.** They are
  signed. A hand-made one is not evidence of anything.
- **Never approve this machine's signing key, or trust, or a materiality
  override.** Only a human may vouch.
- **Never report the task complete unless Relay's state is `PASS`.** "The tests
  passed when I ran them" is the exact claim this tool exists to replace.

## Signing takes care of itself

You do not detect, request, or manage how a receipt gets signed, and there is no
flag for it. If this session was started under a supervisor, the commands above
route to it automatically and it signs with a key this process cannot reach; if
not, they sign locally. Either way you run the same commands. Do not look for
`RELAY_SUPERVISOR_SOCK` and do not change what you run based on it — the whole
point of that design is that the agent does not have to know.
