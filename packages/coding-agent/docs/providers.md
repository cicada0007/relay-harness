# Providers

Relay supports subscription-based providers via OAuth and API key providers via environment variables or the auth file. Its model list comes with each release and is kept current between releases; see [Where Models Come From](#where-models-come-from).

## Table of Contents

- [Subscriptions](#subscriptions)
- [Signing In Without a Browser](#signing-in-without-a-browser)
- [API Keys](#api-keys)
- [Auth File](#auth-file)
- [Cloud Providers](#cloud-providers)
- [Testing a Connection](#testing-a-connection)
- [Where Models Come From](#where-models-come-from)
- [Custom Providers](#custom-providers)
- [Resolution Order](#resolution-order)

## Subscriptions

Use `/connect` in interactive mode, then select a provider:

- ChatGPT Plus/Pro (Codex)
- GitHub Copilot

Claude has no subscription sign-in in Relay: use an Anthropic API key, Amazon Bedrock or OpenRouter. See [Claude](#claude).

Use `/logout` to clear credentials. Tokens are stored in `~/.relay/agent/auth.json` and auto-refresh when expired.

`auth.json` is owner-only and replaced in one step on every save, so a crash mid-write cannot leave it half-written. When a sign-in works but cannot be saved (a full disk, a read-only folder), `/connect` says so: "Relay couldn't save your sign-in: <reason>. You're signed in for this session only." If `auth.json` ever cannot be read, Relay keeps its bytes as `auth.json.corrupt-<time>` beside it, starts the file again and says so once at the next start; sign in again with `/connect`.

The ChatGPT sign-in waits for your browser on a local port bound to `127.0.0.1`. `RELAY_OAUTH_CALLBACK_HOST` can move it to another loopback address (`::1` or `localhost`); any other value, such as `0.0.0.0`, stops the sign-in before it starts, so the sign-in code can only reach this machine. The same applies to MCP server sign-ins.

### OpenAI Codex

- Requires ChatGPT Plus or Pro subscription
- Officially endorsed by OpenAI: [Codex for OSS](https://developers.openai.com/community/codex-for-oss)

### Claude

Relay's old Claude Pro/Max sign-in has been replaced by the [Claude plan](#claude-plan) route, which signs in through Anthropic's official Claude Code. An Anthropic API key, Amazon Bedrock or OpenRouter also run Claude.

- **Every Claude model runs on an Anthropic API key.** Run `/connect`, choose Anthropic's API key and paste one, or set `ANTHROPIC_API_KEY`. [Amazon Bedrock](#amazon-bedrock) and OpenRouter (`OPENROUTER_API_KEY`) serve Claude too.
- **A sign-in you had is deleted on the first start of 0.6.103.** Relay removes only the stored Claude sign-in from `~/.relay/agent/auth.json` (an Anthropic API key there is kept), and lifts the holds the old sign-in left on Fable 5.1, Opus 5.5 and Sonnet 5.5 in `model-health.json`.
- **The first interactive start asks one Y/n question, Yes by default.** "Relay's Claude sign-in changed. Sign in with your Claude Pro/Max plan now?" When Claude on this computer is already signed in with a Claude account (Relay's runtime is installed, or `claude.executable` is set), the question names the plan instead: "Relay's Claude sign-in changed. Use your Claude Max plan?". Yes runs the one-step Claude Pro/Max sign-in (below), which moves your saved `anthropic/<id>` default model and tier pins, and the session's model, to `claude-plan/<id>` and says so: "Signed in with your Claude Max plan. Using Claude Opus 5.5." and one line with what moved. No shows the way back instead: `/connect`, then Claude Pro/Max, or `relay login claude`.
- **`relay update` and the installer** print one line on a machine that still has the old sign-in stored: run `relay login claude` once, or start Relay and it will ask.
- **`ANTHROPIC_OAUTH_TOKEN` is no longer read**, and a Claude subscription token (`sk-ant-oat…`) pasted or set as an API key is refused with a message pointing to `relay login claude` instead of failing with a 401.
- **Runs without a terminal** (`relay -p`, the daemon, the queue) that would have used the removed sign-in stop at once with "Run `relay login claude` once to keep using your Claude plan.", instead of retrying. Once the machine is signed in to the Claude plan, they keep working: the saved `anthropic/<id>` default model and tier pins move to `claude-plan/<id>`, said in one line. `relay login claude` moves them too.
- **Saved model choices, signed in another way.** A machine signed in to the Claude plan moves saved `anthropic/<id>` choices it cannot run to `claude-plan/<id>` on its next start, with one line and no question. A no given to 0.6.103's question stands.

### Claude plan

Use your Claude Pro/Max plan in Relay. It runs on Anthropic's official Claude Agent SDK with your own Claude Code login, and counts against your plan's limits.

It is on by default. Set `RELAY_CLAUDE_PLAN=0` in the environment to turn it off on your machine; Relay's model catalogue can also switch it off for everyone.

- **What it is.** Claude models run through your own Claude Code login, by way of Anthropic's official Claude Agent SDK and the Claude Code binary it ships. Relay never sees your Claude credentials: `~/.relay/agent/auth.json` holds only a marker that says to use Claude Code's login, and your email is never stored. Usage counts against your Claude plan's limits, which you share with your own Claude Code; programmatic and unattended use drains them faster.
- **Signing in.** One step, with no question: `/connect`, then "Claude Pro/Max — sign in with your Claude account" (first in first-run setup), or `relay login claude`. The first time, Relay downloads Anthropic's SDK runtime from npm into `~/.relay/agent/runtimes` ("Getting Claude ready (one-time, about 165 MB)…", then a tick; a Relay update that moves to a newer SDK downloads it once more on the next Claude reply; Anthropic's software under [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance)). If Claude on this computer is already signed in with a Claude account (`claude auth status` says `authMethod: "claude.ai"`), Relay uses it; otherwise Anthropic's own `claude auth login --claudeai` opens your browser. A login with an API key, a gateway or a cloud provider is refused with what to do. Then a check runs with the same binary, environment and folder as chat (no model call); if it finds Claude signed out, Enter opens the sign-in page. Last, a missing or unrunnable model becomes Claude Sonnet 5.5 (or the best Claude plan model that runs), saved `anthropic/<id>` choices with no Anthropic key move to `claude-plan/<id>`, and one line says it: "Signed in with your Claude Max plan. Using Claude Sonnet 5.5." Runs without a screen (`relay -p`, the daemon, a queue) download the runtime the same way when a Claude plan model needs it, with that one line on stderr; `RELAY_CLAUDE_PLAN=0` and the remote switch stop any download. The panel shows the command to run instead. `/logout` only stops Relay using the route; it offers `claude auth logout` and never runs it without asking.
- **What a request carries.** The official Claude Code binary makes every request, never Relay, and Relay never presents itself as Claude Code. Each request has the SDK's identity line ("You are a Claude agent, built on Anthropic's Claude Agent SDK."), Anthropic's `x-anthropic-billing-header` (the Claude Code version and the `sdk-ts` entrypoint), Relay's system prompt as written, and an environment block Claude Code adds (working folder, git state, platform, OS, model and date). Relay's tools go through as MCP tools; Claude Code's own tools, memory, `CLAUDE.md` files and compaction are off.
- **What it does not send.** Claude Code's nonessential traffic (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`): its telemetry and other calls besides the model requests. No Anthropic key, OAuth token or other provider key from your environment reaches the binary. Claude Code still writes its own `~/.claude.json` on each run, as it does when you use it.
- **Models.** They are listed under "Claude plan". One the installed Claude Code is too old for is greyed out with "update Relay", and one Anthropic refuses as needing a newer Claude Code is set aside until the binary changes.
- **Claude too old to run.** When Anthropic stops accepting the Claude Code in use, Relay says so and names the fix, never that you are signed out: "Claude needs an update. Run `relay update` to get the newer Claude this Relay uses." for Relay's own Claude, or "Your Claude Code needs an update: run `claude update`." for your own (`claude.executable`, or `claude` on your PATH in /login). The reply is not retried. With no Anthropic API key, the model team's Claude choices (`models.tiers` and its automatic candidates) run on the plan.
- **Unattended use.** Autonomous mode, `/unattended` and `relay queue` on a Claude plan model are refused with a one-line explanation unless [`claude.allowUnattended`](settings.md#claude-plan) is `true`. Interactive sessions never ask. Queue tasks on the plan run one at a time, and when the plan's limit is hit the task goes back to the queue without spending an attempt and the run stops; the run's report says when the limit resets.
- **Cost.** Dollar figures are an estimate at API list price, and the panel and the TUI say so: you pay through your Claude plan. What Claude Code uses beyond Relay's own requests is written beside the reply as an `sdk_overhead_usage` entry in the session file and counted in the session's spend, the queue's spend ledger and [session cost reporting](settings.md#session-cost-reporting), but never in a goal's or an autonomous run's budget.
- **Extensions.** `before_provider_request` and `after_provider_response` handlers never see these requests, since Claude Code sends them; Relay warns when such handlers are registered while a Claude plan model is active.
- **Settings.** `claude.executable` runs your own Claude Code binary instead of the SDK's, and `claude.allowUnattended` allows unattended use. See [settings.md](settings.md#claude-plan).

### GitHub Copilot

- Press Enter for github.com, or enter your GitHub Enterprise Server domain
- Copilot signs in with a device code: open the link on any device and enter the code. The code is copied to your clipboard as it appears, and the dialog says so ("Code copied to the clipboard."). Over SSH only your terminal is asked for the copy (OSC 52), never the far machine's own clipboard; some terminals ignore it, so the dialog says "Code sent to your terminal's clipboard."
- If the code expires or you decline it on GitHub, the dialog says what it asked for and <kbd>r</kbd> or Enter gets a new code on the same domain, with nothing asked again. Esc stops the sign-in.
- If you get "model not supported", enable it in VS Code: Copilot Chat → model selector → select model → "Enable"

## Signing In Without a Browser

Over SSH, in CI, or on a Linux machine with no display (`DISPLAY` and `WAYLAND_DISPLAY` unset), Relay does not open a browser: over SSH it would open on the far machine's screen, and elsewhere there is none. `/connect --device` does the same on any machine.

- **The list puts device codes first.** `/connect` and first run list the sign-ins that use a code entered on any device (GitHub Copilot) first, then API keys, then the sign-ins that need a browser, and each row says which it is. Every row is still there.
- **ChatGPT has no device code.** Choosing it says so, and offers an API key first, which works without a browser and bills your platform account. Its sign-in still works from a link: open it on another device, then paste back the address the browser ends on.
- **Nothing opens here.** The link is shown to open on any device.
- **Codes go on the clipboard** only when a person is at the terminal: never in a script, a pipe or CI.

The same applies to signing in to Relay (`/account login`): the code is copied to the clipboard, the page is not opened over SSH, and when the code expires or is declined, <kbd>r</kbd> or Enter gets a new one.

## API Keys

### Environment Variables or Auth File

An API key bills your account on the provider's platform, not a subscription.

Use `/connect` in interactive mode and select a provider to store an API key in `auth.json` (the key shows as `*` while you type or paste it), or set credentials via environment variable:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
relay
```

| Provider | Environment Variable | `auth.json` key |
|----------|----------------------|------------------|
| Anthropic | `ANTHROPIC_API_KEY` | `anthropic` |
| Azure OpenAI Responses | `AZURE_OPENAI_API_KEY` | `azure-openai-responses` |
| OpenAI | `OPENAI_API_KEY` | `openai` |
| DeepSeek | `DEEPSEEK_API_KEY` | `deepseek` |
| Google Gemini | `GEMINI_API_KEY` | `google` |
| Mistral | `MISTRAL_API_KEY` | `mistral` |
| Groq | `GROQ_API_KEY` | `groq` |
| Cerebras | `CEREBRAS_API_KEY` | `cerebras` |
| Cloudflare AI Gateway | `CLOUDFLARE_API_KEY` (+ `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_GATEWAY_ID`) | `cloudflare-ai-gateway` |
| Cloudflare Workers AI | `CLOUDFLARE_API_KEY` (+ `CLOUDFLARE_ACCOUNT_ID`) | `cloudflare-workers-ai` |
| xAI | `XAI_API_KEY` | `xai` |
| OpenRouter | `OPENROUTER_API_KEY` | `openrouter` |
| Vercel AI Gateway | `AI_GATEWAY_API_KEY` | `vercel-ai-gateway` |
| ZAI | `ZAI_API_KEY` | `zai` |
| OpenCode Zen | `OPENCODE_API_KEY` | `opencode` |
| OpenCode Go | `OPENCODE_API_KEY` | `opencode-go` |
| Hugging Face | `HF_TOKEN` | `huggingface` |
| Fireworks | `FIREWORKS_API_KEY` | `fireworks` |
| Kimi For Coding | `KIMI_API_KEY` | `kimi-coding` |
| MiniMax | `MINIMAX_API_KEY` | `minimax` |
| MiniMax (China) | `MINIMAX_CN_API_KEY` | `minimax-cn` |
| Xiaomi MiMo | `XIAOMI_API_KEY` | `xiaomi` |
| Xiaomi MiMo Token Plan (China) | `XIAOMI_TOKEN_PLAN_CN_API_KEY` | `xiaomi-token-plan-cn` |
| Xiaomi MiMo Token Plan (Amsterdam) | `XIAOMI_TOKEN_PLAN_AMS_API_KEY` | `xiaomi-token-plan-ams` |
| Xiaomi MiMo Token Plan (Singapore) | `XIAOMI_TOKEN_PLAN_SGP_API_KEY` | `xiaomi-token-plan-sgp` |

Reference for environment variables and `auth.json` keys: [`env-api-keys.ts`](../../ai/src/env-api-keys.ts).

#### Auth File

Store credentials in `~/.relay/agent/auth.json`:

```json
{
  "anthropic": { "type": "api_key", "key": "sk-ant-..." },
  "openai": { "type": "api_key", "key": "sk-..." },
  "deepseek": { "type": "api_key", "key": "sk-..." },
  "google": { "type": "api_key", "key": "..." },
  "opencode": { "type": "api_key", "key": "..." },
  "opencode-go": { "type": "api_key", "key": "..." },
  "xiaomi": { "type": "api_key", "key": "..." },
  "xiaomi-token-plan-cn":  { "type": "api_key", "key": "..." },
  "xiaomi-token-plan-ams": { "type": "api_key", "key": "..." },
  "xiaomi-token-plan-sgp": { "type": "api_key", "key": "..." }
}
```

The file is created with `0600` permissions (user read/write only). Auth file credentials take priority over environment variables.

### Key Resolution

The `key` field supports three formats:

- **Shell command:** `"!command"` executes and uses stdout (cached for process lifetime)
  ```json
  { "type": "api_key", "key": "!security find-generic-password -ws 'anthropic'" }
  { "type": "api_key", "key": "!op read 'op://vault/item/credential'" }
  ```
- **Environment variable:** Uses the value of the named variable
  ```json
  { "type": "api_key", "key": "MY_ANTHROPIC_KEY" }
  ```
- **Literal value:** Used directly
  ```json
  { "type": "api_key", "key": "sk-ant-..." }
  ```

OAuth credentials are also stored here after `/connect` and managed automatically.

### Azure OpenAI

```bash
export AZURE_OPENAI_API_KEY=...
export AZURE_OPENAI_BASE_URL=https://your-resource.openai.azure.com
# also supported: https://your-resource.cognitiveservices.azure.com
# root endpoints are auto-normalized to /openai/v1
# or use resource name instead of base URL
export AZURE_OPENAI_RESOURCE_NAME=your-resource

# Optional
export AZURE_OPENAI_API_VERSION=2024-02-01
export AZURE_OPENAI_DEPLOYMENT_NAME_MAP=gpt-4=my-gpt4,gpt-4o=my-gpt4o
```

### Amazon Bedrock

```bash
# Option 1: AWS Profile
export AWS_PROFILE=your-profile

# Option 2: IAM Keys
export AWS_ACCESS_KEY_ID=AKIA...
export AWS_SECRET_ACCESS_KEY=...

# Option 3: Bearer Token
export AWS_BEARER_TOKEN_BEDROCK=...

# Optional region (defaults to us-east-1)
export AWS_REGION=us-west-2
```

Also supports ECS task roles (`AWS_CONTAINER_CREDENTIALS_*`) and IRSA (`AWS_WEB_IDENTITY_TOKEN_FILE`).

```bash
relay --provider amazon-bedrock --model us.anthropic.claude-sonnet-4-20250514-v1:0
```

Prompt caching is enabled automatically for Claude models whose ID contains a recognizable model name (base models and system-defined inference profiles). For application inference profiles (whose ARNs don't contain the model name), set `AWS_BEDROCK_FORCE_CACHE=1` to enable cache points:

```bash
export AWS_BEDROCK_FORCE_CACHE=1
relay --provider amazon-bedrock --model arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123
```

If you are connecting to a Bedrock API proxy, the following environment variables can be used:

```bash
# Set the URL for the Bedrock proxy (standard AWS SDK env var)
export AWS_ENDPOINT_URL_BEDROCK_RUNTIME=https://my.corp.proxy/bedrock

# Set if your proxy does not require authentication
export AWS_BEDROCK_SKIP_AUTH=1

# Set if your proxy only supports HTTP/1.1
export AWS_BEDROCK_FORCE_HTTP1=1
```

### Cloudflare AI Gateway

`CLOUDFLARE_API_KEY` can be set via `/connect`. The account ID and gateway slug must be set as environment variables.

```bash
export CLOUDFLARE_API_KEY=...           # or use /connect
export CLOUDFLARE_ACCOUNT_ID=...
export CLOUDFLARE_GATEWAY_ID=...        # create at dash.cloudflare.com → AI → AI Gateway
relay --provider cloudflare-ai-gateway --model "claude-sonnet-4-5"
```

Routes to OpenAI and Anthropic through Cloudflare AI Gateway. OpenAI uses the OpenAI passthrough route (`/openai`) with native OpenAI model IDs such as `gpt-5.1`. Anthropic uses the Anthropic passthrough route (`/anthropic`) with native Anthropic model IDs such as `claude-sonnet-4-5`. Cloudflare-hosted `@cf/...` models are available through the separate `cloudflare-workers-ai` provider.

AI Gateway authentication uses `CLOUDFLARE_API_KEY` as `cf-aig-authorization`. Upstream authentication can be one of:

| Mode | Request auth | Upstream auth |
|------|--------------|---------------|
| Workers AI | Cloudflare token only | Cloudflare-native |
| Unified billing | Cloudflare token only | Cloudflare handles upstream auth and deducts credits |
| Stored BYOK | Cloudflare token only | Cloudflare injects provider keys stored in the AI Gateway dashboard |
| Inline BYOK | Cloudflare token plus upstream `Authorization` header | The request supplies the upstream provider key |

For normal Relay usage, prefer unified billing or stored BYOK. Inline BYOK requires configuring an additional upstream `Authorization` header for the Cloudflare AI Gateway provider, for example via a `models.json` provider/model override.

### Cloudflare Workers AI

`CLOUDFLARE_API_KEY` can be set via `/connect`. `CLOUDFLARE_ACCOUNT_ID` must be set as an environment variable.

```bash
export CLOUDFLARE_API_KEY=...           # or use /connect
export CLOUDFLARE_ACCOUNT_ID=...
relay --provider cloudflare-workers-ai --model "@cf/moonshotai/kimi-k2.6"
```

Relay automatically sets `x-session-affinity` for [prefix caching](https://developers.cloudflare.com/workers-ai/features/prompt-caching/) discounts.

### Google Vertex AI

Uses Application Default Credentials:

```bash
gcloud auth application-default login
export GOOGLE_CLOUD_PROJECT=your-project
export GOOGLE_CLOUD_LOCATION=us-central1
```

Or set `GOOGLE_APPLICATION_CREDENTIALS` to a service account key file.

## Testing a Connection

When you sign in or save a key with `/connect` (or during first-run setup, or on the Get started page of `relay panel`), Relay tests it before the dialog closes. It sends one short request to that provider, in the same way a session would, and shows how long the model took:

```text
Testing… ok (claude-haiku-4-5 responded in 1.2 s)
```

- **Which model:** the provider's light model when it has one (Claude Haiku 4.5, GPT-5.6 Luna), otherwise the provider's default model. The request asks for one word and at most 16 tokens back. On a subscription it counts like any other request.
- **When it fails,** the dialog stays open and quotes the provider's error with anything that looks like a key or token replaced by `[redacted]`. You can try again, paste a different key or use an API key instead, choose another provider, or keep it and continue. Nothing is removed: the status line says the credential is still saved, and `/logout` removes it.
- **When the provider does not answer** within 20 seconds, the test ends as "no answer", not as a failure.
- **Esc** skips the test, as does **Skip the test** in the panel. The credential is saved either way.
- **After the test** the status line carries the timed result, and first-run setup repeats it on its last screen.
- **Where results are kept:** `~/.relay/agent/provider-checks.json`, beside `model-health.json`. It holds each provider's latest test: the model, the outcome, the time taken, when it ran and the scrubbed error. It never holds a key or token. A model the provider refuses during the test is also set aside in `model-health.json` (see [model-team.md](model-team.md#when-a-provider-refuses-a-model)), so trying again asks another model.
- **Only when you are there to see it:** print mode, the daemon and queue runs never connect a provider, so they never send this request. Keys set in the environment are not tested.

## Where Models Come From

Relay's model list has three layers, and a later one wins:

1. **The list this release ships.** It is built from a curated public model catalogue when the release is made. A fresh install, an offline machine and the first start before any download use it.
2. **The list Relay downloads.** Relay asks relayevals.com for the current catalogue, a copy of the same curated file that relayevals.com updates hourly. It asks in the background when a terminal starts, when a daemon worker starts, and when `/model` opens, and at most once an hour; it never delays startup. The last good copy is kept in `~/.relay/agent/catalog/models.json`, so a model that appeared yesterday is there today, offline too.
   - A download can add models and correct names, prices, context windows and thinking levels.
   - It never removes a model the release ships, so a `--model` you rely on keeps working.
   - It can never change where your credentials are sent. A downloaded model is used only on a provider endpoint (API and base URL) the release already has, with the release's own headers.
3. **Your `models.json`.** Its models and overrides win over both. See [models.md](models.md).

The request is a plain `GET` with an `If-None-Match` tag. It sends nothing that identifies you: no token, no account, no machine id.

To turn it off, start Relay with `--offline` or set `RELAY_OFFLINE=1`. Relay then fetches nothing and uses the last good copy, or the release's list. `RELAY_MODEL_CATALOG_URL` reads the file from another https address. A Relay run from a source checkout has no release channel and downloads nothing.

The "prices as of" date beside spend in `relay panel` is the downloaded catalogue's date while its prices are in use, and the release's date otherwise.

## Custom Providers

**Via models.json:** Add Ollama, LM Studio, vLLM, or any provider that speaks a supported API (OpenAI Completions, OpenAI Responses, Anthropic Messages, Google Generative AI). See [models.md](models.md).

**Via extensions:** For providers that need custom API implementations or OAuth flows, create an extension. See [custom-provider.md](custom-provider.md) and [examples/extensions/custom-provider-gitlab-duo](../examples/extensions/custom-provider-gitlab-duo/).

## Resolution Order

When resolving credentials for a provider:

1. CLI `--api-key` flag
2. `auth.json` entry (API key or OAuth token)
3. Environment variable
4. Custom provider keys from `models.json`
