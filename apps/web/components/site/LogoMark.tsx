/**
 * Small logo: the letter "d" with a colored dot above. The letter uses currentColor (white on dark,
 * black on light); the dot is the brand gradient (blue to purple).
 */
import { useId } from "react";

export function LogoMark({ size = 32, className = "" }: { size?: number; className?: string }) {
  const id = useId();
  return (
    <svg
      className={className}
      width={(size * 325) / 510}
      height={size}
      viewBox="190 145 325 510"
      fill="none"
      aria-hidden
    >
      <defs>
        <linearGradient id={id} x1="446" y1="154" x2="506" y2="214" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#3f4bff" />
          <stop offset="1" stopColor="#c97de6" />
        </linearGradient>
      </defs>
      <circle cx="348" cy="500" r="128" stroke="currentColor" strokeWidth="52" />
      <path d="M476 282V628" stroke="currentColor" strokeWidth="52" strokeLinecap="round" />
      <circle className="logomark__dot" cx="476" cy="184" r="36" fill={`url(#${id})`} />
    </svg>
  );
}
