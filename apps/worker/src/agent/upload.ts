/**
 * The upload_file tool: tries file upload fields with small, fixed sample files.
 *
 * - The files are fixed contents the worker keeps in memory (1x1 PNG, a one-page PDF, plain text): nothing
 *   is read from disk, no user data is uploaded and the same step can be replayed from the step cache as is.
 * - Two paths:
 *   1. If the element the agent points at is an `<input type=file>` the file is given directly.
 *   2. Otherwise (most sites open a hidden input with a styled "Choose file" button) the element is clicked
 *      and the opened file chooser is caught and given the file.
 *   If it can't be found by role, a file field with the same label (possibly hidden) is tried.
 */
import type { Frame, Locator, Page } from "playwright";

export const SAMPLE_FILE_KINDS = ["image", "pdf", "text"] as const;
export type SampleFileKind = (typeof SAMPLE_FILE_KINDS)[number];

type AriaRole = Parameters<Page["getByRole"]>[0];

export interface SampleFile {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const PDF_ONE_PAGE = Buffer.from(
  "%PDF-1.4\n" +
    "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n" +
    "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\n" +
    "trailer<</Root 1 0 R>>\n%%EOF\n",
  "latin1",
);

export function sampleFile(kind: SampleFileKind): SampleFile {
  switch (kind) {
    case "image":
      return { name: "detectline-sample.png", mimeType: "image/png", buffer: PNG_1X1 };
    case "pdf":
      return { name: "detectline-sample.pdf", mimeType: "application/pdf", buffer: PDF_ONE_PAGE };
    case "text":
      return {
        name: "detectline-sample.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Detectline sample file for upload tests.\n", "utf8"),
      };
  }
}

const isFileInput = (loc: Locator) =>
  loc
    .evaluate("(el) => el instanceof HTMLInputElement && el.type === 'file'")
    .then(Boolean)
    .catch(() => false);

/**
 * Uploads the file. `page` for the file chooser event (it comes to the page even if opened from an iframe),
 * `target` where to look for the element (the active iframe or the page).
 */
export async function uploadSampleFile(
  page: Page,
  target: Page | Frame,
  role: AriaRole,
  name: string,
  kind: SampleFileKind,
): Promise<SampleFile> {
  const file = sampleFile(kind);
  const byRole = target.getByRole(role, { name }).first();

  if ((await byRole.count()) === 0) {
    // A hidden file field doesn't show in the role tree but can be found by its label, aria-label or name;
    // setInputFiles gives files to a hidden input too
    const inputs = target.locator('input[type="file"]');
    const needle = name.trim().toLowerCase();
    for (let i = 0; i < Math.min(await inputs.count(), 20); i++) {
      const input = inputs.nth(i);
      // Unnamed arrow functions: tsx's `__name` helper is only added to named functions
      const matches = await input
        .evaluate(
          (el, n) =>
            [
              ...Array.from((el as HTMLInputElement).labels ?? []).map((l) => l.textContent),
              el.getAttribute("aria-label"),
              el.getAttribute("name"),
              el.id,
            ].some((t) => (t ?? "").trim().toLowerCase().includes(n)),
          needle,
        )
        .catch(() => false);
      if (matches) {
        await input.setInputFiles(file, { timeout: 10_000 });
        return file;
      }
    }
    throw new Error(`No ${role} "${name}" found to upload a file to.`);
  }

  if (await isFileInput(byRole)) {
    await byRole.setInputFiles(file, { timeout: 10_000 });
    return file;
  }

  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 5_000 }),
    byRole.click({ timeout: 10_000 }),
  ]).catch(() => {
    throw new Error(`Clicking ${role} "${name}" did not open a file picker.`);
  });
  await chooser.setFiles(file, { timeout: 10_000 });
  return file;
}
