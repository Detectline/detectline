/**
 * When GitHub sign-in or account linking fails, Better Auth sends the user back with ?error=<code>.
 * Turns the codes into sentences the user understands.
 */
const MESSAGES: Record<string, string> = {
  email_not_found:
    "GitHub didn't share an email address with us. Try again and allow access to your email, or sign up with your email instead.",
  email_not_verified: "Verify your email address on GitHub first, then try again.",
  account_not_linked:
    "An account with this email already exists. Log in with your email and password, then connect GitHub in Settings.",
  account_already_linked_to_different_user:
    "That GitHub account is already connected to another Detectline account.",
  email_does_not_match: "That GitHub account uses a different email address.",
  unable_to_link_account: "Couldn't connect your GitHub account. Try again.",
  signup_disabled: "New accounts can't be created with GitHub right now. Sign up with your email.",
  access_denied: "GitHub sign-in was cancelled.",
  state_mismatch: "Your GitHub sign-in expired. Try again.",
  state_not_found: "Your GitHub sign-in expired. Try again.",
  please_restart_the_process: "Your GitHub sign-in expired. Try again.",
};

export function oauthErrorMessage(code: string | null | undefined): string | null {
  if (!code) return null;
  return MESSAGES[code] ?? "GitHub sign-in didn't work. Try again, or use your email.";
}
