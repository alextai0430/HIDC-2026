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
  const combined = normalizeHotkeyBinding(sequence);
  const single = normalizeHotkeyBinding(key);
  const matching = (binding: string) => binding ? Object.keys(hotkeys).find(action => normalizeHotkeyBinding(hotkeys[action]) === binding) : undefined;
  return matching(combined) ?? matching(single);
}

const modifierAliases: Record<string, string> = { control: "ctrl", ctrl: "ctrl", option: "alt", alt: "alt", shift: "shift", cmd: "meta", command: "meta", meta: "meta" };
const keyAliases: Record<string, string> = { esc: "escape", return: "enter", spacebar: "space", del: "delete", left: "arrowleft", right: "arrowright", up: "arrowup", down: "arrowdown" };

export function normalizeHotkeyBinding(binding: string): string {
  let key = binding.trim();
  const modifiers = new Set<string>();
  while (/^[a-z]+\s*\+/i.test(key)) {
    const separator = key.indexOf("+");
    const modifier = modifierAliases[key.slice(0, separator).trim().toLowerCase()];
    if (!modifier) break;
    modifiers.add(modifier);
    key = key.slice(separator + 1).trim();
  }
  if (!key) return "";
  // Uppercase F1–F24 identify function keys; lowercase f2 remains the F/2 trick sequence.
  key = /^F(?:[1-9]|1\d|2[0-4])$/.test(key) ? key : key.toLowerCase();
  return [...["ctrl", "alt", "shift", "meta"].filter(modifier => modifiers.has(modifier)), keyAliases[key] ?? key].join("+");
}

export function hasHotkeySequencePrefix(hotkeys: Record<string, string>, key: string): boolean {
  return key.length === 1 && Object.values(hotkeys).some(value => {
    const binding = normalizeHotkeyBinding(value);
    return /^[a-z0-9]{2}$/.test(binding) && binding.startsWith(key);
  });
}

export function keyboardHotkey(event: Pick<KeyboardEvent, "key" | "code" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey">): string {
  if (["Shift", "Control", "Alt", "Meta", "AltGraph", "Unidentified", "Dead"].includes(event.key)) return "";
  const key = event.key === " " ? "Space" : event.shiftKey && /^Digit\d$/.test(event.code) ? event.code.slice(5) : event.key;
  return normalizeHotkeyBinding([event.ctrlKey && "Ctrl", event.altKey && "Alt", event.shiftKey && "Shift", event.metaKey && "Meta", key].filter(Boolean).join("+"));
}
