/** 用量占比的显示文字：有内容但不到 1% 时不显示成 0%。 */
export function usagePercent(used: number, window: number): string {
  const percent = (used / window) * 100;
  if (percent > 0 && percent < 1) return "<1%";
  return `${String(Math.floor(percent))}%`;
}
