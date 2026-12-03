/** Attach the project's typography to one Cell root (or an out-of-tree popup root). */
export interface CellTypography {
  /** CSS font-family stack, with the project's @font-face name first. */
  fontFamily: string;
  /** CSS file relative to the project's UserFile directory. */
  stylesheet: string;
  /** URL served by the local preview; defaults to the same path under the site root. */
  previewUrl?: string;
}

export function applyCellTypography(root: HTMLElement, options: CellTypography): void {
  const doc = root.ownerDocument;
  const view = doc.defaultView as (Window & {
    Forguncy?: { Helper?: { SpecialPath?: { getBaseUrl?: () => string } } };
  }) | null;
  const mount = view?.Forguncy?.Helper?.SpecialPath?.getBaseUrl?.();
  const base = mount
    ? new URL(mount.replace(/\/+$/, "") + "/GeneratedResources/UserFile/", doc.baseURI)
    : new URL("/", doc.baseURI);
  const href = new URL((!mount && options.previewUrl) || options.stylesheet, base).href;
  root.style.fontFamily = options.fontFamily;
  root.setAttribute("data-fgc-typography", "");
  // Separate Cell bundles have independent module state but share the document.
  if (Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).some(link => link.href === href)) return;
  const link = doc.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  link.addEventListener("error", () => link.remove(), { once: true });
  doc.head.append(link);
}
