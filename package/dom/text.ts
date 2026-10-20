/**
 * Layout DOM text into createMsdfGlyphs instance data.
 *
 * How to use: packDomTextGroups(element, matchAtlas) after matching baked bmfonts.
 * dst is each character's Range rect in element 0..1. Missing glyphs fail the run
 * so native type stays. Mixed weight and style are split per atlas, not
 * screenshoted. `text-transform` maps each code point to the glyph the browser
 * drew (uppercase, lowercase, capitalize); a mapping that changes length (ß → SS)
 * fails the run.
 */
export type BmfontChar = { id: number; x: number; y: number; width: number; height: number; xoffset?: number; yoffset?: number }
export type BmfontAtlas = {
  chars: BmfontChar[]
  info?: { size: number }
  common: { scaleW: number; scaleH: number; base?: number }
  distanceField?: { distanceRange?: number }
}

/** Atlas rectangles include distance-field padding, unlike DOM advance boxes. */
export function glyphInkRect(glyph: BmfontChar, fontSize: number, atlasSize: number,
  atlasBase: number, left: number, baseline: number) {
  const scale = fontSize / Math.abs(atlasSize)
  const x = left + (glyph.xoffset ?? 0) * scale
  const y = baseline + ((glyph.yoffset ?? 0) - atlasBase) * scale
  return { left: x, top: y, right: x + glyph.width * scale, bottom: y + glyph.height * scale }
}

export type TextGlyphGroup = {
  atlas: BmfontAtlas
  glyphData: Float32Array
  glyphCount: number
}

function weightOf(value: string) {
  if (value === "bold" || value === "bolder") return 700
  if (value === "normal" || value === "lighter") return 400
  const n = parseInt(value, 10)
  return Number.isFinite(n) ? n : 400
}

export type FontStyleName = "normal" | "italic"

/** `italic` and `oblique` both match an italic atlas. */
export function styleOf(value: string): FontStyleName {
  return value === "normal" ? "normal" : "italic"
}

export { matchFontWeight } from "./font-match"

export type TextTransform = "none" | "uppercase" | "lowercase" | "capitalize"

export function transformOf(value: string): TextTransform | null {
  return value === "none" || value === "uppercase" || value === "lowercase" || value === "capitalize" ? value : null
}

/**
 * The code point the browser paints for `code` under `transform`, or null when
 * the mapping is not one code point. `wordStart` is true for the first letter
 * of a word (capitalize).
 */
export function transformCode(code: number, transform: TextTransform, wordStart: boolean): number | null {
  if (transform === "none") return code
  const char = String.fromCodePoint(code)
  const out = transform === "uppercase" || transform === "capitalize" && wordStart ? char.toUpperCase()
    : transform === "lowercase" ? char.toLowerCase() : char
  const mapped = out.codePointAt(0)
  return mapped !== undefined && String.fromCodePoint(mapped) === out ? mapped : null
}

const wordBreak = /[\s\u00a0\-\u2010-\u2015/(\[{"'\u2018\u201c]/

export function familyOf(fontFamily: string) {
  return fontFamily.split(",")[0]?.replace(/['"]/g, "").trim() ?? ""
}

export function glyphMap(atlas: BmfontAtlas) {
  const chars = new Map<number, BmfontChar>()
  for (const glyph of atlas.chars) chars.set(glyph.id, glyph)
  return chars
}

export function packDomTextGroups(
  element: HTMLElement,
  match: (family: string, weight: number, style: FontStyleName) => BmfontAtlas | null,
) {
  const box = element.getBoundingClientRect()
  // Browsers snap text baselines to whole device pixels in page space (fluid
  // layouts make every box fractional); glyphs follow, or they sit up to a
  // device pixel off the native text. Horizontal positions stay subpixel.
  const dpr = window.devicePixelRatio || 1
  const scrollY = window.scrollY
  const snapBaseline = (y: number) => Math.round((y + scrollY) * dpr) / dpr - scrollY
  const width = Math.max(box.width, 1)
  const height = Math.max(box.height, 1)
  const buckets = new Map<BmfontAtlas, { chars: Map<number, BmfontChar>; instances: number[] }>()
  let missing = 0
  const baseStyle = getComputedStyle(element)
  const range = document.createRange()
  const measure = document.createElement("canvas").getContext("2d")
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  // Capitalize works across inline boundaries: "<b>a</b>b" is one word.
  let wordStart = true
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text
    const parent = text.parentElement
    if (!parent) continue
    const style = getComputedStyle(parent)
    const transform = transformOf(style.textTransform)
    if (style.color !== baseStyle.color || !transform ||
      style.direction !== "ltr" || style.textShadow !== "none" || style.transform !== "none" ||
      Number(style.opacity) !== 1 || style.visibility !== "visible" || style.display === "none") {
      if (text.data.trim()) missing++
      continue
    }
    const atlas = match(familyOf(style.fontFamily), weightOf(style.fontWeight), styleOf(style.fontStyle))
    if (!atlas) {
      if (text.data.trim()) missing++
      continue
    }
    let bucket = buckets.get(atlas)
    if (!bucket) {
      bucket = { chars: glyphMap(atlas), instances: [] }
      buckets.set(atlas, bucket)
    }
    const atlasW = Math.max(atlas.common.scaleW, 1)
    const atlasH = Math.max(atlas.common.scaleH, 1)
    const fontSize = parseFloat(style.fontSize)
    if (!measure || !atlas.info?.size || atlas.common.base === undefined) {
      if (text.data.trim()) missing++
      continue
    }
    // Measured at the device size: Blink rounds a font's ascent to whole
    // device pixels (layout runs zoomed by the device scale factor).
    measure.font = `${style.fontStyle} ${style.fontWeight} ${fontSize * dpr}px ${style.fontFamily}`
    const ascent = measure.measureText("Mg").fontBoundingBoxAscent / dpr
    if (!Number.isFinite(ascent)) { missing++; continue }
    const value = text.data
    for (let i = 0; i < value.length;) {
      const start = i
      const source = value.codePointAt(i)!
      i += source > 0xffff ? 2 : 1
      const atWordStart = wordStart
      wordStart = wordBreak.test(String.fromCodePoint(source))
      if (source === 10 || source === 13 || source === 32) continue
      range.setStart(text, start)
      range.setEnd(text, i)
      const rect = range.getBoundingClientRect()
      if (rect.width < 0.2 && rect.height < 0.2) continue
      const code = transformCode(source, transform, atWordStart)
      if (code === null) { missing++; continue }
      const glyph = bucket.chars.get(code)
      if (!glyph || glyph.width <= 0 || glyph.height <= 0) {
        missing++
        continue
      }
      const ink = glyphInkRect(glyph, fontSize, atlas.info.size, atlas.common.base, rect.left, snapBaseline(rect.top + ascent))
      bucket.instances.push(
        (ink.left - box.left) / width,
        (ink.top - box.top) / height,
        (ink.right - box.left) / width,
        (ink.bottom - box.top) / height,
        glyph.x / atlasW, glyph.y / atlasH,
        (glyph.x + glyph.width) / atlasW, (glyph.y + glyph.height) / atlasH,
      )
    }
  }
  const groups: TextGlyphGroup[] = []
  for (const [atlas, bucket] of buckets) {
    groups.push({
      atlas,
      glyphData: new Float32Array(bucket.instances),
      glyphCount: bucket.instances.length / 8,
    })
  }
  return { groups, missing, width, height, boxAspect: width / height }
}

/** Reject invalid metrics before any native text can be hidden. */
export function validateFontAtlas(value: unknown): BmfontAtlas {
  const a = value as BmfontAtlas;
  const positive = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0;
  if (!a || !Array.isArray(a.chars) || !positive(Math.abs(a.info?.size ?? 0)) ||
    !positive(a.common?.scaleW) || !positive(a.common?.scaleH) || !Number.isFinite(a.common?.base) ||
    (a.distanceField?.distanceRange !== undefined && !positive(a.distanceField.distanceRange)))
    throw new Error("Invalid font atlas metrics");
  const ids = new Set<number>();
  for (const g of a.chars) {
    if (!Number.isInteger(g.id) || ids.has(g.id) ||
      ![g.x, g.y, g.width, g.height, g.xoffset ?? 0, g.yoffset ?? 0].every(Number.isFinite) ||
      g.x < 0 || g.y < 0 || g.width < 0 || g.height < 0 ||
      g.x + g.width > a.common.scaleW || g.y + g.height > a.common.scaleH)
      throw new Error("Invalid font atlas glyph bounds");
    ids.add(g.id);
  }
  return a;
}
