import React, { useState } from "react";
import { Link } from "wouter";
import {
  useListSessions,
  getListSessionsQueryKey,
  useCreateSession,
  useDeleteSession,
  useGetSessionQr,
} from "@workspace/api-client-react";
import { useQueryClient, useQuery } from "@tanstack/react-query";
import { Plus, Trash2, Smartphone, Loader2, QrCode, Hash, CheckCircle2, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";

// ── QR Scanner ───────────────────────────────────────────────────────────────
function QrScanner({ sessionId }: { sessionId: string }) {
  const { data: qrData, isLoading } = useGetSessionQr(sessionId, {
    query: { refetchInterval: 3000 },
  });

  if (isLoading || !qrData?.qrCode) {
    return (
      <div className="flex flex-col items-center justify-center py-10 gap-4">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
        <p className="text-sm text-muted-foreground">Generating QR code…</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center gap-5 py-3">
      <div className="bg-white p-4 rounded-2xl shadow-lg">
        <img src={qrData.qrCode} alt="WhatsApp QR Code" className="w-56 h-56 object-contain" />
      </div>
      <ol className="text-sm text-muted-foreground text-left list-decimal list-inside space-y-1.5 w-full">
        <li>Open WhatsApp on your phone</li>
        <li>Tap <strong className="text-foreground">Settings → Linked Devices</strong></li>
        <li>Tap <strong className="text-foreground">Link a Device</strong></li>
        <li>Point your phone camera at this QR code</li>
      </ol>
    </div>
  );
}

// ── Pairing Code Flow ────────────────────────────────────────────────────────
function PairingCodeLinker({ sessionId, onSuccess }: { sessionId: string; onSuccess: () => void }) {
  const [phoneNumber, setPhoneNumber] = useState("");
  const [code, setCode] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Poll session status so the dialog auto-closes when connected
  useQuery({
    queryKey: ["session-status-poll", sessionId],
    queryFn: async () => {
      const res = await fetch(`/api/sessions/${sessionId}`);
      return res.json() as Promise<{ status: string }>;
    },
    refetchInterval: 3000,
    enabled: !!code,
    select: (data) => {
      if (data.status === "connected") onSuccess();
      return data;
    },
  });

  const handleGetCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const cleaned = phoneNumber.replace(/\D/g, "");
      const res = await fetch(`/api/sessions/${sessionId}/pairing-code`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phoneNumber: cleaned }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to get pairing code");
      setCode(data.code);
    } catch (err: any) {
      setError(err.message || "Something went wrong");
    } finally {
      setLoading(false);
    }
  };

  const handleCopy = () => {
    if (code) {
      navigator.clipboard.writeText(code.replace("-", ""));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  if (code) {
    return (
      <div className="flex flex-col items-center gap-5 py-3">
        <div className="flex flex-col items-center gap-2">
          <p className="text-sm text-muted-foreground">Enter this code in WhatsApp</p>
          <div className="flex items-center gap-3">
            <span className="text-4xl font-mono font-bold tracking-widest text-foreground bg-secondary px-5 py-3 rounded-2xl border border-border">
              {code}
            </span>
            <Button variant="ghost" size="icon" onClick={handleCopy} className="text-muted-foreground hover:text-foreground">
              {copied ? <CheckCircle2 className="w-5 h-5 text-primary" /> : <Copy className="w-5 h-5" />}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">Code expires in a few minutes</p>
        </div>

        <div className="w-full space-y-2 border border-border rounded-xl p-4 bg-secondary/30">
          <p className="text-sm font-medium text-foreground">How to enter the code:</p>
          <ol className="text-sm text-muted-foreground list-decimal list-inside space-y-1.5">
            <li>Open WhatsApp on your phone</li>
            <li>Tap <strong className="text-foreground">Settings → Linked Devices</strong></li>
            <li>Tap <strong className="text-foreground">Link with phone number</strong></li>
            <li>Enter the code shown above</li>
          </ol>
        </div>

        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin" />
          Waiting for confirmation…
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={handleGetCode} className="flex flex-col gap-5 py-3">
      <div className="space-y-2">
        <Label htmlFor="phone">Your WhatsApp number</Label>
        <div className="relative">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">+</span>
          <Input
            id="phone"
            type="tel"
            placeholder="1 234 567 8900"
            value={phoneNumber}
            onChange={(e) => setPhoneNumber(e.target.value)}
            className="pl-7 bg-background border-border focus-visible:ring-primary"
          />
        </div>
        <p className="text-xs text-muted-foreground">
          Include country code — e.g. <span className="text-foreground font-mono">1 234 567 8900</span> for US
        </p>
      </div>

      {error && (
        <p className="text-sm text-destructive bg-destructive/10 rounded-lg px-3 py-2">{error}</p>
      )}

      <Button
        type="submit"
        className="w-full bg-primary text-primary-foreground hover:bg-primary/90"
        disabled={loading || phoneNumber.replace(/\D/g, "").length < 7}
      >
        {loading ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Hash className="w-4 h-4 mr-2" />}
        Get Pairing Code
      </Button>
    </form>
  );
}

// ── Main Page ─────────────────────────────────────────────────────────────────
type LinkMethod = "qr" | "phone";
type Step = "choose" | "linking";

export default function AccountsPage() {
  const queryClient = useQueryClient();

  // Step 1 state
  const [dialogOpen, setDialogOpen] = useState(false);
  const [sessionName, setSessionName] = useState("");
  const [linkMethod, setLinkMethod] = useState<LinkMethod>("qr");

  // Step 2 state
  const [linkingSessionId, setLinkingSessionId] = useState<string | null>(null);
  const [linkingMethod, setLinkingMethod] = useState<LinkMethod>("qr");
  const [linkingDialogOpen, setLinkingDialogOpen] = useState(false);

  const { data: sessions = [], isLoading } = useListSessions({
    query: { refetchInterval: 3000 },
  });

  const createSession = useCreateSession();
  const deleteSession = useDeleteSession();

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!sessionName.trim()) return;

    createSession.mutate(
      { data: { name: sessionName } },
      {
        onSuccess: (session) => {
          setSessionName("");
          setDialogOpen(false);
          setLinkingSessionId(session.id);
          setLinkingMethod(linkMethod);
          setLinkingDialogOpen(true);
          queryClient.invalidateQueries({ queryKey: getListSessionsQueryKey() });
        },
      }
    );
  };

  const handleLinked = () => {
    setLinkingDialogOpen(false);
    setLinkingSessionId(null);
    queryClient.invalidateQueries({ queryKey: getListSessionsQueryKey() });
  };

  const handleDelete = (id: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (confirm("Are you sure you want to disconnect this account?")) {
      deleteSession.mutate(
        { sessionId: id },
        { onSuccess: () => queryClient.invalidateQueries({ queryKey: getListSessionsQueryKey() }) }
      );
    }
  };

  const openLinkDialog = (sessionId: string) => {
    setLinkingSessionId(sessionId);
    setLinkingMethod("qr");
    setLinkingDialogOpen(true);
  };

  return (
    <div className="flex flex-col h-full bg-background relative">
      {/* Header */}
      <header className="px-4 py-4 border-b border-border bg-card/80 backdrop-blur-md sticky top-0 z-10 flex items-center justify-between">
        <h1 className="text-xl font-bold text-foreground tracking-tight flex items-center gap-2">
          <Smartphone className="w-6 h-6 text-primary" />
          Linked Devices
        </h1>
        <Button
          size="icon"
          variant="ghost"
          onClick={() => setDialogOpen(true)}
          className="rounded-full text-primary hover:text-primary/80 hover:bg-primary/10"
        >
          <Plus className="w-5 h-5" />
        </Button>
      </header>

      {/* Session list */}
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
            <Button
              onClick={() => setDialogOpen(true)}
              className="bg-primary text-primary-foreground hover:bg-primary/90"
            >
              <Plus className="w-4 h-4 mr-2" /> Link a Device
            </Button>
          </div>
        ) : (
          <div className="space-y-3">
            <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider px-1">
              Your Accounts
            </h2>
            {sessions.map((session) => (
              <Link
                key={session.id}
                href={session.status === "connected" ? `/sessions/${session.id}` : "#"}
              >
                <div
                  className="flex items-center justify-between p-4 rounded-2xl bg-card border border-border hover:bg-secondary/50 transition-colors active:scale-[0.98]"
                  onClick={(e) => {
                    if (session.status === "pending") {
                      e.preventDefault();
                      openLinkDialog(session.id);
                    }
                  }}
                >
                  <div className="flex items-center gap-4">
                    <div className="w-12 h-12 rounded-full bg-secondary flex items-center justify-center flex-shrink-0">
                      <Smartphone className="w-6 h-6 text-foreground" />
                    </div>
                    <div className="flex flex-col gap-0.5">
                      <span className="font-semibold text-foreground">{session.name}</span>
                      <span className="text-sm text-muted-foreground">
                        {session.phone ? `+${session.phone}` : "Not yet connected"}
                      </span>
                      <div className="mt-0.5">
                        {session.status === "connected" && (
                          <Badge className="bg-primary/20 text-primary hover:bg-primary/20 text-xs px-2 py-0 border-0">
                            Connected
                          </Badge>
                        )}
                        {session.status === "pending" && (
                          <Badge className="text-yellow-500 border-yellow-500/50 bg-yellow-500/10 text-xs px-2 py-0" variant="outline">
                            Tap to link
                          </Badge>
                        )}
                        {session.status === "disconnected" && (
                          <Badge className="bg-destructive/20 text-destructive hover:bg-destructive/20 text-xs px-2 py-0 border-0" variant="destructive">
                            Disconnected
                          </Badge>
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

      {/* ── Step 1: Name + Method choice ── */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-sm w-[92%] rounded-2xl mx-auto dark border-border bg-card">
          <DialogHeader>
            <DialogTitle>Link a Device</DialogTitle>
            <DialogDescription>Name this connection then choose how to link.</DialogDescription>
          </DialogHeader>

          <form onSubmit={handleCreate} className="space-y-5 mt-2">
            <div className="space-y-1.5">
              <Label htmlFor="name">Connection name</Label>
              <Input
                id="name"
                placeholder="e.g. Personal Phone"
                value={sessionName}
                onChange={(e) => setSessionName(e.target.value)}
                className="bg-background border-border focus-visible:ring-primary"
              />
            </div>

            {/* Method selector */}
            <div className="space-y-1.5">
              <Label>Linking method</Label>
              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setLinkMethod("qr")}
                  className={`flex flex-col items-center gap-2 p-4 rounded-xl border-2 transition-colors ${
                    linkMethod === "qr"
                      ? "border-primary bg-primary/10"
                      : "border-border bg-secondary/30 hover:bg-secondary/60"
                  }`}
                >
                  <QrCode className={`w-7 h-7 ${linkMethod === "qr" ? "text-primary" : "text-muted-foreground"}`} />
                  <span className={`text-sm font-medium ${linkMethod === "qr" ? "text-primary" : "text-muted-foreground"}`}>
                    QR Code
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setLinkMethod("phone")}
                  className={`flex flex-col items-center gap-2 p-4 rounded-xl border-2 transition-colors ${
                    linkMethod === "phone"
                      ? "border-primary bg-primary/10"
                      : "border-border bg-secondary/30 hover:bg-secondary/60"
                  }`}
                >
                  <Hash className={`w-7 h-7 ${linkMethod === "phone" ? "text-primary" : "text-muted-foreground"}`} />
                  <span className={`text-sm font-medium ${linkMethod === "phone" ? "text-primary" : "text-muted-foreground"}`}>
                    Phone Number
                  </span>
                </button>
              </div>
            </div>

            <Button
              type="submit"
              className="w-full bg-primary text-primary-foreground hover:bg-primary/90"
              disabled={createSession.isPending || !sessionName.trim()}
            >
              {createSession.isPending ? (
                <Loader2 className="w-4 h-4 animate-spin mr-2" />
              ) : linkMethod === "qr" ? (
                <QrCode className="w-4 h-4 mr-2" />
              ) : (
                <Hash className="w-4 h-4 mr-2" />
              )}
              {linkMethod === "qr" ? "Continue to QR Code" : "Continue to Phone Link"}
            </Button>
          </form>
        </DialogContent>
      </Dialog>

      {/* ── Step 2: QR or Pairing Code ── */}
      <Dialog open={linkingDialogOpen} onOpenChange={(open) => { if (!open) { setLinkingDialogOpen(false); setLinkingSessionId(null); } }}>
        <DialogContent className="sm:max-w-sm w-[92%] rounded-2xl mx-auto dark border-border bg-card">
          <DialogHeader>
            <DialogTitle>
              {linkingMethod === "qr" ? "Scan QR Code" : "Link with Phone Number"}
            </DialogTitle>
            <DialogDescription>
              {linkingMethod === "qr"
                ? "Scan with your WhatsApp camera to link"
                : "Enter your number to receive a pairing code"}
            </DialogDescription>
          </DialogHeader>

          {linkingSessionId && linkingMethod === "qr" && (
            <QrScanner sessionId={linkingSessionId} />
          )}
          {linkingSessionId && linkingMethod === "phone" && (
            <PairingCodeLinker sessionId={linkingSessionId} onSuccess={handleLinked} />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
