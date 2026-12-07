import style from "./styles.css?inline";

export const sheet = style;
let shared: CSSStyleSheet | null | undefined;
export function applySheet(shadow: ShadowRoot) {
  if (shared === undefined) {
    try {
      const css = new CSSStyleSheet();
      css.replaceSync(sheet);
      shared = css;
    } catch {
      shared = null;
    }
  }
  if (shared && "adoptedStyleSheets" in shadow) {
    shadow.adoptedStyleSheets = [shared];
    return;
  }
  const css = document.createElement("style");
  css.textContent = sheet;
  shadow.append(css);
}
