import { stdout } from 'process';

import React from 'react';
import { render } from 'ink';
import {
  ConfigManager,
  toolRegistry,
  AgentCallbacks,
  MCPManager,
  appendProjectInstruction,
  discoverInstructions,
  logger,
} from '@shell-ai/core';

import { AgentChatProps, ChatMessage, AgentAction } from '../types/index.js';
import { ChatApp } from '../ui/App.js';

import { AgentAdapter } from './agent-adapter.js';
import { AutocompleteManager, AutocompleteOption } from './autocomplete.js';

/** Prompt sent by /init to generate the project's AGENTS.md. */
export const INIT_PROMPT = `Analyze this project and create an AGENTS.md file at the project root to guide AI coding agents working in it.

Investigate first: read the README, the package/build manifests, CI configuration, lint and formatter configs, and skim the main source and test directories.

Then write AGENTS.md (under 80 lines) covering:
- What the project is, in one or two sentences
- How to install dependencies, build, run, lint and test (exact commands)
- Code layout: the key directories and what lives where
- Conventions an agent must follow (style, naming, patterns, libraries to use or avoid)
- Gotchas: anything surprising that would trip up a newcomer

Only include facts you verified in the code. If an AGENTS.md already exists, improve it rather than replacing useful content.`;

export class InteractiveChat {
  private configManager: ConfigManager;
  private mcpManager: MCPManager;
  private agentProcessor: AgentAdapter;
  private autocompleteManager: AutocompleteManager;
  private messages: ChatMessage[] = [];

  constructor(props: AgentChatProps) {
    this.configManager = props.configManager;
    this.mcpManager = props.mcpManager;
    this.agentProcessor = new AgentAdapter({
      configManager: this.configManager,
      resume: props.resume,
      appendSystemPrompt: props.appendSystemPrompt,
    });
    this.autocompleteManager = new AutocompleteManager();
  }

  async start(): Promise<void> {
    process.once('exit', () => void this.agentProcessor.shutdown());
    const resumed = this.agentProcessor.getResumedMessageCount();
    if (resumed > 0) {
      this.messages.push({
        role: 'system',
        content: `↩️ Resumed session ${this.agentProcessor.getSessionId()} (${resumed} messages). The agent remembers the earlier conversation.`,
        timestamp: new Date(),
        display: true,
      });
    }
    render(
      <ChatApp
        configManager={this.configManager}
        agentProcessor={this.agentProcessor}
        messages={this.messages}
        handleUserInput={this.handleUserInput}
        handleConfirmation={this.handleConfirmation}
        updateAutocomplete={this.updateAutocomplete}
        applyAutocomplete={this.applyAutocomplete}
      />
    );
  }

  private updateAutocomplete = async (
    input: string,
    setShowAutocomplete: React.Dispatch<React.SetStateAction<boolean>>,
    setAutocompleteOptions: React.Dispatch<React.SetStateAction<AutocompleteOption[]>>,
    setAutocompleteIndex: React.Dispatch<React.SetStateAction<number>>
  ): Promise<void> => {
    if (input.startsWith('/')) {
      const query = input.slice(1);
      const options = await this.autocompleteManager.getSlashCompletions(query);
      setAutocompleteOptions(options);
      setAutocompleteIndex(0);
    } else if (input.includes('@')) {
      const atIndex = input.lastIndexOf('@');
      const query = input.slice(atIndex + 1);
      const options = await this.autocompleteManager.getFileCompletions(query);
      setAutocompleteOptions(options);
      setAutocompleteIndex(0);
    } else {
      setShowAutocomplete(false);
      setAutocompleteOptions([]);
      setAutocompleteIndex(0);
    }
  };

  private applyAutocomplete = (
    option: AutocompleteOption,
    inputRef: React.MutableRefObject<string>,
    setCurrentInput: React.Dispatch<React.SetStateAction<string>>
  ): void => {
    if (inputRef.current.startsWith('/')) {
      inputRef.current = `/${option.value}`;
    } else if (inputRef.current.includes('@')) {
      const atIndex = inputRef.current.lastIndexOf('@');
      inputRef.current = inputRef.current.slice(0, atIndex + 1) + option.value;
    }

    setCurrentInput(inputRef.current);
    // setShowAutocomplete(false);
    // setAutocompleteIndex(0);
  };

  private handleUserInput = async (
    input: string,
    setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>,
    setAgentActions: React.Dispatch<React.SetStateAction<AgentAction | null>>,
    setPendingConfirmation: React.Dispatch<React.SetStateAction<any>>,
    setIsProcessing: React.Dispatch<React.SetStateAction<boolean>>,
    updateStaticKey: () => void,
    exit: () => void
  ): Promise<void> => {
    // "# note" appends a line to the project's AGENTS.md (always in the prompt)
    if (input.startsWith('#') && input.slice(1).trim()) {
      const note = input.slice(1).trim();
      let content: string;
      try {
        const file = appendProjectInstruction(note);
        content = `📝 Added to ${file}:\n- ${note}`;
      } catch (error) {
        content = `❌ Could not update AGENTS.md: ${error instanceof Error ? error.message : String(error)}`;
      }
      this.messages.push({ role: 'system', content, timestamp: new Date(), display: true });
      setMessages([...this.messages]);
      return;
    }

    // /init runs the agent with a prompt that writes AGENTS.md
    if (input.trim() === '/init') {
      input = INIT_PROMPT;
    } else if (input.startsWith('/')) {
      await this.handleSlashCommand(input, setMessages, updateStaticKey, exit);
      return;
    }

    // Process file references (@) in the input
    const processedInput = await this.processFileReferences(input);

    // Add user message
    const userMessage: ChatMessage = {
      role: 'user',
      content: processedInput,
      timestamp: new Date(),
      display: true,
    };

    this.messages.push(userMessage);
    setMessages([...this.messages]);

    try {
      setIsProcessing(true);
      // Process with autonomous agent
      await this.agentProcessor.processUserInput(
        processedInput,
        this.createAgentCallbacks(
          setMessages,
          setAgentActions,
          setPendingConfirmation,
          setIsProcessing
        )
      );
    } catch (error) {
      const errorMessage: ChatMessage = {
        role: 'assistant',
        content: `❌ Error: ${error instanceof Error ? error.message : 'Unknown error occurred'}`,
        timestamp: new Date(),
        display: true,
      };

      this.messages.push(errorMessage);
      setMessages([...this.messages]);
    } finally {
      setAgentActions(null);
      setIsProcessing(false);
    }
  };

  private processFileReferences = async (input: string): Promise<string> => {
    // Find all @file references in the input
    const fileReferenceRegex = /@([^\s]+)/g;
    let processedInput = input;
    const matches = Array.from(input.matchAll(fileReferenceRegex));

    for (const match of matches) {
      const filePath = match[1];
      try {
        // Read the file content and include it in the prompt
        const fs = await import('fs/promises');
        const path = await import('path');
        const fullPath = path.resolve(process.cwd(), filePath);
        const content = await fs.readFile(fullPath, 'utf-8');

        // Replace the @file reference with a descriptive prompt
        const fileContext = `\n\n[Content of file "${filePath}":]
\`\`\`
${content}
\`\`\`\n`;

        processedInput = processedInput.replace(match[0], `"${filePath}" file${fileContext}`);
      } catch (error) {
        // If file can't be read, just mention it was referenced
        processedInput = processedInput.replace(
          match[0],
          `"${filePath}" file (could not read: ${error instanceof Error ? error.message : 'unknown error'})`
        );
      }
    }

    return processedInput;
  };

  private handleConfirmation = async (
    approved: boolean,
    setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>,
    pendingConfirmation: { callback: (result: boolean) => void; content: string },
    setPendingConfirmation: React.Dispatch<React.SetStateAction<any>>
  ): Promise<void> => {
    setPendingConfirmation(null);

    if (!approved) {
      const cancelMessage: ChatMessage = {
        role: 'tool',
        content: `❌ ${pendingConfirmation.content}`,
        timestamp: new Date(),
        display: true,
      };

      this.messages.push(cancelMessage);
      setMessages([...this.messages]);
    }
    pendingConfirmation.callback(approved);
  };

  private handleSlashCommand = async (
    input: string,
    setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>,
    updateStaticKey: () => void,
    exit: () => void
  ): Promise<void> => {
    const [command, ...args] = input.slice(1).split(' ');
    const config = this.configManager.getConfig();
    const responseMessage: ChatMessage = {
      role: 'system',
      content: '',
      timestamp: new Date(),
      display: true,
    };

    switch (command.toLowerCase()) {
      case 'quit':
      case 'exit':
        await this.agentProcessor.shutdown();
        await this.mcpManager.shutdown();
        exit();
        return;

      case 'clear':
        this.agentProcessor.clearHistory();
        this.messages = this.messages.map(msg => ({
          ...msg,
          display: false,
        }));
        setMessages([...this.messages]);
        console.clear();
        stdout.write('\x1Bc\x1B[?25l'); // Clear terminal and hide the default cursor
        updateStaticKey();
        return;

      case 'model':
        if (args.length > 0) {
          const available: string[] = await this.agentProcessor.listModelNames().catch(() => []);
          if (available.includes(args[0])) {
            this.configManager.updateConfig({ currentModel: args[0] });
            await this.agentProcessor.setModel(args[0]);
            responseMessage.content = `🔄 Switched to model: ${args[0]}`;
          } else {
            responseMessage.content = `❌ Model not available: ${args[0]}`;
          }
        } else {
          responseMessage.content = `📋 Current model: ${config.currentModel}`;
        }
        break;

      case 'help':
        responseMessage.content = this.getHelpText();
        break;

      case 'info':
        responseMessage.content = await this.getStatusInfo();
        break;

      case 'mcp':
        {
          const connections = this.mcpManager.getConnections();
          if (connections.length === 0) {
            responseMessage.content = `📡 No MCP servers configured. Check ~/.shell-ai/mcp.json`;
          } else {
            responseMessage.content = `📡 MCP Server Status:\n\n${connections
              .map(
                conn =>
                  `• ${conn.serverName}: ${conn.isConnected ? '✅ Connected' : '❌ Disconnected'} (${conn.tools.length} tools)`
              )
              .join('\n')}`;
          }
        }
        break;

      case 'compact': {
        const focus = args.join(' ').trim() || undefined;
        try {
          responseMessage.content = `🗜️ ${await this.agentProcessor.compact(focus)}`;
        } catch (error) {
          responseMessage.content = `❌ Compaction failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        break;
      }

      case 'memory':
        responseMessage.content = this.handleMemoryCommand(args);
        break;

      case 'sessions': {
        const sessions = this.agentProcessor.listSessions().slice(0, 15);
        const current = this.agentProcessor.getSessionId();
        responseMessage.content =
          sessions.length === 0
            ? '🗂️ No saved sessions for this project yet.'
            : `🗂️ Recent sessions (resume with /resume <id>):\n\n${sessions
                .map(
                  s =>
                    `${s.id === current ? '▶' : '•'} ${s.id}  ${s.updatedAt.slice(0, 16).replace('T', ' ')}  ${s.messageCount} msgs  ${s.title}`
                )
                .join('\n')}`;
        break;
      }

      case 'resume': {
        if (!args[0]) {
          responseMessage.content = 'Usage: /resume <session id>  (see /sessions)';
          break;
        }
        const meta = this.agentProcessor.resumeSession(args[0]);
        responseMessage.content = meta
          ? `↩️ Resumed session ${meta.id}: "${meta.title}" (${meta.messageCount} messages)`
          : `❌ No session matching "${args[0]}". See /sessions.`;
        break;
      }

      case 'context': {
        const agent = this.agentProcessor.getAgent();
        const prompt = await this.agentProcessor.getSystemPrompt();
        const window = agent.getContextWindow();
        const systemTokens = Math.ceil(prompt.length / 4);
        const historyTokens = agent.estimateHistoryTokens();
        const instructions = discoverInstructions();
        const pct = (n: number) => `${Math.round((n / window) * 100)}%`;
        responseMessage.content = `📏 Context window: ${window} tokens (prompt profile: ${this.agentProcessor.getProfile()})

  System prompt     ~${systemTokens} tokens (${pct(systemTokens)})
  Conversation      ~${historyTokens} tokens (${pct(historyTokens)}), ${agent.getHistory().length} messages
  Saved memories    ${this.agentProcessor.getFacts().list().length} (relevant ones are attached to each message)
  Instruction files ${instructions.length ? instructions.map(f => f.path).join(', ') : 'none (create one with /init or # note)'}

Older turns are summarized automatically near the limit; run /compact to do it now.`;
        break;
      }

      case 'undo':
        responseMessage.content = `↶ ${this.agentProcessor.undo()}`;
        break;

      case 'plan': {
        const next = this.agentProcessor.getMode() === 'plan' ? 'default' : 'plan';
        this.agentProcessor.setMode(next);
        responseMessage.content =
          next === 'plan'
            ? '🧭 Plan mode on: the agent can only read and investigate, then proposes a plan. Run /plan again to let it make changes.'
            : '🛠️ Plan mode off: the agent can make changes again (with your approval).';
        break;
      }

      case 'mode': {
        const modes = ['default', 'acceptEdits', 'plan', 'bypass'] as const;
        const wanted = args[0] as (typeof modes)[number] | undefined;
        if (!wanted) {
          responseMessage.content = `🛡️ Permission mode: ${this.agentProcessor.getMode()}. Options: ${modes.join(', ')}`;
        } else if (!modes.includes(wanted)) {
          responseMessage.content = `❌ Unknown mode "${wanted}". Options: ${modes.join(', ')}`;
        } else {
          this.agentProcessor.setMode(wanted);
          responseMessage.content = `🛡️ Permission mode set to ${wanted}.`;
        }
        break;
      }

      case 'jobs': {
        const jobs = this.agentProcessor.listJobs();
        responseMessage.content =
          jobs.length === 0
            ? '⚙️ No background jobs.'
            : `⚙️ Background jobs:\n${jobs
                .map(
                  j =>
                    `• ${j.id}  ${j.running ? 'running' : `exited (${j.exitCode})`}  ${j.command}`
                )
                .join('\n')}`;
        break;
      }

      case 'prompt':
        responseMessage.content = `\`\`\`\n${await this.agentProcessor.getSystemPrompt()}\n\`\`\``;
        break;

      default:
        responseMessage.content = `❓ Unknown command: /${command}. Type /help for available commands.`;
    }

    this.messages.push(responseMessage);
    setMessages([...this.messages]);
  };

  private handleMemoryCommand = (args: string[]): string => {
    const facts = this.agentProcessor.getFacts();
    const [sub, ...rest] = args;
    const text = rest.join(' ').trim();
    switch (sub?.toLowerCase()) {
      case undefined:
      case '':
      case 'list': {
        const all = facts.list();
        if (all.length === 0) {
          return '🧠 No saved memories yet. Add one with /memory add <fact>, or ask the agent to remember something.';
        }
        return `🧠 Saved memories (${all.length}):\n\n${all
          .map(f => `• ${f.id}  [${f.scope}/${f.category}]  ${f.content}`)
          .join('\n')}\n\nRemove one with /memory forget <id>.`;
      }
      case 'add':
      case 'user': {
        if (!text) return `Usage: /memory ${sub} <fact>`;
        const result = facts.add({
          content: text,
          scope: sub === 'user' ? 'user' : 'project',
          source: 'user',
        });
        if (!result.ok) return `❌ ${result.error}`;
        return `🧠 ${result.duplicate ? 'Updated' : 'Saved'} (${result.fact.scope}): ${result.fact.content}`;
      }
      case 'forget':
      case 'delete': {
        if (!rest[0]) return 'Usage: /memory forget <id>';
        const removed = facts.remove(rest[0]);
        return removed ? `🗑️ Forgot: ${removed.content}` : `❌ No memory with id ${rest[0]}`;
      }
      default:
        return 'Usage: /memory [list] | /memory add <fact> | /memory user <fact> | /memory forget <id>';
    }
  };

  private getHelpText = (): string => {
    return `🔧 Shell AI Agent Commands:

BASIC COMMANDS:
  /help          - Show this help message
  /quit, /exit   - Exit the chat
  /clear         - Clear conversation history
  /model [name]  - Switch AI model or show current model
  /info          - Show agent status and capabilities
  /mcp           - Show MCP server status
  Ctrl+L         - Toggle the log viewer

CONTEXT & MEMORY:
  /context           - Show what is using the context window
  /compact [focus]   - Summarize older turns now to free up context
  /memory            - List saved memories (add | user | forget <id>)
  # <note>           - Add a note to this project's AGENTS.md
  /init              - Have the agent write an AGENTS.md for this project
  /prompt            - Show the current system prompt

CHANGES & SAFETY:
  /undo              - Revert the files changed in the last turn and drop that turn
  /plan              - Toggle plan mode (read-only investigation, then a plan)
  /mode [mode]       - Show or set the permission mode: default, acceptEdits, plan, bypass
  /jobs              - List background commands started by the agent

SESSIONS:
  /sessions          - List saved sessions for this project
  /resume <id>       - Continue a saved session
  shell-ai --continue / --resume <id> from the command line

AUTOCOMPLETE FEATURES:
  / + commands   - Type / to see available commands with descriptions
  @ + files      - Type @ to browse and reference files/folders
  ↑↓ arrows      - Navigate through autocomplete options
  Tab or Enter   - Select highlighted option
  Esc           - Cancel autocomplete

AUTONOMOUS FEATURES:
  • The agent automatically analyzes your requests
  • Uses appropriate tools without being asked
  • Asks for confirmation on potentially destructive actions
  • Provides context and explanations for its actions

EXAMPLE INTERACTIONS:
  "Show me the files in this directory"
  "What's in @package.json file?"
  "Create a new TypeScript file for user authentication"
  "Run the build command and tell me if there are any errors"
  "@src/components/ - what files are in this folder?"

The agent will automatically use tools like file operations, shell commands, and more based on your needs.
You can also reference specific files using @filename or @path/to/file.`;
  };

  private getStatusInfo = async (): Promise<string> => {
    const config = this.configManager.getConfig();
    const tools = toolRegistry.list();
    const memoryStats = { total: this.agentProcessor.getFacts().list().length };
    const agent = this.agentProcessor.getAgent();
    const usage = this.agentProcessor.getLastUsage();
    const contextLine = usage
      ? `${usage.contextUsed} / ${usage.contextWindow} tokens (${Math.round((usage.contextUsed / usage.contextWindow) * 100)}%)${usage.tokensPerSecond ? `, ${usage.tokensPerSecond.toFixed(1)} tok/s` : ''}`
      : `window ${agent.getContextWindow()} tokens`;

    return `📊 Shell AI Agent Status:

🤖 MODEL: ${config.currentModel}
🔗 SERVER: ${config.ollamaUrl} (${config.provider ?? 'ollama'})
📏 CONTEXT: ${contextLine}
🛡️ PERMISSIONS: ${agent.permissions.getMode()} mode
🧠 MEMORY: ${memoryStats.total} saved facts · session ${this.agentProcessor.getSessionId()}
🔧 TOOLS: ${tools.length} available (${config.enabledTools.length} enabled)
📝 LOG FILE: ${logger.getLogFilePath() ?? 'disabled'}

ENABLED TOOLS:
${tools
  .filter(tool => config.enabledTools.includes(tool.name) || tool.name.startsWith('mcp-'))
  .map(tool => `  • ${tool.name}: ${tool.description}`)
  .join('\n')}
  `;
  };

  private createAgentCallbacks(
    setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>,
    setAgentActions: React.Dispatch<React.SetStateAction<AgentAction | null>>,
    setPendingConfirmation: React.Dispatch<React.SetStateAction<any>>,
    setIsProcessing: React.Dispatch<React.SetStateAction<boolean>>
  ): AgentCallbacks {
    return {
      onThinking: (thought: string) => {
        setAgentActions({ type: 'thinking', content: thought });
      },
      onToolCall: (tool: string, params: Record<string, unknown>) => {
        setAgentActions({
          type: 'tool_call',
          content: `Using ${tool}...`,
          tool,
          parameters: params,
        });
      },
      onConfirmation: (content: string): Promise<boolean> => {
        return new Promise(resolve => {
          setPendingConfirmation({ content, callback: resolve });
        });
      },
      onResponse: message => {
        this.messages.push(message);
        setMessages([...this.messages]);
        // setAgentActions(null);
        // setIsProcessing(false);
      },
      onError: (error: string) => {
        const errorMessage: ChatMessage = {
          role: 'assistant',
          content: `❌ Error: ${error}`,
          timestamp: new Date(),
          display: true,
        };

        this.messages.push(errorMessage);
        setMessages([...this.messages]);
        setAgentActions(null);
        setIsProcessing(false);
      },
    };
  }
}
