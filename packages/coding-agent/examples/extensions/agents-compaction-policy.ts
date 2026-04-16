import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseDocument } from "yaml";
import type { AgentMessage } from "../../../agent/src/index.js";
import { complete, type UserMessage } from "../../../ai/src/index.js";
import type { ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent, SessionStartEvent } from "../../src/index.js";

const POLICY_TAG = "compaction-policy";
const EMPTY_MARKER = "- None recorded.";
const POLICY_SYSTEM_PROMPT = `You are a context compaction assistant. Read the provided conversation transcript and return ONLY a structured markdown summary that follows the requested section layout exactly. Do not continue the conversation. Do not answer questions from the transcript. Preserve exact operational identifiers when instructed.`;

const SUPPORTED_SECTIONS = [
	"Architecture Decisions",
	"Modified Files and Key Changes",
	"Validation Status",
	"Unresolved TODOs",
	"Rollback Notes",
	"Key Tool Conclusions",
	"Preserved Identifiers",
] as const;

const SUPPORTED_IDENTIFIER_TYPES = [
	"uuid",
	"hash",
	"ip",
	"port",
	"url",
	"filename",
	"pr-number",
	"commit-hash",
] as const;
const SUPPORTED_PRESERVE_KEYS = [
	"architecture-decisions",
	"modified-files",
	"key-changes",
	"validation-status",
	"unresolved-todos",
	"rollback-notes",
	"identifiers",
] as const;

type SupportedSection = (typeof SUPPORTED_SECTIONS)[number];
type IdentifierType = (typeof SUPPORTED_IDENTIFIER_TYPES)[number];
type PreserveKey = (typeof SUPPORTED_PRESERVE_KEYS)[number];
type PreserveMode = "required" | "verbatim";

type RawPolicy = {
	version?: number;
	scope?: string;
	format?: string;
	preserve?: Record<string, unknown>;
	"tool-output"?: { mode?: string };
	"identifier-types"?: unknown;
	sections?: unknown;
	instructions?: string;
	[key: string]: unknown;
};

export type CompactionPolicy = {
	version: 1;
	scope: "compact";
	format: "structured-markdown";
	preserve: Record<PreserveKey, PreserveMode>;
	toolOutputMode: "key-conclusions-only";
	identifierTypes: IdentifierType[];
	sections: SupportedSection[];
	instructions?: string;
};

export type ContextFileCandidate = {
	path: string;
	content: string;
};

type PolicyMatch = {
	path: string;
	content: string;
	body: string;
	mtimeMs: number;
};

type LoadedPolicy = {
	policy: CompactionPolicy;
	sourcePath: string;
	mtimeMs: number;
	warnings: string[];
};

type PolicyCache = {
	loaded?: LoadedPolicy;
	error?: { sourcePath?: string; message: string };
};

type SummarySections = Map<string, string>;

type LocalFileOperations = {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
};

function normalizeNewlines(value: string): string {
	return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function uniqueStable(values: Iterable<string>): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const value of values) {
		if (!value || seen.has(value)) continue;
		seen.add(value);
		result.push(value);
	}
	return result;
}

function loadContextFileFromDir(dir: string): ContextFileCandidate | undefined {
	for (const filename of ["AGENTS.md", "CLAUDE.md"]) {
		const filePath = join(dir, filename);
		if (!existsSync(filePath)) continue;
		return {
			path: filePath,
			content: normalizeNewlines(readFileSync(filePath, "utf-8")),
		};
	}
	return undefined;
}

export function discoverContextFiles(cwd: string, agentDir = join(homedir(), ".pi", "agent")): ContextFileCandidate[] {
	const contextFiles: ContextFileCandidate[] = [];
	const seenPaths = new Set<string>();
	const globalContext = loadContextFileFromDir(agentDir);
	if (globalContext) {
		contextFiles.push(globalContext);
		seenPaths.add(globalContext.path);
	}

	const ancestorContextFiles: ContextFileCandidate[] = [];
	let currentDir = resolve(cwd);
	const root = resolve("/");

	while (true) {
		const contextFile = loadContextFileFromDir(currentDir);
		if (contextFile && !seenPaths.has(contextFile.path)) {
			ancestorContextFiles.unshift(contextFile);
			seenPaths.add(contextFile.path);
		}
		if (currentDir === root) break;
		const parentDir = resolve(currentDir, "..");
		if (parentDir === currentDir) break;
		currentDir = parentDir;
	}

	contextFiles.push(...ancestorContextFiles);
	return contextFiles;
}

function computeFileLists(fileOps: LocalFileOperations): { readFiles: string[]; modifiedFiles: string[] } {
	const modified = new Set([...fileOps.edited, ...fileOps.written]);
	const readFiles = [...fileOps.read].filter((file) => !modified.has(file)).sort();
	const modifiedFiles = [...modified].sort();
	return { readFiles, modifiedFiles };
}

function serializeAgentMessages(messages: AgentMessage[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			const content =
				typeof message.content === "string"
					? message.content
					: Array.isArray(message.content)
						? message.content
								.filter((block): block is { type: "text"; text: string } => block.type === "text")
								.map((block) => block.text)
								.join("")
						: "";
			if (content) parts.push(`[User]: ${content}`);
			continue;
		}
		if (message.role === "assistant" && Array.isArray(message.content)) {
			const textParts: string[] = [];
			const thinkingParts: string[] = [];
			const toolCalls: string[] = [];
			for (const block of message.content) {
				if (block.type === "text") {
					textParts.push(block.text);
				} else if (block.type === "thinking") {
					thinkingParts.push(block.thinking);
				} else if (block.type === "toolCall") {
					toolCalls.push(`${block.name}(${JSON.stringify(block.arguments)})`);
				}
			}
			if (thinkingParts.length > 0) parts.push(`[Assistant thinking]: ${thinkingParts.join("\n")}`);
			if (textParts.length > 0) parts.push(`[Assistant]: ${textParts.join("\n")}`);
			if (toolCalls.length > 0) parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
			continue;
		}
		if (message.role === "toolResult") {
			const content = message.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map((block) => block.text)
				.join("");
			if (content) parts.push(`[Tool result]: ${content}`);
		}
	}
	return parts.join("\n\n");
}

export function extractCompactionPolicyBlock(content: string): { body?: string; error?: string } {
	const normalized = normalizeNewlines(content);
	const pattern = new RegExp(`<${POLICY_TAG}>([\\s\\S]*?)</${POLICY_TAG}>`, "g");
	const matches = [...normalized.matchAll(pattern)];
	if (matches.length === 0) return {};
	if (matches.length > 1) {
		return { error: `Found multiple <${POLICY_TAG}> blocks` };
	}
	const body = matches[0]?.[1]?.trim();
	if (!body) return { error: `Found empty <${POLICY_TAG}> block` };
	return { body };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(object: Record<string, unknown>, allowed: readonly string[], label: string): void {
	for (const key of Object.keys(object)) {
		if (!allowed.includes(key)) {
			throw new Error(`Unsupported ${label} key: ${key}`);
		}
	}
}

function requireString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`Missing required field: ${field}`);
	}
	return value.trim();
}

function normalizeIdentifierTypes(value: unknown): IdentifierType[] {
	if (value === undefined) return [...SUPPORTED_IDENTIFIER_TYPES];
	if (!Array.isArray(value)) {
		throw new Error("identifier-types must be a list");
	}
	const result = value.map((entry) => requireString(entry, "identifier-types"));
	for (const item of result) {
		if (!SUPPORTED_IDENTIFIER_TYPES.includes(item as IdentifierType)) {
			throw new Error(`Unsupported identifier type: ${item}`);
		}
	}
	return uniqueStable(result) as IdentifierType[];
}

function normalizeSections(value: unknown): SupportedSection[] {
	if (!Array.isArray(value) || value.length === 0) {
		throw new Error("sections must be a non-empty list");
	}
	const sections = value.map((entry) => requireString(entry, "sections"));
	if (new Set(sections).size !== sections.length) {
		throw new Error("Duplicate section names are not allowed");
	}
	for (const section of sections) {
		if (!SUPPORTED_SECTIONS.includes(section as SupportedSection)) {
			throw new Error(`Unsupported section: ${section}`);
		}
	}
	return sections as SupportedSection[];
}

function normalizePreserve(value: unknown): Record<PreserveKey, PreserveMode> {
	if (!isRecord(value)) {
		throw new Error("preserve must be a mapping");
	}
	assertAllowedKeys(value, SUPPORTED_PRESERVE_KEYS, "preserve");
	const result = {} as Record<PreserveKey, PreserveMode>;
	for (const key of SUPPORTED_PRESERVE_KEYS) {
		const raw = value[key];
		if (typeof raw !== "string") {
			throw new Error(`Missing required preserve field: ${key}`);
		}
		if (raw !== "required" && raw !== "verbatim") {
			throw new Error(`Unsupported preserve mode for ${key}: ${raw}`);
		}
		result[key] = raw;
	}
	return result;
}

export function parseCompactionPolicy(body: string): CompactionPolicy {
	const document = parseDocument(body, { uniqueKeys: true, prettyErrors: true, merge: false });
	if (document.errors.length > 0) {
		throw new Error(document.errors[0]?.message ?? "Invalid compaction policy YAML");
	}
	const raw = document.toJS() as RawPolicy | null;
	if (!isRecord(raw)) {
		throw new Error("Compaction policy must be a mapping");
	}
	assertAllowedKeys(
		raw,
		["version", "scope", "format", "preserve", "tool-output", "identifier-types", "sections", "instructions"],
		"policy",
	);

	if (raw.version !== 1) {
		throw new Error(`Unsupported policy version: ${String(raw.version)}`);
	}
	if (requireString(raw.scope, "scope") !== "compact") {
		throw new Error(`Unsupported scope: ${String(raw.scope)}`);
	}
	if (requireString(raw.format, "format") !== "structured-markdown") {
		throw new Error(`Unsupported format: ${String(raw.format)}`);
	}
	const toolOutput = raw["tool-output"];
	if (!isRecord(toolOutput) || toolOutput.mode !== "key-conclusions-only") {
		throw new Error("tool-output.mode must be key-conclusions-only");
	}

	const instructions =
		typeof raw.instructions === "string" && raw.instructions.trim().length > 0 ? raw.instructions.trim() : undefined;

	return {
		version: 1,
		scope: "compact",
		format: "structured-markdown",
		preserve: normalizePreserve(raw.preserve),
		toolOutputMode: "key-conclusions-only",
		identifierTypes: normalizeIdentifierTypes(raw["identifier-types"]),
		sections: normalizeSections(raw.sections),
		instructions,
	};
}

function findPolicyMatches(cwd: string, agentDir = join(homedir(), ".pi", "agent")): PolicyMatch[] {
	const matches: PolicyMatch[] = [];
	for (const file of discoverContextFiles(cwd, agentDir)) {
		const extracted = extractCompactionPolicyBlock(file.content);
		if (extracted.error || !extracted.body) continue;
		matches.push({
			path: file.path,
			content: file.content,
			body: extracted.body,
			mtimeMs: statSync(file.path).mtimeMs,
		});
	}
	return matches;
}

export function loadCompactionPolicy(
	cwd: string,
	agentDir = join(homedir(), ".pi", "agent"),
): LoadedPolicy | undefined {
	const warnings: string[] = [];
	const files = discoverContextFiles(cwd, agentDir);
	let selected: LoadedPolicy | undefined;
	for (const file of files) {
		const extracted = extractCompactionPolicyBlock(file.content);
		if (extracted.error) {
			warnings.push(`${file.path}: ${extracted.error}`);
			continue;
		}
		if (!extracted.body) continue;
		try {
			const policy = parseCompactionPolicy(extracted.body);
			selected = {
				policy,
				sourcePath: file.path,
				mtimeMs: statSync(file.path).mtimeMs,
				warnings: [...warnings],
			};
		} catch (error) {
			warnings.push(`${file.path}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (!selected) return undefined;
	const lowerPriorityMatches = findPolicyMatches(cwd, agentDir).filter((match) => match.path !== selected.sourcePath);
	for (const match of lowerPriorityMatches) {
		selected.warnings.push(`Ignored lower-priority compaction policy in ${match.path}`);
	}
	return selected;
}

function buildPolicyPrompt(options: {
	policy: CompactionPolicy;
	conversationText: string;
	previousSummary?: string;
	modifiedFiles: string[];
	readFiles: string[];
	identifiers: string[];
	customInstructions?: string;
}): string {
	const sections = options.policy.sections.map((section, index) => `${index + 1}. ${section}`).join("\n");
	const previousSummary = options.previousSummary ? `\n\nPrevious summary:\n${options.previousSummary}` : "";
	const userInstructions = options.policy.instructions
		? `\n\nPolicy instructions:\n${options.policy.instructions}`
		: "";
	const customInstructions = options.customInstructions
		? `\n\nManual compaction focus for this run:\n${options.customInstructions}`
		: "";
	const modifiedFiles = options.modifiedFiles.length > 0 ? options.modifiedFiles.join("\n") : "(none)";
	const readFiles = options.readFiles.length > 0 ? options.readFiles.join("\n") : "(none)";
	const identifiers =
		options.identifiers.length > 0 ? options.identifiers.map((value) => `- ${value}`).join("\n") : "- (none)";

	return `Create a continuation-oriented compaction summary.${previousSummary}

Required section order:
${sections}

Rules:
- Keep architecture decisions intact when they appear.
- Include modified files and the key change for each modified file.
- Validation lines must begin with PASS, FAIL, or NOT RUN.
- Keep unresolved TODOs and rollback notes.
- Reduce tool output to key conclusions only.
- Never mutate operational identifiers.
- Render file paths and identifiers in code formatting.
- If a section has no data, emit ${JSON.stringify(EMPTY_MARKER)} as its only bullet.
${userInstructions}${customInstructions}

Canonical modified files from file operations:
${modifiedFiles}

Canonical read-only files from file operations:
${readFiles}

Identifiers that must survive exactly:
${identifiers}

Conversation transcript:
<conversation>
${options.conversationText}
</conversation>`;
}

function parseSections(summary: string): SummarySections | undefined {
	const normalized = normalizeNewlines(summary).trim();
	if (!normalized) return undefined;
	const lines = normalized.split("\n");
	const sections = new Map<string, string[]>();
	let current: string | undefined;
	for (const line of lines) {
		const heading = line.match(/^##\s+(.+)$/);
		if (heading) {
			current = heading[1]?.trim();
			if (!current || sections.has(current)) return undefined;
			sections.set(current, []);
			continue;
		}
		if (!current) continue;
		sections.get(current)?.push(line);
	}
	if (sections.size === 0) return undefined;
	return new Map([...sections.entries()].map(([key, value]) => [key, value.join("\n").trim()]));
}

function hasValidationShape(content: string): boolean {
	if (content.trim() === EMPTY_MARKER) return true;
	const lines = content
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length === 0) return true;
	return lines.every((line) => /^-\s+(PASS|FAIL|NOT RUN)\b/.test(line));
}

function formatIdentifierBullets(identifiers: string[]): string {
	if (identifiers.length === 0) return EMPTY_MARKER;
	return identifiers.map((value) => `- \`${value.replace(/`/g, "")}\``).join("\n");
}

function buildModifiedFilesSection(existing: string, modifiedFiles: string[]): string {
	if (modifiedFiles.length === 0) {
		return existing.trim() || EMPTY_MARKER;
	}
	const lines = existing.trim() ? existing.split("\n").filter(Boolean) : [];
	const content = lines.join("\n");
	const missing = modifiedFiles.filter((file) => !content.includes(file));
	const appended = missing
		.map((file) => `- \`${file.replace(/`/g, "")}\`: Mentioned in file operations during compaction.`)
		.join("\n");
	if (!existing.trim()) {
		return appended || EMPTY_MARKER;
	}
	return appended ? `${existing.trim()}\n${appended}` : existing.trim();
}

function normalizeSectionContent(
	section: SupportedSection,
	existing: string,
	modifiedFiles: string[],
	identifiers: string[],
): string | undefined {
	if (section === "Validation Status") {
		const value = existing.trim() || EMPTY_MARKER;
		return hasValidationShape(value) ? value : undefined;
	}
	if (section === "Modified Files and Key Changes") {
		return buildModifiedFilesSection(existing, modifiedFiles);
	}
	if (section === "Preserved Identifiers") {
		return formatIdentifierBullets(identifiers);
	}
	return existing.trim() || EMPTY_MARKER;
}

export function normalizeCompactionSummary(
	summary: string,
	policy: CompactionPolicy,
	modifiedFiles: string[],
	identifiers: string[],
): string | undefined {
	const parsed = parseSections(summary);
	if (!parsed) return undefined;
	const outputSections: string[] = [];
	for (const section of policy.sections) {
		const content = normalizeSectionContent(section, parsed.get(section) ?? "", modifiedFiles, identifiers);
		if (!content) return undefined;
		outputSections.push(`## ${section}\n${content}`);
	}
	return outputSections.join("\n\n").trim();
}

export function extractIdentifiers(text: string, policy: CompactionPolicy, modifiedFiles: string[] = []): string[] {
	const identifiers = new Set<string>();
	const addMatches = (pattern: RegExp, transform?: (value: string) => string | undefined) => {
		for (const match of text.matchAll(pattern)) {
			const raw = match[0];
			const value = transform ? transform(raw) : raw;
			if (value) identifiers.add(value);
		}
	};

	if (policy.identifierTypes.includes("uuid")) {
		addMatches(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi);
	}
	if (policy.identifierTypes.includes("commit-hash")) {
		addMatches(/\b[0-9a-f]{7,40}\b/gi);
	}
	if (policy.identifierTypes.includes("hash")) {
		addMatches(/\b(?=[0-9a-f]*[a-f])[0-9a-f]{8,64}\b/gi);
	}
	if (policy.identifierTypes.includes("url")) {
		addMatches(/https?:\/\/[^\s)>"]+/gi);
	}
	if (policy.identifierTypes.includes("ip")) {
		addMatches(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g);
	}
	if (policy.identifierTypes.includes("port")) {
		addMatches(/\b(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|[a-zA-Z0-9.-]+):(\d{2,5})\b/g, (value) =>
			value.split(":").pop(),
		);
		addMatches(/\bport\s+(\d{2,5})\b/gi, (value) => value.replace(/^port\s+/i, ""));
	}
	if (policy.identifierTypes.includes("pr-number")) {
		addMatches(/\b(?:PR|pull request)\s*#\d+\b/gi, (value) => value.match(/#\d+/)?.[0]);
	}
	if (policy.identifierTypes.includes("filename")) {
		for (const file of modifiedFiles) {
			identifiers.add(file);
		}
		addMatches(/\b[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\b/g);
	}
	return uniqueStable(identifiers);
}

async function loadPolicy(cache: PolicyCache, ctx: ExtensionContext): Promise<LoadedPolicy | undefined> {
	const cached = cache.loaded;
	if (cached && existsSync(cached.sourcePath)) {
		const nextMtime = statSync(cached.sourcePath).mtimeMs;
		if (nextMtime === cached.mtimeMs) {
			return cached;
		}
	}
	const loaded = loadCompactionPolicy(ctx.cwd);
	cache.loaded = loaded;
	cache.error = loaded ? undefined : cache.error;
	if (loaded?.warnings.length && ctx.hasUI) {
		for (const warning of loaded.warnings) {
			ctx.ui.notify(warning, "warning");
		}
	}
	return loaded;
}

function buildConversationText(preparation: SessionBeforeCompactEvent["preparation"]): string {
	const allMessages: AgentMessage[] = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
	return serializeAgentMessages(allMessages);
}

function notifyInfo(ctx: ExtensionContext, message: string): void {
	if (ctx.hasUI) ctx.ui.notify(message, "info");
}

function notifyWarning(ctx: ExtensionContext, message: string): void {
	if (ctx.hasUI) ctx.ui.notify(message, "warning");
}

async function handleSessionStart(event: SessionStartEvent, ctx: ExtensionContext, cache: PolicyCache): Promise<void> {
	if (event.reason === "reload") {
		cache.loaded = undefined;
		cache.error = undefined;
	}
	const loaded = await loadPolicy(cache, ctx);
	if (loaded) {
		notifyInfo(ctx, `Compaction policy loaded from ${loaded.sourcePath}`);
	}
}

async function handleCompaction(event: SessionBeforeCompactEvent, ctx: ExtensionContext, cache: PolicyCache) {
	const loaded = await loadPolicy(cache, ctx);
	if (!loaded) return undefined;
	if (!ctx.model) {
		notifyWarning(ctx, "No active model for custom compaction; using default compaction");
		return undefined;
	}

	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
	if (!auth.ok || !auth.apiKey) {
		notifyWarning(ctx, auth.ok ? `No API key for ${ctx.model.provider}; using default compaction` : auth.error);
		return undefined;
	}

	const { readFiles, modifiedFiles } = computeFileLists(event.preparation.fileOps as LocalFileOperations);
	const conversationText = buildConversationText(event.preparation);
	const identifiers = extractIdentifiers(
		`${conversationText}\n${event.preparation.previousSummary ?? ""}\n${modifiedFiles.join("\n")}`,
		loaded.policy,
		modifiedFiles,
	);
	const promptText = buildPolicyPrompt({
		policy: loaded.policy,
		conversationText,
		previousSummary: event.preparation.previousSummary,
		modifiedFiles,
		readFiles,
		identifiers,
		customInstructions: event.customInstructions,
	});

	const message: UserMessage = {
		role: "user",
		content: [{ type: "text", text: promptText }],
		timestamp: Date.now(),
	};

	try {
		const response = await complete(
			ctx.model,
			{ systemPrompt: POLICY_SYSTEM_PROMPT, messages: [message] },
			{ apiKey: auth.apiKey, headers: auth.headers, signal: event.signal, maxTokens: 8192 },
		);
		if (response.stopReason === "aborted") {
			return undefined;
		}
		if (response.stopReason === "error") {
			notifyWarning(ctx, `Custom compaction failed: ${response.errorMessage ?? "unknown error"}`);
			return undefined;
		}
		const summaryText = response.content
			.filter((content): content is { type: "text"; text: string } => content.type === "text")
			.map((content) => content.text)
			.join("\n")
			.trim();
		if (!summaryText) {
			notifyWarning(ctx, "Custom compaction returned an empty summary; using default compaction");
			return undefined;
		}
		const normalizedSummary = normalizeCompactionSummary(summaryText, loaded.policy, modifiedFiles, identifiers);
		if (!normalizedSummary) {
			notifyWarning(ctx, "Custom compaction summary was structurally invalid; using default compaction");
			return undefined;
		}
		return {
			compaction: {
				summary: normalizedSummary,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				details: {
					sourcePath: loaded.sourcePath,
					modifiedFiles,
					identifiers,
				},
			},
		};
	} catch (error) {
		notifyWarning(ctx, `Custom compaction failed: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
}

export default function agentsCompactionPolicyExtension(pi: ExtensionAPI) {
	const cache: PolicyCache = {};

	pi.on("session_start", async (event, ctx) => {
		await handleSessionStart(event, ctx, cache);
	});

	pi.on("session_before_compact", async (event, ctx) => {
		return await handleCompaction(event, ctx, cache);
	});
}
