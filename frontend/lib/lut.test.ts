import { describe, expect, test } from "bun:test";
import { parseCube, type Lut } from "./lut";

const IDENTITY_2 = `# an identity cube, red changing fastest
TITLE "identity # 2"
LUT_3D_SIZE 2

0 0 0
1 0 0
0 1 0
1 1 0
0 0 1
1 0 1
0 1 1
1 1 1
`;

const entry = (lut: Lut, r: number, g: number, b: number) => {
  const i = ((b * lut.size + g) * lut.size + r) * 3;
  return [...lut.data.slice(i, i + 3)];
};

describe("parseCube", () => {
  test("an identity 2x2x2 cube maps every corner to itself", () => {
    const lut = parseCube(IDENTITY_2);
    expect(lut.size).toBe(2);
    expect(lut.min).toEqual([0, 0, 0]);
    expect(lut.max).toEqual([1, 1, 1]);
    for (const [r, g, b] of [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
      [1, 1, 0],
      [1, 1, 1],
    ]) {
      expect(entry(lut, r, g, b)).toEqual([r, g, b]);
    }
  });

  test("DOMAIN_MIN/DOMAIN_MAX, Windows line endings and trailing comments are read", () => {
    const text = IDENTITY_2.replace(
      "LUT_3D_SIZE 2",
      "LUT_3D_SIZE 2 # size\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 2 4 8",
    ).replace(/\n/g, "\r\n");
    const lut = parseCube(text);
    expect(lut.max).toEqual([2, 4, 8]);
    expect(entry(lut, 1, 1, 1)).toEqual([1, 1, 1]);
  });

  test("LUT_3D_INPUT_RANGE sets the same range on every channel", () => {
    expect(parseCube(IDENTITY_2.replace("LUT_3D_SIZE 2", "LUT_3D_SIZE 2\nLUT_3D_INPUT_RANGE 0 4")).max).toEqual([
      4, 4, 4,
    ]);
  });

  test("a 1D LUT is rejected as unsupported", () => {
    expect(() => parseCube("LUT_1D_SIZE 2\n0 0 0\n1 1 1\n")).toThrow("1D LUTs are not supported");
  });

  test("a missing size, a wrong entry count, a bad line or an empty domain is rejected", () => {
    expect(() => parseCube("0 0 0\n")).toThrow("no LUT_3D_SIZE");
    expect(() => parseCube("LUT_3D_SIZE 1\n0 0 0\n")).toThrow("outside 2-256");
    expect(() => parseCube(IDENTITY_2.replace("1 1 1\n", ""))).toThrow("needs 8 entries, found 7");
    expect(() => parseCube(IDENTITY_2.replace("1 1 1", "1 1"))).toThrow("not an RGB triple");
    expect(() => parseCube(IDENTITY_2.replace("LUT_3D_SIZE 2", "LUT_3D_SIZE 2\nDOMAIN_MAX 0 1 1"))).toThrow(
      "DOMAIN_MIN must be below DOMAIN_MAX",
    );
  });
});
