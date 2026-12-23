/**
 * Queries for `cortex_peer_messages`, the audit trail of `peer.send` / `peer.reply`.
 *
 * One row per message. A reply fills `reply_body` / `replied_by` / `replied_at` on the same row, and
 * {@link claimPeerReply} is the single atomic claim that makes a second reply impossible.
 */
import type { getGatewayAgent } from "./queries.js";

/** SQLite handle matching `db/queries.ts` (zero new `bun:sqlite` imports). */
export type PeerMessageDb = Parameters<typeof getGatewayAgent>[0];

/** Kind of a peer message, mirroring the harness `AgentMessage` kinds Cortex lets a Bot send. */
export type PeerMessageKind = "question" | "handoff" | "status";

/** Lifecycle of a peer message row. */
export type PeerMessageStatus = "sent" | "awaiting-reply" | "replied";

/** How the message reached the recipient's Home Chat. */
export type PeerMessageDelivery = "woken" | "appended" | "queued" | "rejected" | "none";

/** One audited peer message. */
export interface PeerMessageRecord {
  readonly messageId: string;
  readonly kind: PeerMessageKind;
  readonly senderBotId: string;
  readonly recipientBotId: string;
  readonly body: string;
  readonly awaitsReply: boolean;
  /** Durable wait key (`peer.reply:<messageId>`) when a reply is awaited. */
  readonly waitDedupKey: string | null;
  readonly status: PeerMessageStatus;
  readonly delivery: PeerMessageDelivery | null;
  readonly replyBody: string | null;
  readonly repliedBy: string | null;
  readonly createdAt: number;
  readonly repliedAt: number | null;
}

interface PeerMessageRow {
  readonly message_id: string;
  readonly kind: string;
  readonly sender_bot_id: string;
  readonly recipient_bot_id: string;
  readonly body: string;
  readonly awaits_reply: number;
  readonly wait_dedup_key: string | null;
  readonly status: string;
  readonly delivery: string | null;
  readonly reply_body: string | null;
  readonly replied_by: string | null;
  readonly created_at: number;
  readonly replied_at: number | null;
}

const ensuredDbs = new WeakSet<object>();

/**
 * Create `cortex_peer_messages` (idempotent) once per database handle; every query below calls it.
 * It lives here and not in `applySchema` because `db/schema.ts` sits at the 800-line size ledger limit
 * (`check-cortex-compliance`); fold it into `applySchema` when that file is split. No foreign keys on
 * purpose: rows outlive a deleted Bot so the audit stays whole.
 */
export function ensurePeerMessagesSchema(db: PeerMessageDb): void {
  if (ensuredDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS cortex_peer_messages (
      message_id       TEXT PRIMARY KEY,
      kind             TEXT    NOT NULL,
      sender_bot_id    TEXT    NOT NULL,
      recipient_bot_id TEXT    NOT NULL,
      body             TEXT    NOT NULL,
      awaits_reply     INTEGER NOT NULL DEFAULT 0,
      wait_dedup_key   TEXT,
      status           TEXT    NOT NULL DEFAULT 'sent',
      delivery         TEXT,
      reply_body       TEXT,
      replied_by       TEXT,
      created_at       INTEGER NOT NULL,
      replied_at       INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_peer_messages_sender
      ON cortex_peer_messages(sender_bot_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_peer_messages_recipient
      ON cortex_peer_messages(recipient_bot_id, created_at DESC);
  `);
  ensuredDbs.add(db);
}

const COLUMNS = `message_id, kind, sender_bot_id, recipient_bot_id, body, awaits_reply, wait_dedup_key,
  status, delivery, reply_body, replied_by, created_at, replied_at`;

function toRecord(row: PeerMessageRow): PeerMessageRecord {
  return {
    messageId: row.message_id,
    kind: row.kind as PeerMessageKind,
    senderBotId: row.sender_bot_id,
    recipientBotId: row.recipient_bot_id,
    body: row.body,
    awaitsReply: row.awaits_reply === 1,
    waitDedupKey: row.wait_dedup_key,
    status: row.status as PeerMessageStatus,
    delivery: row.delivery as PeerMessageDelivery | null,
    replyBody: row.reply_body,
    repliedBy: row.replied_by,
    createdAt: row.created_at,
    repliedAt: row.replied_at,
  };
}

/** Insert a new peer message row (status `awaiting-reply` when a reply is awaited, else `sent`). */
export function insertPeerMessage(
  db: PeerMessageDb,
  msg: {
    readonly messageId: string;
    readonly kind: PeerMessageKind;
    readonly senderBotId: string;
    readonly recipientBotId: string;
    readonly body: string;
    readonly awaitsReply: boolean;
    readonly waitDedupKey: string | null;
    readonly createdAt: number;
  },
): void {
  ensurePeerMessagesSchema(db);
  db.prepare(
    `INSERT INTO cortex_peer_messages
       (message_id, kind, sender_bot_id, recipient_bot_id, body, awaits_reply, wait_dedup_key, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    msg.messageId,
    msg.kind,
    msg.senderBotId,
    msg.recipientBotId,
    msg.body,
    msg.awaitsReply ? 1 : 0,
    msg.waitDedupKey,
    msg.awaitsReply ? "awaiting-reply" : "sent",
    msg.createdAt,
  );
}

/** Read one peer message by id, or `null`. */
export function getPeerMessage(db: PeerMessageDb, messageId: string): PeerMessageRecord | null {
  ensurePeerMessagesSchema(db);
  const row = db
    .prepare(`SELECT ${COLUMNS} FROM cortex_peer_messages WHERE message_id = ?`)
    .get(messageId) as PeerMessageRow | null | undefined;
  return row ? toRecord(row) : null;
}

/** Record how a message reached the recipient's Home Chat. */
export function setPeerMessageDelivery(
  db: PeerMessageDb,
  messageId: string,
  delivery: PeerMessageDelivery,
): void {
  ensurePeerMessagesSchema(db);
  db.prepare("UPDATE cortex_peer_messages SET delivery = ? WHERE message_id = ?").run(delivery, messageId);
}

/**
 * Atomically claim the reply slot of an awaiting message. Returns `true` for exactly one caller; the row
 * is then `replied`. A second reply, or a reply to a message that awaits none, returns `false`.
 */
export function claimPeerReply(
  db: PeerMessageDb,
  messageId: string,
  reply: { readonly body: string; readonly repliedBy: string; readonly repliedAt: number },
): boolean {
  ensurePeerMessagesSchema(db);
  const res = db
    .prepare(
      `UPDATE cortex_peer_messages
          SET status = 'replied', reply_body = ?, replied_by = ?, replied_at = ?
        WHERE message_id = ? AND status = 'awaiting-reply'`,
    )
    .run(reply.body, reply.repliedBy, reply.repliedAt, messageId);
  return res.changes === 1;
}

/** Audit listing for one Bot (as sender or recipient), newest first. */
export function listPeerMessages(db: PeerMessageDb, botId: string, limit = 100): readonly PeerMessageRecord[] {
  ensurePeerMessagesSchema(db);
  const rows = db
    .prepare(
      `SELECT ${COLUMNS} FROM cortex_peer_messages
        WHERE sender_bot_id = ? OR recipient_bot_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(botId, botId, limit) as PeerMessageRow[];
  return rows.map(toRecord);
}
