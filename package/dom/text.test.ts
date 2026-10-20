import { expect, test } from "bun:test"
import { glyphInkRect, validateFontAtlas } from "./text"

test("DOM MSDF placement preserves padding, bearings and baseline at CSS font size", () => {
  // A 64px baked glyph at 16px CSS size, with a negative left bearing.
  expect(glyphInkRect({ id: 106, x: 0, y: 0, width: 20, height: 66, xoffset: -5, yoffset: 6 },
    16, 64, 56, 100, 40)).toEqual({ left: 98.75, top: 27.5, right: 103.75, bottom: 44 })
})

test("font atlas validation rejects corrupt metrics, duplicate glyphs and out-of-bounds tiles", () => {
  const valid = { info: { size: 64 }, common: { scaleW: 128, scaleH: 128, base: 50 }, chars: [{ id: 65, x: 0, y: 0, width: 20, height: 40 }] };
  expect(validateFontAtlas(valid)).toBe(valid);
  for (const bad of [null, {}, { ...valid, info: { size: 0 } },
    { ...valid, chars: [valid.chars[0], valid.chars[0]] },
    { ...valid, chars: [{ ...valid.chars[0], x: 120 }] },
    { ...valid, distanceField: { distanceRange: NaN } }]) {
    expect(() => validateFontAtlas(bad)).toThrow();
  }
});

test("text-transform maps each code point to the glyph the browser paints", async () => {
  const { transformCode, transformOf, styleOf } = await import("./text")
  const a = "a".codePointAt(0)!, A = "A".codePointAt(0)!
  expect(transformCode(a, "uppercase", false)).toBe(A)
  expect(transformCode(A, "lowercase", false)).toBe(a)
  expect(transformCode(a, "capitalize", true)).toBe(A)
  expect(transformCode(a, "capitalize", false)).toBe(a)
  expect(transformCode(a, "none", true)).toBe(a)
  // ß uppercases to two letters: not one glyph, so the run stays native.
  expect(transformCode("ß".codePointAt(0)!, "uppercase", false)).toBeNull()
  expect(transformCode("é".codePointAt(0)!, "uppercase", false)).toBe("É".codePointAt(0)!)
  expect(transformOf("full-width")).toBeNull()
  expect(styleOf("oblique 10deg")).toBe("italic")
  expect(styleOf("normal")).toBe("normal")
})

test("font weights match the way CSS picks a face", async () => {
  const { matchFontWeight } = await import("./font-match")
  expect(matchFontWeight([400, 600], 700)).toBe(600) // <strong> on a 600 face
  expect(matchFontWeight([400, 600], 400)).toBe(400)
  expect(matchFontWeight([300, 600], 400)).toBe(300) // 400: ≤500 above, then lighter
  expect(matchFontWeight([450, 600], 400)).toBe(450)
  expect(matchFontWeight([600, 800], 500)).toBe(600)
  expect(matchFontWeight([400, 800], 600)).toBe(800) // >500: heavier first
  expect(matchFontWeight([200, 400], 300)).toBe(200) // <400: lighter first
  expect(matchFontWeight([], 400)).toBeNull()
})
