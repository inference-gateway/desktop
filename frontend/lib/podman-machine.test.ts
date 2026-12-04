import { expect, test } from "bun:test";
import { knotsOf } from "./podman-machine";

test("a slider gets a knot on every step it spans", () => {
  expect(knotsOf(1, 14, 1)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  expect(knotsOf(2, 48, 4)).toEqual([4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48]);
  expect(knotsOf(100, 495, 50)).toEqual([100, 150, 200, 250, 300, 350, 400, 450]);
});

test("a long slider spaces its knots out instead of crowding them", () => {
  const knots = knotsOf(20, 4000, 50);
  expect(knots.length).toBeLessThanOrEqual(20);
  expect(knots[0]).toBe(200);
  expect(knots.at(-1)).toBe(4000);
});

test("a slider with no step or no range has no knots", () => {
  expect(knotsOf(1, 14, 0)).toEqual([]);
  expect(knotsOf(14, 1, 1)).toEqual([]);
});
