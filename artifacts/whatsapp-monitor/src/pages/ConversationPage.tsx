import React, { useState, useEffect, useRef } from "react";
import { useParams, Link } from "wouter";
import { useListMessages, useSendMessage, useListChats } from "@workspace/api-client-react";
import { ArrowLeft, Loader2, Send, Phone, Video, MoreVertical, Image as ImageIcon } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";

export default function ConversationPage() {
  const { sessionId, chatId } = useParams<{ sessionId: string, chatId: string }>();
  const [newMessage, setNewMessage] = useState("");
  const messagesEndRef = useRef<HTMLDivElement>(null);
  
  const { data: chats = [] } = useListChats(sessionId, {
    query: { enabled: !!sessionId }
  });
  
  const chat = chats.find(c => c.id === chatId);

  const { data: messages = [], isLoading } = useListMessages(
    sessionId, 
    chatId, 
    { limit: 50 },
    {
      query: {
        enabled: !!(sessionId && chatId),
        refetchInterval: 3000,
      }
    }
  );

  const sendMessage = useSendMessage();

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  useEffect(() => {
    scrollToBottom();
  }, [messages]);

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newMessage.trim() || !sessionId || !chatId) return;

    const messageText = newMessage;
    setNewMessage("");

    sendMessage.mutate({
      sessionId,
      chatId,
      data: { message: messageText }
    });
  };

  const formatMessageTime = (timestamp: number) => {
    return new Date(timestamp * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };

  return (
    <div className="flex flex-col h-full bg-background relative overflow-hidden">
      {/* Header */}
      <header className="px-3 py-2 border-b border-border bg-card/95 backdrop-blur-md sticky top-0 z-10 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Link href={`/sessions/${sessionId}`} className="text-primary hover:text-primary/80 transition-colors p-1.5 -ml-1.5 rounded-full hover:bg-primary/10">
            <ArrowLeft className="w-5 h-5" />
          </Link>
          
          <div className="flex items-center gap-3 cursor-pointer">
            <Avatar className="w-10 h-10 border border-border">
              <AvatarImage src={chat?.profilePicture || undefined} />
              <AvatarFallback className="bg-secondary text-muted-foreground">
                {chat?.name?.[0] || "?"}
              </AvatarFallback>
            </Avatar>
            <div className="flex flex-col">
              <span className="font-semibold text-foreground text-[15px] leading-tight truncate max-w-[150px]">
                {chat?.name || chat?.phone || "Loading..."}
              </span>
              <span className="text-xs text-muted-foreground">
                tap here for info
              </span>
            </div>
          </div>
        </div>
        
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="icon" className="text-primary hover:text-primary hover:bg-primary/10 rounded-full w-9 h-9">
            <Video className="w-5 h-5" />
          </Button>
          <Button variant="ghost" size="icon" className="text-primary hover:text-primary hover:bg-primary/10 rounded-full w-9 h-9">
            <Phone className="w-5 h-5" />
          </Button>
        </div>
      </header>

      {/* Messages Area */}
      <main className="flex-1 overflow-y-auto p-4 scrollbar-none bg-[#0B141A]">
        {/* WhatsApp dark background pattern via CSS if desired, using solid dark for now */}
        
        {isLoading ? (
          <div className="flex justify-center items-center h-full">
            <Loader2 className="w-6 h-6 animate-spin text-primary" />
          </div>
        ) : (
          <div className="flex flex-col gap-2 pb-2">
            <div className="flex justify-center mb-4">
              <span className="bg-card text-muted-foreground text-xs px-3 py-1 rounded-lg border border-border/50 shadow-sm">
                Messages and calls are end-to-end encrypted.
              </span>
            </div>
            
            {messages.slice().reverse().map((msg, idx, arr) => {
              const showSender = chat?.isGroup && !msg.fromMe && (idx === 0 || arr[idx - 1].senderName !== msg.senderName);
              
              return (
                <div 
                  key={msg.id} 
                  className={`flex flex-col max-w-[85%] ${msg.fromMe ? "self-end" : "self-start"}`}
                >
                  <div 
                    className={`relative rounded-xl px-3 py-2 shadow-sm ${
                      msg.fromMe 
                        ? "bg-[#005C4B] text-[#E9EDEF] rounded-tr-sm" 
                        : "bg-[#202C33] text-[#E9EDEF] rounded-tl-sm"
                    }`}
                  >
                    {showSender && msg.senderName && (
                      <div className="text-[13px] font-semibold text-primary mb-0.5">
                        {msg.senderName}
                      </div>
                    )}
                    
                    {msg.type === "image" && (
                      <div className="flex items-center gap-2 text-sm italic mb-1 text-[#8696A0]">
                        <ImageIcon className="w-4 h-4" /> Photo
                      </div>
                    )}
                    
                    <div className="text-[15px] leading-snug break-words">
                      {msg.body}
                    </div>
                    
                    <div className={`text-[11px] mt-1 text-right flex items-center justify-end gap-1 ${
                      msg.fromMe ? "text-[#85BDB3]" : "text-[#8696A0]"
                    }`}>
                      {formatMessageTime(msg.timestamp)}
                      {msg.fromMe && (
                        <svg viewBox="0 0 16 11" width="16" height="11" className="fill-current text-[#53BDEB]">
                          <path d="M11.8 1L10.4 2.4L14 6L11.8 8.2L13.2 9.6L16.8 6L11.8 1ZM7.8 1L6.4 2.4L10 6L7.8 8.2L9.2 9.6L12.8 6L7.8 1ZM4.2 9.6L0.6 6L2.8 3.8L4.2 5.2L7.8 1.6L9.2 3L4.2 9.6Z"></path>
                        </svg>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
            <div ref={messagesEndRef} />
          </div>
        )}
      </main>

      {/* Input Area */}
      <div className="px-2 py-2 border-t border-border bg-card flex items-end gap-2 pb-safe">
        <Button variant="ghost" size="icon" className="text-muted-foreground hover:text-foreground shrink-0 rounded-full mb-0.5">
          <PlusIcon className="w-6 h-6" />
        </Button>
        
        <form onSubmit={handleSend} className="flex-1 flex items-end bg-secondary/50 rounded-2xl border border-border/50 overflow-hidden px-2">
          <textarea 
            value={newMessage}
            onChange={(e) => setNewMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSend(e);
              }
            }}
            placeholder="Message"
            className="flex-1 bg-transparent text-foreground placeholder:text-muted-foreground outline-none py-2.5 px-2 resize-none min-h-[40px] max-h-[120px] text-[15px]"
            rows={1}
            style={{ 
              height: newMessage ? `${Math.min(120, Math.max(40, newMessage.split('\n').length * 20 + 20))}px` : '40px' 
            }}
          />
        </form>
        
        {newMessage.trim() ? (
          <Button 
            onClick={handleSend}
            size="icon" 
            className="bg-primary hover:bg-primary/90 text-primary-foreground rounded-full shrink-0 w-10 h-10 mb-0.5"
          >
            <Send className="w-5 h-5 ml-0.5" />
          </Button>
        ) : (
          <Button variant="ghost" size="icon" className="text-muted-foreground hover:text-foreground shrink-0 rounded-full mb-0.5">
            <MicIcon className="w-5 h-5" />
          </Button>
        )}
      </div>
    </div>
  );
}

// Simple icons for the input area
function PlusIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M5 12h14" />
      <path d="M12 5v14" />
    </svg>
  );
}

function MicIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1="12" x2="12" y1="19" y2="22" />
    </svg>
  );
}
