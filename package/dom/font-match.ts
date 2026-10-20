/** CSS font matching for baked atlases. Tiny on purpose: the session imports it eagerly. */

/**
 * The weight CSS font matching picks among `available` for `desired`
 * (Fonts 4 §5.2): 400 tries 500 first, 500 tries 400 first, then lighter
 * descending, then heavier ascending; below 400 lighter first; above 500
 * heavier first. Null when there are no faces.
 */
export function matchFontWeight(available: number[], desired: number): number | null {
  if (!available.length) return null
  if (available.includes(desired)) return desired
  const lighter = available.filter(w => w < desired).sort((a, b) => b - a)
  const heavier = available.filter(w => w > desired).sort((a, b) => a - b)
  if (desired >= 400 && desired <= 500) {
    const between = heavier.filter(w => w <= 500)
    if (between.length) return between[0]!
    return lighter[0] ?? heavier[0]!
  }
  if (desired < 400) return lighter[0] ?? heavier[0]!
  return heavier[0] ?? lighter[0]!
}
