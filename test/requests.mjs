import { finalRequest, fromAgent, toAgent, replyWithException, toAgentRequest } from '../src/rules.mjs';

// Read one request header only. Everything after it, including blank lines, is payload.
export function requestText(content) {
  for (const header of [toAgent(''), fromAgent(''), finalRequest('English', ''), finalRequest('Simplified Chinese', ''),
    toAgentRequest(''), replyWithException('Simplified Chinese', '')])
    if (content.startsWith(header)) return content.slice(header.length);
  return content;
}

export const pair = (request, answer) => [
  { role: 'user', content: request },
  { role: 'assistant', content: answer },
];
export const userInput = (source, target) => pair(toAgent(source), target);
export const agentReply = (display, original) => pair(fromAgent(display), original);
export const outbound = (source, target, language = 'English') => pair(finalRequest(language, source), target);
