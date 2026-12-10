import { expect, test } from "bun:test";
import { modeAfterPlan, nextMode } from "./agent-mode";

test("modes cycle in the CLI's Shift+Tab order and wrap", () => {
  expect(nextMode("standard")).toBe("plan");
  expect(nextMode("plan")).toBe("auto");
  expect(nextMode("auto")).toBe("auto-with-judge");
  expect(nextMode("auto-with-judge")).toBe("standard");
});

test("an accepted plan runs in auto or standard, a rejected one keeps planning", () => {
  expect(modeAfterPlan("accept")).toBe("auto");
  expect(modeAfterPlan("accept_standard")).toBe("standard");
  expect(modeAfterPlan("reject")).toBeNull();
});
