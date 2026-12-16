import { ImageResponse } from "next/og";

/**
 * Share card (Open Graph / X): the 1200×630 image shown when a link is shared on Slack, LinkedIn
 * or X. Black background, the "d" mark and the headline; subpages inherit it.
 */
export const alt = "Detectline: the AI QA agent that tests every pull request like a real user";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function OpengraphImage() {
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        padding: 80,
        backgroundColor: "#000",
        backgroundImage:
          "radial-gradient(circle at 100% 0%, rgba(91,124,255,0.55), rgba(0,0,0,0) 55%), radial-gradient(circle at 85% 100%, rgba(229,155,224,0.45), rgba(0,0,0,0) 50%)",
        color: "#fff",
        fontFamily: "sans-serif",
      }}
    >
      <svg width="70" height="110" viewBox="190 145 325 510" fill="none">
        <defs>
          <linearGradient id="g" x1="446" y1="154" x2="506" y2="214" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#3f4bff" />
            <stop offset="1" stopColor="#c97de6" />
          </linearGradient>
        </defs>
        <circle cx="348" cy="500" r="128" stroke="#fff" strokeWidth="52" />
        <path d="M476 282V628" stroke="#fff" strokeWidth="52" strokeLinecap="round" />
        <circle cx="476" cy="184" r="36" fill="url(#g)" />
      </svg>
      <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
        <div style={{ fontSize: 76, fontWeight: 700, letterSpacing: -3, lineHeight: 1.05 }}>
          Nothing broken crosses the line.
        </div>
        <div style={{ fontSize: 32, color: "#b9bccc", maxWidth: 900, lineHeight: 1.35 }}>
          The AI QA agent that tests every pull request&apos;s preview like a real user.
        </div>
      </div>
    </div>,
    size,
  );
}
