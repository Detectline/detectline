"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";

type Props = { as?: "h1" | "h2"; id?: string; className?: string; text: string };

/** A heading that sharpens word by word as it enters the screen. Screen readers read the plain text. */
export function RevealHeading({ as: Tag = "h2", id, className = "", text }: Props) {
  const ref = useRef<HTMLHeadingElement>(null);
  const [seen, setSeen] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        setSeen(true);
        observer.disconnect();
      },
      { rootMargin: "0px 0px -12% 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <Tag ref={ref} id={id} className={`reveal ${className}`} data-in={seen || undefined}>
      <span className="sr-only">{text}</span>
      <span aria-hidden>
        {text.split(" ").map((word, i) => (
          <span key={i}>
            <span className="reveal__word" style={{ "--i": i } as CSSProperties}>
              {word}
            </span>{" "}
          </span>
        ))}
      </span>
    </Tag>
  );
}
