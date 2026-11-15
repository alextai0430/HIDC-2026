export const technicalLevels = Array.from({ length: 20 }, (_, index) => (index + 1) / 2);

export function isTechnicalLevel(value: number): boolean {
  return technicalLevels.includes(value);
}

export function formatTechnicalLevel(level: number): string {
  return Number.isInteger(level) ? String(level) : level.toFixed(1);
}

export function technicalLevelHotkey(level: number): string {
  if (level === 0.5) return "`";
  if (level === 10) return "0";
  if (Number.isInteger(level)) return String(level);
  return `Alt+${Math.floor(level)}`;
}

export function stepTechnicalLevel(current: number, direction: -1 | 1) {
  const currentIndex = technicalLevels.indexOf(current);
  if (currentIndex < 0) return current;
  return technicalLevels[Math.max(0, Math.min(technicalLevels.length - 1, currentIndex + direction))];
}

export function matchHotkeyAction(
  hotkeys: Record<string, string>,
  sequence: string,
  key: string,
) {
  return Object.keys(hotkeys).find((action) => hotkeys[action] === sequence) ??
    Object.keys(hotkeys).find((action) => hotkeys[action] === key);
}
