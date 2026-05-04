import { Switch, Route, Router as WouterRouter } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import NotFound from "@/pages/not-found";
import AccountsPage from "@/pages/AccountsPage";
import ChatsPage from "@/pages/ChatsPage";
import ConversationPage from "@/pages/ConversationPage";
import StatusPage from "@/pages/StatusPage";

const queryClient = new QueryClient();

function Router() {
  return (
    <div className="mx-auto w-full max-w-[390px] min-h-[100dvh] bg-background border-x border-border shadow-2xl relative flex flex-col overflow-hidden dark">
      <Switch>
        <Route path="/" component={AccountsPage} />
        <Route path="/sessions/:sessionId" component={ChatsPage} />
        <Route path="/sessions/:sessionId/status" component={StatusPage} />
        <Route path="/sessions/:sessionId/chats/:chatId" component={ConversationPage} />
        <Route component={NotFound} />
      </Switch>
    </div>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
          <div className="min-h-[100dvh] bg-[#000000] w-full flex items-center justify-center">
            <Router />
          </div>
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
