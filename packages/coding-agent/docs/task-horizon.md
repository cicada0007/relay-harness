# The task horizon: how it is measured

The panel's Overview shows a **task horizon**: the length of task, in a person's working time, that your queues finish at 50% and at 80% success. It is METR's measure, applied to the tasks this machine's queues verified or parked in the last 30 days.

Read it as a rough scale with an honest band, not a benchmark score. This note says how each number is made and what it cannot tell you.

## 1. Sizing a task: the size function

Nobody times a person doing each task, so every task's human time is **estimated** from what the queue recorded:

- **turns:** the assistant turns of the task's last attempt;
- **files** and **lines:** what its branch changes against its base, as `git diff --numstat` counts them, with lines added and deleted together.

Since this version, each attempt's record and its `attempt.finished` event carry `diff: { files, added, deleted }`, measured at the commit the gates ran on, before the task's report is committed on top.

Version 1 of the size function is a least-squares line in logs:

```
ln(minutes) = −1.136877 + 0.336269·ln(1 + turns) + 0.242015·ln(1 + files) + 0.691916·ln(1 + lines)
```

It was fitted once, on the calibration set `packages/coding-agent/src/panel/task-size-calibration-v1.json`:

- **The tasks.** 31 tasks Relay's queue verified on two small JavaScript test fixtures, 14 to 17 Sep 2026. Their features are measured, from the queue's records and git.
- **Their human times are estimates, not measurements.** An AI coding agent (Claude, assembling the set) estimated each one from the task's brief and its verified diff, with the rubric the file records. No person was timed.
- **How well it fits.**
  - On the set itself, it explains 88% of the variance in ln(minutes), with a residual standard deviation of 0.39, about a factor of 1.5.
  - Leaving each task out in turn, 28 of the 31 estimates came within a factor of two of the set's own estimate.
- **What it has not seen.** Its tasks run from 5 minutes to 3 hours. A size outside that range is an extrapolation.

What is left out of the fit, and why:

- A task is sized only if its last record has turns and a diff.
- Tasks that finished before attempts recorded their diff have no size. So do tasks whose last attempt failed before its work was committed: a failed `initialize`, or a provider error. The tile counts them apart.
- A task whose branch changed nothing is not sized either. An empty diff says nothing about how big the task was, and no calibration task had one.
- A retry does not make a task bigger. Turns are the last attempt's, and the diff is the whole branch.

The panel re-sizes every task each time it measures, so a new version of the function applies to old tasks as well. Every result names the version that sized it.

## 2. The fit

- **Success against size.** Success (verified, not parked) is fitted against ln(estimated minutes) by logistic regression. The p horizon is where the fitted curve crosses p.
- **A weak prior.** The fit is the posterior mode under a weakly informative normal prior (Gelman et al., 2008): the predictor is centred and scaled to a standard deviation of 0.5, with a prior sd of 2.5 on the slope and 10 on the intercept.
  - With it, the fit stays finite on data that would send plain maximum likelihood to infinity: every task verified, every task parked, or the two perfectly separated by size.
  - On enough data it barely moves the answer. It needs no library.
- **The band.** A bootstrap over the tasks: 1,000 resamples with replacement, seeded so the same tasks always give the same band. The band holds the middle 95% of the resampled horizons.
  - An end that falls below a tenth of the shortest task, or beyond ten times the longest, is shown open: "up to 1.6 h", or "18 min or more".
- **A decline test.** A horizon is shown only when success falls with size in at least 97.5% of the resamples, the one-sided twin of the 95% band. Otherwise the tile says success is not clearly seen to fall.

## 3. When there is no number

| The tile says | When |
|---|---|
| nothing finished | no task was verified or parked in the last 30 days |
| cannot be sized | tasks finished, but none has a recorded size |
| needs more tasks | fewer than 30 sized tasks, or fewer than 5 verified or 5 parked; it says how many more |
| all about the same size | the largest task is less than twice the smallest |
| success does not fall | the fitted curve does not fall, or falls in fewer than 97.5% of resamples |
| beyond the tasks | the 50% point lies more than ten times past the longest task, or below a tenth of the shortest |

### Why 30 tasks, with 5 of each

- **Five of each.** Logistic regression's bias and interval coverage are usually acceptable from 5 to 9 events of the rarer outcome per fitted slope, and often poor below (Vittinghoff and McCulloch, 2007). A horizon is where success falls, so it needs both verified and parked tasks.
- **Thirty in all,** from a simulation of this code. The simulation:
  - drew tasks log-uniformly from 3 to 300 minutes;
  - made success follow a known curve, with a true 50% horizon of 40 or 120 minutes and the 80% horizon a quarter of that;
  - ran 200 draws for each number of tasks, with 400 resamples each.

| Tasks | Horizons shown, of 200 (40 / 120 min) | Shown within a factor of 2 of the truth | 95% band held the truth | Median band width |
|---|---|---|---|---|
| 15 | 132 / 116 | 70% / 68% | 86% / 93% | ×16 / ×119 |
| 20 | 147 / 113 | 76% / 74% | 95% / 94% | ×21 / ×66 |
| 30 | 171 / 163 | 86% / 79% | 95% / 96% | ×7.6 / ×33 |
| 50 | 199 / 190 | 96% / 91% | 95% / 96% | ×4.3 / ×8.0 |
| 100 | 200 / 200 | 99% / 95% | 96% / 94% | ×2.8 / ×4.2 |

At 15, the band covered the truth less often than it claims. At 30, about four in five horizons shown are within a factor of two. The bands at 30 are still wide, and the tile shows them.

### The negative control

When success has nothing to do with size (a flat 50%, 70% or 85%, with 30, 60 or 150 tasks, 200 draws each), the decline test let a horizon through in 2 to 10 draws of 200, at most 5%. Before the test was added, flat success showed a horizon with a bounded band in up to one draw in eight, at a flat 50%. `test/panel-task-horizon.test.ts` keeps a smaller version of this control.

## 4. What the horizon cannot tell you

- **The band leaves out the size function's own error,** which is about a factor of 1.5 per task. The true uncertainty is wider than the band shows.
- **The calibration is small and narrow:** 31 tasks on two small JavaScript codebases, with estimated times. A size function fitted on timed tasks from your own repositories would be better. That would be version 2.
- **A parked task is sized from what the agent did, not from what the task needed.**
  - Its diff is the work it left, which may be less than the task needed, so it can read as smaller.
  - Its turns may have run to the 80-turn budget (D-08), so it can read as bigger.
  - The two pull in opposite directions, and nothing here measures which wins.
- **It blends every model that ran the tasks.** It is the horizon of this machine's queues as they were routed, not of one model.
- **A parked task counts as a failure,** whatever parked it, including a task the agent reported as blocked.
- **30 days** is the window every indicator uses. A quiet month may not reach the minimum.
- **relayevals.com does not show it yet.** Remote sync sends the tile's status, words and counter without its number, because the site's snapshot format has no unit for minutes.

## 5. Making a new version

1. Add `task-size-calibration-v2.json` beside version 1, with its provenance written as honestly: which times were measured, and how.
2. Fit it with `fitSizeFunction`, and add `SIZE_FUNCTION_V2` with the coefficients, the fit's figures and `humanTimes`.
3. Point `SIZE_FUNCTION` at it, and add a test that refits it from its file.
4. Keep version 1. A result always names the version that sized it.
