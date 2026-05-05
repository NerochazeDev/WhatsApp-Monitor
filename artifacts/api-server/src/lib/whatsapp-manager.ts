import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  WASocket,
  proto,
  downloadMediaMessage,
  Contact,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import { logger } from "./logger";
import * as fs from "fs";
import * as path from "path";
import { db } from "@workspace/db";
import { sessionsTable, chatsTable, messagesTable } from "@workspace/db";
import { eq, and, desc, lt, sql } from "drizzle-orm";
import QRCode from "qrcode";

const SESSIONS_DIR = path.join(process.cwd(), "whatsapp-sessions");
if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

// Status codes that should NEVER trigger a reconnect
const PERMANENT_DISCONNECT_CODES = new Set([
  DisconnectReason.loggedOut,  // 401 – user removed this device from phone
  DisconnectReason.forbidden,  // 403 – account banned or revoked by WhatsApp
]);

// Status codes that should clear auth files and restart fresh
const CLEAR_AUTH_CODES = new Set([
  DisconnectReason.badSession, // 500 – corrupt credentials, need re-link
]);

export interface ChatInfo {
  id: string;
  name: string;
  phone: string | null;
  lastMessage: string | null;
  lastMessageTime: string | null;
  unreadCount: number;
  isGroup: boolean;
  profilePicture: string | null;
}

export interface StatusInfo {
  id: string;
  participantJid: string;
  participantName: string | null;
  type: "text" | "image" | "video" | "audio" | "other";
  body: string;
  timestamp: number;
  messageId: string;
}

export interface MessageInfo {
  id: string;
  body: string;
  fromMe: boolean;
  timestamp: number;
  senderName: string | null;
  type: "text" | "image" | "video" | "audio" | "document" | "sticker" | "other";
}

interface ChatEntry {
  id: string;
  name?: string;
  unreadCount: number;
  lastMessage: proto.IWebMessageInfo | null;
}

interface ActiveSession {
  socket: WASocket;
  qrCode: string | null;
  pairingCode: string | null;
  status: "pending" | "connected" | "disconnected";
  phone: string | null;
  chats: Map<string, ChatEntry>;
  messages: Map<string, proto.IWebMessageInfo[]>;
  contacts: Map<string, Contact>;
  lidToJid: Map<string, string>;
  // Watchdog timer — detects silent WebSocket deaths
  watchdogTimer: ReturnType<typeof setInterval> | null;
  // Track last heartbeat so watchdog knows if connection is actually alive
  lastHeartbeat: number;
}

const activeSessions = new Map<string, ActiveSession>();
// Exponential backoff tracker: sessionId → attempt count
const reconnectAttempts = new Map<string, number>();
// Track sessions that have been permanently stopped (no reconnect ever)
const stoppedSessions = new Set<string>();

function getSessionDir(sessionId: string): string {
  return path.join(SESSIONS_DIR, sessionId);
}

// ── Message text/type helpers ─────────────────────────────────────────────────

function extractMessageText(msg: proto.IWebMessageInfo): string {
  const m = msg.message;
  if (!m) return "";
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage?.caption) return "[Image] " + m.imageMessage.caption;
  if (m.imageMessage) return "[Image]";
  if (m.videoMessage?.caption) return "[Video] " + m.videoMessage.caption;
  if (m.videoMessage) return "[Video]";
  if (m.audioMessage) return "[Audio]";
  if (m.documentMessage) return "[Document] " + (m.documentMessage.fileName || "");
  if (m.stickerMessage) return "[Sticker]";
  return "[Message]";
}

function getMessageType(msg: proto.IWebMessageInfo): MessageInfo["type"] {
  const m = msg.message;
  if (!m) return "other";
  if (m.conversation || m.extendedTextMessage) return "text";
  if (m.imageMessage) return "image";
  if (m.videoMessage) return "video";
  if (m.audioMessage) return "audio";
  if (m.documentMessage) return "document";
  if (m.stickerMessage) return "sticker";
  return "other";
}

// ── DB helpers (fire-and-forget) ──────────────────────────────────────────────

function saveMessageToDB(
  sessionId: string,
  chatId: string,
  msg: proto.IWebMessageInfo
) {
  if (!msg.key.id) return;
  db.insert(messagesTable)
    .values({
      sessionId,
      chatId,
      messageId: msg.key.id,
      fromMe: msg.key.fromMe ?? false,
      body: extractMessageText(msg),
      type: getMessageType(msg),
      timestamp: Number(msg.messageTimestamp) || 0,
      senderName: msg.pushName || null,
    })
    .onConflictDoNothing()
    .catch((err) => logger.error({ err }, "Failed to save message to DB"));
}

/**
 * Bulk-save a batch of messages — used for history sync where we can receive
 * thousands of messages at once.
 */
async function saveMessagesBatch(
  sessionId: string,
  msgs: proto.IWebMessageInfo[]
) {
  const CHUNK = 200;
  const valid = msgs.filter((m) => m.key.id && m.key.remoteJid);
  for (let i = 0; i < valid.length; i += CHUNK) {
    const chunk = valid.slice(i, i + CHUNK);
    await db
      .insert(messagesTable)
      .values(
        chunk.map((msg) => ({
          sessionId,
          chatId: msg.key.remoteJid!,
          messageId: msg.key.id!,
          fromMe: msg.key.fromMe ?? false,
          body: extractMessageText(msg),
          type: getMessageType(msg),
          timestamp: Number(msg.messageTimestamp) || 0,
          senderName: msg.pushName || null,
        }))
      )
      .onConflictDoNothing()
      .catch((err) => logger.error({ err }, "Failed to batch-save messages"));
  }
}

function saveChatToDB(
  sessionId: string,
  chatId: string,
  name?: string | null,
  lastMsg?: proto.IWebMessageInfo | null,
  unreadCount?: number
) {
  if (chatId === "status@broadcast" || chatId.endsWith("@broadcast")) return;
  const isGroup = chatId.endsWith("@g.us");
  const phone = isGroup ? null : chatId.split(":")[0].split("@")[0];
  const lastMessage = lastMsg ? extractMessageText(lastMsg) : undefined;
  const lastMessageTime =
    lastMsg?.messageTimestamp
      ? new Date(Number(lastMsg.messageTimestamp) * 1000)
      : undefined;

  db.insert(chatsTable)
    .values({
      sessionId,
      chatId,
      name: name || null,
      phone,
      isGroup,
      lastMessage: lastMessage ?? null,
      lastMessageTime: lastMessageTime ?? null,
      unreadCount: unreadCount ?? 0,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [chatsTable.sessionId, chatsTable.chatId],
      set: {
        name: sql`COALESCE(EXCLUDED.name, ${chatsTable.name})`,
        lastMessage: sql`COALESCE(EXCLUDED.last_message, ${chatsTable.lastMessage})`,
        lastMessageTime: sql`GREATEST(COALESCE(EXCLUDED.last_message_time, '1970-01-01'), COALESCE(${chatsTable.lastMessageTime}, '1970-01-01'))`,
        unreadCount: sql`EXCLUDED.unread_count`,
        updatedAt: sql`EXCLUDED.updated_at`,
      },
    })
    .catch((err) => logger.error({ err }, "Failed to save chat to DB"));
}

async function saveChatsBatch(
  sessionId: string,
  chats: Array<{ id: string; name?: string | null; lastMessage?: proto.IWebMessageInfo | null; unreadCount?: number }>
) {
  const CHUNK = 100;
  const valid = chats.filter((c) => c.id && c.id !== "status@broadcast" && !c.id.endsWith("@broadcast"));
  for (let i = 0; i < valid.length; i += CHUNK) {
    const chunk = valid.slice(i, i + CHUNK);
    await db
      .insert(chatsTable)
      .values(
        chunk.map((c) => ({
          sessionId,
          chatId: c.id,
          name: c.name || null,
          phone: c.id.endsWith("@g.us") ? null : c.id.split(":")[0].split("@")[0],
          isGroup: c.id.endsWith("@g.us"),
          lastMessage: c.lastMessage ? extractMessageText(c.lastMessage) : null,
          lastMessageTime: c.lastMessage?.messageTimestamp
            ? new Date(Number(c.lastMessage.messageTimestamp) * 1000)
            : null,
          unreadCount: c.unreadCount ?? 0,
          updatedAt: new Date(),
        }))
      )
      .onConflictDoUpdate({
        target: [chatsTable.sessionId, chatsTable.chatId],
        set: {
          name: sql`COALESCE(EXCLUDED.name, ${chatsTable.name})`,
          lastMessage: sql`COALESCE(EXCLUDED.last_message, ${chatsTable.lastMessage})`,
          lastMessageTime: sql`GREATEST(COALESCE(EXCLUDED.last_message_time, '1970-01-01'), COALESCE(${chatsTable.lastMessageTime}, '1970-01-01'))`,
          unreadCount: sql`EXCLUDED.unread_count`,
          updatedAt: sql`EXCLUDED.updated_at`,
        },
      })
      .catch((err) => logger.error({ err }, "Failed to batch-save chats"));
  }
}

// ── Reconnect with exponential backoff ────────────────────────────────────────

function scheduleReconnect(sessionId: string, immediateMs?: number): void {
  if (stoppedSessions.has(sessionId)) return;

  const attempts = reconnectAttempts.get(sessionId) ?? 0;
  // Backoff: 2s, 4s, 8s, 16s, 32s … capped at 60s
  const delay = immediateMs ?? Math.min(2000 * Math.pow(2, attempts), 60_000);
  reconnectAttempts.set(sessionId, attempts + 1);
  logger.info({ sessionId, attempt: attempts + 1, delayMs: delay }, "Scheduling reconnect");
  setTimeout(() => {
    if (stoppedSessions.has(sessionId)) return;
    startSession(sessionId).catch((err) =>
      logger.error({ err, sessionId }, "Reconnect attempt failed")
    );
  }, delay);
}

// ── Watchdog: detects silent WebSocket deaths ─────────────────────────────────

function startWatchdog(sessionId: string, session: ActiveSession): ReturnType<typeof setInterval> {
  return setInterval(() => {
    if (stoppedSessions.has(sessionId)) {
      clearInterval(session.watchdogTimer!);
      return;
    }
    if (session.status !== "connected") return;

    const ws = (session.socket as unknown as { ws?: { readyState: number } }).ws;
    const wsState = ws?.readyState;

    // WebSocket.OPEN = 1; anything else while "connected" is a silent death
    if (wsState !== undefined && wsState !== 1) {
      logger.warn({ sessionId, wsState }, "Watchdog: WebSocket not OPEN — forcing reconnect");
      clearInterval(session.watchdogTimer!);
      session.watchdogTimer = null;
      session.status = "disconnected";
      activeSessions.delete(sessionId);

      db.update(sessionsTable)
        .set({ status: "disconnected", updatedAt: new Date() })
        .where(eq(sessionsTable.id, sessionId))
        .catch(() => {});

      scheduleReconnect(sessionId, 2_000);
    }
  }, 30_000); // Check every 30 seconds
}

// ── Session lifecycle ─────────────────────────────────────────────────────────

export async function startSession(sessionId: string): Promise<void> {
  // Don't start if explicitly stopped
  if (stoppedSessions.has(sessionId)) return;

  const sessionDir = getSessionDir(sessionId);
  if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const { version } = await fetchLatestBaileysVersion();

  const baileysLogger = logger.child({ sessionId, level: "silent" });

  const socket = makeWASocket({
    version,
    auth: state,
    logger: baileysLogger,
    printQRInTerminal: false,
    // Full history: WhatsApp sends ALL past messages when linking a new device
    syncFullHistory: true,
    markOnlineOnConnect: false,
    // Send WebSocket ping every 25s so NAT/firewalls don't kill the connection
    keepAliveIntervalMs: 25_000,
    // Retry failed message sends up to 5 times with 2s between each
    retryRequestDelayMs: 2_000,
    maxMsgRetryCount: 5,
    // Connect timeout
    connectTimeoutMs: 60_000,
  });

  const session: ActiveSession = {
    socket,
    qrCode: null,
    pairingCode: null,
    status: "pending",
    phone: null,
    chats: new Map(),
    messages: new Map(),
    contacts: new Map(),
    lidToJid: new Map(),
    watchdogTimer: null,
    lastHeartbeat: Date.now(),
  };

  activeSessions.set(sessionId, session);

  socket.ev.on("creds.update", saveCreds);

  // ── Connection state ────────────────────────────────────────────────────────
  socket.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      try {
        const qrDataUrl = await QRCode.toDataURL(qr);
        session.qrCode = qrDataUrl;
        session.status = "pending";
        await db
          .update(sessionsTable)
          .set({ qrCode: qrDataUrl, status: "pending", updatedAt: new Date() })
          .where(eq(sessionsTable.id, sessionId));
      } catch (err) {
        logger.error({ err, sessionId }, "Failed to generate QR code");
      }
    }

    if (connection === "open") {
      // Successful connection — reset backoff counter
      reconnectAttempts.delete(sessionId);
      session.status = "connected";
      session.qrCode = null;
      session.lastHeartbeat = Date.now();
      const phone = socket.user?.id?.split(":")[0] || null;
      session.phone = phone;
      logger.info({ sessionId, phone }, "WhatsApp session connected");

      await db
        .update(sessionsTable)
        .set({ status: "connected", phone, qrCode: null, updatedAt: new Date() })
        .where(eq(sessionsTable.id, sessionId));

      // Start watchdog to detect silent disconnections
      if (session.watchdogTimer) clearInterval(session.watchdogTimer);
      session.watchdogTimer = startWatchdog(sessionId, session);
    }

    if (connection === "close") {
      // Stop watchdog immediately
      if (session.watchdogTimer) {
        clearInterval(session.watchdogTimer);
        session.watchdogTimer = null;
      }

      const boom = lastDisconnect?.error as Boom | undefined;
      const statusCode = boom?.output?.statusCode;
      session.status = "disconnected";
      session.qrCode = null;
      activeSessions.delete(sessionId);

      logger.info({ sessionId, statusCode }, "WhatsApp connection closed");

      await db
        .update(sessionsTable)
        .set({ status: "disconnected", qrCode: null, updatedAt: new Date() })
        .where(eq(sessionsTable.id, sessionId))
        .catch(() => {});

      if (stoppedSessions.has(sessionId)) return;

      if (statusCode && PERMANENT_DISCONNECT_CODES.has(statusCode)) {
        logger.warn({ sessionId, statusCode }, "Not reconnecting — session ended permanently (logged out or banned)");
        // Clear the now-invalid auth files so the user can re-link with a fresh QR
        const dir = getSessionDir(sessionId);
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
        await db
          .update(sessionsTable)
          .set({ status: "disconnected", phone: null, qrCode: null, authData: null, updatedAt: new Date() })
          .where(eq(sessionsTable.id, sessionId))
          .catch(() => {});
        return;
      }

      if (statusCode && CLEAR_AUTH_CODES.has(statusCode)) {
        logger.warn({ sessionId, statusCode }, "Corrupt session — clearing auth files and re-linking");
        const dir = getSessionDir(sessionId);
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
        await db
          .update(sessionsTable)
          .set({ status: "pending", authData: null, updatedAt: new Date() })
          .where(eq(sessionsTable.id, sessionId))
          .catch(() => {});
        // Reconnect immediately to show QR code
        scheduleReconnect(sessionId, 1_000);
        return;
      }

      // For restartRequired, connectionReplaced, timedOut, connectionClosed, etc.:
      // reconnect with a short delay on first attempt
      const isRestartRequired = statusCode === DisconnectReason.restartRequired;
      scheduleReconnect(sessionId, isRestartRequired ? 1_000 : undefined);
    }
  });

  // ── Contact events ──────────────────────────────────────────────────────────
  function upsertContact(c: Contact) {
    session.contacts.set(c.id, c);
    if (c.lid) {
      const lidVal = c.lid.toString().split(":")[0].split("@")[0];
      session.lidToJid.set(lidVal, c.id);
    }
  }

  socket.ev.on("contacts.set", ({ contacts }) => {
    for (const c of contacts) upsertContact(c);
  });
  socket.ev.on("contacts.upsert", (contacts) => {
    for (const c of contacts) upsertContact(c);
  });
  socket.ev.on("contacts.update", (updates) => {
    for (const u of updates) {
      const existing = session.contacts.get(u.id) ?? ({ id: u.id } as Contact);
      upsertContact({ ...existing, ...u } as Contact);
    }
  });

  // ── Chat events ─────────────────────────────────────────────────────────────
  socket.ev.on("chats.set", ({ chats }) => {
    for (const chat of chats) {
      session.chats.set(chat.id, {
        id: chat.id,
        name: chat.name,
        unreadCount: chat.unreadCount ?? 0,
        lastMessage: null,
      });
    }
    saveChatsBatch(sessionId, chats.map((c) => ({ id: c.id, name: c.name, unreadCount: c.unreadCount ?? 0 }))).catch(() => {});
  });

  socket.ev.on("chats.upsert", (chats) => {
    for (const chat of chats) {
      const existing = session.chats.get(chat.id);
      session.chats.set(chat.id, {
        id: chat.id,
        name: chat.name ?? existing?.name,
        unreadCount: chat.unreadCount ?? existing?.unreadCount ?? 0,
        lastMessage: existing?.lastMessage ?? null,
      });
      saveChatToDB(sessionId, chat.id, chat.name ?? null, null, chat.unreadCount ?? 0);
    }
  });

  // ── Full history sync ────────────────────────────────────────────────────────
  //
  // Fires repeatedly (newest→oldest) when a device is newly linked.
  // With syncFullHistory=true this delivers ALL messages ever sent/received.
  // Each batch is saved immediately — if the connection drops mid-sync, any
  // already-saved batches remain in the DB and won't be re-downloaded.
  socket.ev.on("messaging-history.set", async ({ chats, contacts, messages, isLatest, progress }) => {
    logger.info(
      { sessionId, chatCount: chats.length, msgCount: messages.length, isLatest, progress },
      "History batch received"
    );

    for (const c of contacts) upsertContact(c);

    for (const chat of chats) {
      const existing = session.chats.get(chat.id);
      if (!existing) {
        session.chats.set(chat.id, {
          id: chat.id,
          name: chat.name,
          unreadCount: chat.unreadCount ?? 0,
          lastMessage: null,
        });
      }
    }

    if (chats.length > 0) {
      await saveChatsBatch(
        sessionId,
        chats.map((c) => ({ id: c.id, name: c.name, unreadCount: c.unreadCount ?? 0 }))
      ).catch(() => {});
    }

    // Keep raw proto in memory for media; persist text to DB
    for (const msg of messages) {
      const chatId = msg.key.remoteJid;
      if (!chatId) continue;
      const existing = session.messages.get(chatId) ?? [];
      existing.push(msg);
      session.messages.set(chatId, existing);
    }

    if (messages.length > 0) {
      await saveMessagesBatch(sessionId, messages).catch(() => {});

      // Update each chat's lastMessage from this batch
      const latestByChat = new Map<string, proto.IWebMessageInfo>();
      for (const msg of messages) {
        const chatId = msg.key.remoteJid;
        if (!chatId || chatId === "status@broadcast" || chatId.endsWith("@broadcast")) continue;
        const existing = latestByChat.get(chatId);
        if (!existing || Number(msg.messageTimestamp) > Number(existing.messageTimestamp)) {
          latestByChat.set(chatId, msg);
        }
      }
      for (const [chatId, msg] of latestByChat) {
        saveChatToDB(sessionId, chatId, undefined, msg, undefined);
      }
    }

    if (isLatest) {
      logger.info({ sessionId }, "Full history sync complete — all messages saved to DB");
    }
  });

  // ── Real-time message events ────────────────────────────────────────────────
  socket.ev.on("messages.set", ({ messages: msgs }) => {
    for (const msg of msgs) {
      const chatId = msg.key.remoteJid;
      if (!chatId) continue;
      const existing = session.messages.get(chatId) ?? [];
      existing.push(msg);
      session.messages.set(chatId, existing);
      const chat = session.chats.get(chatId);
      if (chat) chat.lastMessage = msg;
      saveMessageToDB(sessionId, chatId, msg);
    }
  });

  socket.ev.on("messages.upsert", ({ messages: msgs }) => {
    for (const msg of msgs) {
      const chatId = msg.key.remoteJid;
      if (!chatId) continue;

      // Update heartbeat on any incoming message
      session.lastHeartbeat = Date.now();

      const existing = session.messages.get(chatId) ?? [];
      existing.push(msg);
      session.messages.set(chatId, existing);
      saveMessageToDB(sessionId, chatId, msg);

      if (chatId === "status@broadcast") continue;

      let chat = session.chats.get(chatId);
      if (!chat) {
        const isGroup = chatId.endsWith("@g.us");
        const name =
          !msg.key.fromMe && msg.pushName
            ? msg.pushName
            : isGroup
            ? "Group"
            : chatId.split("@")[0];
        chat = { id: chatId, name, unreadCount: msg.key.fromMe ? 0 : 1, lastMessage: msg };
        session.chats.set(chatId, chat);
      } else {
        if (!msg.key.fromMe && msg.pushName && !chat.name) chat.name = msg.pushName;
        chat.lastMessage = msg;
        if (!msg.key.fromMe) chat.unreadCount = (chat.unreadCount ?? 0) + 1;
      }
      saveChatToDB(sessionId, chatId, chat.name, msg, chat.unreadCount);
    }
  });
}

export async function stopSession(sessionId: string): Promise<void> {
  // Mark as permanently stopped so reconnect logic never fires
  stoppedSessions.add(sessionId);
  reconnectAttempts.delete(sessionId);

  const session = activeSessions.get(sessionId);
  if (session) {
    if (session.watchdogTimer) {
      clearInterval(session.watchdogTimer);
      session.watchdogTimer = null;
    }
    try { await session.socket.logout(); } catch { /* ignore */ }
    try { session.socket.end(undefined); } catch { /* ignore */ }
    activeSessions.delete(sessionId);
  }

  const sessionDir = getSessionDir(sessionId);
  if (fs.existsSync(sessionDir)) fs.rmSync(sessionDir, { recursive: true, force: true });

  await db.delete(chatsTable).where(eq(chatsTable.sessionId, sessionId)).catch(() => {});
  await db.delete(messagesTable).where(eq(messagesTable.sessionId, sessionId)).catch(() => {});
}

export function getSessionStatus(sessionId: string): {
  status: "pending" | "connected" | "disconnected";
  qrCode: string | null;
  pairingCode: string | null;
  phone: string | null;
} {
  const session = activeSessions.get(sessionId);
  if (!session) return { status: "disconnected", qrCode: null, pairingCode: null, phone: null };
  return {
    status: session.status,
    qrCode: session.qrCode,
    pairingCode: session.pairingCode,
    phone: session.phone,
  };
}

export async function requestPairingCode(
  sessionId: string,
  phoneNumber: string
): Promise<string | null> {
  const session = activeSessions.get(sessionId);
  if (!session) return null;
  try {
    const code = await session.socket.requestPairingCode(phoneNumber);
    const formatted = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
    session.pairingCode = formatted;
    return formatted;
  } catch (err) {
    logger.error({ err, sessionId }, "Failed to request pairing code");
    return null;
  }
}

// ── Contact name resolution ───────────────────────────────────────────────────

function resolveContactInfo(
  chatId: string,
  chatName: string | undefined | null,
  session: ActiveSession | null
): { name: string; phone: string | null } {
  const isGroup = chatId.endsWith("@g.us");
  const isLid = chatId.endsWith("@lid");

  if (isGroup) return { name: chatName ?? "Group", phone: null };

  let resolvedJid: string | null = null;
  if (isLid) {
    const lidVal = chatId.split(":")[0].split("@")[0];
    resolvedJid = session?.lidToJid.get(lidVal) ?? null;
  } else {
    resolvedJid = chatId;
  }

  const contact = session
    ? ((resolvedJid ? session.contacts.get(resolvedJid) : null) ??
       session.contacts.get(chatId) ??
       null)
    : null;

  const phone = resolvedJid
    ? resolvedJid.split(":")[0].split("@")[0]
    : isLid
    ? null
    : chatId.split("@")[0];

  const name =
    contact?.name ||
    contact?.verifiedName ||
    chatName ||
    contact?.notify ||
    phone ||
    chatId.split("@")[0];

  return { name, phone };
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function getChats(sessionId: string): Promise<ChatInfo[]> {
  const session = activeSessions.get(sessionId) ?? null;

  const dbChats = await db
    .select()
    .from(chatsTable)
    .where(eq(chatsTable.sessionId, sessionId));

  const resultMap = new Map<string, ChatInfo>();

  for (const dbChat of dbChats) {
    if (dbChat.chatId === "status@broadcast" || dbChat.chatId.endsWith("@broadcast")) continue;
    const { name, phone } = resolveContactInfo(dbChat.chatId, dbChat.name, session);
    resultMap.set(dbChat.chatId, {
      id: dbChat.chatId,
      name,
      phone,
      lastMessage: dbChat.lastMessage,
      lastMessageTime: dbChat.lastMessageTime?.toISOString() ?? null,
      unreadCount: 0,
      isGroup: dbChat.isGroup,
      profilePicture: null,
    });
  }

  if (session) {
    for (const [chatId, chat] of session.chats) {
      if (chatId === "status@broadcast" || chatId.endsWith("@broadcast")) continue;
      const { name, phone } = resolveContactInfo(chatId, chat.name, session);

      let lastMessage: string | null = null;
      let lastMessageTime: string | null = null;

      if (chat.lastMessage) {
        lastMessage = extractMessageText(chat.lastMessage);
        lastMessageTime = chat.lastMessage.messageTimestamp
          ? new Date(Number(chat.lastMessage.messageTimestamp) * 1000).toISOString()
          : null;
      } else {
        const dbEntry = resultMap.get(chatId);
        if (dbEntry) {
          lastMessage = dbEntry.lastMessage;
          lastMessageTime = dbEntry.lastMessageTime;
        }
      }

      resultMap.set(chatId, {
        id: chatId,
        name,
        phone,
        lastMessage,
        lastMessageTime,
        unreadCount: chat.unreadCount ?? 0,
        isGroup: chatId.endsWith("@g.us"),
        profilePicture: null,
      });
    }
  }

  return Array.from(resultMap.values()).sort((a, b) => {
    if (!a.lastMessageTime && !b.lastMessageTime) return 0;
    if (!a.lastMessageTime) return 1;
    if (!b.lastMessageTime) return -1;
    return new Date(b.lastMessageTime).getTime() - new Date(a.lastMessageTime).getTime();
  });
}

export async function getMessages(
  sessionId: string,
  chatId: string,
  limit = 50,
  before?: string
): Promise<MessageInfo[]> {
  const conditions: Parameters<typeof and>[0][] = [
    eq(messagesTable.sessionId, sessionId),
    eq(messagesTable.chatId, chatId),
  ];

  if (before) {
    const [pivot] = await db
      .select({ ts: messagesTable.timestamp })
      .from(messagesTable)
      .where(
        and(
          eq(messagesTable.sessionId, sessionId),
          eq(messagesTable.messageId, before)
        )
      )
      .limit(1);
    if (pivot) conditions.push(lt(messagesTable.timestamp, pivot.ts));
  }

  const rows = await db
    .select()
    .from(messagesTable)
    .where(and(...conditions))
    .orderBy(desc(messagesTable.timestamp))
    .limit(limit);

  return rows.reverse().map((m) => ({
    id: m.messageId,
    body: m.body,
    fromMe: m.fromMe,
    timestamp: m.timestamp,
    senderName: m.senderName,
    type: m.type as MessageInfo["type"],
  }));
}

export async function sendMessage(
  sessionId: string,
  chatId: string,
  text: string
): Promise<MessageInfo | null> {
  const session = activeSessions.get(sessionId);
  if (!session || session.status !== "connected") return null;

  const sent = await session.socket.sendMessage(chatId, { text });
  if (!sent) return null;

  if (sent.key.id) {
    saveMessageToDB(sessionId, chatId, sent);
    saveChatToDB(sessionId, chatId, undefined, sent, 0);
  }

  return {
    id: sent.key.id || "",
    body: text,
    fromMe: true,
    timestamp: Number(sent.messageTimestamp) || Math.floor(Date.now() / 1000),
    senderName: null,
    type: "text",
  };
}

export async function getStatuses(
  sessionId: string,
  fromMe?: boolean
): Promise<StatusInfo[]> {
  const session = activeSessions.get(sessionId);
  if (!session) return [];

  const statusMsgs = session.messages.get("status@broadcast") ?? [];
  const filtered =
    fromMe !== undefined
      ? statusMsgs.filter((m) => (m.key.fromMe ?? false) === fromMe)
      : statusMsgs.filter((m) => !m.key.fromMe);

  const byParticipant = new Map<string, proto.IWebMessageInfo[]>();
  for (const msg of filtered) {
    const participant = msg.key.participant || msg.key.remoteJid || "";
    if (!participant) continue;
    const arr = byParticipant.get(participant) ?? [];
    arr.push(msg);
    byParticipant.set(participant, arr);
  }

  const result: StatusInfo[] = [];
  for (const [participant, msgs] of byParticipant) {
    msgs.sort((a, b) => Number(a.messageTimestamp) - Number(b.messageTimestamp));
    for (const msg of msgs) {
      result.push({
        id: msg.key.id || "",
        messageId: msg.key.id || "",
        participantJid: participant,
        participantName: msg.pushName || null,
        type: getMessageType(msg),
        body: extractMessageText(msg),
        timestamp: Number(msg.messageTimestamp) || 0,
      });
    }
  }

  const latestByParticipant = new Map<string, number>();
  for (const s of result) {
    const cur = latestByParticipant.get(s.participantJid) ?? 0;
    if (s.timestamp > cur) latestByParticipant.set(s.participantJid, s.timestamp);
  }
  result.sort(
    (a, b) =>
      (latestByParticipant.get(b.participantJid) ?? 0) -
      (latestByParticipant.get(a.participantJid) ?? 0)
  );
  return result;
}

export async function downloadMedia(
  sessionId: string,
  chatId: string,
  messageId: string
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const session = activeSessions.get(sessionId);
  if (!session) return null;

  const msgs = session.messages.get(chatId) ?? [];
  const msg = msgs.find((m) => m.key.id === messageId);
  if (!msg || !msg.message) return null;

  const message = msg.message;
  let mimeType = "application/octet-stream";

  if (message.imageMessage) mimeType = message.imageMessage.mimetype ?? "image/jpeg";
  else if (message.videoMessage) mimeType = message.videoMessage.mimetype ?? "video/mp4";
  else if (message.audioMessage) mimeType = message.audioMessage.mimetype ?? "audio/ogg";
  else if (message.documentMessage) mimeType = message.documentMessage.mimetype ?? "application/octet-stream";
  else if (message.stickerMessage) mimeType = message.stickerMessage.mimetype ?? "image/webp";
  else return null;

  try {
    const stream = await downloadMediaMessage(msg, "buffer", {});
    return { buffer: stream as Buffer, mimeType };
  } catch (err) {
    logger.error({ err, sessionId, chatId, messageId }, "Failed to download media");
    return null;
  }
}

/**
 * Manually trigger a reconnect for a session that is currently disconnected.
 * Clears the stoppedSessions guard so it can reconnect, then calls startSession.
 */
export async function reconnectSession(sessionId: string): Promise<void> {
  // Remove from stopped set so reconnect logic can fire
  stoppedSessions.delete(sessionId);
  // Reset backoff so the first attempt is fast
  reconnectAttempts.delete(sessionId);

  await db
    .update(sessionsTable)
    .set({ status: "pending", updatedAt: new Date() })
    .where(eq(sessionsTable.id, sessionId))
    .catch(() => {});

  await startSession(sessionId);
}

export async function restoreAllSessions(): Promise<void> {
  try {
    const sessions = await db.select().from(sessionsTable);
    for (const session of sessions) {
      const sessionDir = getSessionDir(session.id);
      const hasAuthFiles =
        fs.existsSync(sessionDir) &&
        fs.readdirSync(sessionDir).filter((f) => !f.startsWith(".")).length > 0;

      const shouldRestore =
        session.status === "connected" ||
        session.status === "pending" ||
        (session.status === "disconnected" && hasAuthFiles);

      if (shouldRestore) {
        await db
          .update(sessionsTable)
          .set({ status: "pending", updatedAt: new Date() })
          .where(eq(sessionsTable.id, session.id))
          .catch(() => {});

        await startSession(session.id).catch((err) => {
          logger.error({ err, sessionId: session.id }, "Failed to restore session");
        });
      }
    }
  } catch (err) {
    logger.error({ err }, "Failed to restore sessions");
  }
}
