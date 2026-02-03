import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SessionsDb } from "../src/core/sessions-db.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

describe("SessionInfo.modified", () => {
	let agentDir: string;

	beforeAll(() => initTheme("dark"));

	beforeEach(() => {
		agentDir = join(tmpdir(), `pi-agent-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
		process.env[ENV_AGENT_DIR] = agentDir;
		SessionsDb.closeAll();
	});

	afterEach(() => {
		SessionsDb.closeAll();
		delete process.env[ENV_AGENT_DIR];
		if (agentDir) {
			rmSync(agentDir, { recursive: true, force: true });
		}
		vi.restoreAllMocks();
	});

	it("uses last user/assistant message timestamp instead of file mtime", async () => {
		const mgr = SessionManager.create("/tmp");
		const createdTs = new Date(mgr.getHeader()!.timestamp).getTime();
		const msgTime = createdTs + 1000;
		mgr.appendMessage({ role: "user", content: "hi", timestamp: createdTs });
		mgr.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "later" }],
			api: "openai-completions",
			provider: "openai",
			model: "test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: msgTime,
		});

		const sessions = await SessionManager.list("/tmp");
		const s = sessions.find((x) => x.id === mgr.getSessionId());
		expect(s).toBeDefined();
		expect(s!.modified.getTime()).toBe(msgTime);
		expect(s!.modified.getTime()).not.toBe(createdTs);
	});
});
