<h1 align="center">Inference Gateway Desktop</h1>

<p align="center">
  A native desktop app for AI agents that work on your computer - with any model provider and your own API keys.
</p>

<p align="center">
  <a href="https://github.com/inference-gateway/desktop/actions/workflows/ci.yml"><img src="https://github.com/inference-gateway/desktop/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/inference-gateway/desktop/actions/workflows/e2e.yml?query=branch%3Amain+event%3Apush"><img src="https://github.com/inference-gateway/desktop/actions/workflows/e2e.yml/badge.svg?branch=main&event=push" alt="E2E"></a>
  <a href="https://github.com/inference-gateway/desktop/actions/workflows/tasks.yml"><img src="https://github.com/inference-gateway/desktop/actions/workflows/tasks.yml/badge.svg" alt="OpenTask"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue.svg" alt="License"></a>
  <img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white" alt="React">
  <img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white" alt="Tauri">
</p>

Like Codex or Co-Work, but provider-agnostic: OpenAI, Anthropic, Google, local Ollama models or any OpenAI-compatible endpoint, all from one window. No silos, no vendor lock-in.

## What you can do

- **Chat and code in your projects** - the agent runs in the project directory you pick, with file tools sandboxed to it.
- **Give agents their own computer** - run an agent on a Kubernetes workspace, watch its screen inside its chat or under **Computers**, and take over the mouse and keyboard when it gets stuck. Each workspace has its own **Computer use**, **Recording** and **Text to speech** switches in Settings > Workspaces, on by default, and its computers browse in their own Chromium - the ones in Settings > General, and the speech one in Settings > Voice samples, cover this computer only. A workspace can also mount **volumes** - existing claims of its namespace, read-only where the agent should copy before it edits - so a heavy app or raw footage is not downloaded to every machine. **Pre-pull image on all nodes** in the workspace form pulls its image onto every node of the cluster ahead of time, so the first session on a node does not wait for the pull. On the local cluster, Settings > Compute shares **folders of this computer** with its workspaces - mounted straight from here with no copy, read-only for every workspace or for one.
- **Drive your browser** - the [opentask](https://github.com/inference-gateway/opentask) extension lets the agent navigate, click, type and read tabs in your everyday browser.
- **Write your own agents** - Markdown files with a name, instructions, model and face. Agents can hand work to each other.
- **Schedule agents** - a prompt runs on a cron schedule on this computer or on GitHub Actions, and GitHub issues become tasks an agent picks up.
- **Make content** - talking-avatar clips, text to speech, text to video and camera footage stabilised with Gyroflow on a timeline in Content projects.
- **Stay portable** - the app updates itself, and Export / Import moves your settings, sidebar projects, A2A agents, scheduled jobs, snippets and skills to a new machine. [docs/export-import.md](docs/export-import.md) lists what does not travel.

## Install

Download the asset for your platform from the [latest release](https://github.com/inference-gateway/desktop/releases/latest):

| Platform | Download |
| --- | --- |
| macOS (Apple Silicon and Intel) | `.dmg` |
| Linux x86_64 | `.AppImage`, `.deb` or `.rpm` |
| Windows x64 | `-setup.exe` or `.msi` |

Releases are not signed by Apple or Microsoft, so the first launch needs one extra click: on macOS right-click > Open and confirm, on Windows choose "More info" > "Run anyway". On first run the app downloads the `infer` CLI and the gateway into `~/.infer/` (on Windows you install the gateway yourself, see [How it works](docs/how-it-works.md)). Then add your provider keys under Settings > API Keys and start chatting.

## Learn more

- [Chat](docs/chat.md) - the four agent modes, plans and approvals, and the composer's prefixes, menus and per-message actions.
- [How it works](docs/how-it-works.md) - the gateway and CLI, working directory and sandbox, updates, supported platforms.
- [Agents and computers](docs/agents.md) - write your own agents and give them a machine of their own.
- [Rooms](docs/rooms.md) - talk to several agents in one place, routed by mention or a router model.
- [A2A agents](docs/agents.md#a2a-agents) - Settings > Agents: catalog agents in containers and remote agents by URL that a chat hands tasks to.
- [Scheduled jobs and GitHub tasks](docs/scheduling.md) - Settings > GitHub: jobs on a cron schedule on the local or the github backend, the Actions secrets, and issues as tasks.
- [MCP servers](docs/mcp.md) - Settings > MCPs end to end: hosted and container servers, headers whose values are secrets, where a server goes.
- [The Mac's GPU](docs/gpu.md) - run the local cluster on Podman so its computers use this Mac's GPU.
- [Browser use](docs/browser-use.md) - connect the opentask extension.
- [Avatars](docs/avatars.md) - lip-synced talking clips of yourself in Content projects.
- [Content projects](docs/content.md) - the app's own timeline: media pool, voice and captions, cards, stabilisation, undo and export.
- [Voice samples](docs/voice.md) - record your voice and pick the speech model that clones it.
- [Models](docs/models.md) - the Hugging Face download library on this computer.
- [On-demand GPU](docs/on-demand-gpu.md) - Settings > Compute: rent a RunPod GPU that serves a GGUF with llama.cpp, ended once idle.
- [Export / Import](docs/export-import.md) - what moves to a new machine, and what stays.
- [examples/computer-use](examples/computer-use) - three agents on Debian desktops in a local Kubernetes cluster.
- [examples/filmcraft](examples/filmcraft) - an editor agent with FilmCraft on every computer, from a folder shared with the local cluster.
- [examples/drone-footage](examples/drone-footage) - an agent edits raw drone footage end to end: stabilisation, a color grade, ElevenLabs sound and one export per platform shape.
- [examples/feature-video](examples/feature-video) - a `feature-editor` agent turns a screen recording into a tutorial: it cuts, speeds up and zooms, adds captions and cards and speaks the narration in your voice, with a draft to approve before the final export.
- [examples/voiceover](examples/voiceover) - a screen recording becomes a voiced, captioned MP4 on the app's own timeline, token-free in mock mode.
- [examples/a2a-agent](examples/a2a-agent) - a chat hands a task to an A2A agent served on localhost, token-free in mock mode.
- [examples/scheduled-job](examples/scheduled-job) - a one-off job fires within a minute and its run shows up as a chat, token-free in mock mode.

## Development

Built with [Tauri](https://tauri.app) and a [React](https://react.dev) + [TypeScript](https://www.typescriptlang.org/) frontend (Bun + Vite, Tailwind v4 + shadcn/ui), powered by [Inference Gateway](https://docs.inference-gateway.com/). See [CONTRIBUTING.md](CONTRIBUTING.md) for prerequisites, local setup and building.
