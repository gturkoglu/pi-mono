import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.js";
import { SessionManager } from "../../src/core/session-manager.js";
import { SessionsDb } from "../../src/core/sessions-db.js";
import { assistantMsg, userMsg } from "../utilities.js";

describe("SessionManager JSONL export", () => {
	let agentDir: string;

	beforeEach(() => {
		agentDir = join(tmpdir(), `pi-agent-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
		mkdirSync(agentDir, { recursive: true });
		process.env[ENV_AGENT_DIR] = agentDir;
		SessionsDb.closeAll();
	});

	afterEach(() => {
		SessionsDb.closeAll();
		delete process.env[ENV_AGENT_DIR];
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("exports a persisted session to JSONL", () => {
		const sm = SessionManager.create("/tmp");
		sm.appendMessage(userMsg("hi"));
		sm.appendMessage(assistantMsg("hello"));

		const out = join(agentDir, "export.jsonl");
		const written = SessionManager.exportToJsonl(sm.getSessionId(), out);
		expect(written).toBe(out);
		expect(existsSync(out)).toBe(true);

		const lines = readFileSync(out, "utf8").trim().split("\n").filter(Boolean);
		expect(lines.length).toBe(1 + sm.getEntries().length);
		const header = JSON.parse(lines[0]!) as any;
		expect(header.type).toBe("session");
		expect(header.id).toBe(sm.getSessionId());
	});

	it("round-trips via import", () => {
		const sm = SessionManager.create("/tmp");
		sm.appendMessage(userMsg("one"));
		sm.appendMessage(assistantMsg("two"));

		const out = join(agentDir, "roundtrip.jsonl");
		SessionManager.exportToJsonl(sm.getSessionId(), out);

		// Import into a fresh DB
		const agentDir2 = join(tmpdir(), `pi-agent-test-${Date.now()}-${Math.random().toString(16).slice(2)}`);
		mkdirSync(agentDir2, { recursive: true });
		process.env[ENV_AGENT_DIR] = agentDir2;
		SessionsDb.closeAll();

		const importedId = SessionManager.importFromJsonl(out);
		expect(importedId).toBe(sm.getSessionId());

		const opened = SessionManager.open(importedId, "/tmp");
		expect(opened.getEntries().length).toBe(sm.getEntries().length);

		SessionsDb.closeAll();
		delete process.env[ENV_AGENT_DIR];
		rmSync(agentDir2, { recursive: true, force: true });
	});

	it("exports parentSession as an ID", () => {
		const parent = SessionManager.create("/tmp");
		parent.appendMessage(assistantMsg("parent"));
		const parentId = parent.getSessionId();

		const child = SessionManager.create("/tmp");
		child.newSession({ parentSession: parentId });
		child.appendMessage(assistantMsg("child"));

		const out = join(agentDir, "child.jsonl");
		SessionManager.exportToJsonl(child.getSessionId(), out);
		const header = JSON.parse(readFileSync(out, "utf8").split("\n")[0]!) as any;
		expect(header.parentSession).toBe(parentId);
	});
});
