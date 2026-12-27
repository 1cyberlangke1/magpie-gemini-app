// Gateway policy for observed whole-answer boilerplates, NOT a native error
// status decoder or a general evaluator of answer quality. Never scan snippets
// or tool arguments for error words and never turn quoted data into failures.
const MAX_SOFT_ERROR_CHARS = 1024;
const GENERIC_ERROR_OFFERS = new Set([
  'I seem to be encountering an error. Can I try something else for you?',
  "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
  'I encountered an error doing what you asked. Could you try again?',
]);
interface SoftErrorMessageView {
  role?: unknown;
  content?: unknown;
}

interface SoftErrorBodyView {
  messages?: unknown;
}

const collapseWhitespace = (text: string): string => text.replace(/\s+/gu, ' ');
const folded = (text: string): string => collapseWhitespace(text).trim();
export function couldBeSoftErrorPrefix(text: unknown): boolean {
  if (typeof text !== 'string' || text.length > MAX_SOFT_ERROR_CHARS) return false;
  const collapsed = collapseWhitespace(text).replace(/^ /u, '');
  if (!collapsed) return true;
  for (const sig of GENERIC_ERROR_OFFERS) {
    if (sig.startsWith(collapsed)) return true;
    if (collapsed.endsWith(' ') && collapsed.slice(0, -1) === sig) return true;
  }
  return false;
}
const contentText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const texts: string[] = [];
  for (const part of content as Array<{ type?: unknown; text?: unknown } | null | undefined>) {
    if (part?.type === 'text' && typeof part.text === 'string') texts.push(part.text);
  }
  return texts.join('\n');
};
export function softErrorReason(text: unknown, body: unknown, callCount = 0): string | null {
  if (callCount !== 0 || typeof text !== 'string' || text.length > MAX_SOFT_ERROR_CHARS) return null;
  const signature = folded(text);
  if (!GENERIC_ERROR_OFFERS.has(signature)) return null;
  const rawMessages = (body as SoftErrorBodyView | null | undefined)?.messages;
  const messages: Array<SoftErrorMessageView | null | undefined> = Array.isArray(rawMessages) ? rawMessages as Array<SoftErrorMessageView | null | undefined> : [];
  const latestUser = messages.findLast(message => message?.role === 'user');
  const last = messages.at(-1);
  // Conservative literal-data exemption. This is deliberately not an attempt
  // to infer whether arbitrary instructions are quoting or denying a phrase.
  const literalSources = [latestUser, ...messages.filter(message => message?.role === 'system' || message?.role === 'developer'),
    ...(last?.role === 'tool' ? [last] : [])];
  if (literalSources.some(message => folded(contentText(message?.content)).includes(signature))) return null;
  return 'generic_error_offer';
}
