// THE FIXED BLOCK GRID USED BY THE PLAIN-DAEMON WITNESS READ. Fixed 20-block windows aligned to zero keep an
// outside node from learning a swap's exact start or payout height; the client selects the window locally.
export const GRID_BLOCKS = 20;

export function gridIndex(height) {
  const value = Number(height);
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("grid height");
  return Math.floor(value / GRID_BLOCKS);
}

export function gridStart(index) {
  const value = Number(index);
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("grid index");
  return value * GRID_BLOCKS;
}

export function gridEnd(index) {
  return gridStart(index) + GRID_BLOCKS - 1;
}
