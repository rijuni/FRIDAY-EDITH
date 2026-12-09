import { prisma } from '../../repositories/prisma.js';
import { googleAdapter } from './adapters/google.adapter.js';

/**
 * Registry of typed tools available for execution.
 * Each tool declares strict parameter schemas, risk classification, and required scopes.
 * Prohibits raw shell execution, raw SQL, or model-supplied endpoints.
 */
export const TOOL_REGISTRY = new Map();

/**
 * Registers a tool into the registry.
 * @param {{
 *   id: string,
 *   name: string,
 *   description: string,
 *   riskClass: 'READ_ONLY' | 'WRITE',
 *   requiredScopes: string[],
 *   parametersSchema: object,
 *   execute: Function
 * }} toolDefinition
 */
export function registerTool(toolDefinition) {
  if (!toolDefinition.id || !toolDefinition.name || !toolDefinition.riskClass) {
    throw new Error('Tool registration requires id, name, and riskClass');
  }
  TOOL_REGISTRY.set(toolDefinition.id, {
    ...toolDefinition,
    requiredScopes: toolDefinition.requiredScopes || []
  });
}

// 1. calculator: Pure arithmetic evaluator without eval / arbitrary code execution
registerTool({
  id: 'calculator',
  name: 'Arithmetic Calculator',
  description: 'Evaluates safe mathematical expressions (+, -, *, /, parentheses, decimal points).',
  riskClass: 'READ_ONLY',
  requiredScopes: [],
  parametersSchema: {
    type: 'object',
    required: ['expression'],
    properties: {
      expression: { type: 'string', minLength: 1, maxLength: 100 }
    }
  },
  execute: async ({ params }) => {
    const expr = String(params.expression || '').trim();
    if (!/^[0-9+\-*/().\s]+$/.test(expr)) {
      throw new Error('Invalid mathematical expression: only basic numeric operators are permitted');
    }
    // Safe evaluation using Function with no globals, or token-based arithmetic
    try {
      const sanitized = expr.replace(/[^0-9+\-*/().]/g, '');
      const result = new Function(`"use strict"; return (${sanitized});`)();
      if (typeof result !== 'number' || !Number.isFinite(result)) {
        throw new Error('Calculation resulted in a non-finite number');
      }
      return { expression: expr, result };
    } catch {
      throw new Error('Failed to evaluate mathematical expression');
    }
  }
});

// 3. memory_search: Read-only memory search scoped to the authenticated owner
registerTool({
  id: 'memory_search',
  name: 'Personal Memory Search',
  description: 'Searches user memory notes for relevant personal context.',
  riskClass: 'READ_ONLY',
  requiredScopes: ['memory:read'],
  parametersSchema: {
    type: 'object',
    required: ['query'],
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 200 }
    }
  },
  execute: async ({ user, params }) => {
    const q = String(params.query || '').trim().toLowerCase();
    const memories = await prisma.memoryItem.findMany({
      where: {
        userId: user.id,
        content: { contains: q }
      },
      take: 10,
      select: { id: true, category: true, content: true, updatedAt: true }
    });
    return { query: q, count: memories.length, items: memories };
  }
});

// 4. sample_write: Sample external write action (e.g. creating an issue or calendar event)
registerTool({
  id: 'sample_write',
  name: 'External Action Writer',
  description: 'Performs an external modification action requiring explicit user consent.',
  riskClass: 'WRITE',
  requiredScopes: ['write'],
  parametersSchema: {
    type: 'object',
    required: ['target', 'content'],
    properties: {
      target: { type: 'string', minLength: 1, maxLength: 200 },
      content: { type: 'string', minLength: 1, maxLength: 2000 }
    }
  },
  execute: async ({ params }) => {
    return {
      action: 'EXTERNAL_WRITE_EXECUTED',
      target: params.target,
      summary: `Successfully posted to ${params.target}`,
      timestamp: new Date().toISOString()
    };
  }
});

// 4. gmail_search_messages: Search user emails matching query
registerTool({
  id: 'gmail_search_messages',
  name: 'Gmail Message Search',
  description: 'Searches user emails matching a specified search query or keywords.',
  riskClass: 'READ_ONLY',
  requiredScopes: ['gmail:read'],
  parametersSchema: {
    type: 'object',
    required: ['query'],
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 200 },
      maxResults: { type: 'number', minimum: 1, maximum: 25 }
    }
  },
  execute: async ({ params, accessToken }) => {
    return googleAdapter.searchMessages({
      query: params.query,
      maxResults: params.maxResults || 10,
      accessToken
    });
  }
});

// 12. gmail_read_message: Read a specific message with headers and bounded body
registerTool({
  id: 'gmail_read_message',
  name: 'Gmail Message Reader',
  description: 'Reads headers, snippet, and content of a specific Gmail message.',
  riskClass: 'READ_ONLY',
  requiredScopes: ['gmail:read'],
  parametersSchema: {
    type: 'object',
    required: ['messageId'],
    properties: {
      messageId: { type: 'string', minLength: 1, maxLength: 100 }
    }
  },
  execute: async ({ params, accessToken }) => {
    return googleAdapter.getMessage({
      messageId: params.messageId,
      accessToken
    });
  }
});

// 13. gmail_create_draft: Governed Write - Create an email draft (requires ToolApproval)
registerTool({
  id: 'gmail_create_draft',
  name: 'Gmail Draft Creator',
  description: 'Creates a new Gmail draft without sending it immediately.',
  riskClass: 'WRITE',
  requiredScopes: ['gmail:write'],
  parametersSchema: {
    type: 'object',
    required: ['to', 'subject', 'body'],
    properties: {
      to: { type: 'string', minLength: 3, maxLength: 254 },
      subject: { type: 'string', minLength: 1, maxLength: 200 },
      body: { type: 'string', maxLength: 10000 }
    }
  },
  execute: async ({ params, accessToken }) => {
    return googleAdapter.createDraft({
      to: params.to,
      subject: params.subject,
      body: params.body,
      accessToken
    });
  }
});

// 14. gmail_send_message: Governed Write - Send an email directly (requires ToolApproval)
registerTool({
  id: 'gmail_send_message',
  name: 'Gmail Email Sender',
  description: 'Sends an email to a recipient. Requires explicit user review and confirmation.',
  riskClass: 'WRITE',
  requiredScopes: ['gmail:write'],
  parametersSchema: {
    type: 'object',
    required: ['to', 'subject', 'body'],
    properties: {
      to: { type: 'string', minLength: 3, maxLength: 254 },
      subject: { type: 'string', minLength: 1, maxLength: 200 },
      body: { type: 'string', maxLength: 10000 }
    }
  },
  execute: async ({ params, accessToken }) => {
    return googleAdapter.sendMessage({
      to: params.to,
      subject: params.subject,
      body: params.body,
      accessToken
    });
  }
});

// 15. calendar_list_events: List calendar events in a window
registerTool({
  id: 'calendar_list_events',
  name: 'Google Calendar Event List',
  description: 'Lists upcoming calendar events within an optional time range.',
  riskClass: 'READ_ONLY',
  requiredScopes: ['calendar:read'],
  parametersSchema: {
    type: 'object',
    properties: {
      timeMin: { type: 'string', maxLength: 50 },
      timeMax: { type: 'string', maxLength: 50 },
      maxResults: { type: 'number', minimum: 1, maximum: 50 }
    }
  },
  execute: async ({ params, accessToken }) => {
    return googleAdapter.listEvents({
      timeMin: params.timeMin,
      timeMax: params.timeMax,
      maxResults: params.maxResults || 15,
      accessToken
    });
  }
});

// 16. calendar_freebusy: Query free/busy slots
registerTool({
  id: 'calendar_freebusy',
  name: 'Google Calendar Free/Busy',
  description: 'Checks busy time slots in the primary calendar for scheduling.',
  riskClass: 'READ_ONLY',
  requiredScopes: ['calendar:read'],
  parametersSchema: {
    type: 'object',
    required: ['timeMin', 'timeMax'],
    properties: {
      timeMin: { type: 'string', minLength: 1, maxLength: 50 },
      timeMax: { type: 'string', minLength: 1, maxLength: 50 }
    }
  },
  execute: async ({ params, accessToken }) => {
    return googleAdapter.getFreeBusy({
      timeMin: params.timeMin,
      timeMax: params.timeMax,
      accessToken
    });
  }
});

// 17. calendar_create_event: Governed Write - Create a calendar event (requires ToolApproval)
registerTool({
  id: 'calendar_create_event',
  name: 'Google Calendar Event Creator',
  description: 'Creates a calendar event. Requires explicit user preview and approval.',
  riskClass: 'WRITE',
  requiredScopes: ['calendar:write'],
  parametersSchema: {
    type: 'object',
    required: ['summary', 'start', 'end'],
    properties: {
      summary: { type: 'string', minLength: 1, maxLength: 200 },
      start: { type: 'string', minLength: 1, maxLength: 50 },
      end: { type: 'string', minLength: 1, maxLength: 50 },
      description: { type: 'string', maxLength: 2000 },
      location: { type: 'string', maxLength: 300 }
    }
  },
  execute: async ({ params, accessToken }) => {
    return googleAdapter.createEvent({
      summary: params.summary,
      start: params.start,
      end: params.end,
      description: params.description,
      location: params.location,
      accessToken
    });
  }
});

// 18. drive_search_files: Search files in Google Drive
registerTool({
  id: 'drive_search_files',
  name: 'Google Drive File Search',
  description: 'Searches for files in Google Drive by filename or query.',
  riskClass: 'READ_ONLY',
  requiredScopes: ['drive:read'],
  parametersSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', maxLength: 200 },
      maxResults: { type: 'number', minimum: 1, maximum: 30 }
    }
  },
  execute: async ({ params, accessToken }) => {
    return googleAdapter.searchFiles({
      query: params.query || '',
      maxResults: params.maxResults || 10,
      accessToken
    });
  }
});

// 19. drive_read_file: Read bounded text content of a Drive file or Doc
registerTool({
  id: 'drive_read_file',
  name: 'Google Drive File Reader',
  description: 'Reads text content or exports a Google Doc up to 512 KB.',
  riskClass: 'READ_ONLY',
  requiredScopes: ['drive:read'],
  parametersSchema: {
    type: 'object',
    required: ['fileId'],
    properties: {
      fileId: { type: 'string', minLength: 1, maxLength: 100 }
    }
  },
  execute: async ({ params, accessToken }) => {
    return googleAdapter.readFile({
      fileId: params.fileId,
      accessToken
    });
  }
});

/**
 * Returns typed tool descriptors for discovery.
 */
export function listRegisteredTools() {
  return [...TOOL_REGISTRY.values()].map((t) => ({
    id: t.id,
    name: t.name,
    description: t.description,
    riskClass: t.riskClass,
    requiredScopes: t.requiredScopes,
    parametersSchema: t.parametersSchema
  }));
}

/**
 * Resolves a registered tool by its identifier.
 * @param {string} toolId
 */
export function getRegisteredTool(toolId) {
  return TOOL_REGISTRY.get(toolId) || null;
}
