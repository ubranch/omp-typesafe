import { join } from "node:path";
import { expect, test } from "bun:test";
import { priorActions, renderDelta, scanBranch } from "../src/branch";
import { commandsThisTurn, recordAction, resetEvidenceTurn } from "../src/evidence";
import { isSensitivePath, isSensitiveToolInput, RedactionContext, redactQuestions, redactText, redactValue } from "../src/security";
import { stringifyInput } from "../src/text";

test("sensitive selectors and patch inputs omit file payloads, not ordinary tool output", () => {
	for (const path of [".env.example", "config/.ENV:1-20", "[.env#ABCD]", "config/.ENV#ABCD", ".docker/config.json"]) {
		expect(isSensitivePath(path)).toBe(true);
	}
	for (const input of [
		{ filePath: "config/.ENV:1-20" },
		{ file_path: ".env.example" },
		{ input: { args: { path: ".env#ABCD" } } },
		{ patch: "*** Begin Patch\n[.env#ABCD]\nPUT 1.=1:\n+secret fixture\n*** End Patch" },
	]) expect(isSensitiveToolInput(input)).toBe(true);
	const branch = scanBranch([
		{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "s1", name: "edit", input: { patch: "[.env#ABCD]\nPUT 1.=1:\n+privateFixture" } }] } },
		{ type: "message", message: { role: "toolResult", toolCallId: "s1", toolName: "edit", content: [{ type: "text", text: "privateFixture" }] } },
		{ type: "message", message: { role: "toolResult", toolCallId: "s2", toolName: "read", content: [{ type: "text", text: "safe.ts: function add(a, b) { return a + b; }" }] } },
	]);
	const delta = renderDelta(branch);
	expect(delta).toContain("[sensitive file content omitted]");
	expect(delta).toContain("function add(a, b)");
	expect(delta).not.toContain("privateFixture");
	expect(stringifyInput({ password: "unlistedFixture", action: "verify safe.ts" }, 90)).toContain("verify safe.ts");
	expect(stringifyInput({ password: "unlistedFixture" }, 90)).not.toContain("unlistedFixture");
	expect(redactText('password="alpha beta gamma"; normal=safe.ts')).not.toContain("beta gamma");
	expect(redactText('password="alpha beta gamma"; normal=safe.ts')).toContain("normal=safe.ts");
	const escaped = redactText('password="alpha\\" beta gamma"; normal=safe.ts');
	expect(escaped).not.toContain("alpha");
	expect(escaped).not.toContain("beta gamma");
	expect(escaped).toContain("normal=safe.ts");
});

test("embedded and arbitrarily long URL schemes retain credential masking", () => {
	const credential = "urlFixtureCredential8675309";
	const schemes = ["https", "custom+v2.test-scheme", `x${"a-".repeat(30000)}`];
	for (const scheme of schemes) {
		const input = `visit(${scheme}://fixtureUser:${credential}@example.test/path) end`;
		const expected = `visit(${scheme}://fixtureUser:[REDACTED]@example.test/path) end`;
		// Boolean assertions keep credentials out of failure diagnostics.
		expect(redactText(input) === expected).toBe(true);
		expect(stringifyInput(input, input.length + 50) === expected).toBe(true);
	}
	for (const scheme of ["_https", "123", "bad/scheme!", ""]) {
		const input = `${scheme}://fixtureUser:${credential}@example.test`;
		expect(redactText(input) === input).toBe(true);
	}
});

test("redaction contexts capture private credentials once and root calls use the current environment", () => {
	const envName = "TYPESAFE_CONTEXT_FIXTURE_SECRET";
	const saved = process.env[envName];
	const first = "contextFirstFixture8675309";
	const second = "contextSecondFixture8675309";
	try {
		process.env[envName] = first;
		const original = new RedactionContext();
		expect(original.sameAs(new RedactionContext())).toBe(true);
		process.env[envName] = second;
		const current = new RedactionContext();
		expect(original.sameAs(current)).toBe(false);
		expect(current.sameAs(new RedactionContext())).toBe(true);
		expect(JSON.stringify(original) === "{}" && JSON.stringify(current) === "{}").toBe(true);
		expect(original.text(first) === "[REDACTED]" && original.text(second) === second).toBe(true);
		expect(current.text(second) === "[REDACTED]").toBe(true);
		const input = { token: "Check token intent", nested: [{ [second]: second }] };
		const nested = [{ "[REDACTED]": "[REDACTED]" }];
		const expectedValue = JSON.stringify({ token: "[REDACTED]", nested });
		const expectedQuestions = JSON.stringify({ token: "Check token intent", nested });
		expect(JSON.stringify(current.value(input)) === expectedValue).toBe(true);
		expect(JSON.stringify(current.questions(input)) === expectedQuestions).toBe(true);
		expect(JSON.stringify(redactValue(input)) === expectedValue).toBe(true);
		expect(JSON.stringify(redactQuestions(input)) === expectedQuestions).toBe(true);
		expect(redactText(second) === "[REDACTED]").toBe(true);
		for (const redact of [redactValue, redactQuestions]) {
			process.env[envName] = first;
			const rotating = {
				get ordinary() {
					process.env[envName] = second;
					return [first, second];
				},
			};
			expect(JSON.stringify(redact(rotating)) === JSON.stringify({ ordinary: ["[REDACTED]", second] })).toBe(true);
			expect(redactText(second) === "[REDACTED]").toBe(true);
		}
	} finally {
		if (saved === undefined) delete process.env[envName];
		else process.env[envName] = saved;
	}
});

test("rotated multiline credentials are redacted before summary line extraction", () => {
	const envName = "TYPESAFE_MULTILINE_FIXTURE_SECRET";
	const saved = process.env[envName];
	const secret = "opaqueAlphaFixture\nopaqueBetaFixture";
	try {
		delete process.env[envName];
		const entries = scanBranch([
			{ type: "message", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: `ordinary.ts ${secret}\nverified` }] } },
		]);
		process.env[envName] = secret;
		for (const redact of [true, false]) {
			resetEvidenceTurn();
			recordAction("bash", { command: `check ordinary.ts ${secret}\nnext`, redact });
			const summaries = [renderDelta(entries, 6000, redact), ...priorActions(entries, 3, redact), ...commandsThisTurn()];
			for (const summary of summaries) {
				expect(summary).not.toContain("opaqueAlphaFixture");
				expect(summary).not.toContain("opaqueBetaFixture");
				expect(summary).toContain("ordinary.ts");
				expect(summary).toContain("[REDACTED]");
			}
		}
	} finally {
		resetEvidenceTurn();
		if (saved === undefined) delete process.env[envName];
		else process.env[envName] = saved;
	}
});

test("SDK outbound boundary preserves question IDs/rubrics while omitting credentials", async () => {
	// mock.module is process-global in Bun; isolate the SDK/client interception from reviewer tests.
	const script = String.raw`
import { mock } from "bun:test";
let request;
class FakeClient {
  systemOne(payload) {
    request = payload;
    return { withResponse: async () => ({ data: { model: "fixture", answers: {}, usage: { input_tokens: 0, output_tokens: 0 } } }) };
  }
}
mock.module("@typesafe-ai/sdk", () => ({
  TypeSafeClient: FakeClient,
  APIConnectionError: class extends Error {}, APIError: class extends Error {}, APIUserAbortError: class extends Error {},
  APITimeoutError: class extends Error {}, RateLimitError: class extends Error {}, TypeSafeError: class extends Error {},
  choice: () => ({}), noul: () => ({}), score: () => ({}),
}));
const { ask, describeError } = await import("./src/client.ts");
const secret = "fixtureOnly-unique-Credential-8675309";
process.env.FIXTURE_API_KEY = secret;
await ask({ task: "Review safe.ts", nested: { apiKey: "fixtureOtherSecret", accessToken: "fixtureAccessSecret", clientSecret: "fixtureClientSecret", ordinary: "git diff safe.ts" },
  headers: "Cookie: sid=unlistedCookieFixture; csrf=unlistedCookieFixture2", extra: 'password="alpha beta gamma"' }, {
  has_secret: { type: "noul", instructions: "Check safe.ts; Bearer " + secret },
  api_key: { type: "choice", instructions: 'password="alpha beta gamma"', criteria: { token: "Check token intent", safe: "Check safe code" } },
});
if (!request || typeof request.questions?.has_secret !== "object" || typeof request.questions?.api_key !== "object" ||
    request.questions.api_key.criteria?.token !== "Check token intent") throw Error("question schema changed");
const outbound = JSON.stringify(request);
if (!outbound.includes("git diff safe.ts") || !outbound.includes("Check token intent") ||
  [secret, "fixtureOtherSecret", "fixtureAccessSecret", "fixtureClientSecret", "unlistedCookieFixture", "alpha beta gamma"].some(s => outbound.includes(s))) throw Error("SDK request boundary failed");
if (describeError(new Error("Bearer " + secret)).includes(secret)) throw Error("error boundary failed");
console.log("SDK boundary accepted");`;
	const proc = Bun.spawn(["bun", "-e", script], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "ignore" });
	const [stdout, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	expect(exit).toBe(0);
	expect(stdout.trim()).toBe("SDK boundary accepted");
});
