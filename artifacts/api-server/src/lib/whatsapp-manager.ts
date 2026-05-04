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

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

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
  // In-memory messages are still kept for media download access (raw proto objects)
  messages: Map<string, proto.IWebMessageInfo[]>;
  // contacts keyed by their JID (e.g. "1234@s.whatsapp.net")
  contacts: Map<string, Contact>;
  // LID value → phone JID  (e.g. "88253541658830" → "1234@s.whatsapp.net")
  lidToJid: Map<string, string>;
}

const activeSessions = new Map<string, ActiveSession>();

function getSessionDir(sessionId: string): string {
  return path.join(SESSIONS_DIR, sessionId);
}

// ── DB helpers (fire-and-forget, never block event handlers) ─────────────────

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
        // Only overwrite name if we have a better one
        name: sql`COALESCE(EXCLUDED.name, ${chatsTable.name})`,
        // Only overwrite lastMessage if we have a newer one
        lastMessage: sql`COALESCE(EXCLUDED.last_message, ${chatsTable.lastMessage})`,
        lastMessageTime: sql`COALESCE(EXCLUDED.last_message_time, ${chatsTable.lastMessageTime})`,
        unreadCount: sql`EXCLUDED.unread_count`,
        updatedAt: sql`EXCLUDED.updated_at`,
      },
    })
    .catch((err) => logger.error({ err }, "Failed to save chat to DB"));
}

// ── Session lifecycle ─────────────────────────────────────────────────────────

export async function startSession(sessionId: string): Promise<void> {
  const sessionDir = getSessionDir(sessionId);
  if (!fs.existsSync(sessionDir)) {
    fs.mkdirSync(sessionDir, { recursive: true });
  }

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const { version } = await fetchLatestBaileysVersion();

  const baileysLogger = logger.child({ sessionId, level: "silent" });

  const socket = makeWASocket({
    version,
    auth: state,
    logger: baileysLogger,
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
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
  };

  activeSessions.set(sessionId, session);

  socket.ev.on("creds.update", saveCreds);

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

    if (connection === "close") {
      const shouldReconnect =
        (lastDisconnect?.error as Boom)?.output?.statusCode !== DisconnectReason.loggedOut;

      session.status = "disconnected";
      session.qrCode = null;
      await db
        .update(sessionsTable)
        .set({ status: "disconnected", qrCode: null, updatedAt: new Date() })
        .where(eq(sessionsTable.id, sessionId));

      activeSessions.delete(sessionId);

      if (shouldReconnect) {
        setTimeout(() => startSession(sessionId), 5000);
      }
    } else if (connection === "open") {
      session.status = "connected";
      session.qrCode = null;
      const phone = socket.user?.id?.split(":")[0] || null;
      session.phone = phone;

      await db
        .update(sessionsTable)
        .set({ status: "connected", phone, qrCode: null, updatedAt: new Date() })
        .where(eq(sessionsTable.id, sessionId));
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
    for (const update of updates) {
      const existing = session.contacts.get(update.id) ?? ({ id: update.id } as Contact);
      upsertContact({ ...existing, ...update } as Contact);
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
      // Persist to DB so all chats are visible even without messages
      saveChatToDB(sessionId, chat.id, chat.name ?? null, null, chat.unreadCount ?? 0);
    }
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

  // ── Message events ──────────────────────────────────────────────────────────
  socket.ev.on("messages.set", ({ messages: msgs }) => {
    for (const msg of msgs) {
      const chatId = msg.key.remoteJid;
      if (!chatId) continue;

      // Keep raw proto in memory for media downloads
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

      // Keep raw proto in memory for media downloads
      const existing = session.messages.get(chatId) ?? [];
      existing.push(msg);
      session.messages.set(chatId, existing);

      // Persist message to DB
      saveMessageToDB(sessionId, chatId, msg);

      // status@broadcast — tracked in messages only, no chat entry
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
        chat = {
          id: chatId,
          name,
          unreadCount: msg.key.fromMe ? 0 : 1,
          lastMessage: msg,
        };
        session.chats.set(chatId, chat);
      } else {
        if (!msg.key.fromMe && msg.pushName && !chat.name) {
          chat.name = msg.pushName;
        }
        chat.lastMessage = msg;
        if (!msg.key.fromMe) {
          chat.unreadCount = (chat.unreadCount ?? 0) + 1;
        }
      }

      // Persist chat metadata to DB
      saveChatToDB(sessionId, chatId, chat.name, msg, chat.unreadCount);
    }
  });
}

export async function stopSession(sessionId: string): Promise<void> {
  const session = activeSessions.get(sessionId);
  if (session) {
    try { await session.socket.logout(); } catch { /* ignore */ }
    try { session.socket.end(undefined); } catch { /* ignore */ }
    activeSessions.delete(sessionId);
  }

  const sessionDir = getSessionDir(sessionId);
  if (fs.existsSync(sessionDir)) {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }

  // Clean up DB records for this session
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
  if (!session) {
    return { status: "disconnected", qrCode: null, pairingCode: null, phone: null };
  }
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

  if (isGroup) {
    return { name: chatName ?? "Group", phone: null };
  }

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

  // Read all persisted chats for this session from DB
  const dbChats = await db
    .select()
    .from(chatsTable)
    .where(eq(chatsTable.sessionId, sessionId));

  const resultMap = new Map<string, ChatInfo>();

  // 1. Start from DB chats — these cover ALL historical contacts
  for (const dbChat of dbChats) {
    if (dbChat.chatId === "status@broadcast" || dbChat.chatId.endsWith("@broadcast")) continue;

    const { name, phone } = resolveContactInfo(dbChat.chatId, dbChat.name, session);
    resultMap.set(dbChat.chatId, {
      id: dbChat.chatId,
      name,
      phone,
      lastMessage: dbChat.lastMessage,
      lastMessageTime: dbChat.lastMessageTime?.toISOString() ?? null,
      unreadCount: 0,  // Will be overwritten from in-memory if active
      isGroup: dbChat.isGroup,
      profilePicture: null,
    });
  }

  // 2. Overlay in-memory chats — live unreadCount, newest lastMessage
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
        // Fall back to DB value if in-memory has no lastMessage yet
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

  const chats = Array.from(resultMap.values());

  return chats.sort((a, b) => {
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
  // Build conditions
  const conditions: Parameters<typeof and>[0][] = [
    eq(messagesTable.sessionId, sessionId),
    eq(messagesTable.chatId, chatId),
  ];

  if (before) {
    // Find the timestamp of the "before" message to enable cursor pagination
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

    if (pivot) {
      conditions.push(lt(messagesTable.timestamp, pivot.ts));
    }
  }

  const rows = await db
    .select()
    .from(messagesTable)
    .where(and(...conditions))
    .orderBy(desc(messagesTable.timestamp))
    .limit(limit);

  // Return in chronological order (oldest first = top of screen)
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

  const info: MessageInfo = {
    id: sent.key.id || "",
    body: text,
    fromMe: true,
    timestamp: Number(sent.messageTimestamp) || Math.floor(Date.now() / 1000),
    senderName: null,
    type: "text",
  };

  // Persist the sent message immediately
  if (sent.key.id) {
    saveMessageToDB(sessionId, chatId, sent);
    saveChatToDB(sessionId, chatId, undefined, sent, 0);
  }

  return info;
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

export async function restoreAllSessions(): Promise<void> {
  try {
    const sessions = await db.select().from(sessionsTable);
    for (const session of sessions) {
      if (session.status === "connected" || session.status === "pending") {
        await startSession(session.id).catch((err) => {
          logger.error({ err, sessionId: session.id }, "Failed to restore session");
        });
      }
    }
  } catch (err) {
    logger.error({ err }, "Failed to restore sessions");
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function extractMessageText(msg: proto.IWebMessageInfo): string {
  const message = msg.message;
  if (!message) return "";
  if (message.conversation) return message.conversation;
  if (message.extendedTextMessage?.text) return message.extendedTextMessage.text;
  if (message.imageMessage?.caption) return "[Image] " + message.imageMessage.caption;
  if (message.imageMessage) return "[Image]";
  if (message.videoMessage?.caption) return "[Video] " + message.videoMessage.caption;
  if (message.videoMessage) return "[Video]";
  if (message.audioMessage) return "[Audio]";
  if (message.documentMessage) return "[Document] " + (message.documentMessage.fileName || "");
  if (message.stickerMessage) return "[Sticker]";
  return "[Message]";
}

function getMessageType(msg: proto.IWebMessageInfo): MessageInfo["type"] {
  const message = msg.message;
  if (!message) return "other";
  if (message.conversation || message.extendedTextMessage) return "text";
  if (message.imageMessage) return "image";
  if (message.videoMessage) return "video";
  if (message.audioMessage) return "audio";
  if (message.documentMessage) return "document";
  if (message.stickerMessage) return "sticker";
  return "other";
}
