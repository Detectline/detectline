"use client";

/**
 * Logo picker: pick an image; it's scaled to a 256 px square in the browser (center-cropped) and
 * passed to the parent as a data URL. The parent does the upload (new team dialog or team
 * profile).
 */
import { ErrorToast } from "@/components/ErrorToast";
import { useRef, useState } from "react";
import { TeamMark } from "./TeamMark";

const SIZE = 256;
const MAX_INPUT_BYTES = 8 * 1024 * 1024;

/** Converts the image to a 256 px square WebP (PNG if unsupported). */
async function toLogoDataUrl(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = SIZE;
  canvas.height = SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(
    bitmap,
    (bitmap.width - side) / 2,
    (bitmap.height - side) / 2,
    side,
    side,
    0,
    0,
    SIZE,
    SIZE,
  );
  bitmap.close();
  const webp = canvas.toDataURL("image/webp", 0.9);
  return webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
}

export function LogoPicker({
  name,
  value,
  onChange,
  disabled,
}: {
  name: string;
  /** Logo to show: the newly picked data URL or the saved logo's address */
  value: string | null;
  /** Newly picked logo (data URL), or null to remove */
  onChange: (dataUrl: string | null) => void;
  disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);

  async function pick(file: File | undefined) {
    if (!file) return;
    setError(null);
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
      setError("Use a PNG, JPEG or WebP image.");
      return;
    }
    if (file.size > MAX_INPUT_BYTES) {
      setError("That image is larger than 8 MB.");
      return;
    }
    try {
      onChange(await toLogoDataUrl(file));
    } catch {
      setError("Couldn't read that image. Try another file.");
    }
  }

  return (
    <div className="logopick">
      <TeamMark name={name || "T"} logoUrl={value} size="lg" />
      <div className="logopick__side">
        <div className="logopick__buttons">
          <button
            type="button"
            className="btn btn--glass btn--small"
            disabled={disabled}
            onClick={() => input.current?.click()}
          >
            {value ? "Change logo" : "Upload logo"}
          </button>
          {value && (
            <button
              type="button"
              className="btn btn--glass btn--small"
              disabled={disabled}
              onClick={() => onChange(null)}
            >
              Remove
            </button>
          )}
        </div>
        <span className="logopick__hint">Square images look best. PNG, JPEG or WebP.</span>
        <ErrorToast message={error} />
      </div>
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        hidden
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
    </div>
  );
}
