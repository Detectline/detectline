/**
 * Accessibility findings (kept narrow): controls without an accessible name on tested pages (icon buttons,
 * image links, unlabeled form fields). A screen reader reads them only as "button" / "edit text"; the user
 * can't tell what they do.
 *
 * Extracted from the view the model sees (the accessibility tree): lines with a role and no quoted name
 * (`- button:`, `- textbox`). Chromium counts placeholders and image alt text as names; those aren't
 * findings. One finding per page + role, at most MAX_FINDINGS.
 *
 * Shown to the model once at finish, not every turn (finish-guard.ts): accessibility usually doesn't break
 * the flow, and the model can mention them in its summary.
 */
import type { AccessibilityFinding } from "@detectline/shared";

const MAX_FINDINGS = 5;
const ROLES = [
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "spinbutton",
  "slider",
  "switch",
];
// "- button", "- button:", "- checkbox [checked]", "- textbox [disabled]:" ; on a named line a quote follows
// the role ("- button "Add"")
const UNNAMED_RE = new RegExp(`^\\s*- (${ROLES.join("|")})((?: \\[[^\\]]*\\])*):?\\s*$`);

/** How the role reads in the text sent to the model. */
const NOUN: Record<string, [string, string]> = {
  button: ["button", "buttons"],
  link: ["link", "links"],
  textbox: ["form field", "form fields"],
  searchbox: ["search field", "search fields"],
  checkbox: ["checkbox", "checkboxes"],
  radio: ["radio button", "radio buttons"],
  combobox: ["dropdown", "dropdowns"],
  spinbutton: ["number field", "number fields"],
  slider: ["slider", "sliders"],
  switch: ["switch", "switches"],
};

const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split(/[?#]/)[0] ?? url;
  }
};

/** Counts unnamed controls in the view per role. */
export function countUnnamedControls(view: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of view.split("\n")) {
    const m = UNNAMED_RE.exec(line);
    if (m) counts.set(m[1]!, (counts.get(m[1]!) ?? 0) + 1);
  }
  return counts;
}

export class AccessibilityFindings {
  private readonly findings = new Map<string, AccessibilityFinding>();

  /** Records unnamed controls in the view sent to the model (the highest count per page + role). */
  record(url: string, view: string): void {
    const path = pathOf(url).slice(0, 500);
    for (const [role, count] of countUnnamedControls(view)) {
      const key = `${path}|${role}`;
      const existing = this.findings.get(key);
      if (existing && existing.count >= count) continue;
      if (!existing && this.findings.size >= MAX_FINDINGS) continue;
      const [one, many] = NOUN[role] ?? [role, `${role}s`];
      this.findings.set(key, {
        kind: "unnamed_control",
        path,
        role,
        count,
        message: (count === 1
          ? `On ${path} a ${one} has no accessible name`
          : `On ${path} ${count} ${many} have no accessible name`
        ).slice(0, 500),
      });
    }
  }

  all(): AccessibilityFinding[] {
    return [...this.findings.values()];
  }
}
