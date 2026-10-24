/**
 * THE MODEL PROXY (D-98): how a Claude Code or Codex arm in an E2B sandbox calls its model without a key there.
 *
 * In the sandbox, a small Python program (Relay's runtime is in every task template, D-89) listens on 127.0.0.1 and
 * starts the harness with that address as its model endpoint and a stand-in key. Each model call the harness makes is
 * written to the program's stdout as one line, which reaches this machine over the sandbox's process stream (envd's
 * `process.Process/Start`). Here the call is made to the provider with the person's own key, and the answer goes back
 * over the process's stdin (envd's `SendInput`), chunk by chunk, so a streamed answer streams there too. The harness's
 * own output comes back the same way, one line at a time.
 *
 * So the real key never enters the sandbox, and every call is metered here: its usage at Relay's prices counts against
 * the arm's budget. Once the arm has spent its budget, the next call is refused with an error the harness reports, and
 * the arm is stopped.
 *
 * Amended in round 3 on 25 Oct 2026 (D-98): each call first takes a slot of its provider's pool (`core/meta/limits.ts`),
 * shared by every arm of every task on this machine, and holds it while its answer streams, so parallel tasks stay
 * within the person's rate limits. A call that finds none free waits, and the run's log says so.
 *
 * The frames, one JSON object a line. From the sandbox: `req` (id, method, path, headers, body in base64), `out` and
 * `err` (a line of the harness's stdout or stderr) and `exit` (its exit code). To the sandbox: `head` (id, status,
 * headers), `data` (id, a chunk in base64) and `end` (id).
 */

import type { Slots } from "../../../utils/slot-pool.js";
import type { FetchLike } from "../../sandbox/envd.js";
import { anthropicUsage, openaiUsage, type PricedProvider, type TokenUsage, usageCostUsd } from "./pricing.js";
import { isRecord, parseJsonLine } from "./steps.js";

/** Where a proxied call goes, with the credential added here. */
export interface ProxyUpstream {
	provider: PricedProvider;
	/** `https://api.anthropic.com`, `https://api.openai.com`. */
	baseUrl: string;
	/** The person's credential as headers. Never sent to the sandbox. */
	headers: Record<string, string>;
}

/** The address and stand-in key the harness in the sandbox is given in place of the provider's. */
export const PROXY_PLACEHOLDER_KEY = "relay-model-proxy";
/** Replaced in the sandbox with the proxy's own address, `http://127.0.0.1:<port>`. */
export const PROXY_ADDRESS = "{proxy}";

/** Headers the harness sent that never go on: its stand-in key, and what the connection here decides. */
const DROPPED_REQUEST_HEADERS = new Set([
	"authorization",
	"x-api-key",
	"host",
	"content-length",
	"connection",
	"transfer-encoding",
	"accept-encoding",
	"keep-alive",
	"proxy-connection",
]);
/** Headers of the answer the proxy in the sandbox decides for itself. */
const DROPPED_RESPONSE_HEADERS = new Set([
	"content-length",
	"content-encoding",
	"transfer-encoding",
	"connection",
	"keep-alive",
]);
/** A JSON answer is kept up to this size to read its usage. */
const MAX_METERED_JSON_CHARS = 16 * 1024 * 1024;

/** The process in the sandbox the proxy answers: what `EnvdClient.start` hands back. */
export interface ProxyProcessHandle {
	write(data: Uint8Array): Promise<void>;
}

export interface ModelProxyHostOptions {
	upstream: ProxyUpstream;
	/** The most the arm's calls may cost, in US dollars. */
	budgetUsd: number;
	fetch?: FetchLike;
	/** A line the harness wrote to stdout. */
	onLine: (line: string) => void;
	/** A line the harness wrote to stderr. */
	onStderr?: (line: string) => void;
	/** Called once, when the arm has spent its budget. */
	onOverBudget: () => void;
	signal?: AbortSignal;
	/** Added in round 3 (D-98): the provider's pool of calls at once, which each call takes a slot of while it runs. */
	slots?: Slots;
	/** What the calls are for, in the log's words while one waits for a slot: "t0001's arm a2". */
	what?: string;
}

/** This machine's side of the model proxy, for one arm. */
export class ModelProxyHost {
	/** Settles with the harness's exit code when the program in the sandbox says it exited. */
	readonly exited: Promise<{ code: number | null; error?: string }>;
	/** Model calls made for the arm. */
	calls = 0;
	/** Model calls refused because the arm had spent its budget. */
	refused = 0;
	private spent = 0;
	/** The most the arm's calls may cost now: `budgetUsd`, or less once a person lowered it. */
	private budget: number;
	private buffer = "";
	private process: ProxyProcessHandle | undefined;
	private readonly outgoing: string[] = [];
	private flushing = false;
	private told = false;
	private settleExit!: (value: { code: number | null; error?: string }) => void;
	private writeFailure: string | undefined;

	constructor(private readonly options: ModelProxyHostOptions) {
		this.budget = options.budgetUsd;
		this.exited = new Promise((resolve) => {
			this.settleExit = resolve;
		});
	}

	/**
	 * A new budget for the arm, from a person (D-98's amendment): the next call over it is refused, and the arm is stopped
	 * at once when it has already spent it.
	 */
	setBudget(usd: number): void {
		this.budget = usd;
		if (this.spent >= this.budget) this.overBudget();
	}

	/** What the arm's calls cost so far, in US dollars. */
	get costUsd(): number {
		return this.spent;
	}

	/** Why answers could not be written to the sandbox, when they could not. */
	get failure(): string | undefined {
		return this.writeFailure;
	}

	/** The process to answer, once it has started. Frames that came before are answered then. */
	attach(process: ProxyProcessHandle): void {
		this.process = process;
		void this.flush();
	}

	/** Output of the program in the sandbox, as it comes. */
	stdout(chunk: Buffer | string): void {
		this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
		let newline = this.buffer.indexOf("\n");
		while (newline >= 0) {
			const line = this.buffer.slice(0, newline);
			this.buffer = this.buffer.slice(newline + 1);
			this.frame(line);
			newline = this.buffer.indexOf("\n");
		}
	}

	/** The stream from the sandbox ended: a program that never said it exited is taken as gone. */
	ended(error?: string): void {
		if (this.buffer.trim()) this.frame(this.buffer);
		this.buffer = "";
		this.settleExit({ code: null, error: error ?? "the sandbox's process ended before the harness did" });
	}

	private frame(line: string): void {
		const frame = parseJsonLine(line);
		if (!frame) return;
		switch (frame.t) {
			case "out":
				if (typeof frame.d === "string") this.options.onLine(frame.d);
				return;
			case "err":
				if (typeof frame.d === "string") this.options.onStderr?.(frame.d);
				return;
			case "exit":
				this.settleExit({
					code: typeof frame.code === "number" ? frame.code : null,
					...(typeof frame.error === "string" ? { error: frame.error } : {}),
				});
				return;
			case "req":
				void this.answer(frame);
				return;
			default:
				return;
		}
	}

	private async answer(frame: Record<string, unknown>): Promise<void> {
		const id = frame.id;
		if (typeof id !== "number") return;
		const { upstream } = this.options;
		if (this.spent >= this.budget) {
			this.refused++;
			this.overBudget();
			this.reply(id, 400, budgetRefusal(upstream.provider, this.budget));
			return;
		}
		const path = typeof frame.path === "string" ? frame.path : "/";
		const base = new URL(upstream.baseUrl);
		const url = new URL(path.startsWith("/") ? path : `/${path}`, base);
		if (url.origin !== base.origin) {
			this.reply(id, 400, errorBody(upstream.provider, "Relay forwards model calls to the provider only"));
			return;
		}
		const method = typeof frame.method === "string" ? frame.method.toUpperCase() : "POST";
		const body = typeof frame.body === "string" ? Buffer.from(frame.body, "base64") : Buffer.alloc(0);
		const headers: Record<string, string> = {};
		if (isRecord(frame.headers)) {
			for (const [name, value] of Object.entries(frame.headers)) {
				if (typeof value === "string" && !DROPPED_REQUEST_HEADERS.has(name.toLowerCase())) {
					headers[name.toLowerCase()] = value;
				}
			}
		}
		Object.assign(headers, upstream.headers);
		const meter = new UsageMeter(upstream.provider, requestModel(body));
		// Round 3 (D-98): a slot of the provider's pool, held while the answer streams; waited for, never refused.
		let release: (() => void) | undefined;
		try {
			release = await this.options.slots?.acquire({
				what: `${this.options.what ?? "an arm"}'s model call`,
				...(this.options.signal ? { signal: this.options.signal } : {}),
			});
		} catch (error) {
			this.reply(id, 502, errorBody(upstream.provider, `Relay stopped this call: ${messageOf(error)}`));
			return;
		}
		try {
			// Calls of the arm that ran while this one waited may have spent its budget.
			if (this.spent >= this.budget) {
				this.refused++;
				this.overBudget();
				this.reply(id, 400, budgetRefusal(upstream.provider, this.budget));
				return;
			}
			await this.forward(id, url, method, headers, body, meter);
		} finally {
			release?.();
		}
	}

	private async forward(
		id: number,
		url: URL,
		method: string,
		headers: Record<string, string>,
		body: Buffer,
		meter: UsageMeter,
	): Promise<void> {
		const { upstream } = this.options;
		this.calls++;
		let response: Response;
		try {
			response = await (this.options.fetch ?? fetch)(url.toString(), {
				method,
				headers,
				...(method === "GET" || method === "HEAD" ? {} : { body: new Uint8Array(body) }),
				...(this.options.signal ? { signal: this.options.signal } : {}),
			});
		} catch (error) {
			this.reply(
				id,
				502,
				errorBody(upstream.provider, `Relay could not reach the model provider: ${messageOf(error)}`),
			);
			return;
		}
		const answerHeaders: Record<string, string> = {};
		response.headers.forEach((value, name) => {
			if (!DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) answerHeaders[name] = value;
		});
		meter.contentType = response.headers.get("content-type") ?? "";
		this.send({ t: "head", id, status: response.status, headers: answerHeaders });
		try {
			if (response.body) {
				for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
					meter.add(chunk);
					this.send({ t: "data", id, d: Buffer.from(chunk).toString("base64") });
				}
			}
		} catch (error) {
			this.options.onStderr?.(`[relay] the answer to a model call broke off: ${messageOf(error)}`);
		}
		this.send({ t: "end", id });
		this.spent += meter.costUsd();
		if (this.spent >= this.budget) this.overBudget();
	}

	private overBudget(): void {
		if (this.told) return;
		this.told = true;
		this.options.onOverBudget();
	}

	private reply(id: number, status: number, body: string): void {
		this.send({ t: "head", id, status, headers: { "content-type": "application/json" } });
		this.send({ t: "data", id, d: Buffer.from(body).toString("base64") });
		this.send({ t: "end", id });
	}

	private send(frame: Record<string, unknown>): void {
		this.outgoing.push(`${JSON.stringify(frame)}\n`);
		void this.flush();
	}

	/** Frames go in order, several to a write: each write is one call on the sandbox. */
	private async flush(): Promise<void> {
		if (this.flushing || !this.process) return;
		this.flushing = true;
		try {
			while (this.outgoing.length > 0 && this.process) {
				const batch = this.outgoing.splice(0, this.outgoing.length).join("");
				try {
					await this.process.write(new TextEncoder().encode(batch));
				} catch (error) {
					this.writeFailure = `answers could not be sent to the sandbox: ${messageOf(error)}`;
				}
			}
		} finally {
			this.flushing = false;
		}
	}
}

/** Reads one answer's usage as it streams: server-sent events, or a JSON body. */
export class UsageMeter {
	contentType = "";
	private readonly usage: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	private model: string | undefined;
	private pending = "";
	private json = "";
	private readonly decoder = new TextDecoder();

	constructor(
		private readonly provider: PricedProvider,
		private readonly requested: string | undefined,
	) {}

	add(chunk: Uint8Array): void {
		const text = this.decoder.decode(chunk, { stream: true });
		if (this.contentType.includes("text/event-stream")) {
			this.pending += text;
			let newline = this.pending.indexOf("\n");
			while (newline >= 0) {
				const line = this.pending.slice(0, newline).trim();
				this.pending = this.pending.slice(newline + 1);
				if (line.startsWith("data:")) this.event(line.slice(5).trim());
				newline = this.pending.indexOf("\n");
			}
		} else if (this.json.length < MAX_METERED_JSON_CHARS) {
			this.json += text;
		}
	}

	costUsd(): number {
		if (this.json) this.event(this.json);
		this.json = "";
		return usageCostUsd(this.provider, this.model ?? this.requested, this.usage);
	}

	private event(data: string): void {
		const value = parseJsonLine(data.replace(/\s*\n\s*/gu, " "));
		if (!value) return;
		if (this.provider === "anthropic") {
			const message = isRecord(value.message) ? value.message : value;
			if (typeof message.model === "string") this.model = message.model;
			this.merge(anthropicUsage(message.usage));
			if (value.type === "message_delta") this.merge(anthropicUsage(value.usage));
			return;
		}
		const response = isRecord(value.response) ? value.response : value;
		if (typeof response.model === "string") this.model = response.model;
		if (response.usage !== undefined && response.usage !== null) this.merge(openaiUsage(response.usage));
	}

	/** Usage counts that grow as an answer streams are kept at their largest. */
	private merge(usage: TokenUsage | undefined): void {
		if (!usage) return;
		this.usage.input = Math.max(this.usage.input, usage.input);
		this.usage.output = Math.max(this.usage.output, usage.output);
		this.usage.cacheRead = Math.max(this.usage.cacheRead, usage.cacheRead);
		this.usage.cacheWrite = Math.max(this.usage.cacheWrite, usage.cacheWrite);
	}
}

function requestModel(body: Buffer): string | undefined {
	if (body.length === 0 || body.length > MAX_METERED_JSON_CHARS) return undefined;
	const parsed = parseJsonLine(body.toString("utf8").replace(/\s*\n\s*/gu, " "));
	return typeof parsed?.model === "string" ? parsed.model : undefined;
}

/** The error a harness reads when its arm has spent its budget, in the provider's own shape. */
export function budgetRefusal(provider: PricedProvider, budgetUsd: number): string {
	return errorBody(
		provider,
		`Relay stopped this attempt: it has spent its budget of $${budgetUsd.toFixed(2)} on model calls`,
	);
}

function errorBody(provider: PricedProvider, message: string): string {
	return provider === "anthropic"
		? JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } })
		: JSON.stringify({ error: { message, type: "invalid_request_error", code: "relay_budget" } });
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The program that runs in the sandbox: the proxy, and the harness under it. Python's standard library only, so it
 * runs on the Python every task template carries. Its one argument is a JSON file: the command (`cmd`), its folder
 * (`cwd`), the variables to set (`env`, with `{proxy}` for the proxy's address) and the ones to clear (`unset`).
 */
export const ARM_PROXY_SCRIPT = String.raw`
import base64, json, os, queue, signal, subprocess, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

with open(sys.argv[1]) as handle:
    CONFIG = json.load(handle)

OUT = threading.Lock()
WAITING = {}
WAITING_LOCK = threading.Lock()
COUNTER = [0]
DROP_REQUEST = {"authorization", "x-api-key", "host", "content-length", "connection", "transfer-encoding",
                "accept-encoding", "keep-alive", "proxy-connection"}
DROP_RESPONSE = {"content-length", "content-encoding", "transfer-encoding", "connection", "keep-alive"}


def send(message):
    data = (json.dumps(message, separators=(",", ":")) + "\n").encode("utf-8")
    with OUT:
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


def read_host():
    for raw in sys.stdin.buffer:
        try:
            message = json.loads(raw)
        except ValueError:
            continue
        with WAITING_LOCK:
            box = WAITING.get(message.get("id"))
        if box is not None:
            box.put(message)
    with WAITING_LOCK:
        boxes = list(WAITING.values())
    for box in boxes:
        box.put({"t": "gone"})


class Proxy(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        self.forward()

    def do_POST(self):
        self.forward()

    def do_PUT(self):
        self.forward()

    def do_PATCH(self):
        self.forward()

    def do_DELETE(self):
        self.forward()

    def read_body(self):
        if "chunked" in (self.headers.get("transfer-encoding") or "").lower():
            parts = []
            while True:
                size = int(self.rfile.readline().split(b";")[0].strip() or b"0", 16)
                if size == 0:
                    while self.rfile.readline() not in (b"\r\n", b"\n", b""):
                        pass
                    return b"".join(parts)
                parts.append(self.rfile.read(size))
                self.rfile.readline()
        length = int(self.headers.get("content-length") or 0)
        return self.rfile.read(length) if length > 0 else b""

    def forward(self):
        body = self.read_body()
        box = queue.Queue()
        with WAITING_LOCK:
            COUNTER[0] += 1
            number = COUNTER[0]
            WAITING[number] = box
        try:
            headers = {}
            for name, value in self.headers.items():
                if name.lower() not in DROP_REQUEST:
                    headers[name.lower()] = value
            send({"t": "req", "id": number, "method": self.command, "path": self.path, "headers": headers,
                  "body": base64.b64encode(body).decode("ascii")})
            head = box.get()
            if head.get("t") != "head":
                self.send_error(502, "Relay is not answering")
                return
            self.send_response(int(head.get("status") or 502))
            for name, value in (head.get("headers") or {}).items():
                if name.lower() not in DROP_RESPONSE:
                    self.send_header(name, value)
            self.send_header("transfer-encoding", "chunked")
            self.end_headers()
            while True:
                part = box.get()
                if part.get("t") != "data":
                    break
                chunk = base64.b64decode(part.get("d") or "")
                if chunk:
                    self.wfile.write(("%x\r\n" % len(chunk)).encode("ascii") + chunk + b"\r\n")
                    self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            with WAITING_LOCK:
                WAITING.pop(number, None)


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Proxy)
    server.daemon_threads = True
    address = "http://127.0.0.1:%d" % server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    threading.Thread(target=read_host, daemon=True).start()

    def fill(value):
        return value.replace("{proxy}", address)

    env = dict(os.environ)
    for name in CONFIG.get("unset") or []:
        env.pop(name, None)
    for name, value in (CONFIG.get("env") or {}).items():
        env[name] = fill(value)
    command = [fill(part) for part in CONFIG["cmd"]]
    try:
        child = subprocess.Popen(command, cwd=CONFIG.get("cwd") or None, env=env, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    except OSError as error:
        send({"t": "exit", "code": 127, "error": str(error)})
        os._exit(0)

    def kill(sig):
        try:
            os.killpg(child.pid, sig)
        except OSError:
            pass

    def stop(signum, frame):
        kill(signal.SIGTERM)
        timer = threading.Timer(5.0, kill, args=(signal.SIGKILL,))
        timer.daemon = True
        timer.start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    def pump(stream, kind):
        for raw in iter(stream.readline, b""):
            send({"t": kind, "d": raw.decode("utf-8", "replace").rstrip("\n")})

    pumps = [threading.Thread(target=pump, args=(child.stdout, "out")),
             threading.Thread(target=pump, args=(child.stderr, "err"))]
    for each in pumps:
        each.daemon = True
        each.start()
    code = child.wait()
    for each in pumps:
        each.join(10)
    kill(signal.SIGKILL)
    send({"t": "exit", "code": code})
    os._exit(0)


main()
`;
