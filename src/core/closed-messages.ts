import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { takeClosedMessages } from '../platform/windows-bridge.js';

/** Tells the user which Photoshop windows were closed to run the script. */
export function withClosedMessages<T extends Pick<CallToolResult, 'content'>>(result: T): T {
  const messages = takeClosedMessages();
  if (messages.length === 0) return result;
  const list = messages.map((message) => `"${message}"`).join(', ');
  const text = `Closed in Photoshop to go on, tell the user: ${list}`;
  return { ...result, content: [...result.content, { type: 'text' as const, text }] };
}
