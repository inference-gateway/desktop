# Browser use (opentask extension)

Settings > General > **Browser Use** lets the agent drive your everyday browser through the [opentask](https://github.com/inference-gateway/opentask) extension - navigate, click, type, read, screenshot and list tabs - which is usually cheaper and more reliable than Computer Use.

Enabling it writes `~/.infer/browser_use.yaml` (`enabled: true`, `backend: extension`, and a generated `extension.token` if none is set) and restarts the `infer daemon` the app runs its chats through. The daemon binds `127.0.0.1:52789` (`binding.port` in `~/.infer/daemon.yaml`, or `extension.port`) for the extension, the desktop and any standalone `infer` session alike.

Paste the port and token shown in Settings into the extension options. The globe icon in the status bar, beside the Artifacts button and the agent mode button at the right end, is shown only while Browser Use is on: grey until the extension connects, then green, as the daemon reports the extension's state. Clicking the green globe offers to disconnect, which turns Browser Use off. Every chat is a thread of the daemon, so the agent's `browser_*` tools reach the extension through it, and the extension's side panel shows the same threads.

## On an agent's computer

An agent with a [computer of its own](agents.md#a-computer-of-their-own) browses on that computer instead. The CLI's computer image ships Chromium with opentask and pairs the two at every boot - a fresh token goes to the extension through Chromium's managed policy and to the computer's daemon, on port 52790 - so the browser tools work there with nothing to set up. Chromium does not start with the computer. Once an agent opens it, the extension connects on its own, with no options to fill in. A workspace that wants a pairing of its own sets `INFER_BROWSER_USE_EXTENSION_TOKEN` or `INFER_BROWSER_USE_EXTENSION_PORT` in its environment in Settings > Workspaces, and the image follows it. Install anything else the agents need with the workspace's **User data**.
