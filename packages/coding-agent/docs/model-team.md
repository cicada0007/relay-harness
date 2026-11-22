# The model team

Relay splits work between models by role. Top models plan and decide. Lighter models do the work.

| Role | Setting | What it does | Models, best first |
|------|---------|--------------|--------------------|
| Planner | `models.tiers.decider` | Plans the session you talk to, and the Decider of `relay queue` | Fable 5.1, Fable 5, Opus 5.5, GPT-6 Astra, Opus 5, GPT-5.5 |
| Worker | `models.tiers.strong` | Child agents and queue tasks: implementation, refactors, debugging | Sonnet 5.5, Sonnet 5, Opus 4.7, GPT-5.6 Sol, GPT-5.6 Terra |
| Light worker | `models.tiers.fast` | Child agents and queue tasks: small, mechanical work | Haiku 4.5, GPT-5.6 Luna, GPT-5.6 Terra |

Choosing a model for each piece of work is part of Pro ([Plans](plans.md)). Without it, every tier is your default model: a new session starts on it, queue tasks run on it, a child without a named model uses its parent's, and `models.tiers` is ignored with a note. Naming a model yourself always works — `--model`, `/model`, and `rlm(model="provider/id")`.

## How a model is chosen

- **A tier you set** uses that model.
- **An unset tier** uses the first model on its list that one of your sign-ins can run. A model the list names but your account cannot run is skipped. For example, a ChatGPT sign-in runs only some Codex models.
- **On a [Claude plan](providers.md#claude-plan)** with no Anthropic API key, the Claude models on these lists run on your plan through Claude Code.
- **When nothing on the list can run,** the session uses your default model, and a queue tier uses the default model as before.
- **Thinking on Fable, Opus 5.5 and Sonnet 5.5** can't be turned off. A thinking level of `off` becomes `low`. Relay's own steps that run without thinking (the Decider, `/refine`, compaction, summaries) run Opus 5.5 and Sonnet 5.5 at `low`, and Fable at the provider's default effort.

## Relay's models

Relay's own models run with no key or plan of your own, paid from your Relay credits ([Plans](plans.md)). They show only on a signed-in machine whose account relayevals.com offers them to, are listed under `relay/` (`/model relay/glm-4.7`), and are used only when nothing of your own can run, or when you pick one.

- **The ten:** Kimi K3.1, Kimi K3, GLM-4.7, MiniMax M2.5, DeepSeek V3.2, MiniMax M2, Kimi K2.5, GLM-5, MiniMax M2.1 and Nemotron 3 Super. Every plan gets all ten, Free too.
- **Who does what:** auto picks one for each job of a task: GLM-4.7 answers in the chat and writes easy and medium tasks, Kimi K3.1 writes hard ones and plans long requests, on every plan, and a model of another family reviews. DeepSeek V3.2 and Nemotron 3 Super only review. A model you pick with `/model` is never swapped.
- **What they cost:** Amazon Bedrock's list price plus 25%, from your credits (a credit is a dollar). Credits pay only for these models; cloud time comes with your plan and top-ups.
- **The limit per task:** $0.50 on Free, $5 on Pro, $10 on Team and Enterprise. `credits.taskLimitUsd` changes it on a paid plan (`"off"` for none), and a task expected to cost more than `credits.askOverUsd` ($1) asks before it starts ([settings.md](settings.md)). While a task works, the status line says what it has spent against its limit (`task $1.80 of $5`). At the limit the task stops with its work kept, and one key goes on: `G` with the same limit, and on a paid plan `r` to double this task's limit or `o` to take it off for this task.
- **More credits:** `relay topup` opens relayevals.com/topup ($10, $25, $50 or $100; top-ups never expire).
- **Where your prompts go:** on Relay's models, your prompts and the code the model reads go through Relay to Amazon Bedrock; Relay keeps the counts and the cost, never the text. On your own plan or key nothing goes through Relay.
- **Turning them off:** `RELAY_MODELS=0`.

## The session you talk to

- **A new session plans on the planner tier.** Your default model is used only when no planner model can run.
- **A model you choose for the session wins:**
  - `relay --model <provider/model>`;
  - `/model` inside the session. Relay does not replace that model, and shows its errors to you.
- **Turning this off:** set `models.autoPlanner` to `false`. New sessions then start on the default model, as before.

## Child agents

The planner picks a tier for each child:

```python
api = await rlm("Build the accounts API in backend/app/routes/accounts.py", name="api")         # worker tier
rename = await rlm("Rename health_score to health in backend/", name="rename", tier="fast")   # light worker
schema = await rlm("Design the segment rules model", name="schema", tier="decider")          # hard design
```

- **Tiers:**
  - `tier` defaults to `strong`;
  - `fast` is for small, mechanical tasks;
  - `decider` is for a hard design problem, or a sub-plan with its own children.
- **The spawn handle's `model`** says which model the tier chose.
- **A specific model:** pass `model="provider/id"` only when you want that exact model. Pass `tier` or `model`, not both.
- **Queue tasks keep a fixed model.** A child of a `relay queue` task uses the task's model.

## When a provider refuses a model

Sometimes a provider refuses a model the team chose. For example:
- a model the provider does not serve to the sign-in in use;
- a plan that does not include the model;
- a usage limit that lasts longer than the retry wait.

When that happens, Relay:
1. sets the model aside, for six hours or until the time the provider gave;
2. switches the agent to the next model on its tier's list;
3. runs the turn again;
4. prints "*model* was refused … Continuing on *model*".

Some refusals are known ahead and the team never tries those models: a model the credential in use cannot run is unavailable, with the reason, and the team takes the next one.

- **Where refusals are kept:** `~/.relay/agent/model-health.json`, so other sessions and new children skip the model too. A refusal met by the test after `/connect` is kept there as well ([providers.md](providers.md#testing-a-connection)).
- **Not refusals:** a rate limit, an overloaded provider or a malformed request. Those are retried as before.
- **The queue's Decider** does the same when the team chose it. `relay queue plan` and `relay queue run` move to the next planner model and ask it the same question. A run says so in its log and in its report. A Decider you set in `models.tiers.decider` is kept, and its error is shown.
- **A queue task's worker model** stays fixed for the task ([queue.md](queue.md#routing)).

## Where to see it

The Models page of [`relay panel`](panel.md) shows each tier's model, whether you set it or the team chose it, and each tier's list, best first, with the model in use marked. So does Model choice on relayevals.com/control/connections for each machine that turned on [remote sync](remote.md).

## Spend by role

The same pages split spend between the roles: the **Decider** (routing a task, consults, reviews, and planning with `relay queue plan`) and the **workers** (the strong and fast tiers' attempts).

- **From the report's own records.** Each dollar is read from the event the run report counts, so the Decider and the workers add up to a run's spend to the cent, and 30 days add up to the Overview's spend.
- **Not attributed.** A run logged before attempts carried their own cost has only its total. It is counted, and shown as not attributed rather than guessed into a role.
- **The frontier comparison.** Beside the split is what the same tokens, bucket by bucket (input, output, cache read, cache write), would cost at the frontier model's list prices. The frontier model is the first on the planner's list that the model catalogue this build ships prices: Fable 5.1 (`anthropic/claude-fable-5-1`), the model Relay ranks most capable and puts on the hardest role. Its prices carry the catalogue's date. The model is fixed, so the comparison means the same on every machine and does not move when you change a tier.
- **A comparison, not a saving.** A frontier model would have taken other turns, and another provider counts tokens its own way. The page says so.
- **Calls with no tokens are left out.** The Decider's calls record their tokens from this version on, and attempts since token buckets arrived. Spend from earlier calls is counted in its role but not compared, and the page says how much of the spend the comparison covers.

See also [settings.md](settings.md#queue-routing) and [queue.md](queue.md#routing).
