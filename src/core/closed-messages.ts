import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { takeClosedMessages } from '../platform/windows-bridge.js';

/** Tells the user what a Photoshop message said that was closed to run the script. */
export function withClosedMessages<T extends Pick<CallToolResult, 'content'>>(result: T): T {
  const messages = takeClosedMessages();
  if (messages.length === 0) return result;
  const text = `Photoshop showed ${messages.length === 1 ? 'a message that was' : 'messages that were'} closed to go on: ${messages.map((message) => `"${message}"`).join(', ')}`;
  return { ...result, content: [...result.content, { type: 'text' as const, text }] };
}
