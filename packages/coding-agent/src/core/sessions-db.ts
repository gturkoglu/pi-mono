import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { Message, TextContent } from "@mariozechner/pi-ai";
import Database from "better-sqlite3";
import { getSessionsDbPath } from "../config.js";
import type {
	FileEntry,
	SessionEntry,
	SessionHeader,
	SessionInfo,
	SessionInfoEntry,
	SessionMessageEntry,
} from "./session-manager.js";

// =============================================================================
// SQLite-backed session store (better-sqlite3)
// =============================================================================

// Schema version. v2 introduced FTS-backed search support.
const SCHEMA_VERSION = 2;

// Keep listing lightweight: store/return only a snippet for `SessionInfo.allMessagesText`.
// Full search operates on extracted message text stored separately (see search_docs).
const MAX_LIST_SNIPPET_CHARS = 4096;

function toUnixMsFromIso(iso: string | undefined): number | undefined {
	if (!iso) return undefined;
	const t = new Date(iso).getTime();
	return Number.isNaN(t) ? undefined : t;
}

function isMessageWithContent(message: AgentMessage): message is Message {
	return typeof (message as Message).role === "string" && "content" in message;
}

function extractTextContent(message: Message): string {
	const content = message.content;
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join(" ");
}

function buildMetaSearchText(sessionId: string, cwd: string, name: string | undefined, firstMessage: string): string {
	// Include fields users commonly search for (ID prefix, name, cwd, first message).
	return `${sessionId} ${name ?? ""} ${cwd} ${firstMessage}`.trim();
}

function computeLastActivityTimeMs(entries: SessionEntry[]): number | undefined {
	let last: number | undefined;
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = (entry as SessionMessageEntry).message;
		if (!isMessageWithContent(msg)) continue;
		if (msg.role !== "user" && msg.role !== "assistant") continue;

		const msgTimestamp = (msg as { timestamp?: number }).timestamp;
		if (typeof msgTimestamp === "number") {
			last = Math.max(last ?? 0, msgTimestamp);
			continue;
		}

		const entryTs = toUnixMsFromIso(entry.timestamp);
		if (typeof entryTs === "number") {
			last = Math.max(last ?? 0, entryTs);
		}
	}
	return last;
}

function computeSessionMeta(
	header: SessionHeader,
	entries: SessionEntry[],
): {
	messageCount: number;
	firstMessage: string;
	allMessagesText: string;
	name?: string;
	modifiedTs: number;
	hasAssistant: boolean;
	leafId: string | null;
} {
	let messageCount = 0;
	let firstMessage = "";
	let allMessagesText = "";
	let name: string | undefined;
	let hasAssistant = false;
	let leafId: string | null = null;

	for (const entry of entries) {
		leafId = entry.id;

		if (entry.type === "session_info") {
			const info = entry as SessionInfoEntry;
			if (info.name) {
				name = info.name.trim();
			}
		}

		if (entry.type !== "message") continue;
		messageCount++;
		const msg = (entry as SessionMessageEntry).message;
		if ((msg as { role?: string }).role === "assistant") {
			hasAssistant = true;
		}
		if (!isMessageWithContent(msg)) continue;
		if (msg.role !== "user" && msg.role !== "assistant") continue;
		const text = extractTextContent(msg);
		if (!text) continue;
		allMessagesText = allMessagesText.length === 0 ? text : `${allMessagesText} ${text}`;
		// Keep only a tail snippet for fast listing UI (full search text is stored in search_docs).
		if (allMessagesText.length > MAX_LIST_SNIPPET_CHARS * 2) {
			allMessagesText = allMessagesText.slice(-MAX_LIST_SNIPPET_CHARS);
		}
		if (!firstMessage && msg.role === "user") {
			firstMessage = text;
		}
	}

	if (allMessagesText.length > MAX_LIST_SNIPPET_CHARS) {
		allMessagesText = allMessagesText.slice(-MAX_LIST_SNIPPET_CHARS);
	}

	const lastActivity = computeLastActivityTimeMs(entries);
	const headerTs = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN;
	const modifiedTs =
		typeof lastActivity === "number" && lastActivity > 0
			? lastActivity
			: !Number.isNaN(headerTs)
				? headerTs
				: Date.now();

	return {
		messageCount,
		firstMessage: firstMessage || "(no messages)",
		allMessagesText,
		name,
		modifiedTs,
		hasAssistant,
		leafId,
	};
}

export interface SqliteSessionRow {
	id: string;
	version: number;
	created_at: string;
	cwd: string;
	parent_session_id: string | null;
	name: string | null;
	message_count: number;
	first_message: string;
	all_messages_text: string;
	modified_ts: number;
	has_assistant: 0 | 1;
	leaf_id: string | null;
	deleted_at: number | null;
	legacy_jsonl_path: string | null;
}

export class SessionsDb {
	private static instances = new Map<string, SessionsDb>();

	static get(dbPath: string = getSessionsDbPath()): SessionsDb {
		const existing = SessionsDb.instances.get(dbPath);
		if (existing) return existing;
		const db = new SessionsDb(dbPath);
		SessionsDb.instances.set(dbPath, db);
		return db;
	}

	static closeAll(): void {
		for (const db of SessionsDb.instances.values()) {
			try {
				db.close();
			} catch {
				// ignore
			}
		}
		SessionsDb.instances.clear();
	}

	readonly path: string;
	private db: Database.Database;

	private stmtGetSession: Database.Statement;
	private stmtGetEntries: Database.Statement;
	private stmtListByCwd: Database.Statement;
	private stmtListAll: Database.Statement;
	private stmtMostRecentByCwd: Database.Statement;
	private stmtUpsertSession: Database.Statement;
	private stmtDeleteEntriesForSession: Database.Statement;
	private stmtInsertEntry: Database.Statement;
	private stmtSoftDeleteSession: Database.Statement;
	private stmtGetLeafId: Database.Statement;
	private stmtUpdateLeafId: Database.Statement;
	private stmtUpdateName: Database.Statement;
	private stmtIncMessageCount: Database.Statement;
	private stmtSetFirstMessageIfEmpty: Database.Statement;
	private stmtAppendAllMessagesText: Database.Statement;
	private stmtUpdateModifiedTs: Database.Statement;
	private stmtSetHasAssistant: Database.Statement;

	// Search (FTS5)
	private ftsAvailable = false;
	private stmtDeleteSearchDocsForSession: Database.Statement;
	private stmtInsertSearchDoc: Database.Statement;
	private stmtDeleteMetaSearchDocsForSession: Database.Statement;
	private stmtSearchSessionIdsAll: Database.Statement;
	private stmtSearchSessionIdsByCwd: Database.Statement;

	// Loading full search text on demand (for accurate fuzzy/regex matching)
	private stmtLoadAllMessagesTextById: Database.Statement;
	private loadAllMessagesTextByIdsCache = new Map<number, Database.Statement>();

	private stmtGetJsonlImport: Database.Statement;
	private stmtUpsertJsonlImport: Database.Statement;

	private constructor(dbPath: string) {
		this.path = dbPath;
		mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
		this.db = new Database(dbPath);

		// Match legacy JSONL permissions (best-effort).
		// On non-POSIX platforms this may throw - ignore.
		try {
			if (existsSync(dbPath)) {
				chmodSync(dbPath, 0o600);
			}
		} catch {
			// ignore
		}

		// Pragmas for concurrency + safety
		this.db.pragma("journal_mode = WAL");
		this.db.pragma("foreign_keys = ON");
		this.db.pragma("synchronous = NORMAL");
		this.db.pragma("busy_timeout = 5000");

		this._initSchema();

		// Prepare statements
		this.stmtGetSession = this.db.prepare(
			"SELECT id, version, created_at, cwd, parent_session_id, name, message_count, first_message, all_messages_text, modified_ts, has_assistant, leaf_id, deleted_at, legacy_jsonl_path FROM sessions WHERE id = ? AND deleted_at IS NULL",
		);
		this.stmtGetEntries = this.db.prepare("SELECT json FROM entries WHERE session_id = ? ORDER BY seq ASC");
		this.stmtListByCwd = this.db.prepare(
			`SELECT
				id,
				cwd,
				name,
				parent_session_id,
				created_at,
				modified_ts,
				message_count,
				first_message,
				substr(all_messages_text, -${MAX_LIST_SNIPPET_CHARS}) AS all_messages_text,
				legacy_jsonl_path
			FROM sessions
			WHERE deleted_at IS NULL AND has_assistant = 1 AND cwd = ?
			ORDER BY modified_ts DESC, created_at DESC`,
		);
		this.stmtListAll = this.db.prepare(
			`SELECT
				id,
				cwd,
				name,
				parent_session_id,
				created_at,
				modified_ts,
				message_count,
				first_message,
				substr(all_messages_text, -${MAX_LIST_SNIPPET_CHARS}) AS all_messages_text,
				legacy_jsonl_path
			FROM sessions
			WHERE deleted_at IS NULL AND has_assistant = 1
			ORDER BY modified_ts DESC, created_at DESC`,
		);
		this.stmtMostRecentByCwd = this.db.prepare(
			"SELECT id FROM sessions WHERE deleted_at IS NULL AND has_assistant = 1 AND cwd = ? ORDER BY modified_ts DESC, created_at DESC LIMIT 1",
		);
		this.stmtUpsertSession = this.db.prepare(
			`INSERT INTO sessions (
				id, version, created_at, cwd, parent_session_id, name,
				message_count, first_message, all_messages_text, modified_ts,
				has_assistant, leaf_id, deleted_at, legacy_jsonl_path
			) VALUES (
				@id, @version, @created_at, @cwd, @parent_session_id, @name,
				@message_count, @first_message, @all_messages_text, @modified_ts,
				@has_assistant, @leaf_id, NULL, @legacy_jsonl_path
			)
			ON CONFLICT(id) DO UPDATE SET
				version = excluded.version,
				created_at = excluded.created_at,
				cwd = excluded.cwd,
				parent_session_id = excluded.parent_session_id,
				name = excluded.name,
				message_count = excluded.message_count,
				first_message = excluded.first_message,
				all_messages_text = excluded.all_messages_text,
				modified_ts = excluded.modified_ts,
				has_assistant = excluded.has_assistant,
				leaf_id = excluded.leaf_id,
				legacy_jsonl_path = excluded.legacy_jsonl_path
				WHERE sessions.deleted_at IS NULL`,
		);
		this.stmtDeleteEntriesForSession = this.db.prepare("DELETE FROM entries WHERE session_id = ?");
		this.stmtInsertEntry = this.db.prepare(
			"INSERT INTO entries (session_id, id, parent_id, timestamp, type, json) VALUES (?, ?, ?, ?, ?, ?)",
		);
		this.stmtSoftDeleteSession = this.db.prepare(
			"UPDATE sessions SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL",
		);
		this.stmtGetLeafId = this.db.prepare("SELECT leaf_id FROM sessions WHERE id = ? AND deleted_at IS NULL");
		this.stmtUpdateLeafId = this.db.prepare("UPDATE sessions SET leaf_id = ? WHERE id = ? AND deleted_at IS NULL");
		this.stmtUpdateName = this.db.prepare("UPDATE sessions SET name = ? WHERE id = ? AND deleted_at IS NULL");
		this.stmtIncMessageCount = this.db.prepare(
			"UPDATE sessions SET message_count = message_count + 1 WHERE id = ? AND deleted_at IS NULL",
		);
		this.stmtSetFirstMessageIfEmpty = this.db.prepare(
			"UPDATE sessions SET first_message = ? WHERE id = ? AND deleted_at IS NULL AND (first_message IS NULL OR first_message = '')",
		);
		this.stmtAppendAllMessagesText = this.db.prepare(
			`UPDATE sessions
			 SET all_messages_text = substr(
				 trim(CASE WHEN all_messages_text = '' THEN ? ELSE all_messages_text || ' ' || ? END),
				 -${MAX_LIST_SNIPPET_CHARS}
			 )
			 WHERE id = ? AND deleted_at IS NULL`,
		);
		this.stmtUpdateModifiedTs = this.db.prepare(
			"UPDATE sessions SET modified_ts = CASE WHEN ? > modified_ts THEN ? ELSE modified_ts END WHERE id = ? AND deleted_at IS NULL",
		);
		this.stmtSetHasAssistant = this.db.prepare(
			"UPDATE sessions SET has_assistant = 1 WHERE id = ? AND deleted_at IS NULL",
		);

		// Search docs (used for FTS pruning + retrieving full text for fuzzy/regex matching)
		this.stmtDeleteSearchDocsForSession = this.db.prepare("DELETE FROM search_docs WHERE session_id = ?");
		this.stmtDeleteMetaSearchDocsForSession = this.db.prepare(
			"DELETE FROM search_docs WHERE session_id = ? AND kind = 'meta'",
		);
		this.stmtInsertSearchDoc = this.db.prepare(
			"INSERT INTO search_docs (session_id, kind, entry_id, text) VALUES (?, ?, ?, ?)",
		);

		// FTS statements: if FTS5 isn't available in this SQLite build, keep functionality by returning no pruning.
		if (this.ftsAvailable) {
			this.stmtSearchSessionIdsAll = this.db.prepare(
				`SELECT sd.session_id AS session_id, MIN(bm25(search_docs_fts)) AS score
				 FROM search_docs_fts
				 JOIN search_docs sd ON sd.rowid = search_docs_fts.rowid
				 JOIN sessions s ON s.id = sd.session_id
				 WHERE search_docs_fts MATCH ?
				   AND s.deleted_at IS NULL
				   AND s.has_assistant = 1
				 GROUP BY sd.session_id
				 ORDER BY score ASC, s.modified_ts DESC
				 LIMIT ?`,
			);
			this.stmtSearchSessionIdsByCwd = this.db.prepare(
				`SELECT sd.session_id AS session_id, MIN(bm25(search_docs_fts)) AS score
				 FROM search_docs_fts
				 JOIN search_docs sd ON sd.rowid = search_docs_fts.rowid
				 JOIN sessions s ON s.id = sd.session_id
				 WHERE search_docs_fts MATCH ?
				   AND s.deleted_at IS NULL
				   AND s.has_assistant = 1
				   AND s.cwd = ?
				 GROUP BY sd.session_id
				 ORDER BY score ASC, s.modified_ts DESC
				 LIMIT ?`,
			);
		} else {
			// Dummy statements (keep parameter arity to avoid better-sqlite3 binding errors)
			this.stmtSearchSessionIdsAll = this.db.prepare("SELECT NULL AS session_id WHERE 0 AND ? AND ?");
			this.stmtSearchSessionIdsByCwd = this.db.prepare("SELECT NULL AS session_id WHERE 0 AND ? AND ? AND ?");
		}

		// Full text is reconstructed from search_docs (ordered by insertion/rowid)
		this.stmtLoadAllMessagesTextById = this.db.prepare(
			"SELECT group_concat(text, ' ') AS all_messages_text FROM (SELECT text FROM search_docs WHERE session_id = ? AND kind = 'message' ORDER BY rowid)",
		);

		this.stmtGetJsonlImport = this.db.prepare(
			"SELECT path, session_id, mtime_ms, size FROM jsonl_imports WHERE path = ?",
		);
		this.stmtUpsertJsonlImport = this.db.prepare(
			"INSERT INTO jsonl_imports (path, session_id, mtime_ms, size, imported_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET session_id = excluded.session_id, mtime_ms = excluded.mtime_ms, size = excluded.size, imported_at = excluded.imported_at",
		);
	}

	private _initSchema(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS sessions (
				id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				created_at TEXT NOT NULL,
				cwd TEXT NOT NULL,
				parent_session_id TEXT,
				name TEXT,
				message_count INTEGER NOT NULL DEFAULT 0,
				first_message TEXT NOT NULL DEFAULT '',
				-- Tail snippet only (full search text is stored in search_docs)
				all_messages_text TEXT NOT NULL DEFAULT '',
				modified_ts INTEGER NOT NULL DEFAULT 0,
				has_assistant INTEGER NOT NULL DEFAULT 0,
				leaf_id TEXT,
				deleted_at INTEGER,
				legacy_jsonl_path TEXT
			);

			CREATE INDEX IF NOT EXISTS idx_sessions_cwd_modified ON sessions(cwd, modified_ts DESC);
			CREATE INDEX IF NOT EXISTS idx_sessions_modified ON sessions(modified_ts DESC);
			CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);
			CREATE INDEX IF NOT EXISTS idx_sessions_deleted ON sessions(deleted_at);

			CREATE TABLE IF NOT EXISTS entries (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
				id TEXT NOT NULL,
				parent_id TEXT,
				timestamp TEXT NOT NULL,
				type TEXT NOT NULL,
				json TEXT NOT NULL,
				UNIQUE(session_id, id)
			);

			CREATE INDEX IF NOT EXISTS idx_entries_session_seq ON entries(session_id, seq);
			CREATE INDEX IF NOT EXISTS idx_entries_session_parent ON entries(session_id, parent_id);
			CREATE INDEX IF NOT EXISTS idx_entries_session_id ON entries(session_id, id);

			CREATE TABLE IF NOT EXISTS jsonl_imports (
				path TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				mtime_ms INTEGER NOT NULL,
				size INTEGER NOT NULL,
				imported_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_jsonl_imports_session_id ON jsonl_imports(session_id);

			-- Search documents (one row per message + one meta row per session)
			CREATE TABLE IF NOT EXISTS search_docs (
				session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
				kind TEXT NOT NULL,
				entry_id TEXT,
				text TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_search_docs_session ON search_docs(session_id);
			CREATE INDEX IF NOT EXISTS idx_search_docs_kind ON search_docs(kind);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_search_docs_unique_meta ON search_docs(session_id) WHERE kind = 'meta';
			CREATE UNIQUE INDEX IF NOT EXISTS idx_search_docs_unique_message ON search_docs(session_id, entry_id) WHERE kind = 'message';
		`);

		// FTS5 is expected to be present in normal better-sqlite3 builds, but keep a safe fallback.
		try {
			this.db.exec(`
				CREATE VIRTUAL TABLE IF NOT EXISTS search_docs_fts
				USING fts5(
					text,
					content='search_docs',
					content_rowid='rowid',
					tokenize='unicode61',
					prefix='2 3 4'
				);

				CREATE TRIGGER IF NOT EXISTS search_docs_ai AFTER INSERT ON search_docs BEGIN
					INSERT INTO search_docs_fts(rowid, text) VALUES (new.rowid, new.text);
				END;
				CREATE TRIGGER IF NOT EXISTS search_docs_ad AFTER DELETE ON search_docs BEGIN
					INSERT INTO search_docs_fts(search_docs_fts, rowid, text) VALUES('delete', old.rowid, old.text);
				END;
				CREATE TRIGGER IF NOT EXISTS search_docs_au AFTER UPDATE ON search_docs BEGIN
					INSERT INTO search_docs_fts(search_docs_fts, rowid, text) VALUES('delete', old.rowid, old.text);
					INSERT INTO search_docs_fts(rowid, text) VALUES (new.rowid, new.text);
				END;
			`);
			this.ftsAvailable = true;
		} catch {
			this.ftsAvailable = false;
		}

		const current = this.db.pragma("user_version", { simple: true }) as number;
		if (current === 0) {
			this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
		} else if (current > SCHEMA_VERSION) {
			throw new Error(
				`sessions.db schema version ${current} is newer than supported (expected <= ${SCHEMA_VERSION}). Please upgrade pi.`,
			);
		} else if (current < SCHEMA_VERSION) {
			// Additive upgrade (no destructive migrations needed at this stage)
			this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
		}
	}

	close(): void {
		this.db.close();
	}

	/** Return true if a JSONL file was already imported with the same mtime/size. */
	isJsonlAlreadyImported(path: string, mtimeMs: number, size: number): boolean {
		try {
			const row = this.stmtGetJsonlImport.get(path) as { mtime_ms: number; size: number } | undefined;
			if (!row) return false;
			return row.mtime_ms === mtimeMs && row.size === size;
		} catch {
			return false;
		}
	}

	markJsonlImported(path: string, sessionId: string, mtimeMs: number, size: number): void {
		this.stmtUpsertJsonlImport.run(path, sessionId, mtimeMs, size, Date.now());
	}

	/**
	 * Write a complete session (header + entries) to the DB.
	 * Existing sessions with the same ID are replaced (entries are overwritten).
	 */
	writeFullSession(header: SessionHeader, entries: SessionEntry[], options?: { legacyJsonlPath?: string }): void {
		const meta = computeSessionMeta(header, entries);
		const parentSessionId = header.parentSession ?? null;
		const tx = this.db.transaction(() => {
			// Upsert session first. If the session was soft-deleted, the upsert is a no-op (changes=0)
			// and we must not touch its entries.
			const info = this.stmtUpsertSession.run({
				id: header.id,
				version: header.version ?? 1,
				created_at: header.timestamp,
				cwd: header.cwd,
				parent_session_id: parentSessionId,
				name: meta.name ?? null,
				message_count: meta.messageCount,
				first_message: meta.firstMessage,
				all_messages_text: meta.allMessagesText,
				modified_ts: meta.modifiedTs,
				has_assistant: meta.hasAssistant ? 1 : 0,
				leaf_id: meta.leafId,
				legacy_jsonl_path: options?.legacyJsonlPath ?? null,
			});

			if ((info as { changes?: number }).changes === 0) {
				return;
			}

			// Rebuild search docs for this session (meta + message texts)
			this.stmtDeleteSearchDocsForSession.run(header.id);
			this.stmtInsertSearchDoc.run(
				header.id,
				"meta",
				null,
				buildMetaSearchText(header.id, header.cwd, meta.name, meta.firstMessage),
			);
			for (const e of entries) {
				if (e.type !== "message") continue;
				const msg = (e as SessionMessageEntry).message;
				if (!isMessageWithContent(msg)) continue;
				if (msg.role !== "user" && msg.role !== "assistant") continue;
				const text = extractTextContent(msg);
				if (!text) continue;
				this.stmtInsertSearchDoc.run(header.id, "message", e.id, text);
			}

			// Replace entries to preserve seq order by insertion
			this.stmtDeleteEntriesForSession.run(header.id);
			for (const entry of entries) {
				this.stmtInsertEntry.run(
					header.id,
					entry.id,
					entry.parentId,
					entry.timestamp,
					entry.type,
					JSON.stringify(entry),
				);
			}
		});
		tx();
	}

	/** Load a session (header + entries) from DB. Returns null if not found (or deleted). */
	loadSession(sessionId: string): { header: SessionHeader; entries: SessionEntry[] } | null {
		const row = this.stmtGetSession.get(sessionId) as SqliteSessionRow | undefined;
		if (!row) return null;

		const header: SessionHeader = {
			type: "session",
			version: row.version,
			id: row.id,
			timestamp: row.created_at,
			cwd: row.cwd,
			parentSession: row.parent_session_id ?? undefined,
		};

		const entryRows = this.stmtGetEntries.all(sessionId) as Array<{ json: string }>;
		const entries: SessionEntry[] = [];
		for (const r of entryRows) {
			try {
				entries.push(JSON.parse(r.json) as SessionEntry);
			} catch {
				// ignore malformed
			}
		}

		return { header, entries };
	}

	/** Append a single entry to an existing session and update derived session fields. */
	appendEntry(sessionId: string, entry: SessionEntry): void {
		const tx = this.db.transaction(() => {
			this.stmtInsertEntry.run(
				sessionId,
				entry.id,
				entry.parentId,
				entry.timestamp,
				entry.type,
				JSON.stringify(entry),
			);
			this.stmtUpdateLeafId.run(entry.id, sessionId);

			// Derived fields
			if (entry.type === "session_info") {
				const name = (entry as SessionInfoEntry).name?.trim();
				if (name) {
					this.stmtUpdateName.run(name, sessionId);

					// Update meta search doc (used for searching by id/name/cwd)
					this.stmtDeleteMetaSearchDocsForSession.run(sessionId);
					const row = this.stmtGetSession.get(sessionId) as SqliteSessionRow | undefined;
					if (row) {
						this.stmtInsertSearchDoc.run(
							sessionId,
							"meta",
							null,
							buildMetaSearchText(row.id, row.cwd, row.name ?? undefined, row.first_message || ""),
						);
					}
				}
				return;
			}

			if (entry.type !== "message") return;
			this.stmtIncMessageCount.run(sessionId);
			const msg = (entry as SessionMessageEntry).message;
			if ((msg as { role?: string }).role === "assistant") {
				this.stmtSetHasAssistant.run(sessionId);
			}
			if (!isMessageWithContent(msg)) return;
			if (msg.role !== "user" && msg.role !== "assistant") return;
			const text = extractTextContent(msg);
			if (text) {
				this.stmtAppendAllMessagesText.run(text, text, sessionId);
				if (msg.role === "user") {
					this.stmtSetFirstMessageIfEmpty.run(text, sessionId);
				}
				this.stmtInsertSearchDoc.run(sessionId, "message", entry.id, text);
			}
			const msgTs = (msg as { timestamp?: number }).timestamp;
			const activityTs = typeof msgTs === "number" ? msgTs : (toUnixMsFromIso(entry.timestamp) ?? Date.now());
			this.stmtUpdateModifiedTs.run(activityTs, activityTs, sessionId);
		});
		tx();
	}

	/** Soft-delete a session (kept in DB but hidden from lists). */
	softDeleteSession(sessionId: string): void {
		this.stmtSoftDeleteSession.run(Date.now(), sessionId);
	}

	/** Return the persisted leaf id (last appended entry id) for a session, or null. */
	getLeafId(sessionId: string): string | null {
		const row = this.stmtGetLeafId.get(sessionId) as { leaf_id: string | null } | undefined;
		return row?.leaf_id ?? null;
	}

	listSessionsByCwd(cwd: string): SessionInfo[] {
		const rows = this.stmtListByCwd.all(cwd) as Array<{
			id: string;
			cwd: string;
			name: string | null;
			parent_session_id: string | null;
			created_at: string;
			modified_ts: number;
			message_count: number;
			first_message: string;
			all_messages_text: string;
			legacy_jsonl_path: string | null;
		}>;

		return rows.map((r) => ({
			id: r.id,
			cwd: r.cwd,
			name: r.name ?? undefined,
			parentSessionId: r.parent_session_id ?? undefined,
			created: new Date(r.created_at),
			modified: new Date(r.modified_ts || new Date(r.created_at).getTime()),
			messageCount: r.message_count,
			firstMessage: r.first_message || "(no messages)",
			allMessagesText: r.all_messages_text || "",
			legacyPath: r.legacy_jsonl_path ?? undefined,
		}));
	}

	listAllSessions(): SessionInfo[] {
		const rows = this.stmtListAll.all() as Array<{
			id: string;
			cwd: string;
			name: string | null;
			parent_session_id: string | null;
			created_at: string;
			modified_ts: number;
			message_count: number;
			first_message: string;
			all_messages_text: string;
			legacy_jsonl_path: string | null;
		}>;

		return rows.map((r) => ({
			id: r.id,
			cwd: r.cwd,
			name: r.name ?? undefined,
			parentSessionId: r.parent_session_id ?? undefined,
			created: new Date(r.created_at),
			modified: new Date(r.modified_ts || new Date(r.created_at).getTime()),
			messageCount: r.message_count,
			firstMessage: r.first_message || "(no messages)",
			allMessagesText: r.all_messages_text || "",
			legacyPath: r.legacy_jsonl_path ?? undefined,
		}));
	}

	findMostRecentSessionId(cwd: string): string | null {
		const row = this.stmtMostRecentByCwd.get(cwd) as { id: string } | undefined;
		return row?.id ?? null;
	}

	/**
	 * Full-text search for sessions using FTS5.
	 * Returns matching session IDs ordered by relevance.
	 */
	searchSessionIds(query: string, options?: { cwd?: string; limit?: number }): string[] {
		const trimmed = query.trim();
		if (!trimmed) return [];
		const limit = options?.limit ?? 5000;
		try {
			const rows =
				options?.cwd !== undefined
					? (this.stmtSearchSessionIdsByCwd.all(trimmed, options.cwd, limit) as Array<{ session_id: string }>)
					: (this.stmtSearchSessionIdsAll.all(trimmed, limit) as Array<{ session_id: string }>);
			return rows.map((r) => r.session_id);
		} catch {
			// Invalid FTS query syntax (e.g., unmatched quotes) or FTS disabled
			return [];
		}
	}

	/** Load full all_messages_text for a set of session IDs (used for accurate fuzzy/regex matching). */
	loadAllMessagesTextByIds(sessionIds: string[]): Map<string, string> {
		const ids = sessionIds.filter(Boolean);
		if (ids.length === 0) return new Map();
		if (ids.length === 1) {
			const row = this.stmtLoadAllMessagesTextById.get(ids[0]) as { all_messages_text: string } | undefined;
			return new Map([[ids[0]!, row?.all_messages_text ?? ""]]);
		}

		let stmt = this.loadAllMessagesTextByIdsCache.get(ids.length);
		if (!stmt) {
			const placeholders = ids.map(() => "?").join(",");
			stmt = this.db.prepare(
				`SELECT session_id, group_concat(text, ' ') AS all_messages_text
				 FROM (
					SELECT session_id, text
					FROM search_docs
					WHERE kind = 'message' AND session_id IN (${placeholders})
					ORDER BY session_id, rowid
				 )
				 GROUP BY session_id`,
			);
			// Cache only for relatively small arities to avoid unbounded statement cache growth.
			if (ids.length <= 64) {
				this.loadAllMessagesTextByIdsCache.set(ids.length, stmt);
			}
		}
		const rows = stmt.all(...ids) as Array<{ session_id: string; all_messages_text: string }>;
		const map = new Map<string, string>();
		for (const id of ids) map.set(id, "");
		for (const r of rows) map.set(r.session_id, r.all_messages_text ?? "");
		return map;
	}
}

// =============================================================================
// Helpers for JSONL import
// =============================================================================

export function getSessionIdFromJsonlEntries(entries: FileEntry[]): string | null {
	const header = entries.find((e) => e.type === "session") as SessionHeader | undefined;
	return header?.id ?? null;
}
