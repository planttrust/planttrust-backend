// The chatbot behind POST /api/mcp-ai/chat. See contracts/m3-mcp-ai.md › POST /chat.
// Sprint 2: fixed rules choose the tool and the project, so every reply is the text of a tool
// result and nothing is made up. An AI model is added in Sprint 4.

import type { Prisma } from '@prisma/client';
import type { AuthUser } from '../../shared/auth';
import { notFoundError } from '../../shared/errors';
import { prisma } from '../../shared/prisma';
import { listingService, type Listing } from '../m2-marketplace/m2.service';
import { callTool } from './m3.tools';

export interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  toolUsed?: string;
  projectId?: string; // the project the reply was about, for follow-up questions (Sprint 2)
  at: string; // ISO date-time
}

export interface ChatResponse {
  conversationId: string;
  reply: string;
  toolUsed: string | null;
  data: unknown;
}

export const HELP_REPLY =
  'I can tell you which plantation projects are open for investment, and about one project: ' +
  'its details, how much it has raised and its company’s Trust Index. ' +
  'Try asking: "Which projects are open?"';

/** Questions about several projects ("which projects are open?"). */
const SEVERAL_PROJECTS = /\b(projects|listings)\b/i;
const TRUST = /\btrust\w*\b/i;
const FUNDING = /\b(escrow|funded|funding|raised)\b/i;
/** Words that point back to the project talked about before ("tell me about it"). */
const REFERS_BACK = /\b(it|its|this|that|the project)\b/i;
/** The other Sprint 1 words for the open-projects question. */
const OPEN_PROJECTS = /\b(open|invest\w*|available)\b/i;

/** Words that appear in many titles, so they don't pick out one project. */
const COMMON_WORDS = new Set([
  'project',
  'projects',
  'estate',
  'garden',
  'land',
  'plantation',
  'farm',
  'the',
  'and',
  'for',
  'with',
]);

/** Question words, so "Which projects are open?" names no project. */
const QUESTION_WORDS = new Set([
  'which',
  'what',
  'how',
  'much',
  'tell',
  'about',
  'show',
  'details',
  'are',
  'has',
  'have',
  'does',
  'can',
  'you',
  'any',
  'there',
]);

/** The rules' own words ("open", "trust", "raised"…) are about the question, not a project name. */
const RULES = [SEVERAL_PROJECTS, TRUST, FUNDING, REFERS_BACK, OPEN_PROJECTS];

function isNameWord(word: string): boolean {
  return !COMMON_WORDS.has(word) && !QUESTION_WORDS.has(word) && !RULES.some((r) => r.test(word));
}

/**
 * The words that can name a project: 3+ letters, lower case, without the common words, question
 * words and the rules' words. A title like "Open Field Tea" is then matched by "field" and "tea".
 */
function nameWords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  return new Set(words.filter(isNameWord));
}

export type ProjectMatch =
  { kind: 'one'; projectId: string } | { kind: 'several'; titles: string[] } | { kind: 'none' };

/** Which listing the message names, compared by the words of its title and location. */
export function findNamedProject(message: string, listings: Listing[]): ProjectMatch {
  const asked = nameWords(message);
  let best = 0;
  let matches: Listing[] = [];
  for (const listing of listings) {
    const own = nameWords(`${listing.title} ${listing.location}`);
    const score = [...asked].filter((w) => own.has(w)).length;
    if (score === 0 || score < best) continue;
    if (score > best) {
      best = score;
      matches = [];
    }
    matches.push(listing);
  }
  if (matches.length === 1) return { kind: 'one', projectId: matches[0].projectId };
  if (matches.length > 1) return { kind: 'several', titles: matches.map((l) => l.title) };
  return { kind: 'none' };
}

export type ChatPlan =
  | { kind: 'tool'; tool: string; projectId?: string }
  | { kind: 'askWhichProject'; titles: string[] }
  | { kind: 'help' };

/**
 * Decides how to answer (the table in the contract; the first matching rule wins).
 * lastProjectId is the project of this conversation's last reply about one project.
 */
export function planReply(message: string, listings: Listing[], lastProjectId?: string): ChatPlan {
  const named = findNamedProject(message, listings);

  if (SEVERAL_PROJECTS.test(message) && named.kind === 'none') {
    return { kind: 'tool', tool: 'list_open_projects' };
  }

  let tool: string | null = null;
  if (TRUST.test(message)) tool = 'get_trust_index';
  else if (FUNDING.test(message)) tool = 'get_escrow_status';
  // "it", "this" and "that" are in many normal questions ("something that grows fast"), so they
  // only point back when this conversation already has a project.
  else if (named.kind !== 'none' || (lastProjectId && REFERS_BACK.test(message))) {
    tool = 'get_project';
  }

  if (tool) {
    if (named.kind === 'one') return { kind: 'tool', tool, projectId: named.projectId };
    if (named.kind === 'several') return { kind: 'askWhichProject', titles: named.titles };
    if (lastProjectId) return { kind: 'tool', tool, projectId: lastProjectId };
    return { kind: 'askWhichProject', titles: listings.map((l) => l.title) };
  }

  if (OPEN_PROJECTS.test(message)) return { kind: 'tool', tool: 'list_open_projects' };
  return { kind: 'help' };
}

/** At most this many project names are listed in the "which project?" reply. */
export const MAX_NAMES = 5;

export function askWhichProjectReply(titles: string[]): string {
  if (titles.length === 0) {
    return 'Which project do you mean? No projects are open for investment right now.';
  }
  const shown = titles.slice(0, MAX_NAMES).join(', ');
  const more = titles.length - MAX_NAMES;
  return more > 0
    ? `Which project do you mean? You can ask about: ${shown} and ${more} more.`
    : `Which project do you mean? You can ask about: ${shown}.`;
}

/** The project of the last reply that was about one project, if any. */
function lastProject(history: ChatMessage[]): string | undefined {
  return history.findLast((m) => m.role === 'assistant' && m.projectId)?.projectId;
}

/** M2's listings, to find the project a message names. If M2 is down, no project is named. */
async function listingsForNames(): Promise<Listing[]> {
  try {
    return await listingService.list();
  } catch (err) {
    console.error('M3 chat could not read the listings', err);
    return [];
  }
}

export async function chat(
  user: AuthUser,
  message: string,
  conversationId?: string,
): Promise<ChatResponse> {
  // A given conversation must exist and belong to this user. Someone else's id gets 404, too,
  // so ids of other users' conversations are never confirmed.
  const userId = user.id;
  let history: ChatMessage[] = [];
  if (conversationId) {
    const conversation = await prisma.chatbotConversation.findFirst({
      where: { id: conversationId, userId },
    });
    if (!conversation) throw notFoundError('Conversation not found');
    history = conversation.messages as unknown as ChatMessage[];
  }

  const plan = planReply(message, await listingsForNames(), lastProject(history));

  let reply = HELP_REPLY;
  let toolUsed: string | null = null;
  let data: unknown = null;
  let projectId: string | undefined;
  if (plan.kind === 'askWhichProject') {
    reply = askWhichProjectReply(plan.titles);
  } else if (plan.kind === 'tool') {
    const args = plan.projectId ? { projectId: plan.projectId } : {};
    const result = await callTool(plan.tool, args, user);
    reply = result.content.map((c) => c.text).join('\n');
    toolUsed = plan.tool;
    data = result.structuredContent ?? null;
    // Remember the project only if the tool found it, so "it" never points at a hidden project.
    const found = data && Object.values(data as Record<string, unknown>).some((v) => v !== null);
    if (plan.projectId && found && !result.isError) projectId = plan.projectId;
  }

  const now = new Date().toISOString();
  const assistantMessage: ChatMessage = { role: 'assistant', text: reply, at: now };
  if (toolUsed) assistantMessage.toolUsed = toolUsed;
  if (projectId) assistantMessage.projectId = projectId;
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

  return { conversationId: saved.id, reply, toolUsed, data };
}
