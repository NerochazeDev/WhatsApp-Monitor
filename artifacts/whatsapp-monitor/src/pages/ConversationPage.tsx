import { useState, useEffect, useRef } from "react";
import { useParams, Link } from "wouter";
import { useListMessages, useSendMessage, useListChats, getListMessagesQueryKey } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Loader2, Send, Phone, Video, Play, Pause, FileText } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";

function MediaImage({ sessionId, chatId, messageId, caption }: { sessionId: string; chatId: string; messageId: string; caption?: string }) {
  const src = `/api/sessions/${encodeURIComponent(sessionId)}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/media`;
  return (
    <div className="flex flex-col gap-1">
      <img
        src={src}
        alt={caption || "Image"}
        className="rounded-lg max-w-[220px] max-h-[220px] object-cover cursor-pointer"
        loading="lazy"
        onError={(e) => {
          (e.currentTarget as HTMLImageElement).style.display = "none";
        }}
      />
      {caption && <span className="text-[14px] leading-snug break-words">{caption}</span>}
    </div>
  );
}

function AudioPlayer({ sessionId, chatId, messageId }: { sessionId: string; chatId: string; messageId: string }) {
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [duration, setDuration] = useState(0);
  const audioRef = useRef<HTMLAudioElement>(null);
  const src = `/api/sessions/${encodeURIComponent(sessionId)}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/media`;

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) {
      audio.pause();
    } else {
      audio.play().catch(() => {});
    }
  };

  const formatTime = (s: number) => {
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${sec.toString().padStart(2, "0")}`;
  };

  return (
    <div className="flex items-center gap-2 min-w-[180px]">
      <audio
        ref={audioRef}
        src={src}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setProgress(0); }}
        onTimeUpdate={() => {
          const audio = audioRef.current;
          if (audio && audio.duration) setProgress(audio.currentTime / audio.duration);
        }}
        onLoadedMetadata={() => {
          if (audioRef.current) setDuration(audioRef.current.duration);
        }}
      />
      <button
        onClick={togglePlay}
        className="w-9 h-9 rounded-full bg-white/20 flex items-center justify-center shrink-0 hover:bg-white/30 transition-colors"
      >
        {playing ? <Pause className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current ml-0.5" />}
      </button>
      <div className="flex-1 flex flex-col gap-1">
        <div className="h-1 bg-white/20 rounded-full overflow-hidden">
          <div
            className="h-full bg-white/80 rounded-full transition-all"
            style={{ width: `${progress * 100}%` }}
          />
        </div>
        <span className="text-[11px] text-current/60">
          {duration > 0 ? formatTime(duration * progress) + " / " + formatTime(duration) : "Audio"}
        </span>
      </div>
    </div>
  );
}

export default function ConversationPage() {
  const { sessionId, chatId: rawChatId } = useParams<{ sessionId: string; chatId: string }>();
  const chatId = rawChatId ? decodeURIComponent(rawChatId) : rawChatId;
  const [newMessage, setNewMessage] = useState("");
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();

  const { data: chats = [] } = useListChats(sessionId, {
    query: { enabled: !!sessionId }
  });

  const chat = chats.find((c) => c.id === chatId);
  const chatName = chat?.name || (chatId ? chatId.split("@")[0] : "Chat");

  const { data: messages = [], isLoading } = useListMessages(
    sessionId,
    chatId,
    { limit: 50 },
    {
      query: {
        enabled: !!(sessionId && chatId),
        refetchInterval: 3000,
        queryKey: getListMessagesQueryKey(sessionId, chatId, { limit: 50 }),
      }
    }
  );

  const sendMessage = useSendMessage();

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newMessage.trim() || !sessionId || !chatId) return;
    const text = newMessage;
    setNewMessage("");
    sendMessage.mutate(
      { sessionId, chatId, data: { message: text } },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getListMessagesQueryKey(sessionId, chatId, { limit: 50 }) });
        }
      }
    );
  };

  const formatTime = (timestamp: number) =>
    new Date(timestamp * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  const chatListLink = `/sessions/${encodeURIComponent(sessionId)}`;

  return (
    <div className="flex flex-col h-full bg-background relative overflow-hidden">
      {/* Header */}
      <header className="px-3 py-2 border-b border-border bg-card/95 backdrop-blur-md sticky top-0 z-10 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Link href={chatListLink} className="text-primary hover:text-primary/80 transition-colors p-1.5 -ml-1.5 rounded-full hover:bg-primary/10">
            <ArrowLeft className="w-5 h-5" />
          </Link>
          <div className="flex items-center gap-3">
            <Avatar className="w-9 h-9 border border-border">
              <AvatarImage src={chat?.profilePicture || undefined} />
              <AvatarFallback className="bg-secondary text-muted-foreground text-sm">
                {chatName?.[0]?.toUpperCase() || "?"}
              </AvatarFallback>
            </Avatar>
            <div className="flex flex-col">
              <span className="font-semibold text-foreground text-[15px] leading-tight truncate max-w-[160px]">
                {chatName}
              </span>
              {chat?.phone && (
                <span className="text-xs text-muted-foreground truncate max-w-[160px]">
                  {chat.phone}
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="icon" className="text-primary hover:bg-primary/10 rounded-full w-9 h-9">
            <Video className="w-5 h-5" />
          </Button>
          <Button variant="ghost" size="icon" className="text-primary hover:bg-primary/10 rounded-full w-9 h-9">
            <Phone className="w-5 h-5" />
          </Button>
        </div>
      </header>

      {/* Messages */}
      <main className="flex-1 overflow-y-auto p-3 bg-[#0B141A]">
        {isLoading ? (
          <div className="flex justify-center items-center h-full">
            <Loader2 className="w-6 h-6 animate-spin text-primary" />
          </div>
        ) : messages.length === 0 ? (
          <div className="flex justify-center items-center h-full">
            <span className="bg-[#182229] text-[#8696A0] text-xs px-4 py-2 rounded-lg">
              No messages yet
            </span>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5 pb-2">
            {/* Render messages in chronological order — oldest first, newest at bottom */}
            {messages.map((msg, idx) => {
              const prevMsg = messages[idx - 1];
              const showSender =
                chat?.isGroup && !msg.fromMe &&
                (!prevMsg || prevMsg.senderName !== msg.senderName || prevMsg.fromMe);

              const isCaption =
                (msg.type === "image" || msg.type === "video") &&
                msg.body.startsWith("[Image]") || msg.body.startsWith("[Video]");

              const caption = msg.body.replace(/^\[(Image|Video)\]\s*/, "").trim();

              return (
                <div
                  key={msg.id || idx}
                  className={`flex ${msg.fromMe ? "justify-end" : "justify-start"}`}
                >
                  <div className={`max-w-[80%] flex flex-col ${msg.fromMe ? "items-end" : "items-start"}`}>
                    <div
                      className={`relative rounded-xl px-3 py-2 shadow-sm ${
                        msg.fromMe
                          ? "bg-[#005C4B] text-[#E9EDEF] rounded-tr-sm"
                          : "bg-[#202C33] text-[#E9EDEF] rounded-tl-sm"
                      }`}
                    >
                      {showSender && msg.senderName && (
                        <div className="text-[13px] font-semibold text-[#00A884] mb-1">
                          {msg.senderName}
                        </div>
                      )}

                      {/* Image */}
                      {msg.type === "image" && (
                        <MediaImage
                          sessionId={sessionId}
                          chatId={chatId}
                          messageId={msg.id}
                          caption={caption || undefined}
                        />
                      )}

                      {/* Audio */}
                      {msg.type === "audio" && (
                        <AudioPlayer sessionId={sessionId} chatId={chatId} messageId={msg.id} />
                      )}

                      {/* Document */}
                      {msg.type === "document" && (
                        <a
                          href={`/api/sessions/${encodeURIComponent(sessionId)}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msg.id)}/media`}
                          target="_blank"
                          rel="noreferrer"
                          className="flex items-center gap-2 text-sm underline-offset-2 hover:underline"
                        >
                          <FileText className="w-4 h-4 shrink-0" />
                          <span className="truncate max-w-[160px]">
                            {caption || "Document"}
                          </span>
                        </a>
                      )}

                      {/* Sticker */}
                      {msg.type === "sticker" && (
                        <img
                          src={`/api/sessions/${encodeURIComponent(sessionId)}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msg.id)}/media`}
                          alt="Sticker"
                          className="w-20 h-20 object-contain"
                        />
                      )}

                      {/* Plain text — also show for video caption, other types */}
                      {msg.type !== "image" && msg.type !== "audio" && msg.type !== "document" && msg.type !== "sticker" && (
                        <div className="text-[15px] leading-snug break-words whitespace-pre-wrap">
                          {msg.body}
                        </div>
                      )}

                      {/* Timestamp */}
                      <div className={`text-[11px] mt-1 flex items-center justify-end gap-1 ${
                        msg.fromMe ? "text-[#85BDB3]" : "text-[#8696A0]"
                      }`}>
                        {formatTime(msg.timestamp)}
                        {msg.fromMe && (
                          <svg viewBox="0 0 16 11" width="14" height="11" className="fill-[#53BDEB] shrink-0">
                            <path d="M11.8 1L10.4 2.4L14 6L11.8 8.2L13.2 9.6L16.8 6L11.8 1ZM7.8 1L6.4 2.4L10 6L7.8 8.2L9.2 9.6L12.8 6L7.8 1ZM4.2 9.6L0.6 6L2.8 3.8L4.2 5.2L7.8 1.6L9.2 3L4.2 9.6Z" />
                          </svg>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
            <div ref={messagesEndRef} />
          </div>
        )}
      </main>

      {/* Input */}
      <div className="px-2 py-2 border-t border-border bg-card flex items-end gap-2">
        <form onSubmit={handleSend} className="flex-1 flex items-end bg-[#1F2C34] rounded-2xl border border-border/30 overflow-hidden px-3">
          <textarea
            value={newMessage}
            onChange={(e) => setNewMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSend(e as unknown as React.FormEvent);
              }
            }}
            placeholder="Message"
            className="flex-1 bg-transparent text-[#E9EDEF] placeholder:text-[#8696A0] outline-none py-2.5 resize-none min-h-[40px] max-h-[120px] text-[15px]"
            rows={1}
            style={{
              height: newMessage
                ? `${Math.min(120, Math.max(40, newMessage.split("\n").length * 22 + 18))}px`
                : "40px",
            }}
          />
        </form>
        <Button
          onClick={handleSend}
          size="icon"
          disabled={sendMessage.isPending || !newMessage.trim()}
          className="bg-primary hover:bg-primary/90 text-primary-foreground rounded-full shrink-0 w-10 h-10"
        >
          {sendMessage.isPending ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Send className="w-4 h-4 ml-0.5" />
          )}
        </Button>
      </div>
    </div>
  );
}
