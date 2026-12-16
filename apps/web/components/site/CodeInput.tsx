"use client";

/**
 * 6-box verification code input. Behind it is a single real <input> (invisible, above the boxes),
 * so pasting, phones' "fill from code" suggestion (autocomplete="one-time-code"), screen
 * readers and backspace work naturally. The boxes are display only: a typed digit fades in and a
 * blinking caret sits in the next box. onComplete is called on the sixth digit.
 */
import { useEffect, useRef, useState } from "react";

const LENGTH = 6;

export function CodeInput({
  value,
  onChange,
  onComplete,
  disabled,
  state,
  shake,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  onComplete: (v: string) => void;
  disabled?: boolean;
  /** error: red border; done: verified (green) */
  state: "idle" | "error" | "done";
  /** The boxes shake every time this changes (wrong code) */
  shake: number;
  label: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const [shaking, setShaking] = useState(false);

  // Focus the input on open and after a wrong code
  useEffect(() => {
    if (!disabled) ref.current?.focus();
  }, [disabled, shake]);

  useEffect(() => {
    if (!shake) return;
    setShaking(true);
    const t = window.setTimeout(() => setShaking(false), 420);
    return () => window.clearTimeout(t);
  }, [shake]);

  function set(raw: string) {
    const digits = raw.replace(/\D/g, "").slice(0, LENGTH);
    onChange(digits);
    if (digits.length === LENGTH) onComplete(digits);
  }

  const active = Math.min(value.length, LENGTH - 1);

  return (
    <div
      className={[
        "vcode",
        shaking && "vcode--shake",
        state === "error" && "vcode--error",
        state === "done" && "vcode--done",
        disabled && "vcode--disabled",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <input
        ref={ref}
        className="vcode__input"
        value={value}
        onChange={(e) => set(e.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        // Keep the caret at the end (the boxes fill in order)
        onSelect={(e) => {
          const el = e.currentTarget;
          const end = el.value.length;
          if (el.selectionStart !== end || el.selectionEnd !== end) el.setSelectionRange(end, end);
        }}
        disabled={disabled}
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]*"
        maxLength={LENGTH}
        aria-label={label}
        spellCheck={false}
      />
      <div className="vcode__slots" aria-hidden>
        {Array.from({ length: LENGTH }, (_, i) => {
          const char = value[i];
          const isActive = focused && !disabled && i === active && state !== "done";
          return (
            <div
              key={i}
              className={[
                "vcode__slot",
                char && "vcode__slot--filled",
                isActive && "vcode__slot--active",
                i === 2 && "vcode__slot--gap",
              ]
                .filter(Boolean)
                .join(" ")}
              style={{ transitionDelay: state === "done" ? `${i * 40}ms` : undefined }}
            >
              {char ? (
                <span className="vcode__char" key={char + i}>
                  {char}
                </span>
              ) : (
                isActive && <span className="vcode__caret" />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
