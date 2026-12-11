export const MIN_UI_SCALE = 0.7
export const MAX_UI_SCALE = 1.6

export function clampUiScale(value) {
  const scale = Number(value)
  if (!Number.isFinite(scale)) return 1
  return Math.max(MIN_UI_SCALE, Math.min(MAX_UI_SCALE, Math.round(scale * 10) / 10))
}

export function stepUiScale(value, direction) {
  return clampUiScale(clampUiScale(value) + (direction > 0 ? 0.1 : -0.1))
}
