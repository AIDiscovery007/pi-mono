import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "../../ai/src/index.js";

import agentsCompactionPolicyExtension, {
	extractCompactionPolicyBlock,
	extractIdentifiers,
	loadCompactionPolicy,
	normalizeCompactionSummary,
	parseCompactionPolicy,
} from "../examples/extensions/agents-compaction-policy.js";
import { createHarness, type Harness } from "./suite/harness.js";

const POLICY_BLOCK = `<compaction-policy>
version: 1
scope: compact
format: structured-markdown

preserve:
  architecture-decisions: verbatim
  modified-files: required
  key-changes: required
  validation-status: required
  unresolved-todos: required
  rollback-notes: required
  identifiers: verbatim

tool-output:
  mode: key-conclusions-only

identifier-types:
  - uuid
  - hash
  - commit-hash
  - url
  - filename

sections:
  - Architecture Decisions
  - Modified Files and Key Changes
  - Validation Status
  - Unresolved TODOs
  - Rollback Notes
  - Key Tool Conclusions
  - Preserved Identifiers

instructions: |
  Preserve architecture decisions exactly when present.
  Keep validation lines explicit.
</compaction-policy>`;

const STRUCTURED_SUMMARY = `## Architecture Decisions
- Keep the compaction policy in AGENTS.md.

## Modified Files and Key Changes
- None recorded.

## Validation Status
- NOT RUN — No validation commands were executed.

## Unresolved TODOs
- None recorded.

## Rollback Notes
- None recorded.

## Key Tool Conclusions
- The conversation introduced identifiers that must survive compaction.`;

describe("agents compaction policy extension", () => {
	const harnesses: Harness[] = [];
	const tempDirs: string[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	it("extracts a single compaction policy block", () => {
		const result = extractCompactionPolicyBlock(`# Rules\n\n${POLICY_BLOCK}\n`);
		expect(result.error).toBeUndefined();
		expect(result.body).toContain("version: 1");
	});

	it("parses a valid policy block", () => {
		const extracted = extractCompactionPolicyBlock(POLICY_BLOCK);
		const policy = parseCompactionPolicy(extracted.body!);
		expect(policy.scope).toBe("compact");
		expect(policy.sections).toContain("Preserved Identifiers");
		expect(policy.identifierTypes).toEqual(["uuid", "hash", "commit-hash", "url", "filename"]);
	});

	it("prefers the nearest valid policy file", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-compaction-policy-"));
		tempDirs.push(tempDir);
		const agentDir = join(tempDir, "agent");
		const projectDir = join(tempDir, "workspace", "project");
		const parentDir = join(tempDir, "workspace");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		writeFileSync(join(agentDir, "AGENTS.md"), `# Global\n\n${POLICY_BLOCK}`);
		writeFileSync(
			join(parentDir, "AGENTS.md"),
			`# Parent\n\n${POLICY_BLOCK.replace("Preserve architecture decisions exactly when present.", "Prefer parent policy.")}`,
		);
		writeFileSync(
			join(projectDir, "AGENTS.md"),
			`# Project\n\n${POLICY_BLOCK.replace("Preserve architecture decisions exactly when present.", "Prefer nearest project policy.")}`,
		);

		const loaded = loadCompactionPolicy(projectDir, agentDir);
		expect(loaded?.sourcePath).toBe(join(projectDir, "AGENTS.md"));
		expect(loaded?.policy.instructions).toContain("Prefer nearest project policy.");
	});

	it("extracts identifiers that must be preserved exactly", () => {
		const policy = parseCompactionPolicy(extractCompactionPolicyBlock(POLICY_BLOCK).body!);
		const identifiers = extractIdentifiers(
			[
				"Track URL https://example.com/build and UUID 123e4567-e89b-12d3-a456-426614174000.",
				"Keep commit abc1234 and file packages/coding-agent/src/core/agent-session.ts intact.",
			].join("\n"),
			policy,
			["packages/coding-agent/src/core/agent-session.ts"],
		);

		expect(identifiers).toContain("https://example.com/build");
		expect(identifiers).toContain("123e4567-e89b-12d3-a456-426614174000");
		expect(identifiers).toContain("abc1234");
		expect(identifiers).toContain("packages/coding-agent/src/core/agent-session.ts");
	});

	it("normalizes structured summaries and injects preserved identifiers", () => {
		const policy = parseCompactionPolicy(extractCompactionPolicyBlock(POLICY_BLOCK).body!);
		const normalized = normalizeCompactionSummary(
			STRUCTURED_SUMMARY,
			policy,
			["packages/coding-agent/src/core/agent-session.ts"],
			["https://example.com/build", "123e4567-e89b-12d3-a456-426614174000"],
		);

		expect(normalized).toContain("## Preserved Identifiers");
		expect(normalized).toContain("https://example.com/build");
		expect(normalized).toContain("123e4567-e89b-12d3-a456-426614174000");
		expect(normalized).toContain("packages/coding-agent/src/core/agent-session.ts");
	});

	it("rejects structurally invalid summaries", () => {
		const policy = parseCompactionPolicy(extractCompactionPolicyBlock(POLICY_BLOCK).body!);
		const normalized = normalizeCompactionSummary("not a structured summary", policy, [], []);
		expect(normalized).toBeUndefined();
	});

	it("integrates with harness compaction and saves the extension summary", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [agentsCompactionPolicyExtension],
		});
		harnesses.push(harness);
		writeFileSync(join(harness.tempDir, "AGENTS.md"), `# Project Rules\n\n${POLICY_BLOCK}`);
		harness.setResponses([
			fauxAssistantMessage("first response"),
			fauxAssistantMessage("second response"),
			fauxAssistantMessage(STRUCTURED_SUMMARY),
		]);

		await harness.session.prompt(
			"Track URL https://example.com/build and UUID 123e4567-e89b-12d3-a456-426614174000 during this task.",
		);
		await harness.session.prompt(
			"Also keep commit abc1234 and file packages/coding-agent/src/core/agent-session.ts intact.",
		);

		const result = await harness.session.compact();
		const compactionEntries = harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");

		expect(result.summary).toContain("## Preserved Identifiers");
		expect(result.summary).toContain("https://example.com/build");
		expect(result.summary).toContain("123e4567-e89b-12d3-a456-426614174000");
		expect(result.summary).toContain("abc1234");
		expect(result.summary).toContain("packages/coding-agent/src/core/agent-session.ts");
		expect(compactionEntries).toHaveLength(1);
		expect(compactionEntries[0]?.type).toBe("compaction");
		expect(harness.session.messages[0]?.role).toBe("compactionSummary");
	});
});
