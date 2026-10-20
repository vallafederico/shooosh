/**
 * Parse computed CSS colours for GPU materials. Hex, rgb() and color(srgb)
 * parse directly; other syntax (oklab, oklch, lab, color-mix: Tailwind 4's
 * opacity modifiers compute to these) resolves through a 1×1 canvas in the
 * browser, cached per value. Anything else stays native.
 */
export function parseCssColor(value: string): [number, number, number, number] | null {
  const raw = value.trim().toLowerCase()
  if (!raw || raw === "transparent") return [0, 0, 0, 0]
  const srgb = /^color\(\s*srgb\s+([^)]+)\)$/.exec(raw)
  if (srgb) {
    const parts = srgb[1]!.replace("/", " ").trim().split(/\s+/).map(p => p.endsWith("%") ? parseFloat(p) / 100 : parseFloat(p))
    if (parts.length >= 3 && parts.every(Number.isFinite)) {
      const clamp = (v: number) => Math.min(1, Math.max(0, v))
      return [clamp(parts[0]!), clamp(parts[1]!), clamp(parts[2]!), parts[3] === undefined ? 1 : clamp(parts[3])]
    }
  }
  const hex = /^#([0-9a-f]{3,8})$/.exec(raw)
  if (hex) {
    const h = hex[1]!
    if (h.length === 3 || h.length === 4) {
      const r = parseInt(h[0]! + h[0]!, 16) / 255
      const g = parseInt(h[1]! + h[1]!, 16) / 255
      const b = parseInt(h[2]! + h[2]!, 16) / 255
      const a = h.length === 4 ? parseInt(h[3]! + h[3]!, 16) / 255 : 1
      return [r, g, b, a]
    }
    if (h.length === 6 || h.length === 8) {
      const r = parseInt(h.slice(0, 2), 16) / 255
      const g = parseInt(h.slice(2, 4), 16) / 255
      const b = parseInt(h.slice(4, 6), 16) / 255
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1
      return [r, g, b, a]
    }
    return null
  }
  const rgb = /^(?:rgb|rgba)\(\s*([^\)]+)\)$/.exec(raw)
  if (!rgb) return resolveWithCanvas(raw)
  const body = rgb[1]!.replace(/\//g, " ").replace(/,/g, " ").trim().split(/\s+/)
  if (body.length < 3) return null
  const n = (part: string, i: number) => {
    if (part.endsWith("%")) return Math.min(1, Math.max(0, parseFloat(part) / 100))
    const value = parseFloat(part)
    if (!Number.isFinite(value)) return null
    return i < 3 && value > 1 ? value / 255 : value
  }
  const r = n(body[0]!, 0), g = n(body[1]!, 1), b = n(body[2]!, 2)
  const a = body[3] !== undefined ? n(body[3]!, 3) : 1
  if (r === null || g === null || b === null || a === null) return null
  return [r, g, b, a]
}

const resolved = new Map<string, [number, number, number, number] | null>()
let probe: CanvasRenderingContext2D | null | undefined

/** Let the browser convert any colour it understands to sRGB bytes (unpremultiplied). */
function resolveWithCanvas(value: string): [number, number, number, number] | null {
  if (resolved.has(value)) return resolved.get(value)!
  if (probe === undefined) {
    probe = typeof document === "undefined" ? null
      : document.createElement("canvas").getContext("2d", { willReadFrequently: true })
    if (probe) probe.canvas.width = probe.canvas.height = 1
  }
  if (!probe) return null
  if (!CSS.supports("color", value)) { resolved.set(value, null); return null }
  probe.clearRect(0, 0, 1, 1)
  probe.fillStyle = value
  probe.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data
  const result: [number, number, number, number] = [r! / 255, g! / 255, b! / 255, a! / 255]
  resolved.set(value, result)
  return result
}
