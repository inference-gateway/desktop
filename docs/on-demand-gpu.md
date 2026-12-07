# On-demand GPU (RunPod)

**On-demand GPU** under Settings > **Compute** rents a RunPod GPU that serves a GGUF model with llama.cpp's server, and points the gateway's `llamacpp` provider at it. It sits below the clusters there because it is one more kind of compute, the kind the CLI's `infer compute gpus` rents from the terminal. The model then shows up in the model pickers as `llamacpp/<owner/repo:quant>`, next to every other provider's models. RunPod bills the pod by the hour from the moment it is deployed until it is terminated.

## Set it up

1. Press **Add RunPod key**, paste an API key from the RunPod console into **RunPod API key** and press Enter or **Save RunPod key**. It is kept as `RUNPOD_API_KEY` in `~/.infer/auth.yaml`, where `infer compute gpus` reads it too. The desktop uses it only to talk to RunPod. It never hands it to the gateway, an agent, a computer or an MCP server, since it rents GPUs on your bill. The field stays once a key is saved, and a blank key removes it.
2. Pick a **GPU type** and a **Model to serve**. Every listed GPU has room for a 7-14B model at Q4. The models are six Q4_K_M GGUFs - Ornith 1.0 9B, Llama 3.1 8B, Qwen 2.5 7B, Mistral 7B, Phi-4 14B and Gemma 2 9B - or **Another GGUF from Hugging Face**, written as `owner/repo:quant`, such as `bartowski/phi-4-GGUF:Q4_K_M`.
3. **Deploy GPU pod** rents one GPU on RunPod's Secure Cloud running `ghcr.io/ggml-org/llama.cpp:server-cuda`, with a 50 GB container disk and no volume. llama.cpp downloads the model from Hugging Face, puts every layer on the GPU and asks for a random token on every call.

The pod reads **Starting** while it downloads and loads the model, and **Running** once llama.cpp answers. That takes a few minutes, longer for a large model.

## While it runs

The pod card shows the model's name in the pickers, the endpoint (`https://<pod id>-8080.proxy.runpod.net`) and the token, each with a copy button, and when the pod was deployed.

Deploying and terminating restart the gateway with `LLAMACPP_API_URL=<endpoint>/v1` and `LLAMACPP_API_KEY=<token>`, so a reply that is streaming at that moment is cut. `gateway.url` stays as it is - every request still goes through the desktop's own gateway, with its key injection and telemetry.

The desktop runs one pod at a time - terminate it before you deploy another. It records the pod in `~/.infer/gpu.yaml`, readable by you only since it holds the token.

**Terminate GPU pod** deletes the pod on RunPod and billing stops. Its model leaves the pickers.

## Idle timeout

While the pod serves, the desktop reads its llama.cpp metrics every 30 seconds. A pod that has generated nothing and had no request running for the **Idle timeout** - 5 minutes to begin with - is terminated. So is a pod that never serves within 30 minutes of its deploy, such as one whose model is too large for its GPU or does not exist, and a running pod whose llama.cpp has stopped answering for the idle timeout. 0 minutes turns all three off, and the pod runs until you terminate it.

The desktop watches only while it is open. A pod left running when you quit keeps billing until you open the app again or terminate it in the RunPod console. A pod terminated in the console is noticed on the next look, and its record goes.

## Pods on this account

**List RunPod pods** shows every pod of the account, whoever started it, with its status, GPU and hourly rate.

## Errors

RunPod's refusals show as `RunPod <status>: <message>`, such as a 401 for a wrong key, or the message RunPod gives when the account is out of credit or the GPU type has no capacity left. If the desktop cannot record a pod it just deployed, it terminates the pod again and says so.

## Mock mode

With `DESKTOP_MOCK=true` the app rents nothing. A deploy makes the pod `mock-pod`, which serves at once, and the list shows one other pod, `mock-training-pod`. A key is still needed, and any text will do.
