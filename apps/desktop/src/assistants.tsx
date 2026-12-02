import { useState, type ReactNode } from 'react';
import { SquareTerminal } from 'lucide-react';
import { siClaude, siCursor } from 'simple-icons';
import { connectAssistant } from './account';
import { IdeLogo } from './Requests';

// MCP, connect your AI assistant (runner/assistant.ts, runner/mcp-router.ts):
// every agency you can reach, in the AI app you use, as you - one address on
// this computer, the same whichever organization is open, host or not. Settings
// (Integrations.tsx) and onboarding's second step (Onboarding.tsx) both use this.
export const ASSISTANT_APPS: { id: string; name: string; logo: ReactNode; what: string }[] = [
  { id: 'claude-desktop', name: 'Claude Desktop', logo: <IdeLogo logo={siClaude} />, what: "Claude's app for your computer" },
  { id: 'claude-code', name: 'Claude Code', logo: <SquareTerminal size={15} strokeWidth={1.9} />, what: 'In every project, from your terminal or editor' },
  { id: 'cursor', name: 'Cursor', logo: <IdeLogo logo={siCursor} />, what: "Cursor's agent" },
  { id: 'vscode', name: 'VS Code', logo: <IdeLogo logo={null} />, what: 'Copilot in VS Code' },
];

// What happened when an app was connected:
//   done - added (Claude Desktop restarts, Claude Code's next session has it).
//   asked - its install link opened; the person clicks Install there (Cursor, VS Code).
//   restart - Claude Desktop is open; it's restarted only once the person says so.
//   error - why not (not installed, settings unreadable...), in words to show.
export type AssistantResult = { app: string; kind: 'done' | 'asked' | 'restart' | 'error'; text: string };

export function useConnectAssistant() {
  const [busy, setBusy] = useState<string | null>(null);
  // Each app's latest result, and which one was last (Settings shows that one).
  const [results, setResults] = useState<Record<string, AssistantResult>>({});
  const [last, setLast] = useState<string | null>(null);
  const connect = async (app: string, restart = false) => {
    if (busy) return;
    setBusy(app);
    setLast(null);
    const say = (r: AssistantResult) => {
      setResults(all => ({ ...all, [app]: r }));
      setLast(app);
    };
    try {
      const r = await connectAssistant(app, restart);
      if (r.status === 'needs-restart') say({ app, kind: 'restart', text: `${r.assistant} is open. It has to restart to add EXTREMELY.` });
      else if (r.status === 'asked')
        say({ app, kind: 'asked', text: `${r.assistant} is asking to add EXTREMELY - click Install there. Nothing came up? Open ${r.assistant}, then try again.` });
      else if (app === 'claude-code') say({ app, kind: 'done', text: 'Added to Claude Code. Start a new Claude Code session to use it.' });
      else say({ app, kind: 'done', text: `Added to ${r.assistant}, which is opening - EXTREMELY is in its connectors.` });
    } catch (e) {
      say({ app, kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };
  return { busy, results, last: last ? results[last] : null, connect };
}
