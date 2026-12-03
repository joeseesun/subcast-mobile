// Tracks whether navigation is driven by a physical keyboard vs touch/pointer so touch taps never
// restore focus or draw browser :focus-visible outlines on cards, rows, or icon buttons.
const KEYBOARD_KEYS = new Set(["Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]);
let initialized = false;

export function isKeyboardNav(): boolean {
  return typeof document !== "undefined" && document.documentElement.classList.contains("kbd-nav");
}

export function focusIfKeyboard(el: HTMLElement | null | undefined) {
  if (el && isKeyboardNav()) el.focus({ preventScroll: true });
}

export function blurNonInputActive() {
  if (typeof document === "undefined" || isKeyboardNav()) return;
  const active = document.activeElement;
  if (active instanceof HTMLElement && !active.matches("input, textarea, [contenteditable]")) {
    active.blur();
  }
}

export function initFocusModality() {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  const clear = () => document.documentElement.classList.remove("kbd-nav");
  window.addEventListener("pointerdown", clear, { capture: true, passive: true });
  window.addEventListener("touchstart", clear, { capture: true, passive: true });
  window.addEventListener("keydown", (e) => {
    if (!KEYBOARD_KEYS.has(e.key) || e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest?.("input, textarea, [contenteditable]") && e.key !== "Tab") return;
    document.documentElement.classList.add("kbd-nav");
  }, { capture: true });
}
