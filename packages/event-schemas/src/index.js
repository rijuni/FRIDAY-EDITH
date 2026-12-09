/**
 * @friday-edith/event-schemas
 * Canonical streaming and real-time event definitions (SSE).
 */

export const SSEEventTypes = {
  META: 'meta',
  CHUNK: 'chunk',
  THINKING: 'thinking',
  TOOL_CALL: 'tool_call',
  TOOL_RESULT: 'tool_result',
  CITATION: 'citation',
  APPROVAL_REQUEST: 'approval_request',
  ERROR: 'error',
  DONE: 'done'
};
