import { prisma } from '../../repositories/prisma.js';
import { googleAdapter } from './adapters/google.adapter.js';
import { selectRagCandidates } from '../knowledge/knowledge.service.js';
import { listAndSearchMemories } from '../memory/memory.service.js';

/**
 * Registry of typed tools available for execution.
 * Each tool declares strict parameter schemas, 3-tier risk classification, and required scopes.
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
 *   riskTier?: 'READ_ONLY' | 'WRITE_REVERSIBLE' | 'SENSITIVE',
 *   requiredScopes: string[],
 *   parametersSchema: object,
 *   execute: Function
 * }} toolDefinition
 */
export function registerTool(toolDefinition) {
  if (!toolDefinition.id || !toolDefinition.name || !toolDefinition.riskClass) {
    throw new Error('Tool registration requires id, name, and riskClass');
  }
  const derivedTier = toolDefinition.riskTier
    || (toolDefinition.riskClass === 'READ_ONLY' ? 'READ_ONLY' : 'SENSITIVE');
  TOOL_REGISTRY.set(toolDefinition.id, {
    ...toolDefinition,
    riskTier: derivedTier,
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
    additionalProperties: false,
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

// 2. memory_search: Semantic + lexical read-only memory search scoped to authenticated owner
registerTool({
  id: 'memory_search',
  name: 'Personal Memory Search',
  description: 'Searches user-approved persistent semantic memories for relevant personal facts, preferences, and ongoing projects.',
  riskClass: 'READ_ONLY',
  riskTier: 'READ_ONLY',
  requiredScopes: [],
  parametersSchema: {
    type: 'object',
    required: ['query'],
    additionalProperties: false,
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 300 },
      memoryType: { type: 'string', enum: ['USER_FACT', 'USER_PREFERENCE', 'ONGOING_PROJECT', 'INFERRED_INFO'] },
      limit: { type: 'number', minimum: 1, maximum: 20 }
    }
  },
  execute: async ({ user, params }) => {
    const q = String(params.query || '').trim();
    const items = await listAndSearchMemories({
      userId: user.id,
      query: q,
      status: 'APPROVED',
      memoryType: params.memoryType || null,
      limit: params.limit || 10
    });
    return {
      query: q,
      count: items.length,
      items: items.map((m) => ({
        id: m.id,
        category: m.category,
        memoryType: m.memoryType,
        content: m.content,
        relevanceScore: m.relevanceScore ?? null,
        updatedAt: m.updatedAt
      }))
    };
  }
});

// 3. rag_search: Read-only hybrid semantic + lexical search across user's uploaded Knowledge Bases
registerTool({
  id: 'rag_search',
  name: 'Knowledge Base Semantic Search',
  description: 'Searches the user uploaded PDFs, DOCX, XLSX, Markdown, and text documents returning cited snippets and page numbers.',
  riskClass: 'READ_ONLY',
  riskTier: 'READ_ONLY',
  requiredScopes: [],
  parametersSchema: {
    type: 'object',
    required: ['query'],
    additionalProperties: false,
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 500 },
      knowledgeBaseIds: { type: 'array', maxItems: 10 },
      topK: { type: 'number', minimum: 1, maximum: 15 }
    }
  },
  execute: async ({ user, params }) => {
    const q = String(params.query || '').trim();
    const topK = Math.min(15, Math.max(1, Number(params.topK || 5)));
    const kbIds = Array.isArray(params.knowledgeBaseIds) ? params.knowledgeBaseIds : null;
    const candidates = await selectRagCandidates({
      userId: user.id,
      query: q,
      knowledgeBaseIds: kbIds,
      maxCandidates: Math.max(topK * 3, 12)
    });
    const terms = [...new Set((q.toLowerCase().match(/[\p{L}\p{N}_'-]{2,}/gu) || []))];
    const ranked = (candidates.chunks || []).map((chunk) => {
      const lower = String(chunk.text || '').toLowerCase();
      const lexHits = terms.reduce((acc, term) => acc + (lower.includes(term) ? 1 : 0), 0);
      const lexScore = terms.length ? lexHits / terms.length : 0;
      const semScore = Number(chunk.precomputed_semantic_score || 0);
      const combined = semScore > 0 ? (0.65 * semScore + 0.35 * lexScore) : lexScore;
      return { chunk, combined };
    })
      .filter((item) => item.combined > 0.05)
      .sort((a, b) => b.combined - a.combined)
      .slice(0, topK)
      .map(({ chunk, combined }, idx) => ({
        label: `S${idx + 1}`,
        id: chunk.id,
        source: chunk.source,
        title: chunk.title,
        pageNumber: chunk.page_number ?? null,
        sectionLabel: chunk.section_label ?? null,
        chunkIndex: chunk.chunk_index ?? 0,
        relevanceScore: Number(combined.toFixed(4)),
        excerpt: String(chunk.text || '').slice(0, 1200)
      }));
    return {
      query: q,
      hasKnowledgeBase: candidates.hasKnowledgeBase,
      retrievalMode: candidates.queryEmbedding ? 'hybrid_dense_bm25' : 'bm25_fallback',
      count: ranked.length,
      passages: ranked
    };
  }
});

// 4. report_format: Safe read-only data structuring helper for consolidated agent reports
registerTool({
  id: 'report_format',
  name: 'Structured Report Formatter',
  description: 'Formats gathered findings and citations into a structured markdown briefing without external side effects.',
  riskClass: 'READ_ONLY',
  riskTier: 'READ_ONLY',
  requiredScopes: [],
  parametersSchema: {
    type: 'object',
    required: ['title', 'sections'],
    additionalProperties: false,
    properties: {
      title: { type: 'string', minLength: 1, maxLength: 200 },
      sections: { type: 'array', maxItems: 20 },
      summary: { type: 'string', maxLength: 4000 }
    }
  },
  execute: async ({ params }) => {
    const title = String(params.title || 'Briefing').trim();
    const sections = Array.isArray(params.sections) ? params.sections : [];
    const lines = [`# ${title}`, ''];
    if (params.summary) lines.push(String(params.summary).trim(), '');
    for (const sec of sections) {
      if (typeof sec === 'string') {
        lines.push(`- ${sec}`);
      } else if (sec && typeof sec === 'object') {
        lines.push(`## ${sec.heading || 'Section'}`, '', String(sec.body || ''), '');
      }
    }
    return {
      title,
      sectionCount: sections.length,
      markdown: lines.join('\n').trim()
    };
  }
});

// 5. sample_write: Sensitive external write action requiring explicit human approval
registerTool({
  id: 'sample_write',
  name: 'External Action Writer',
  description: 'Performs a sensitive external modification action requiring explicit user consent.',
  riskClass: 'WRITE',
  riskTier: 'SENSITIVE',
  requiredScopes: ['write'],
  parametersSchema: {
    type: 'object',
    required: ['target', 'content'],
    additionalProperties: false,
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
    additionalProperties: false,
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
    additionalProperties: false,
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

// 13. gmail_create_draft: Reversible Write - Create an email draft (requires ToolApproval)
registerTool({
  id: 'gmail_create_draft',
  name: 'Gmail Draft Creator',
  description: 'Creates a new Gmail draft without sending it immediately.',
  riskClass: 'WRITE',
  riskTier: 'WRITE_REVERSIBLE',
  requiredScopes: ['gmail:write'],
  parametersSchema: {
    type: 'object',
    required: ['to', 'subject', 'body'],
    additionalProperties: false,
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

// 14. gmail_send_message: Sensitive / Irreversible - Send an email directly (requires ToolApproval)
registerTool({
  id: 'gmail_send_message',
  name: 'Gmail Email Sender',
  description: 'Sends an email to a recipient. Requires explicit user review and confirmation.',
  riskClass: 'WRITE',
  riskTier: 'SENSITIVE',
  requiredScopes: ['gmail:write'],
  parametersSchema: {
    type: 'object',
    required: ['to', 'subject', 'body'],
    additionalProperties: false,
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
    additionalProperties: false,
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
    additionalProperties: false,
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

// 17. calendar_create_event: Sensitive Write - Create a calendar event (requires ToolApproval)
registerTool({
  id: 'calendar_create_event',
  name: 'Google Calendar Event Creator',
  description: 'Creates a calendar event. Requires explicit user preview and approval.',
  riskClass: 'WRITE',
  riskTier: 'SENSITIVE',
  requiredScopes: ['calendar:write'],
  parametersSchema: {
    type: 'object',
    required: ['summary', 'start', 'end'],
    additionalProperties: false,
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
    additionalProperties: false,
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
    additionalProperties: false,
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
    riskTier: t.riskTier,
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
