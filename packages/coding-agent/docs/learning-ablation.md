# The learning ablation: does continual learning help?

Relay's `/refine` writes what it learns into a store on your machine, and every later session reads it. Whether that makes Relay better at your work is a question, not a feature description — and the only honest way to answer it is to run the same stream of tasks with learning on and with learning off, and compare.

The **learning ablation** does that. It is off by default. Turned on, every task a `relay queue` run claims is put in one of three arms, and the panel's Learning page compares them.

## 1. The three arms

| Arm | What the task's `/refine` does |
| --- | --- |
| `on` | Reads the learning store and writes back to it. This is what every task did before the ablation existed. |
| `frozen` | Reads the store as it stands and writes **nothing** back. The task works from what was learned without adding to it. |
| `off` | Neither reads nor writes. The task works from an empty store. |

`frozen` still runs `/refine`, and the session is still told what it concluded — only the writing is held. That is deliberate: it keeps the three arms costing about the same, so a difference in resolved rate is about the learning and not about one arm skipping a model call the others made.

**Only the global store is ablated.** A session's own local harness state lives and ends with that session, so it is working memory for one task rather than learning carried between tasks. Every arm leaves it alone.

## 2. How a task lands in an arm

The arm is a pure function of the task id:

```
arm = ["off", "on", "frozen"][ FNV-1a(taskId) mod 3 ]
```

Three things follow, and all three matter:

- **The same task always lands in the same arm.** A retry, an attempt a stopped run resumes, or the panel recomputing the arm months later all agree.
- **No task is counted in two arms.** The arm is fixed once, before the task's first attempt, and never rolled again.
- **The arm does not depend on anything else.** Not on when the task ran, not on how full the arms were, not on which machine claimed it. Nothing about the assignment can drift with load.

The arm is written onto the task and onto its `route.assigned` event, so the arms can be counted from a run log alone, even after retention has pruned the task file.

## 3. Turning it on

The ablation is an organization-level policy:

```bash
relay policy --learning-ablation on     # split the task stream three ways
relay policy --learning-ablation off    # back to: every task learns
relay policy                            # what is in force now
```

It is stored as `learningAblation` in `~/.relay/agent/policies.json`, beside the spending ceilings. Leave it off and nothing is split: every task runs with learning on, as it always has. Each `relay queue run` says once, when it starts, that the split is on.

Turning it on has a real cost, and it is worth being clear about it: **a third of your tasks will then run with no learning at all, and a third with the learning store held still.** If learning is helping, those tasks do worse than they would have. That is what buys the measurement.

## 4. What the panel shows

The Learning page's ablation table gives, per arm:

- **Resolved** — verified over finished (verified plus parked) tasks in the last 30 days;
- **Rate** and its **95% Wilson interval**;
- **Turns per task** — the mean assistant turns of the arm's finished tasks;
- **Spend per task** — from the same run events the reports sum, so an arm's dollars and a run's report agree to the cent.

The interval is the same `wilson` function the Experiments page uses on the bench's arms. Two arms count as **separated** only when their intervals do not overlap — one rule, in one place, for every interval Relay shows.

The Overview's **Continual learning** tile shows the learning-on arm's rate less the learning-off arm's, in points, once every arm is long enough.

## 5. When it says nothing, and why

Each arm needs **20 finished tasks** before its rate is shown at all. Below that, the page says how many more each arm needs and shows no rate.

That is not caution for its own sake. On five tasks a 95% Wilson interval covers most of the range between 0 and 1, so two arms of five tasks will "differ" by twenty or forty points purely by chance, and the next task moves each rate by twenty points. A number like that is not a small measurement; it is no measurement, printed to two decimal places.

Even above the minimum, a difference whose intervals overlap is reported as a difference whose intervals overlap. The tile says so in the same sentence as the number.

## 6. What the number cannot tell you

- **It is your task stream, not a benchmark.** It says what learning is worth on the work these queues actually did, over the last 30 days. It does not transfer to a different repository or a different kind of task.
- **The arms are not matched.** Tasks are assigned at random by id, not paired by size or difficulty. Over enough tasks that evens out; over forty it may not have.
- **Turns and spend have no interval.** Wilson's interval is for a proportion. The turns and dollars per task are plain means, reported as means.
- **A frozen arm measures the store, not the refining.** `frozen` still pays for `/refine`; what it does not do is grow the store. The gap between `on` and `frozen` is the value of *adding* to what is known; the gap between `frozen` and `off` is the value of what is *already* known.

## 7. What never leaves the machine

An arm is one of three words, and everything beside it is a count, a share or an amount in dollars. Nothing the ablation records is text a task wrote, and nothing it learned is sent anywhere (D-57). What `/refine` wrote stays in `~/.relay/agent/harness/`, readable with `relay learning list` and on the panel's Learning page.
