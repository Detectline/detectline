"use client";

/**
 * Table of contents for the docs page. On desktop it stays fixed on the left and marks the section
 * being read; on narrow screens it becomes a collapsible "On this page" list at the top.
 */
import { useEffect, useState } from "react";

export type DocsGroup = { title: string; items: { id: string; label: string }[] };

export function DocsNav({ groups }: { groups: DocsGroup[] }) {
  const [active, setActive] = useState<string>(groups[0]?.items[0]?.id ?? "");

  useEffect(() => {
    const ids = groups.flatMap((g) => g.items.map((i) => i.id));
    const sections = ids
      .map((id) => document.getElementById(id))
      .filter((el): el is HTMLElement => el !== null);
    // The last section entering the top third of the screen is the one being read
    const onScroll = () => {
      const line = window.innerHeight * 0.3;
      let current = sections[0]?.id ?? "";
      for (const s of sections) {
        if (s.getBoundingClientRect().top <= line) current = s.id;
      }
      // At the end of the page, the last section
      if (window.innerHeight + window.scrollY >= document.body.scrollHeight - 4) {
        current = sections[sections.length - 1]?.id ?? current;
      }
      setActive(current);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [groups]);

  const list = (
    <>
      {groups.map((g) => (
        <div key={g.title} className="docsnav__group">
          <p className="docsnav__title">{g.title}</p>
          <ul>
            {g.items.map((i) => (
              <li key={i.id}>
                <a
                  href={`#${i.id}`}
                  className="docsnav__link"
                  aria-current={active === i.id ? "location" : undefined}
                >
                  {i.label}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </>
  );

  return (
    <>
      <nav className="docsnav" aria-label="Documentation">
        {list}
      </nav>
      <details className="docsnav-mobile">
        <summary>On this page</summary>
        <nav aria-label="Documentation">{list}</nav>
      </details>
    </>
  );
}
