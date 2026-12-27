import React from 'react';
import { ChatLayout } from './components/ChatLayout.js';
import type { InkChat } from './lib/inkChat.js';

export interface AppProps {
  chat: InkChat;
}

export function App({ chat }: AppProps) {
  return <ChatLayout chat={chat} />;
}
