// The chatbot behind POST /api/mcp-ai/chat. See contracts/m3-mcp-ai.md.
// Sprint 1: the question is matched by keywords to a tool. An AI model picks the tool from Sprint 2.

import type { Prisma } from '@prisma/client';
import { notFoundError } from '../../shared/errors';
import { prisma } from '../../shared/prisma';
import { callTool } from './m3.tools';

export interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  toolUsed?: string;
  at: string; // ISO date-time
}

export interface ChatResponse {
  conversationId: string;
  reply: string;
  toolUsed: string | null;
  data: unknown;
}

export const HELP_REPLY =
  'I can tell you which plantation projects are open for investment. ' +
  'Try asking: "Which projects are open?"';

/** Words that mean the user is asking about open projects. */
const OPEN_PROJECTS_QUESTION = /\b(open|projects?|invest\w*|available|listings?)\b/i;

/** Which tool answers this message, or null if none does (Sprint 1 keyword rules). */
export function chooseTool(message: string): string | null {
  return OPEN_PROJECTS_QUESTION.test(message) ? 'list_open_projects' : null;
}

export async function chat(
  userId: string,
  message: string,
  conversationId?: string,
): Promise<ChatResponse> {
  // A given conversation must exist and belong to this user. Someone else's id gets 404, too,
  // so ids of other users' conversations are never confirmed.
  let history: ChatMessage[] = [];
  if (conversationId) {
    const conversation = await prisma.chatbotConversation.findFirst({
      where: { id: conversationId, userId },
    });
    if (!conversation) throw notFoundError('Conversation not found');
    history = conversation.messages as unknown as ChatMessage[];
  }

  const toolName = chooseTool(message);
  let reply = HELP_REPLY;
  let data: unknown = null;
  if (toolName) {
    const result = await callTool(toolName);
    reply = result.content.map((c) => c.text).join('\n');
    data = result.structuredContent ?? null;
  }

  const now = new Date().toISOString();
  const assistantMessage: ChatMessage = { role: 'assistant', text: reply, at: now };
  if (toolName) assistantMessage.toolUsed = toolName;
  const messages = [
    ...history,
    { role: 'user', text: message, at: now },
    assistantMessage,
  ] as unknown as Prisma.InputJsonArray;

  const saved = conversationId
    ? await prisma.chatbotConversation.update({
        where: { id: conversationId },
        data: { messages },
      })
    : await prisma.chatbotConversation.create({ data: { userId, messages } });

  return { conversationId: saved.id, reply, toolUsed: toolName, data };
}
