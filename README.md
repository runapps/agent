# @runappsai/agent

An agent harness: the model ↔ tool loop, a file workspace with skills, saved sessions, context compaction, a JavaScript sandbox — and a complete chat UI for web pages. It works with any OpenAI-compatible model API ([RunApps](https://www.runapps.ai), OpenAI, DeepSeek, OpenRouter, your own proxy) and has no runtime dependencies.

| Import | What | Runs in |
|---|---|---|
| `@runappsai/agent` | The core: `createAgent`, `openWorkspace`, providers, tools, skills | Browsers, workers |
| `@runappsai/agent/ui` | The chat UI: `renderChat`, dropdowns, themes | Browsers |

Modelled on [pi](https://pi.dev) (MIT): the compaction prompts, edit matching, template arguments and skills wording come from it.

**Status: test phase** — the API may still change.

## Install

Load it with a script tag in the page's `<head>`, after the RunApps SDK if the page uses that, and before your own scripts. The core and the UI are then on `window.RunAppsAgent`:

```html
<script src="https://www.runapps.ai/sdk/agent-latest.js"></script>
```

That is the only way to run it: every app uses the newest release, and a fix reaches yours without a rebuild. An app uploaded to RunApps with its own copy, or with a fixed version, is refused.

**With TypeScript, or a bundler,** install the types from this repository and import as usual. The package holds the types and the names, no code: what you import is the script tag's `RunAppsAgent`.

```sh
npm i -D github:runapps/agent          # and github:runapps/sdk-js for the RunApps client
```

```js
import { createAgent, openWorkspace, defineTool, openAIProvider } from "@runappsai/agent";
import { renderChat } from "@runappsai/agent/ui";
```

Run the same command again for the newest types. No access to GitHub? `npm i -D https://www.runapps.ai/sdk/agent-types-0.3.6.tgz` is the same package. `/// <reference types="@runappsai/agent/global" />` types the global for pages that import nothing.

The package on npm is no longer updated. Its last release, 0.3.6, is the one to use for a [command-line agent in Node](docs/node.md).

## Quick start: a chat in five minutes

```html
<div id="assistant" style="height: 640px"></div>

<script src="https://www.runapps.ai/sdk/agent-latest.js"></script>
<script type="module">
  const { renderChat, openWorkspace, openAIProvider, defineTool } = RunAppsAgent;

  // 1. Where the model calls go. Keep API keys on your server: point at your own proxy.
  const provider = openAIProvider({ baseURL: "/api/llm", models: "fetch" });

  // 2. A tool of your app's (optional).
  const getTime = defineTool({
    name: "get_time",
    description: "The current date and time in the user's timezone.",
    execute: () => new Date().toString(),
  });

  // 3. The chat. Each conversation gets its own directory of files in IndexedDB.
  const chat = renderChat(document.getElementById("assistant"), {
    provider,
    model: "gpt-4.1",
    appName: "My app",
    instructions: "You are the assistant inside My app. Be brief.",
    tools: [getTime],
    workspace: (sessionId) => openWorkspace(provider, { id: sessionId }),
    suggestions: ["What time is it?", "Write a haiku about Mondays"],
  });
  await chat.ready;
</script>
```

That is a full assistant: streaming Markdown replies, folded tool calls, a live "what it is doing" status, file attachments, a files panel, a skills menu, saved conversations, slash commands, settings (model, thinking level, limits), rewind, light/dark themes.

With [RunApps](https://www.runapps.ai) instead, users sign in and pay for their own usage — no proxy and no key on your side:

```html
<script src="https://www.runapps.ai/sdk/latest.js"></script>
<script src="https://www.runapps.ai/sdk/agent-latest.js"></script>
<script type="module">
  const client = new RunApps({ project: "my-app" });
  const chat = RunAppsAgent.renderChat(document.getElementById("assistant"), {
    client,
    workspace: (id) => RunAppsAgent.openWorkspace(client, { id }),
  });
</script>
```

## Quick start: an agent without any UI

```js
import { createAgent, defineTool, openAIProvider } from "@runappsai/agent";

const provider = openAIProvider({ baseURL: "/api/llm" });   // your own proxy, which holds the key

const addTodo = defineTool({
  name: "add_todo",
  description: "Add an item to the user's todo list.",
  parameters: {
    type: "object",
    properties: { text: { type: "string" }, due: { type: "string", description: "YYYY-MM-DD" } },
    required: ["text"],
    additionalProperties: false,
  },
  execute: async ({ text, due }) => { await db.todos.add({ text, due }); return `Added "${text}".`; },
});

const agent = createAgent(provider, {
  model: "deepseek-chat",
  instructions: "You manage the user's todo list.",
  tools: [addTodo],
  sandbox: false,        // no run_js
  askUser: false,        // no questions back to a user
});

agent.on("text_delta", (e) => { output.textContent += e.delta; });
const result = await agent.prompt("Add 'ship v2' for next Friday");
console.log(result.reason, result.usage);
```

## Documentation

| Guide | What is in it |
|---|---|
| [Providers](docs/providers.md) | Connecting a model API: `openAIProvider`, `runappsProvider`, writing your own, errors and retries |
| [The agent](docs/agent.md) | Runs, steering and queueing, stopping and continuing, events, permissions and dialogs, sessions, compaction, all options |
| [Tools](docs/tools.md) | `defineTool`, schemas, results, confirmations, progress, calls that go nowhere, MCP servers, the built-in tools |
| [Workspace and files](docs/workspace.md) | The virtual directory, mounting your app's data, a real folder, memory and project notes, prompt templates, PDFs, change events |
| [Skills](docs/skills.md) | Skill folders and zips, the app's skills, lazy skills, the user's skills, writing descriptions |
| [Chat UI](docs/chat-ui.md) | `renderChat` options and handle, what the UI does, commands, scheduled tasks, one-conversation mode, theming, dropdowns, debug |
| [Node and the command line](docs/node.md) | The last npm release: a folder as the workspace, storage on disk, terminal dialogs, PDFs |
| [API reference](docs/reference.md) | Every export in one place |

`examples/chat/index.html` is a complete page using everything (serve the repository's root and open `/examples/chat/index.html`).

## License

MIT
