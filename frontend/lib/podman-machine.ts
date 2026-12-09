/** The most knots a slider shows. Past it the step between them doubles until they fit. */
const MOST_KNOTS = 20;

/** The values a slider from `min` to `max` marks with knots: every multiple of `step`, the step doubled until there
 * are at most MOST_KNOTS of them. */
export function knotsOf(min: number, max: number, step: number): number[] {
  if (step <= 0 || max < min) return [];
  let spacing = step;
  while ((max - min) / spacing > MOST_KNOTS) spacing *= 2;
  const knots: number[] = [];
  for (let knot = Math.ceil(min / spacing) * spacing; knot <= max; knot += spacing) knots.push(knot);
  return knots;
}
