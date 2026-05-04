import { Router } from "express";
import { ListChatsParams, ListMessagesParams, ListMessagesQueryParams, SendMessageBody, SendMessageParams } from "@workspace/api-zod";
import { getChats, getMessages, sendMessage, downloadMedia, getStatuses } from "../lib/whatsapp-manager";

const router = Router();

router.get("/sessions/:sessionId/chats", async (req, res) => {
  const parsed = ListChatsParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid params" });
    return;
  }
  const { sessionId } = parsed.data;
  const chats = await getChats(sessionId);
  res.json(chats);
});

router.get("/sessions/:sessionId/chats/:chatId/messages", async (req, res) => {
  const parsedParams = ListMessagesParams.safeParse(req.params);
  if (!parsedParams.success) {
    res.status(400).json({ error: "Invalid params" });
    return;
  }
  const queryParsed = ListMessagesQueryParams.safeParse(req.query);
  const limit = queryParsed.success ? (queryParsed.data.limit ?? 50) : 50;
  const before = queryParsed.success ? queryParsed.data.before : undefined;

  const { sessionId, chatId } = parsedParams.data;
  const messages = await getMessages(sessionId, chatId, limit, before ?? undefined);
  res.json(messages);
});

router.post("/sessions/:sessionId/chats/:chatId/messages", async (req, res) => {
  const parsedParams = SendMessageParams.safeParse(req.params);
  if (!parsedParams.success) {
    res.status(400).json({ error: "Invalid params" });
    return;
  }
  const parsedBody = SendMessageBody.safeParse(req.body);
  if (!parsedBody.success) {
    res.status(400).json({ error: "Invalid request body" });
    return;
  }

  const { sessionId, chatId } = parsedParams.data;
  const { message } = parsedBody.data;

  const sent = await sendMessage(sessionId, chatId, message);
  if (!sent) {
    res.status(503).json({ error: "Session not connected" });
    return;
  }
  res.status(201).json(sent);
});

router.get("/sessions/:sessionId/statuses", async (req, res) => {
  const { sessionId } = req.params;
  const fromMeParam = req.query.fromMe;
  const fromMe =
    fromMeParam === "true" ? true : fromMeParam === "false" ? false : undefined;
  const statuses = await getStatuses(sessionId, fromMe);
  res.json(statuses);
});

router.get("/sessions/:sessionId/chats/:chatId/messages/:messageId/media", async (req, res) => {
  const { sessionId, chatId, messageId } = req.params;
  if (!sessionId || !chatId || !messageId) {
    res.status(400).json({ error: "Invalid params" });
    return;
  }

  const result = await downloadMedia(sessionId, chatId, messageId);
  if (!result) {
    res.status(404).json({ error: "Media not found" });
    return;
  }

  res.set("Content-Type", result.mimeType);
  res.set("Cache-Control", "public, max-age=86400");
  res.send(result.buffer);
});

export default router;
