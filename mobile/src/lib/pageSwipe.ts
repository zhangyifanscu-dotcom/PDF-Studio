type ScrollBounds = Pick<HTMLElement, 'scrollLeft' | 'scrollWidth' | 'clientWidth'>;

export function pageSwipe(dx: number, dy: number, start: ScrollBounds): -1 | 0 | 1 {
  if (Math.abs(dx) < 50 || Math.abs(dx) <= Math.abs(dy) * 1.35) return 0;
  const range = start.scrollWidth - start.clientWidth;
  if (range > 4 && (dx < 0 ? range - start.scrollLeft : start.scrollLeft) > 2) return 0;
  return dx < 0 ? 1 : -1;
}
