import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	ExtensionVirtualModel,
	Theme,
} from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";
import type { OrchestratorConfig } from "../src/settings.ts";
import { emptyUsage } from "../src/state.ts";

export function makeModel(id = "glm-5.3-flash", provider = "opencode-go", reasoning = true): Model<Api> {
	return { id, name: id, provider, reasoning, api: "anthropic-messages", maxTokens: 32768, contextWindow: 200000 } as Model<Api>;
}

export function makeVirtualModelEntry(def: ExtensionVirtualModel<any>): Model<Api> {
	return {
		id: def.id,
		name: def.name,
		provider: def.provider,
		api: "pi-virtual" as Api,
		reasoning: (def.thinkingLevels ?? ["off"]).some((l) => l !== "off"),
		maxTokens: def.maxTokens ?? 32768,
		contextWindow: def.contextWindow ?? 200000,
	} as Model<Api>;
}

export function textReply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "test",
		model: "test",
		usage: { ...emptyUsage(), input: 100, output: 20, totalTokens: 120 },
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

export function toolCallReply(name: string, args: Record<string, any>, id = `tc-${Math.random()}`): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
		api: "anthropic-messages",
		provider: "test",
		model: "test",
		usage: { ...emptyUsage(), input: 100, output: 20, totalTokens: 120 },
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

export interface StreamCallRecord {
	model: Model<Api>;
	messages: Message[];
	options: SimpleStreamOptions;
}

export function createHarness(options?: {
	config?: Partial<OrchestratorConfig>;
	available?: Model<Api>[];
	initialModel?: Model<Api>;
	selectAnswers?: Array<string | undefined>;
	onStream?: (call: StreamCallRecord, index: number) => AssistantMessage;
	onTool?: (name: string, args: Record<string, unknown>) => { isError: boolean; text: string };
}) {
	// Isolate config file per test run so real ~/.pi/agent/pi-orchestrator.json is never touched.
	const configFile = join(tmpdir(), `pi-orchestrator-test-${randomUUID()}.json`);
	process.env.PI_ORCHESTRATOR_CONFIG_PATH = configFile;

	const events = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>; getArgumentCompletions?: (prefix: string) => unknown }>();
	const tools = new Map<string, any>();
	const virtualModels = new Map<string, ExtensionVirtualModel<any>>();
	const entries: Array<{ type: "custom"; customType: string; data: unknown }> = [];
	const usageRecords: unknown[] = [];
	const statuses: Array<string | undefined> = [];
	const notices: Array<{ text: string; type?: string }> = [];
	const streamCalls: StreamCallRecord[] = [];
	const executedTools: Array<{ name: string; args: Record<string, unknown> }> = [];
	const selectQueue = [...(options?.selectAnswers ?? [])];
	const autocompleteFactories: Array<(base: any) => any> = [];

	const available = options?.available ?? [
		makeModel("glm-5.3-flash", "opencode-go", true),
		makeModel("executor-fast", "test", true),
		makeModel("reviewer-strict", "test", true),
	];

	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;

	const allModels = (): Model<Api>[] => [
		...available,
		...[...virtualModels.values()].map(makeVirtualModelEntry),
	];

	const pi = {
		on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			events.set(name, handler);
		},
		registerTool(def: any) {
			tools.set(def.name, def);
		},
		registerCommand(name: string, def: any) {
			commands.set(name, def);
		},
		registerVirtualModel(def: ExtensionVirtualModel<any>) {
			virtualModels.set(`${def.provider}/${def.id}`, def);
		},
		unregisterVirtualModel(provider: string, id: string) {
			virtualModels.delete(`${provider}/${id}`);
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", customType, data });
		},
		appendUsage(record: unknown) {
			usageRecords.push(record);
		},
		setModel: async (next: Model<Api>) => {
			const prev = ctx.model;
			(ctx as any).model = next;
			events.get("model_select")?.({ type: "model_select", model: next, previousModel: prev, source: "set" }, ctx);
			return true;
		},
		getSettings: () => ({ orchestrator: options?.config ?? {} }),
		getThinkingLevel: () => "high",
	} as unknown as ExtensionAPI;

	let callIndex = 0;

	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: process.cwd(),
		model: options?.initialModel ?? available[0],
		thinkingLevel: "high",
		tools: [
			"read",
			"grep",
			"find",
			"ls",
			"edit",
			"write",
			"bash",
			"powershell",
			"ask_user_question",
			"Agent",
			"mcp_docs_search",
		].map((name) => ({
			name,
			description: name,
			parameters: {},
			annotations: name === "mcp_docs_search" ? { readOnlyHint: true } : undefined,
		})),
		sessionManager: {
			getBranch: () => entries,
		},
		getSystemPrompt: () => "PARENT SYSTEM PROMPT",
		ui: {
			theme,
			setStatus(_key: string, text: string | undefined) {
				statuses.push(text);
			},
			notify(text: string, type?: string) {
				notices.push({ text, type });
			},
			select: async () => selectQueue.shift(),
			addAutocompleteProvider(factory: (base: any) => any) {
				autocompleteFactories.push(factory);
			},
		},
		modelRegistry: {
			getAvailable: () => allModels(),
			find: (provider: string, id: string) => allModels().find((m) => m.provider === provider && m.id === id),
			streamSimple(model: Model<Api>, context: { messages: Message[] }, streamOptions: SimpleStreamOptions) {
				const record: StreamCallRecord = {
					model,
					messages: structuredClone(context.messages),
					options: streamOptions,
				};
				streamCalls.push(record);
				const idx = callIndex++;
				const reply = options?.onStream ? options.onStream(record, idx) : textReply("ok");
				return {
					async *[Symbol.asyncIterator]() {},
					result: async () => reply,
				};
			},
		},
		executeTool: async (name: string, args: Record<string, unknown>) => {
			executedTools.push({ name, args });
			const custom = options?.onTool?.(name, args);
			return {
				isError: custom?.isError ?? false,
				result: {
					content: [{ type: "text" as const, text: custom?.text ?? `ok:${name}` }],
					details: {},
				},
			};
		},
	} as unknown as ExtensionToolContext & ExtensionCommandContext;

	extension(pi);

	return {
		pi,
		ctx,
		configFile,
		events,
		commands,
		tools,
		virtualModels,
		entries,
		usageRecords,
		statuses,
		notices,
		streamCalls,
		executedTools,
		autocompleteFactories,
		runCommand: (args: string) => commands.get("orchestrator")!.handler(args, ctx),
		callTool: (name: string, params: Record<string, unknown>, id = "call-1") =>
			tools.get(name).execute(id, params, undefined, undefined, ctx),
	};
}
