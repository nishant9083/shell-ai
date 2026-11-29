# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| 2.x | Yes |
| 1.x | Security fixes only until 2.0 is released |

Version 1.x had a known approval bypass, so please upgrade: parallel tool calls could skip approval, and the model could approve its own calls.

## Reporting a vulnerability

Please report it privately: open a [private security advisory](https://github.com/nishant9083/shell-ai/security/advisories/new) on GitHub. Do not open a public issue.

Include:
- what the problem is and its impact
- steps to reproduce
- a suggested fix, if you have one

We aim to reply within 48 hours and to assess the report within 7 days. Critical issues are fixed as fast as possible. We credit reporters in the advisory unless you prefer otherwise.

## Security model

Shell AI runs an AI model that can read files, change files and run commands on your machine. Its protections:

- **Approval in the agent, not the model.** Every tool call is checked by the permission engine before it runs. The model has no way to approve its own calls. Edits show a diff and commands show the exact command line before you approve.
- **Destructive commands are always blocked,** in every mode including `bypass`. Examples: deleting `/`, `~` or a drive root, formatting disks, writing to disk devices, shutdown, fork bombs.
- **Permission modes and rules** let you allow less, or more, deliberately. Deny rules always win over allow rules.
- **Project files need trust.** MCP servers and hooks defined in a repository don't run until you have reviewed and trusted them. Changing them requires trust again.
- **Edits are checked.** The agent can only edit files it has read and that have not changed since. Every change is checkpointed, so `/undo` reverts it.
- **Local by default.** The model runs on your machine or a server you choose; code is not sent anywhere else. Only `web_fetch` and `web_search` reach the internet, and both ask first.
- **Secrets stay out of logs.** API keys, tokens and similar values are removed before anything is written to the logs, and memories that look like secrets are refused.

What it does **not** do:
- **No sandbox.** Approved commands run with your user's rights. Read commands before approving them.
- **`bypass` mode means trust.** Only use it in a disposable environment, such as a container or VM.
- **Remote servers see your code.** If you use a model server on another machine, your code and prompts are sent to it. Use HTTPS, or a trusted network.
- **Prompt injection is possible.** Files, web pages and MCP tool results can contain instructions aimed at the model. The approval step is your protection. Be careful with `acceptEdits` or allow rules in untrusted repositories.
