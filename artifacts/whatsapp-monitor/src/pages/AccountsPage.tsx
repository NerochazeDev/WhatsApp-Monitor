import React, { useState } from "react";
import { useLocation, Link } from "wouter";
import { 
  useListSessions, 
  getListSessionsQueryKey,
  useCreateSession,
  useDeleteSession,
  useGetSessionQr
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2, Smartphone, Loader2, QrCode, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogDescription } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";

function QrScanner({ sessionId }: { sessionId: string }) {
  const { data: qrData, isLoading } = useGetSessionQr(sessionId, {
    query: {
      refetchInterval: 3000,
    }
  });

  if (isLoading || !qrData?.qrCode) {
    return (
      <div className="flex flex-col items-center justify-center py-8 space-y-4">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
        <p className="text-sm text-muted-foreground">Generating QR code...</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center space-y-6 py-4">
      <div className="bg-white p-4 rounded-xl">
        <img src={qrData.qrCode} alt="WhatsApp QR Code" className="w-64 h-64 object-contain" />
      </div>
      <div className="text-center space-y-2">
        <h3 className="font-semibold">Scan to connect</h3>
        <ol className="text-sm text-muted-foreground text-left list-decimal list-inside space-y-1">
          <li>Open WhatsApp on your phone</li>
          <li>Tap Menu or Settings and select Linked Devices</li>
          <li>Tap on Link a Device</li>
          <li>Point your phone to this screen to capture the code</li>
        </ol>
      </div>
    </div>
  );
}

export default function AccountsPage() {
  const [, setLocation] = useLocation();
  const queryClient = useQueryClient();
  const [newSessionName, setNewSessionName] = useState("");
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [selectedSessionIdForQr, setSelectedSessionIdForQr] = useState<string | null>(null);

  const { data: sessions = [], isLoading } = useListSessions({
    query: {
      refetchInterval: 3000,
    }
  });

  const createSession = useCreateSession();
  const deleteSession = useDeleteSession();

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSessionName.trim()) return;

    createSession.mutate(
      { data: { name: newSessionName } },
      {
        onSuccess: (session) => {
          setNewSessionName("");
          setIsDialogOpen(false);
          setSelectedSessionIdForQr(session.id);
          queryClient.invalidateQueries({ queryKey: getListSessionsQueryKey() });
        },
      }
    );
  };

  const handleDelete = (id: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (confirm("Are you sure you want to disconnect this account?")) {
      deleteSession.mutate(
        { sessionId: id },
        {
          onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: getListSessionsQueryKey() });
          }
        }
      );
    }
  };

  return (
    <div className="flex flex-col h-full bg-background relative">
      <header className="px-4 py-4 border-b border-border bg-card/80 backdrop-blur-md sticky top-0 z-10 flex items-center justify-between">
        <h1 className="text-xl font-bold text-foreground tracking-tight flex items-center gap-2">
          <Smartphone className="w-6 h-6 text-primary" />
          Linked Devices
        </h1>
        <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
          <DialogTrigger asChild>
            <Button size="icon" variant="ghost" className="rounded-full text-primary hover:text-primary/80 hover:bg-primary/10">
              <Plus className="w-5 h-5" />
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-md w-[90%] rounded-2xl mx-auto dark border-border bg-card">
            <DialogHeader>
              <DialogTitle>Link a Device</DialogTitle>
              <DialogDescription>
                Name this connection to identify it later.
              </DialogDescription>
            </DialogHeader>
            <form onSubmit={handleCreate} className="space-y-4 mt-4">
              <div className="space-y-2">
                <Label htmlFor="name">Connection Name</Label>
                <Input
                  id="name"
                  placeholder="e.g. Personal Phone"
                  value={newSessionName}
                  onChange={(e) => setNewSessionName(e.target.value)}
                  className="bg-background border-border focus-visible:ring-primary"
                />
              </div>
              <Button 
                type="submit" 
                className="w-full bg-primary text-primary-foreground hover:bg-primary/90"
                disabled={createSession.isPending || !newSessionName.trim()}
              >
                {createSession.isPending ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                Generate QR Code
              </Button>
            </form>
          </DialogContent>
        </Dialog>
      </header>

      <main className="flex-1 overflow-y-auto p-4 space-y-4 scrollbar-none">
        {isLoading ? (
          <div className="flex justify-center items-center h-40">
            <Loader2 className="w-8 h-8 animate-spin text-primary" />
          </div>
        ) : sessions.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-64 text-center space-y-4">
            <div className="w-16 h-16 rounded-full bg-secondary flex items-center justify-center">
              <Smartphone className="w-8 h-8 text-muted-foreground" />
            </div>
            <div className="space-y-1">
              <h2 className="text-lg font-semibold">No Linked Devices</h2>
              <p className="text-sm text-muted-foreground max-w-[250px]">
                Link a device to start monitoring your WhatsApp chats.
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider px-1">Your Accounts</h2>
            {sessions.map((session) => (
              <Link key={session.id} href={session.status === "connected" ? `/sessions/${session.id}` : '#'}>
                <div 
                  className="flex items-center justify-between p-4 rounded-2xl bg-card border border-border hover:bg-secondary/50 transition-colors active:scale-[0.98]"
                  onClick={(e) => {
                    if (session.status === "pending") {
                      e.preventDefault();
                      setSelectedSessionIdForQr(session.id);
                    }
                  }}
                >
                  <div className="flex items-center gap-4">
                    <div className="w-12 h-12 rounded-full bg-secondary flex items-center justify-center flex-shrink-0">
                      <Smartphone className="w-6 h-6 text-foreground" />
                    </div>
                    <div className="flex flex-col">
                      <span className="font-semibold text-foreground">{session.name}</span>
                      <span className="text-sm text-muted-foreground">
                        {session.phone || "Unknown Number"}
                      </span>
                      <div className="mt-1">
                        {session.status === "connected" && (
                          <Badge variant="default" className="bg-primary/20 text-primary hover:bg-primary/20 text-xs px-2 py-0 border-0">Connected</Badge>
                        )}
                        {session.status === "pending" && (
                          <Badge variant="outline" className="text-yellow-500 border-yellow-500/50 bg-yellow-500/10 text-xs px-2 py-0">Scan QR</Badge>
                        )}
                        {session.status === "disconnected" && (
                          <Badge variant="destructive" className="bg-destructive/20 text-destructive hover:bg-destructive/20 text-xs px-2 py-0 border-0">Disconnected</Badge>
                        )}
                      </div>
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={(e) => handleDelete(session.id, e)}
                    className="text-muted-foreground hover:text-destructive hover:bg-destructive/10 -mr-2"
                  >
                    <Trash2 className="w-5 h-5" />
                  </Button>
                </div>
              </Link>
            ))}
          </div>
        )}
      </main>

      <Dialog open={!!selectedSessionIdForQr} onOpenChange={(open) => !open && setSelectedSessionIdForQr(null)}>
        <DialogContent className="sm:max-w-md w-[90%] rounded-2xl mx-auto dark border-border bg-card">
          <DialogHeader>
            <DialogTitle>Link Device</DialogTitle>
          </DialogHeader>
          {selectedSessionIdForQr && <QrScanner sessionId={selectedSessionIdForQr} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}
