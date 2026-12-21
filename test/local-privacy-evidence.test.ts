import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { collectEvidence, recordAction, resetEvidenceTurn } from "../src/evidence";

async function git(cwd: string, ...args: string[]) {
	const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new Error(`git ${args[0]} failed: ${stderr}`);
	return stdout;
}

test("tracked secret files stay metadata-only; ordinary diffs and verification references remain", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "typesafe-evidence-"));
	try {
		await git(cwd, "init", "-q");
		await mkdir(join(cwd, "src"));
		await mkdir(join(cwd, "config"));
		await writeFile(join(cwd, ".env"), "secretIdentifierFixture=fixtureSecretValue\nreleasedSymbolFixture=fixtureSecretValue\n");
		await writeFile(join(cwd, ".env.example"), "releasedSymbolFixture=fixtureExampleSecret\n");
		await writeFile(join(cwd, "config", ".ENV"), "releasedSymbolFixture=fixtureUppercaseSecret\n");
		await writeFile(join(cwd, "src", "logic.ts"), "const releasedSymbolFixture = 1;\n");
		await writeFile(join(cwd, "src", "ref.ts"), "export const checked = releasedSymbolFixture;\n");
		await git(cwd, "add", ".env", ".env.example", "config/.ENV", "src/logic.ts", "src/ref.ts");
		await git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
		await writeFile(join(cwd, ".env"), "differentSecretIdentifier=fixtureOtherSecretValue\nreleasedSymbolFixture=fixtureOtherSecretValue\n");
		await writeFile(join(cwd, ".env.example"), "releasedSymbolFixture=fixtureOtherExampleSecret\n");
		await writeFile(join(cwd, "config", ".ENV"), "releasedSymbolFixture=fixtureOtherUppercaseSecret\n");
		await writeFile(join(cwd, "src", "logic.ts"), "const alternateSymbolFixture = 1;\n");
		resetEvidenceTurn();
		recordAction("bash");
		recordAction("eval");
		const evidence = await collectEvidence({ exec: async (cmd, args, opts) => {
			const proc = Bun.spawn([cmd, ...args], { cwd: opts?.cwd, stdout: "pipe", stderr: "ignore", signal: opts?.signal });
			const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
			return { code, stdout };
		} }, cwd);
		const text = JSON.stringify(evidence);
		expect(evidence.commandsRun).toEqual(["bash", "eval"]);
		expect(evidence.status).toContain(".env");
		expect(evidence.fileDiffs?.join("\n")).toContain("alternateSymbolFixture");
		expect(evidence.suspects?.some((s) => s.hits.some((hit) => hit.includes("src/ref.ts")))).toBe(true);
		for (const secret of ["fixtureSecretValue", "fixtureOtherSecretValue", "secretIdentifierFixture", "differentSecretIdentifier", "fixtureExampleSecret", "fixtureOtherExampleSecret", "fixtureUppercaseSecret", "fixtureOtherUppercaseSecret"]) expect(text).not.toContain(secret);
	} finally {
		resetEvidenceTurn();
		await rm(cwd, { recursive: true, force: true });
	}
});
