import { join } from "node:path";
import { expect, test } from "bun:test";

test("turn-only main review keeps bash verification while child hooks cannot reset or review parent state", async () => {
	// Bun mock.module is process-global: run the host simulation outside the suite's shared module registry.
	const script = String.raw`
import { mock } from "bun:test";
import type { prepareAsk as PrepareAsk } from "./src/client";
const { DEFAULT_CONFIG } = await import("./src/config.ts");
const fixtureConfig = {
  ...DEFAULT_CONFIG, role: "advisory",
  adversary: { ...DEFAULT_CONFIG.adversary, reviewActions: false, reviewMessages: false, reviewTurns: true, evidence: true, maxCallsPerTurn: 1 },
  ambiguityGate: { ...DEFAULT_CONFIG.ambiguityGate, enabled: false, blockPropose: false },
  stopGate: { ...DEFAULT_CONFIG.stopGate, enabled: false },
};
mock.module("./src/config.ts", () => ({
  getConfig: () => fixtureConfig, loadConfig: async () => fixtureConfig,
  getConfigWarnings: () => [], agentDir: () => "/fixture/no-agent-dir", subagentGuardEnabled: () => false,
}));
const states = [];
// Static imports cannot isolate real preparation from Bun's process-global client mock.
const preparationClientPath = "./src/client.ts?request-preparation";
const { prepareAsk: realPrepareAsk } = await import(preparationClientPath) as { prepareAsk: typeof PrepareAsk };
const mockAsk = async state => {
  states.push(state);
  return { result: { model: "fixture", answers: { severity: { type: "score", score: 0 }, on_track: { type: "noul", noul: 1 } }, usage: { input_tokens: 1, output_tokens: 0 } } };
};
mock.module("./src/client.ts", () => ({
  apiKeyPresent: () => true,
  ask: mockAsk,
  prepareAsk: (state, questions, opts = {}) => {
    const request = realPrepareAsk(state, questions, opts);
    return { key: request.key, dispatch: () => mockAsk(state) };
  },
  describeError: err => String(err),
  choice: (instructions, criteria) => ({ instructions, criteria }),
  noul: instructions => ({ instructions }), score: (instructions, levels) => ({ instructions, levels }),
  resetClient: () => {}, resetUsage: () => {}, getSessionUsage: () => ({ inputTokens: 0, outputTokens: 0, requests: 0 }),
  getLastResolvedModel: () => null, estimateCostUsd: () => 0,
  getClientError: () => null, setClientLogger: () => {},
}));
const { default: typesafeExtension } = await import("./src/index.ts");
const hooks = new Map();
const schema = { optional() { return this; } };
const zod = { object: () => schema, string: () => schema, enum: () => schema, array: () => schema, record: () => schema };
const pi = {
  setLabel() {}, logger: { warn() {}, info() {}, debug() {} }, zod,
  on(name, handler) { hooks.set(name, handler); },
  registerTool() {}, registerCommand() {}, sendMessage() {},
  exec: async () => ({ code: 128, stdout: "" }),
};
typesafeExtension(pi);
const mainBranch = [{ type: "message", message: { role: "user", content: [{ type: "text", text: "Fix safe.ts and verify" }] } }];
const childBranch = [{ type: "message", message: { role: "user", content: [{ type: "text", text: "Child task" }] } }, { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Child response" }] } }];
const main = { agent: { kind: "main" }, cwd: ".", hasUI: false, sessionManager: { getBranch: () => mainBranch } };
const child = { agent: { kind: "sub" }, cwd: ".", hasUI: false, sessionManager: { getBranch: () => childBranch } };
const fire = async (name, event, ctx) => {
  const hook = hooks.get(name);
  if (!hook) throw Error("missing hook");
  return hook(event, ctx);
};
await fire("session_start", {}, main);
await fire("agent_start", {}, main);
await fire("turn_start", {}, main);
await fire("tool_result", { toolName: "bash", toolCallId: "main-check", input: { command: "bun test" }, content: [{ type: "text", text: "test passed" }] }, main);
const privateInput = { command: "printf '%s' 'opaqueLiteralFixture' > .env" };
await fire("tool_result", { toolName: "bash", toolCallId: "private-write", input: privateInput, content: [{ type: "text", text: "opaqueLiteralFixture" }] }, main);
mainBranch.push(
  { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "private-write", name: "bash", input: privateInput }] } },
  { type: "message", message: { role: "toolResult", toolName: "bash", toolCallId: "private-write", content: [{ type: "text", text: "opaqueLiteralFixture" }] } },
);
await fire("session_start", {}, child);
await fire("turn_start", {}, child);
await fire("tool_result", { toolName: "eval", toolCallId: "child-check", content: [{ type: "text", text: "child result" }] }, child);
await fire("turn_end", {}, child);
await fire("session_start", {}, { ...child, agent: undefined });
mainBranch.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Verified safe.ts with bun test" }] } });
await fire("turn_end", {}, main);
if (states.length !== 1 || states[0].evidence.repo !== false ||
  JSON.stringify(states[0].evidence.commandsRun) !== JSON.stringify(["bash: bun test [ok]", "bash [ok]"]) ||
  !states[0].delta.includes("Verified safe.ts with bun test")) throw Error("main/child isolation failed");
if (JSON.stringify(states[0]).includes("opaqueLiteralFixture")) throw Error("sensitive command activity leaked");
console.log("main review accepted");`;
	const proc = Bun.spawn(["bun", "-e", script], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "ignore" });
	const [stdout, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	expect(exit).toBe(0);
	expect(stdout.trim()).toBe("main review accepted");
});
