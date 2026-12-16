/**
 * The team's mark: its logo if it has one, otherwise the first letter of its name. Looks the same
 * in the menu, dialogs and the Team page header.
 */
export const teamInitial = (name: string) => (name.trim().charAt(0) || "T").toUpperCase();

export function TeamMark({
  name,
  logoUrl,
  size = "md",
}: {
  name: string;
  logoUrl: string | null;
  size?: "sm" | "md" | "lg";
}) {
  const cls = `teammark teammark--${size}${logoUrl ? " teammark--logo" : ""}`;
  if (logoUrl) {
    // The logo comes from a versioned URL; it's small and fixed-size, so next/image isn't needed
    // eslint-disable-next-line @next/next/no-img-element
    return <img className={cls} src={logoUrl} alt="" aria-hidden />;
  }
  return (
    <span className={cls} aria-hidden>
      {teamInitial(name)}
    </span>
  );
}
