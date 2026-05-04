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
import { sessionsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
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

  // ── Contact events ───────────────────────────────────────────────────────
  function upsertContact(c: Contact) {
    session.contacts.set(c.id, c);
    // Build LID → phone JID reverse index
    if (c.lid) {
      // c.lid is like "88253541658830:0@lid" or just the number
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
      const merged: Contact = { ...existing, ...update } as Contact;
      upsertContact(merged);
    }
  });

  socket.ev.on("chats.set", ({ chats }) => {
    for (const chat of chats) {
      session.chats.set(chat.id, {
        id: chat.id,
        name: chat.name,
        unreadCount: chat.unreadCount ?? 0,
        lastMessage: null,
      });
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
    }
  });

  socket.ev.on("messages.set", ({ messages: msgs }) => {
    for (const msg of msgs) {
      const chatId = msg.key.remoteJid;
      if (!chatId) continue;
      const existing = session.messages.get(chatId) ?? [];
      existing.push(msg);
      session.messages.set(chatId, existing);

      const chat = session.chats.get(chatId);
      if (chat) {
        chat.lastMessage = msg;
      }
    }
  });

  socket.ev.on("messages.upsert", ({ messages: msgs }) => {
    for (const msg of msgs) {
      const chatId = msg.key.remoteJid;
      if (!chatId) continue;

      const existing = session.messages.get(chatId) ?? [];
      existing.push(msg);
      session.messages.set(chatId, existing);

      // status@broadcast — tracked in messages only, not as a regular chat
      if (chatId === "status@broadcast") continue;

      let chat = session.chats.get(chatId);
      if (!chat) {
        const isGroup = chatId.endsWith("@g.us");
        // Only use pushName for the contact name on INCOMING messages.
        // For outgoing messages pushName is our own name — not useful as the chat title.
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
        // Update name from incoming messages if we don't have one yet
        if (!msg.key.fromMe && msg.pushName && !chat.name) {
          chat.name = msg.pushName;
        }
        chat.lastMessage = msg;
        if (!msg.key.fromMe) {
          chat.unreadCount = (chat.unreadCount ?? 0) + 1;
        }
      }
    }
  });
}

export async function stopSession(sessionId: string): Promise<void> {
  const session = activeSessions.get(sessionId);
  if (session) {
    try {
      await session.socket.logout();
    } catch {
      // ignore logout errors
    }
    try {
      session.socket.end(undefined);
    } catch {
      // ignore
    }
    activeSessions.delete(sessionId);
  }

  const sessionDir = getSessionDir(sessionId);
  if (fs.existsSync(sessionDir)) {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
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
    // requestPairingCode expects the number without + or country code prefix issues
    const code = await session.socket.requestPairingCode(phoneNumber);
    // Format as XXXX-XXXX for readability
    const formatted =
      code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
    session.pairingCode = formatted;
    return formatted;
  } catch (err) {
    logger.error({ err, sessionId }, "Failed to request pairing code");
    return null;
  }
}

/**
 * Resolve the best display name + phone number for a given JID,
 * consulting the contacts map (which holds your saved contact names).
 *
 * Priority for name:  saved contact name  >  chat.name  >  pushName  >  phone number
 * LID JIDs (@lid) are first resolved back to their phone JID via lidToJid.
 */
function resolveContactInfo(
  chatId: string,
  chatName: string | undefined,
  session: ActiveSession
): { name: string; phone: string | null } {
  const isGroup = chatId.endsWith("@g.us");
  const isLid = chatId.endsWith("@lid");

  if (isGroup) {
    return { name: chatName ?? "Group", phone: null };
  }

  // For LID-based JIDs, look up the real phone JID first
  let resolvedJid: string | null = null;
  if (isLid) {
    const lidVal = chatId.split(":")[0].split("@")[0];
    resolvedJid = session.lidToJid.get(lidVal) ?? null;
  } else {
    resolvedJid = chatId;
  }

  // Look up the contact record (preferring the phone JID, fallback to LID itself)
  const contact =
    (resolvedJid ? session.contacts.get(resolvedJid) : null) ??
    session.contacts.get(chatId) ??
    null;

  // Best display name: your saved name > chat name from WA > their push name > phone
  const phone = resolvedJid
    ? resolvedJid.split(":")[0].split("@")[0]
    : isLid
    ? null  // Can't derive phone from LID without the mapping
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

export async function getChats(sessionId: string): Promise<ChatInfo[]> {
  const session = activeSessions.get(sessionId);
  if (!session) return [];

  const chatInfos: ChatInfo[] = [];

  for (const [chatId, chat] of session.chats) {
    // Exclude WhatsApp internal/broadcast chats from the regular list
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
      const msgs = session.messages.get(chatId);
      if (msgs && msgs.length > 0) {
        const last = msgs[msgs.length - 1];
        lastMessage = extractMessageText(last);
        lastMessageTime = last.messageTimestamp
          ? new Date(Number(last.messageTimestamp) * 1000).toISOString()
          : null;
      }
    }

    chatInfos.push({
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

  return chatInfos.sort((a, b) => {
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
  const session = activeSessions.get(sessionId);
  if (!session) return [];

  let msgs = session.messages.get(chatId) ?? [];

  if (before) {
    const idx = msgs.findIndex((m) => m.key.id === before);
    if (idx > 0) {
      msgs = msgs.slice(0, idx);
    }
  }

  const slice = msgs.slice(-limit);

  return slice.map((msg) => ({
    id: msg.key.id || "",
    body: extractMessageText(msg),
    fromMe: msg.key.fromMe ?? false,
    timestamp: Number(msg.messageTimestamp) || 0,
    senderName: msg.pushName || null,
    type: getMessageType(msg),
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

  return {
    id: sent.key.id || "",
    body: text,
    fromMe: true,
    timestamp: Number(sent.messageTimestamp) || Math.floor(Date.now() / 1000),
    senderName: null,
    type: "text",
  };
}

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

export async function getStatuses(
  sessionId: string,
  fromMe?: boolean
): Promise<StatusInfo[]> {
  const session = activeSessions.get(sessionId);
  if (!session) return [];

  const statusMsgs = session.messages.get("status@broadcast") ?? [];

  const filtered = fromMe !== undefined
    ? statusMsgs.filter((m) => (m.key.fromMe ?? false) === fromMe)
    : statusMsgs.filter((m) => !m.key.fromMe);

  // Group by participant — keep all statuses per participant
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
    // Sort each participant's statuses oldest-first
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

  // Sort by latest status per participant (newest participant group first)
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
    const sessions = await db
      .select()
      .from(sessionsTable);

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
