// Built-in tools (v2) live in ./v2. The registry below holds LangChain-format tools:
// web search, memory, and tools contributed by MCP servers.
export * from './web-search.js';
export * from './memory-tools.js';
export * from './tool-registry.js';
export * from './v2/index.js';

import { toolRegistry } from './tool-registry.js';
import { WebSearchTool, WikipediaSearchTool } from './web-search.js';
import { MemoryTool } from './memory-tools.js';

export function initializeTools(): void {
  toolRegistry.register(WebSearchTool);
  toolRegistry.register(WikipediaSearchTool);

  // Backed by the fact store, created lazily on first use.
  const memoryTool = new MemoryTool();
  toolRegistry.register(memoryTool.MemoryAddTool);
  toolRegistry.register(memoryTool.MemoryRetrieveTool);
  toolRegistry.register(memoryTool.MemoryListTool);
  toolRegistry.register(memoryTool.MemoryDeleteTool);
}

// Auto-initialize tools when this module is imported
initializeTools();
