import React from "react";
import { useParams, Link, useLocation } from "wouter";
import { useListChats, useGetSession } from "@workspace/api-client-react";
import { ArrowLeft, Search, Loader2, MessageSquare, Users } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";

export default function ChatsPage() {
  const { sessionId } = useParams<{ sessionId: string }>();
  const [, setLocation] = useLocation();

  const { data: session } = useGetSession(sessionId, {
    query: { enabled: !!sessionId }
  });

  const { data: chats = [], isLoading } = useListChats(sessionId, {
    query: {
      enabled: !!sessionId,
      refetchInterval: 5000,
    }
  });

  const formatTime = (timeStr: string | null) => {
    if (!timeStr) return "";
    const date = new Date(timeStr);
    const today = new Date();
    
    if (date.toDateString() === today.toDateString()) {
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    
    today.setDate(today.getDate() - 1);
    if (date.toDateString() === today.toDateString()) {
      return "Yesterday";
    }
    
    return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  };

  return (
    <div className="flex flex-col h-full bg-background relative">
      <header className="px-4 py-3 border-b border-border bg-card sticky top-0 z-10">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-3">
            <Link href="/" className="text-primary hover:text-primary/80 transition-colors p-1 -ml-1 rounded-full hover:bg-primary/10">
              <ArrowLeft className="w-6 h-6" />
            </Link>
            <h1 className="text-xl font-bold text-foreground">Chats</h1>
          </div>
        </div>
        
        <div className="relative">
          <Search className="w-5 h-5 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input 
            type="text" 
            placeholder="Search" 
            className="w-full bg-secondary/50 text-foreground rounded-xl py-2 pl-10 pr-4 outline-none placeholder:text-muted-foreground focus:bg-secondary focus:ring-1 focus:ring-primary transition-all"
          />
        </div>
      </header>

      <main className="flex-1 overflow-y-auto scrollbar-none">
        {isLoading ? (
          <div className="flex justify-center items-center h-32">
            <Loader2 className="w-6 h-6 animate-spin text-primary" />
          </div>
        ) : chats.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-64 text-center space-y-4">
            <div className="w-16 h-16 rounded-full bg-secondary flex items-center justify-center">
              <MessageSquare className="w-8 h-8 text-muted-foreground" />
            </div>
            <div className="space-y-1">
              <h2 className="text-lg font-semibold">No Chats Found</h2>
              <p className="text-sm text-muted-foreground max-w-[250px]">
                When you receive messages, they will appear here.
              </p>
            </div>
          </div>
        ) : (
          <div className="divide-y divide-border/50">
            {chats.map((chat) => (
              <Link 
                key={chat.id} 
                href={`/sessions/${sessionId}/chats/${chat.id}`}
                className="flex items-center gap-4 px-4 py-3 hover:bg-secondary/50 transition-colors active:bg-secondary cursor-pointer"
              >
                <Avatar className="w-12 h-12 border border-border">
                  <AvatarImage src={chat.profilePicture || undefined} />
                  <AvatarFallback className="bg-secondary text-muted-foreground">
                    {chat.isGroup ? <Users className="w-5 h-5" /> : (chat.name?.[0] || "?")}
                  </AvatarFallback>
                </Avatar>
                
                <div className="flex-1 min-w-0 flex flex-col justify-center">
                  <div className="flex items-center justify-between">
                    <h3 className="font-semibold text-foreground truncate max-w-[180px]">
                      {chat.name || chat.phone}
                    </h3>
                    <span className="text-xs text-muted-foreground flex-shrink-0">
                      {formatTime(chat.lastMessageTime)}
                    </span>
                  </div>
                  
                  <div className="flex items-center justify-between mt-0.5">
                    <p className="text-sm text-muted-foreground truncate pr-2 max-w-[220px]">
                      {chat.lastMessage || "No messages"}
                    </p>
                    {chat.unreadCount > 0 && (
                      <Badge className="bg-primary text-primary-foreground h-5 min-w-5 px-1.5 flex items-center justify-center rounded-full text-[10px] font-bold shrink-0 border-0">
                        {chat.unreadCount}
                      </Badge>
                    )}
                  </div>
                </div>
              </Link>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
