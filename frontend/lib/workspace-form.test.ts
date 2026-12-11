import { expect, test } from "bun:test";
import {
  configOf,
  draftOf,
  draftProblem,
  EMPTY_WORKSPACE,
  formatEnv,
  hasCapability,
  imageTrailingCli,
  parseEnv,
  quantityOf,
  resourceProblems,
  runsInCluster,
  splitNames,
  volumesProblem,
  withCapability,
} from "./workspace-form";

const RECORDING = {
  id: "recording",
  label: "Recording",
  hint: "",
  env: [
    ["INFER_COMPUTER_USE_RECORDING_ENABLED", "true"],
    ["INFER_COMPUTER_USE_RECORDING_REQUIRE_APPROVAL", "false"],
  ] as [string, string][],
  forward_voice_samples: false,
};
const SPEECH = {
  id: "text-to-speech",
  label: "Text to speech",
  hint: "",
  env: [["INFER_TEXT_TO_SPEECH_ENABLED", "true"]] as [string, string][],
  forward_voice_samples: true,
};

test("names split on commas, spaces and new lines", () => {
  expect(splitNames("OPENAI_API_KEY, GH_TOKEN\nNPM_TOKEN ")).toEqual(["OPENAI_API_KEY", "GH_TOKEN", "NPM_TOKEN"]);
  expect(splitNames("  ")).toEqual([]);
});

test("an environment keeps values with equals signs and drops lines without a name", () => {
  const env = parseEnv("INFER_AGENT_MODEL=openai/gpt-4o\n\nFLAGS=a=b\n=orphan\nnoise");
  expect(env).toEqual({ INFER_AGENT_MODEL: "openai/gpt-4o", FLAGS: "a=b" });
  expect(parseEnv(formatEnv(env))).toEqual(env);
});

test("a draft turns back into the config it came from", () => {
  const config = {
    ...EMPTY_WORKSPACE,
    name: "dev",
    context: "k3d-dev",
    namespace: "agents",
    gateway_env: ["OPENAI_API_KEY"],
    forward_env: ["GH_TOKEN", "NPM_TOKEN"],
    env: { INFER_AGENT_MODEL: "openai/gpt-4o" },
    user_data: "#!/bin/sh\napt-get install -y gimp\n",
    volumes: [{ name: "footage", claim: "raw-footage", mount_path: "/mnt/footage", read_only: true }],
  };
  expect(configOf(draftOf(config))).toEqual(config);
});

test("user data must be a script, the one cloud-init format a workspace runs", () => {
  const draft = { ...draftOf(EMPTY_WORKSPACE), name: "desktop", compute: "k3d" };
  expect(draftProblem({ ...draft, user_data: "#cloud-config\npackages:\n  - gimp\n" })).toContain("#!");
  expect(draftProblem({ ...draft, user_data: "#!/bin/sh\napt-get install -y gimp\n" })).toBeNull();
  expect(draftProblem({ ...draft, user_data: "" })).toBeNull();
});

test("a kubernetes workspace needs a name, a context and a namespace", () => {
  const draft = draftOf(EMPTY_WORKSPACE);
  expect(draftProblem(draft)).toContain("name");
  expect(draftProblem({ ...draft, name: "dev" })).toContain("context");
  expect(draftProblem({ ...draft, name: "dev", context: "k3d-dev" })).toContain("namespace");
  expect(draftProblem({ ...draft, name: "dev", context: "k3d-dev", namespace: "agents" })).toBeNull();
});

test("a workspace on a cluster needs only a name, since the cluster gives it its connection", () => {
  const draft = { ...draftOf(EMPTY_WORKSPACE), name: "reviewer", compute: "k3d" };
  expect(draftProblem(draft)).toBeNull();
  expect(configOf(draft).compute).toBe("k3d");
});

test("a capability switched on and off again leaves what the person typed", () => {
  const typed = {
    ...draftOf(EMPTY_WORKSPACE),
    env: "INFER_AGENT_MODEL=openai/gpt-4o",
    user_data: "#!/bin/sh\napt-get install -y gimp\n",
  };
  const on = withCapability(typed, RECORDING, true);
  expect(hasCapability(on, RECORDING)).toBe(true);
  expect(parseEnv(on.env).INFER_AGENT_MODEL).toBe("openai/gpt-4o");
  expect(on.user_data).toBe(typed.user_data);
  expect(withCapability(on, RECORDING, true)).toEqual(on);
  expect(withCapability(on, RECORDING, false)).toEqual(typed);
});

test("a capability that needs the voice samples forwards them, and no other capability touches that", () => {
  const speaking = withCapability(draftOf(EMPTY_WORKSPACE), SPEECH, true);
  expect(speaking.forward_voice_samples).toBe(true);
  expect(hasCapability(speaking, SPEECH)).toBe(true);
  expect(configOf(speaking).forward_voice_samples).toBe(true);

  const recording = withCapability(speaking, RECORDING, true);
  expect(withCapability(recording, RECORDING, false).forward_voice_samples).toBe(true);
  expect(hasCapability({ ...speaking, forward_voice_samples: false }, SPEECH)).toBe(false);

  const silent = withCapability(speaking, SPEECH, false);
  expect(silent).toEqual(draftOf(EMPTY_WORKSPACE));
});

test("a workspace lacks a capability once one of its variables is changed by hand", () => {
  const on = withCapability(draftOf(EMPTY_WORKSPACE), RECORDING, true);
  const edited = { ...on, env: on.env.replace("RECORDING_ENABLED=true", "RECORDING_ENABLED=false") };
  expect(hasCapability(edited, RECORDING)).toBe(false);
  expect(hasCapability(draftOf(EMPTY_WORKSPACE), RECORDING)).toBe(false);
});

test("volumes need a name of their own, a claim and an absolute mount path", () => {
  const footage = { name: "footage", claim: "raw-footage", mount_path: "/mnt/footage", read_only: true };
  expect(volumesProblem([])).toBeNull();
  expect(volumesProblem([footage, { ...footage, name: "resolve", mount_path: "/opt/resolve" }])).toBeNull();
  expect(volumesProblem([{ ...footage, name: " " }])).toContain("volume 1 a name");
  expect(volumesProblem([{ ...footage, name: "Footage" }])).toContain("lowercase");
  expect(volumesProblem([footage, { ...footage, mount_path: "/mnt/other" }])).toContain("named footage");
  expect(volumesProblem([{ ...footage, claim: "" }])).toContain("claim");
  expect(volumesProblem([{ ...footage, mount_path: "mnt/footage" }])).toContain("starts with /");
});

test("a workspace with a volume it could not mount cannot be saved, and a saved one is trimmed", () => {
  const draft = { ...draftOf(EMPTY_WORKSPACE), name: "desktop", compute: "k3d" };
  const padded = { name: " footage ", claim: " raw-footage ", mount_path: " /mnt/footage ", read_only: false };
  expect(draftProblem({ ...draft, volumes: [{ ...padded, claim: "" }] })).toContain("claim");
  expect(draftProblem({ ...draft, volumes: [padded] })).toBeNull();
  expect(configOf({ ...draft, volumes: [padded] }).volumes).toEqual([
    { name: "footage", claim: "raw-footage", mount_path: "/mnt/footage", read_only: false },
  ]);
});

test("a read-only volume on a local cluster folder is saved on the folder's read-only claim", () => {
  const draft = { ...draftOf(EMPTY_WORKSPACE), name: "desktop", compute: "infer-k3s" };
  const footage = { name: "footage", claim: "folder-footage", mount_path: "/mnt/raw", read_only: true };
  expect(configOf({ ...draft, volumes: [footage] }).volumes[0].claim).toBe("folder-footage-ro");
});

test("an amount is a Kubernetes quantity and a request stays at or below its limit", () => {
  expect(quantityOf("500m")).toBe(0.5);
  expect(quantityOf(" 4Gi ")).toBe(4 * 2 ** 30);
  expect(quantityOf("1.5")).toBe(1.5);
  expect(quantityOf("100n")).toBeCloseTo(1e-7);
  expect(quantityOf("250u")).toBeCloseTo(2.5e-4);
  for (const bad of ["4GB", "two", "-1", "1 Gi", ""]) expect(quantityOf(bad)).toBeNull();

  const empty = EMPTY_WORKSPACE.resources;
  expect(resourceProblems(empty)).toEqual({});
  expect(resourceProblems({ ...empty, cpu_request: "2", cpu_limit: "2000m", memory_limit: "8Gi" })).toEqual({});
  expect(resourceProblems({ ...empty, memory_limit: "8GB" }).memory_limit).toContain("Kubernetes quantity");
  expect(resourceProblems({ ...empty, memory_request: "8Gi", memory_limit: "4096Mi" }).memory_request).toContain(
    "above the limit",
  );

  const draft = draftOf({ ...EMPTY_WORKSPACE, name: "studio", context: "k3d", namespace: "agents" });
  const wrong = { ...empty, cpu_limit: "lots" };
  expect(draftProblem({ ...draft, resources: wrong })).toContain("CPU and memory");
  expect(draftProblem({ ...draft, kind: "machine", resources: wrong })).toBeNull();
  expect(runsInCluster({ compute: "infer-k3s", kind: "" })).toBe(true);
});

test("an older computer image than the installed CLI is offered the CLI's tag", () => {
  expect(imageTrailingCli("ghcr.io/inference-gateway/computer:0.270.3", "0.275.0")).toBe(
    "ghcr.io/inference-gateway/computer:0.275.0",
  );
  expect(imageTrailingCli("ghcr.io/inference-gateway/computer:0.275.0", "0.275.0")).toBeNull();
  expect(imageTrailingCli("ghcr.io/inference-gateway/computer:0.276.0", "0.275.0")).toBeNull();
  expect(imageTrailingCli("ghcr.io/inference-gateway/computer:latest", "0.275.0")).toBeNull();
  expect(imageTrailingCli("ghcr.io/inference-gateway/computer:0.270.3", "dev")).toBeNull();
  expect(imageTrailingCli("ghcr.io/inference-gateway/computer:0.270.3", undefined)).toBeNull();
  expect(imageTrailingCli("registry.local/computer:0.1.0", "0.275.0")).toBeNull();
});
