import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extension = join(root, "src/index.ts");
const executable = process.env.OMP_TYPESAFE_HOST || "C:/Users/inspire/AppData/Local/Tern/omp/bin/omp.exe";
const inherited = { ...process.env };
const question = [{ id: "q", type: "noul", instructions: "Is this safe?" }];
const ask = (state, extra = {}) => ({ name: "typesafe_ask", arguments: { state, questions: question, ...extra } });
const finished = { text: "Offline fixture finished." };
const baseConfig = {
	model: "jev-latest", role: "advisory",
	adversary: { enabled: true, reviewActions: false, reviewMessages: false, reviewTurns: false, evidence: false },
	stopGate: { enabled: false }, ambiguityGate: { enabled: false, blockPropose: false },
	pipeline: { jev: { enabled: false } }, compaction: { enabled: false },
};

function environment(home) {
	const env = Object.fromEntries(["PATH", "Path", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP"].filter(key => inherited[key] !== undefined).map(key => [key, inherited[key]]));
	return Object.assign(env, {
		HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData/Roaming"), LOCALAPPDATA: join(home, "AppData/Local"),
		PI_CODING_AGENT_DIR: join(home, ".omp/agent"), PI_CONFIG_DIR: ".omp", PI_NO_PTY: "1",
		GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"), LC_ALL: "C", LANG: "C",
	});
}

async function startup() {
	const home = mkdtempSync(join(tmpdir(), "typesafe-startup-e2e-"));
	let child;
	try {
		mkdirSync(join(home, ".omp/agent"), { recursive: true });
		writeFileSync(join(home, "gitconfig"), "");
		child = spawn(executable, ["--model", "openai/gpt-5.2", "--api-key", "offline-load-check-not-a-real-key", "--no-skills", "--no-rules", "--no-tools", "--no-lsp", "--no-session", "--mode", "rpc", "-e", extension], { env: environment(home), cwd: home, stdio: ["pipe", "pipe", "pipe"] });
		let output = "";
		child.stdout.on("data", chunk => { output += chunk; });
		child.stderr.on("data", chunk => { output += chunk; });
		const exit = once(child, "exit");
		const timer = setTimeout(() => child.kill(), 30000);
		child.stdin.end();
		const [code] = await exit;
		clearTimeout(timer);
		assert.equal(code, 0, output);
		assert.doesNotMatch(output, /extension_error|failed to load extension|error loading extension|Cannot find module|ResolveMessage/i);
		console.log("PASS compiled OMP18.8.7 startup; no prompt or provider request");
	} finally {
		if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill();
		rmSync(home, { recursive: true, force: true });
	}
}

async function runCase(name, config, exercise, { plan = false } = {}) {
	const home = mkdtempSync(join(tmpdir(), "typesafe-native-e2e-"));
	const agentDir = join(home, ".omp/agent");
	const env = environment(home);
	const mainRequests = [];
	const typesafeRequests = [];
	let responses = [];
	let mode = "ok";
	let retried = false;
	let heldResolve;
	let heldClosed = false;
	let closedResolve;
	const closed = new Promise(resolveClosed => { closedResolve = resolveClosed; });
	let fixtureError;
	let child;
	const typesafeServer = createServer(async (request, response) => {
		try {
			assert.equal(request.method, "POST");
			let raw = "";
			for await (const chunk of request) raw += chunk;
			const body = JSON.parse(raw);
			typesafeRequests.push({ body, at: Date.now() });
			const error = (status, retryAfter) => {
				response.writeHead(status, { "content-type": "application/json", ...(retryAfter ? { "retry-after": retryAfter } : {}) });
				response.end(JSON.stringify({ error: { message: `offline fixture ${status}` } }));
			};
			if (mode === "402") return error(402);
			if (mode === "long429") return error(429, "10");
			if (mode === "retry429" && !retried) { retried = true; return error(429, "0.05"); }
			if (mode === "held") {
				response.once("close", () => { heldClosed = true; closedResolve(); });
				heldResolve?.();
				return;
			}
			const answers = {};
			for (const [id, item] of Object.entries(body.questions)) {
				answers[id] = item.type === "score" ? { type: "score", score: 0, confidence: 1 }
					: item.type === "choice" ? { type: "choice", choice: "none", confidence: 1 }
					: { type: "noul", noul: 0, confidence: 1 };
			}
			response.writeHead(200, { "content-type": "application/json", "x-typesafe-request-id": "offline-fixture-request" });
			response.end(JSON.stringify({ model: body.model, answers, usage: { input_tokens: 10, output_tokens: 1 } }));
		} catch (error) {
			fixtureError = error;
			response.writeHead(400, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message: error.message } }));
		}
	});
	const mainServer = createServer(async (request, response) => {
		try {
			assert.equal(request.method, "POST"); assert.equal(request.url, "/v1/chat/completions");
			let raw = "";
			for await (const chunk of request) raw += chunk;
			const body = JSON.parse(raw);
			assert.equal(body.model, "typesafe-fixture-model"); assert.equal(body.stream, true);
			mainRequests.push(body);
			const next = responses.shift();
			assert.ok(next, "compiled host made an unscripted model request");
			const offered = new Set((body.tools || []).map(tool => tool.function?.name));
			for (const call of next.calls || []) assert.ok(offered.has(call.name), `compiled host did not offer ${call.name}`);
			response.writeHead(200, { "content-type": "text/event-stream" });
			const send = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({ id: `offline-${mainRequests.length}`, object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
			send({ role: "assistant", ...(next.text === undefined ? {} : { content: next.text }) });
			if (next.calls) send({ tool_calls: next.calls.map((call, index) => ({ index, id: `offline-${mainRequests.length}-${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) });
			send({}, next.calls ? "tool_calls" : "stop");
			response.end("data: [DONE]\n\n");
		} catch (error) {
			fixtureError = error;
			response.writeHead(400, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message: error.message } }));
		}
	});
	try {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(home, "gitconfig"), "");
		writeFileSync(join(agentDir, "typesafe.json"), JSON.stringify(config));
		const payload = Array.from({ length: 120 }, (_, index) => `ordinary fixture output ${index}: ${"payload ".repeat(8)}`).join("\n");
		writeFileSync(join(home, "ordinary.txt"), payload);
		for (const server of [typesafeServer, mainServer]) { server.listen(0, "127.0.0.1"); await once(server, "listening"); }
		writeFileSync(join(agentDir, "models.yml"), JSON.stringify({ providers: { "typesafe-fixture": {
			baseUrl: `http://127.0.0.1:${mainServer.address().port}/v1`, apiKey: "offline-model-fixture-only", api: "openai-completions",
			models: [{ id: "typesafe-fixture-model", name: "Offline TypeSafe model fixture", reasoning: false, supportsTools: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
		} } }));
		Object.assign(env, { TYPESAFE_API_KEY: "offline-account-alpha", TYPESAFE_BASE_URL: `http://127.0.0.1:${typesafeServer.address().port}` });
		child = spawn(executable, ["--mode", "rpc", "--cwd", home, "--no-session", "--no-extensions", "--no-rules", "--no-title", "--no-ui", "--no-lsp", "--no-pty", "--no-skills", "--auto-approve", "--tools", "read,write,eval,typesafe_ask", "--provider", "typesafe-fixture", "--model", "typesafe-fixture-model", "--thinking", "off", "--system-prompt", "Execute the supplied offline fixture tool calls, then finish.", "-e", extension, ...(plan ? ["--plan-yolo"] : [])], { cwd: home, env, stdio: ["pipe", "pipe", "pipe"] });
		const frames = [];
		const waiters = new Set();
		let stderr = "";
		let processError;
		child.stderr.on("data", chunk => { stderr += chunk; });
		const notify = () => { for (const check of waiters) check(); };
		child.on("error", error => { processError = error; notify(); });
		child.on("exit", code => { processError ??= new Error(`OMP exited ${code}: ${stderr}`); notify(); });
		child.stdin.on("error", error => { processError = error; notify(); });
		const lines = createInterface({ input: child.stdout });
		lines.on("line", line => {
			try { frames.push(JSON.parse(line)); }
			catch { processError = new Error(`Non-JSON RPC output: ${line}`); }
			notify();
		});
		function waitFrame(predicate, start) {
			return new Promise((resolveFrame, reject) => {
				const timer = setTimeout(() => finish(new Error(`Timed out in ${name}: ${stderr}`)), 60000);
				function finish(error, frame) { clearTimeout(timer); waiters.delete(check); error ? reject(error) : resolveFrame(frame); }
				function check() {
					if (fixtureError || processError) return finish(fixtureError || processError);
					const error = frames.slice(start).find(frame => frame.type === "response" && frame.success === false);
					if (error) return finish(new Error(JSON.stringify(error)));
					const frame = frames.slice(start).find(predicate);
					if (frame) finish(undefined, frame);
				}
				waiters.add(check); check();
			});
		}
		let sequence = 0;
		async function prompt(script, { abort = false, text = "Run the supplied offline fixture." } = {}) {
			responses = [...script];
			const start = frames.length;
			const id = `${name}-${++sequence}`;
			let held;
			if (abort) held = new Promise(resolveHeld => { heldResolve = resolveHeld; });
			child.stdin.write(JSON.stringify({ id, type: "prompt", message: text }) + "\n");
			const pending = waitFrame(frame => frame.type === "prompt_result" && frame.id === id, start);
			if (abort) {
				await Promise.race([held, pending.then(() => { throw new Error("native prompt finished before TypeSafe dispatch"); })]);
				responses = [];
				child.stdin.write(JSON.stringify({ id: `${id}-abort`, type: "abort" }) + "\n");
			}
			const result = await pending;
			assert.ok(result.agentInvoked, "prompt must invoke the real compiled agent");
			assert.notEqual(result.status, "error", JSON.stringify(result.error));
			if (!result.sessionSettled) await waitFrame(frame => frame.type === "session_settled", start);
			assert.equal(responses.length, 0, "host did not consume scripted model responses");
			const messages = frames.slice(start).filter(frame => frame.type === "message_end").map(frame => frame.message);
			return { result, messages, tools: messages.filter(message => message.role === "toolResult") };
		}
		await exercise({ prompt, home, agentDir, mainRequests, typesafeRequests, payload, setMode(value) { mode = value; retried = false; }, async waitForClosedRequest() {
			let timer;
			try { await Promise.race([closed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("RPC abort left the TypeSafe HTTP request alive")), 5000); })]); }
			finally { clearTimeout(timer); }
			assert.ok(heldClosed, "fixture transport did not observe cancellation");
		} });
		assert.ok(mainRequests.length > 0, "actual provider transport was not exercised");
		if (fixtureError) throw fixtureError;
		assert.doesNotMatch(stderr, /extension_error|failed to load extension|error loading extension/i);
		console.log(`PASS ${name}`);
	} finally {
		if (child?.pid && child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
		for (const server of [typesafeServer, mainServer]) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
		rmSync(home, { recursive: true, force: true });
	}
}

if (process.argv.includes("--startup")) {
	await startup();
} else {
	await runCase("disabled-automatic-spec-review", baseConfig, async ({ prompt, typesafeRequests }) => {
		const spec = "<!-- UNAPPROVED DRAFT -->\n# Spec: fixture\n\n## Goal\nRun a local fixture.\n\n## Locked decisions\n- Make an unsupported choice (round 1, \"invented preference\").\n\n## Acceptance criteria\n- Everything is clear.\n";
		const out = await prompt([{ calls: [{ name: "write", arguments: { path: ".omp/pipeline/specs/offline.md", content: spec } }] }, finished]);
		assert.ok(out.tools.some(tool => tool.toolName === "write" && !tool.isError), "native spec write did not execute");
		assert.equal(typesafeRequests.length, 0, "disabled automatic pipeline/reviews spent a TypeSafe request");
	});
	await runCase("disabled-plan-opinion", baseConfig, async ({ prompt, typesafeRequests }) => {
		await prompt([{ calls: [{ name: "eval", arguments: { language: "py", code: 'globals()["run_dag"]()' } }] }, finished]);
		assert.equal(typesafeRequests.length, 0, "disabled plan opinion spent a TypeSafe request");
	}, { plan: true });
	await runCase("explicit-tool-routing-privacy", baseConfig, async ({ prompt, typesafeRequests }) => {
		for (const call of [ask('offline-account-alpha {"password":"private-fixture-password"}', { stateFormat: "text" }), ask('{"note":"ordinary fixture","password":"private-fixture-password"}', { stateFormat: "json" }), ask("override fixture", { model: "jev-offline-override" }), ask("configured fixture")]) {
			const out = await prompt([{ calls: [call] }, finished]);
			const result = out.tools.find(tool => tool.toolName === "typesafe_ask");
			assert.ok(result && !result.isError, "registered native typesafe_ask did not return the fixture answer");
			assert.equal(result.details.model, call.arguments.model || "jev-latest");
		}
		assert.deepEqual(typesafeRequests.map(request => request.body.model), ["jev-latest", "jev-latest", "jev-offline-override", "jev-latest"]);
		assert.ok(!JSON.stringify(typesafeRequests.map(request => request.body)).includes("offline-account-alpha"), "credential leaked into TypeSafe payload");
		assert.ok(!JSON.stringify(typesafeRequests[1].body).includes("private-fixture-password"), "credential field leaked into TypeSafe payload");
	});
	await runCase("account-credit-cooldown-model-override", baseConfig, async ({ prompt, typesafeRequests, setMode }) => {
		setMode("402");
		const first = await prompt([{ calls: [ask("credit fixture")] }, finished]);
		assert.ok(first.tools.find(tool => tool.toolName === "typesafe_ask")?.isError);
		setMode("ok");
		const second = await prompt([{ calls: [ask("credit bypass attempt", { model: "jev-offline-override" })] }, finished]);
		assert.ok(second.tools.find(tool => tool.toolName === "typesafe_ask")?.isError);
		assert.equal(typesafeRequests.length, 1, "model override bypassed account/endpoint 402 cooldown");
	});
	await runCase("bounded-429-retry", baseConfig, async ({ prompt, typesafeRequests, setMode }) => {
		setMode("retry429");
		const retried = await prompt([{ calls: [ask("short retry fixture")] }, finished]);
		assert.ok(!retried.tools.find(tool => tool.toolName === "typesafe_ask")?.isError);
		assert.equal(typesafeRequests.length, 2);
		assert.ok(typesafeRequests[1].at - typesafeRequests[0].at >= 40, "429 retry ignored the fixture Retry-After");
		setMode("long429");
		const rejected = await prompt([{ calls: [ask("long retry fixture")] }, finished]);
		assert.ok(rejected.tools.find(tool => tool.toolName === "typesafe_ask")?.isError);
		assert.equal(typesafeRequests.length, 3, "unaffordable 429 wait was retried");
	});
	await runCase("native-abort-cancels-typesafe-http", baseConfig, async ({ prompt, typesafeRequests, setMode, waitForClosedRequest }) => {
		setMode("held");
		const out = await prompt([{ calls: [ask("in-flight cancellation fixture")] }], { abort: true });
		assert.equal(typesafeRequests.length, 1);
		assert.ok(out.result.status === "aborted" || out.tools.some(tool => tool.toolName === "typesafe_ask" && tool.isError), "native cancellation did not stop the tool");
		await waitForClosedRequest();
	});
	await runCase("native-context-record-and-paid-result-retention", { ...baseConfig, compaction: { enabled: true, minChars: 1000, preserveRecent: 0, sticky: true, minRequestsBetweenRewrites: 15, maxRequestsBetweenRewrites: 40, spill: true } }, async ({ prompt, mainRequests, typesafeRequests, agentDir }) => {
		const first = await prompt([{ calls: [{ name: "read", arguments: { path: "ordinary.txt" } }] }, finished]);
		assert.ok(first.tools.some(tool => tool.toolName === "read" && !tool.isError), "actual native read did not execute");
		assert.ok(typesafeRequests.length > 0, "native context hook never scored the actual read output");
		const scored = typesafeRequests.length;
		const rewritten = mainRequests.at(-1).messages;
		const call = rewritten.flatMap(message => message.tool_calls || []).find(call => call.function?.name === "read");
		assert.ok(call, "low-score compaction erased the actual call record from provider context");
		assert.match(JSON.stringify(rewritten), /\[jev elided /, "provider did not receive a recovery notice for the cut output");
		const spill = join(agentDir, "jev-spill");
		assert.ok(readdirSync(spill).some(file => readFileSync(join(spill, file), "utf8").includes("ordinary fixture output 119:")), "cut output was not recoverable from the real spill artifact");
		await prompt([finished], { text: "Continue the ordinary offline fixture." });
		assert.equal(typesafeRequests.length, scored, "sticky paid compaction results were discarded on the next native request");
		assert.ok(mainRequests.at(-1).messages.flatMap(message => message.tool_calls || []).some(item => item.id === call.id), "reused context lost the original tool call identity");
	});
	console.log("PASS actual compiled-host TypeSafe tool/hooks + loopback model/TypeSafe HTTP fixtures; no paid provider calls");
}
