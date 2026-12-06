import { AgentTool } from './tool.js';

/** Registry of extra tools (web search, memory) available to the agent. */
export class ToolRegistry {
  private tools = new Map<string, AgentTool>();

  register(tool: AgentTool): void {
    this.tools.set(tool.name, tool);
  }

  registerMultiple(tools: AgentTool[]): void {
    tools.forEach(tool => this.register(tool));
  }

  unregister(toolName: string): void {
    this.tools.delete(toolName);
  }

  get(toolName: string): AgentTool | undefined {
    return this.tools.get(toolName);
  }

  list(): AgentTool[] {
    return Array.from(this.tools.values());
  }

  has(toolName: string): boolean {
    return this.tools.has(toolName);
  }

  clear(): void {
    this.tools.clear();
  }

  getToolNames(): string[] {
    return Array.from(this.tools.keys());
  }
}

export const toolRegistry = new ToolRegistry();
