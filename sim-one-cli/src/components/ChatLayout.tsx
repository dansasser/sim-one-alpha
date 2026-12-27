import { Box, Text } from 'ink';
import React, { useEffect, useMemo, useState } from 'react';
import type { InkChat } from '../lib/inkChat.js';
import { Header } from './Header.js';
import { MessageList } from './MessageList.js';
import { ChatInput } from './ChatInput.js';
import { StatusBar } from './StatusBar.js';
import { ApprovalList } from './ApprovalList.js';
import { ApprovalPrompt } from './ApprovalPrompt.js';
import { createApprovalClient } from '../lib/approvalClient.js';
import { usePendingApprovals } from '../hooks/usePendingApprovals.js';

export interface ChatLayoutProps {
  chat: InkChat;
}

export function ChatLayout({ chat }: ChatLayoutProps) {
  const { baseUrl } = chat;
  const [session, setSession] = useState(chat.initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [input, setInput] = useState('');
  useEffect(() => chat.cancel, [chat]);

  const approvalClient = useMemo(
    () => createApprovalClient(baseUrl),
    [baseUrl],
  );

  const { pending, configured } = usePendingApprovals(approvalClient);
  const [activeApprovalId, setActiveApprovalId] = useState<string | undefined>();

  const activeApproval = pending.find((p) => p.requestId === activeApprovalId);
  const hasActiveApproval = Boolean(activeApproval);

  const handleSubmit = async (value: string) => {
    if (busy || hasActiveApproval) return;
    const request = chat.send(value);
    if (!request) return;
    setBusy(true);
    setError('');
    try {
      setSession(await request);
      setInput('');
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Could not send the message.');
    } finally {
      setBusy(false);
    }
  };

  const status = busy ? 'submitted' : error ? 'error' : 'idle';

  return (
    <Box flexDirection="column" height="100%">
      <Header baseUrl={baseUrl} session={session.id + (session.created ? ' (created)' : ' (resumed)')} status={status} />
      <MessageList messages={session.messages} />
      {session.notice && !busy && !error && <Text dimColor>{session.notice}</Text>}
      {session.context && <Text dimColor>context: {session.context}</Text>}
      {error && <Text color="red">{error}</Text>}
      {!configured && (
        <Box paddingX={1}>
          <Text dimColor>approvals: not configured (set GOROMBO_APPROVAL_ROOT on the server)</Text>
        </Box>
      )}
      {configured && pending.length > 0 && !hasActiveApproval && (
        <ApprovalList pending={pending} />
      )}
      {configured && activeApproval && (
        <ApprovalPrompt
          key={activeApproval.requestId}
          approval={activeApproval}
          client={approvalClient}
          decidedBy={session.id}
          onResolved={() => setActiveApprovalId(undefined)}
        />
      )}
      <StatusBar messageCount={session.messages.length} pendingApprovals={pending.length} agentStatus={status} />
      <ChatInput
        value={input}
        onChange={setInput}
        onSubmit={handleSubmit}
        disabled={busy || hasActiveApproval}
      />
    </Box>
  );
}
