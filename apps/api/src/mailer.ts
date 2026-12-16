/**
 * Sending email (SMTP, nodemailer).
 * Once SMTP settings are in .env, messages are sent from CONTACT_FROM.
 * With SMTP_HOST empty no email is sent and the message is printed to the api console.
 */
import nodemailer from "nodemailer";
import { envSubject } from "./app-env";
import { env } from "./env";

const transport = env.smtp.host
  ? nodemailer.createTransport({
      host: env.smtp.host,
      port: env.smtp.port,
      secure: env.smtp.secure,
      auth: env.smtp.user ? { user: env.smtp.user, pass: env.smtp.pass } : undefined,
    })
  : null;

// Keep newlines out of header lines (email header injection)
const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim();

// User-supplied text (names) is escaped in HTML emails
const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );

/**
 * HTML version of the two-step verification code. Table layout and inline styles for email clients
 * (Gmail may strip <style> and SVG). The logo is /brand/mark.png on the site; with images off its
 * alt text shows. The code is large, monospaced and selectable in one piece (easy to copy).
 */
export function twoFactorCodeHtml(
  name: string,
  why: string,
  code: string,
  forPassword = false,
): string {
  const settings = `${env.webOrigin.replace(/\/$/, "")}/dashboard/settings`;
  const font = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
  const mono = "'SF Mono',SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";
  const logo = `${env.webOrigin.replace(/\/$/, "")}/brand/mark.png`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${code} is your Detectline code</title>
</head>
<body style="margin:0;padding:0;background:#f4f4f5;-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">Your code is ${code}. It expires in 10 minutes.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f4f5;">
<tr><td align="center" style="padding:40px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;">
<tr><td style="padding:0 4px 20px;">
<img src="${logo}" width="40" height="40" alt="Detectline" style="display:block;border:0;width:40px;height:40px;">
</td></tr>
<tr><td style="height:4px;line-height:4px;font-size:0;background:#5b5cf0;background-image:linear-gradient(90deg,#3b5bff,#b06cf5);border-radius:16px 16px 0 0;">&nbsp;</td></tr>
<tr><td style="background:#ffffff;border:1px solid #e4e4e7;border-top:0;border-radius:0 0 16px 16px;padding:32px 32px 36px;font-family:${font};color:#18181b;">
<p style="margin:0 0 6px;font-size:13px;line-height:20px;color:#71717a;">Hi ${esc(name)},</p>
<h1 style="margin:0 0 12px;font-size:22px;line-height:30px;font-weight:600;letter-spacing:-0.01em;color:#09090b;">Your verification code</h1>
<p style="margin:0 0 24px;font-size:15px;line-height:24px;color:#3f3f46;">${esc(why)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td align="center" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:12px;padding:22px 12px;">
<div style="font-family:${mono};font-size:34px;line-height:40px;font-weight:600;letter-spacing:10px;color:#09090b;padding-left:10px;">${code}</div>
<div style="margin-top:10px;font-family:${font};font-size:12px;line-height:18px;color:#71717a;">Expires in 10 minutes &middot; works once</div>
</td></tr>
</table>
<p style="margin:24px 0 0;font-size:14px;line-height:22px;color:#3f3f46;">Never share this code. Detectline will never ask you for it by email, chat or phone.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:24px;">
<tr><td style="border-top:1px solid #f0f0f1;padding-top:20px;font-size:13px;line-height:20px;color:#71717a;">
<strong style="color:#3f3f46;">Didn&#39;t ask for this?</strong> ${
    forPassword
      ? `Someone may be using a device that is signed in to your account. Don&#39;t share the code, and <a href="${settings}" style="color:#3b5bff;text-decoration:underline;">sign out of other devices in Settings</a>.`
      : `Someone may know your password. <a href="${settings}" style="color:#3b5bff;text-decoration:underline;">Change it in Settings</a> and turn on an authenticator app.`
  }
</td></tr>
</table>
</td></tr>
<tr><td align="center" style="padding:20px 4px 0;font-family:${font};font-size:12px;line-height:18px;color:#a1a1aa;">
Detectline &middot; AI QA for every pull request
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

/** Account verification email. Without SMTP the link is printed to the console (development). */
export async function sendVerificationEmail(to: string, name: string, url: string): Promise<void> {
  const text = [
    `Hi ${oneLine(name)},`,
    "",
    "Confirm your email address for Detectline:",
    url,
    "",
    "This link expires in 24 hours. If you didn't ask for this, you can ignore this email.",
    "",
    "Detectline",
  ].join("\n");

  if (!transport) {
    console.log(`\n[auth] SMTP isn't configured. Verification link (${to}):\n${url}\n`);
    return;
  }

  await transport.sendMail({
    from: { name: "Detectline", address: env.contactFrom },
    to,
    envelope: { from: env.contactFrom, to },
    subject: envSubject("Confirm your email for Detectline"),
    text,
  });
}

/**
 * Two-step verification code (email method, two-factor-method.ts). purpose: sign-in, turning it on,
 * or confirming a sensitive action. The code is valid for 10 minutes. Printed to the console without SMTP.
 */
export async function sendTwoFactorCodeEmail(
  to: string,
  name: string,
  code: string,
  purpose: "sign-in" | "setup" | "confirm" | "password",
): Promise<void> {
  const why = {
    "sign-in": "Use this code to finish signing in to Detectline:",
    setup: "Use this code to turn on two-step verification with email codes:",
    confirm: "Use this code to confirm the action you started in Detectline:",
    password: "Use this code to change your Detectline password:",
  }[purpose];
  // The password change code is requested from an open session; the password may not have leaked
  const warning =
    purpose === "password"
      ? "If you didn't ask for this, someone may be using a device that is signed in to your account. Don't share the code, and sign out of other devices in Settings."
      : "If you didn't ask for this, someone may know your password. Change it in Settings and turn on an authenticator app.";
  const text = [
    `Hi ${oneLine(name)},`,
    "",
    why,
    "",
    `    ${code}`,
    "",
    "The code works once and expires in 10 minutes. Never share it: Detectline will never ask you for it.",
    "",
    warning,
    "",
    "Detectline",
  ].join("\n");

  if (!transport) {
    console.log(`\n[auth] SMTP isn't configured. Two-step verification code (${to}): ${code}\n`);
    return;
  }
  await transport.sendMail({
    from: { name: "Detectline", address: env.contactFrom },
    to,
    envelope: { from: env.contactFrom, to },
    subject: envSubject(`${code} is your Detectline code`),
    text,
    html: twoFactorCodeHtml(oneLine(name), why, code, purpose === "password"),
  });
}

/**
 * Sign-up was attempted with an already registered address. The sign-up screen doesn't reveal
 * which addresses are registered (same response for everyone); the owner of the address learns
 * what happened from this email. Printed to the console without SMTP.
 */
export async function sendExistingAccountEmail(
  to: string,
  name: string,
  links: { signIn: string; reset: string },
): Promise<void> {
  const text = [
    `Hi ${oneLine(name)},`,
    "",
    "Someone tried to create a Detectline account with this email address, but you already have one. No new account was created and nothing changed in yours.",
    "",
    "Sign in with your password or with GitHub:",
    links.signIn,
    "",
    "Forgot your password? Choose a new one here:",
    links.reset,
    "",
    "If this wasn't you, you can ignore this email.",
    "",
    "Detectline",
  ].join("\n");

  if (!transport) {
    console.log(`\n[auth] SMTP isn't configured. Account-exists email (${to}):\n${text}\n`);
    return;
  }

  await transport.sendMail({
    from: { name: "Detectline", address: env.contactFrom },
    to,
    envelope: { from: env.contactFrom, to },
    subject: envSubject("You already have a Detectline account"),
    text,
  });
}

/**
 * Password reset email. The link is valid for an hour and single-use. Without SMTP the link is
 * printed to the console (development).
 */
export async function sendPasswordResetEmail(to: string, name: string, url: string): Promise<void> {
  const text = [
    `Hi ${oneLine(name)},`,
    "",
    "Someone asked to reset the password for your Detectline account. To choose a new password, open this link:",
    url,
    "",
    "The link works once and expires in 1 hour. Resetting signs you out on every device.",
    "If you didn't ask for this, you can ignore this email: your password stays the same.",
    "",
    "Detectline",
  ].join("\n");

  if (!transport) {
    console.log(`\n[auth] SMTP isn't configured. Password reset link (${to}):\n${url}\n`);
    return;
  }

  await transport.sendMail({
    from: { name: "Detectline", address: env.contactFrom },
    to,
    envelope: { from: env.contactFrom, to },
    subject: envSubject("Reset your Detectline password"),
    text,
  });
}

/**
 * Password changed notice (when changed from Settings). If the user didn't change it, it says how to
 * recover the account: a password reset signs out every session.
 */
export async function sendPasswordChangedEmail(
  to: string,
  name: string,
  otherSessionsSignedOut: boolean,
): Promise<void> {
  const text = [
    `Hi ${oneLine(name)},`,
    "",
    "The password for your Detectline account was just changed in Settings.",
    otherSessionsSignedOut
      ? "Every other device was signed out."
      : "Other signed-in devices stayed signed in.",
    "",
    "If this wasn't you, reset your password now: resetting signs you out on every device.",
    `${env.webOrigin.replace(/\/$/, "")}/forgot-password`,
    "",
    "Detectline",
  ].join("\n");

  if (!transport) {
    console.log(`\n[auth] SMTP isn't configured. Password changed notice (${to})\n`);
    return;
  }

  await transport.sendMail({
    from: { name: "Detectline", address: env.contactFrom },
    to,
    envelope: { from: env.contactFrom, to },
    subject: envSubject("Your Detectline password was changed"),
    text,
  });
}

/**
 * Email change confirmation: goes to the current (old) address. Once confirmed a verification link
 * goes to the new address; the change happens only when that is confirmed too. Without SMTP the link is printed to the console.
 */
export async function sendChangeEmailConfirmation(
  to: string,
  name: string,
  newEmail: string,
  url: string,
): Promise<void> {
  const text = [
    `Hi ${oneLine(name)},`,
    "",
    `Someone asked to change the email address of your Detectline account to ${oneLine(newEmail)}.`,
    "To approve it, open this link. We'll then send a link to the new address to confirm it:",
    url,
    "",
    "This link expires in 24 hours. If you didn't ask for this, ignore this email and consider changing your password: your email stays the same.",
    "",
    "Detectline",
  ].join("\n");

  if (!transport) {
    console.log(`\n[auth] SMTP isn't configured. Email change confirmation link (${to}):\n${url}\n`);
    return;
  }

  await transport.sendMail({
    from: { name: "Detectline", address: env.contactFrom },
    to,
    envelope: { from: env.contactFrom, to },
    subject: envSubject("Approve the email change on your Detectline account"),
    text,
  });
}

/** "Problem found" notification (notify.ts). Printed to the console without SMTP. */
export async function sendRunAlertEmail(to: string, subject: string, text: string): Promise<void> {
  if (!transport) {
    console.log(
      `\n[notify] SMTP isn't configured, notification printed to the console only (${to}):\n${text}\n`,
    );
    return;
  }
  await transport.sendMail({
    from: { name: "Detectline", address: env.contactFrom },
    to,
    envelope: { from: env.contactFrom, to },
    subject: envSubject(oneLine(subject)),
    text,
  });
}

/** Monitoring alert (monitor.ts). Printed to the console without SMTP. */
export async function sendOpsAlertEmail(to: string, subject: string, text: string): Promise<void> {
  if (!transport) {
    console.log(
      `\n[monitor] SMTP isn't configured, alert printed to the console only (${to}):\n${subject}\n${text}\n`,
    );
    return;
  }
  await transport.sendMail({
    from: { name: "Detectline monitor", address: env.contactFrom },
    to,
    envelope: { from: env.contactFrom, to },
    subject: envSubject(oneLine(subject)),
    text,
  });
}

/** Team invitation. The link is single-use and tied to the invited address. Printed to the console without SMTP. */
export async function sendTeamInvitationEmail(input: {
  to: string;
  teamName: string;
  inviterName: string;
  role: string;
  url: string;
  expiresAt: Date;
}): Promise<void> {
  const team = oneLine(input.teamName);
  const inviter = oneLine(input.inviterName);
  const text = [
    `${inviter} invited you to join the ${team} team on Detectline as a ${input.role}.`,
    "",
    "Accept the invitation:",
    input.url,
    "",
    `The link works once, only for ${input.to}, and expires on ${input.expiresAt.toUTCString()}.`,
    "If you weren't expecting this, you can ignore this email.",
    "",
    "Detectline",
  ].join("\n");

  if (!transport) {
    console.log(`\n[teams] SMTP isn't configured. Invitation link (${input.to}):\n${input.url}\n`);
    return;
  }
  await transport.sendMail({
    from: { name: "Detectline", address: env.contactFrom },
    to: input.to,
    envelope: { from: env.contactFrom, to: input.to },
    subject: envSubject(oneLine(`${inviter} invited you to ${team} on Detectline`)),
    text,
  });
}

/** Join request: to the team's owners and moderators. Printed to the console without SMTP. */
export async function sendJoinRequestEmail(input: {
  to: string[];
  teamName: string;
  githubLogin: string;
  repoFullName: string;
  prNumber: number;
  url: string;
}): Promise<void> {
  if (input.to.length === 0) return;
  const team = oneLine(input.teamName);
  const who = oneLine(input.githubLogin);
  const text = [
    `${who} tried to approve a Detectline test on ${oneLine(input.repoFullName)}#${input.prNumber}, but isn't a member of ${team}.`,
    "",
    "The test didn't start. To add them as a member, open your team page:",
    input.url,
    "",
    "Until then, a team member can approve the test on the pull request.",
    "",
    "Detectline",
  ].join("\n");
  if (!transport) {
    console.log(`\n[teams] SMTP isn't configured. Join request (${input.to.join(", ")}):\n${text}\n`);
    return;
  }
  await transport.sendMail({
    from: { name: "Detectline", address: env.contactFrom },
    to: input.to,
    envelope: { from: env.contactFrom, to: input.to },
    subject: envSubject(oneLine(`${who} wants to join ${team} on Detectline`)),
    text,
  });
}

/** New device sign-in alert (login-alerts.ts). Printed to the console without SMTP. */
export async function sendNewDeviceEmail(
  to: string,
  name: string,
  info: { device: string; ip: string | null; at: Date; settingsUrl: string; resetUrl: string },
): Promise<void> {
  const when = info.at.toUTCString();
  const text = [
    `Hi ${oneLine(name)},`,
    "",
    "Your Detectline account was just signed in to from a new device:",
    "",
    `Device: ${oneLine(info.device)}`,
    ...(info.ip ? [`IP address: ${oneLine(info.ip)}`] : []),
    `Time: ${when}`,
    "",
    "If this was you, you don't need to do anything.",
    "",
    "If it wasn't you, change your password now and sign out the device you don't recognize:",
    `Change your password: ${info.resetUrl}`,
    `See your active sessions: ${info.settingsUrl}`,
    "",
    "Turning on two-step verification in Settings keeps your account safe even if your password leaks.",
    "",
    "Detectline",
  ].join("\n");

  if (!transport) {
    console.log(`\n[auth] SMTP isn't configured. New device alert (${to}):\n${text}\n`);
    return;
  }

  await transport.sendMail({
    from: { name: "Detectline", address: env.contactFrom },
    to,
    envelope: { from: env.contactFrom, to },
    subject: envSubject("New sign-in to your Detectline account"),
    text,
  });
}

/** Monthly summary (digest.ts). Printed to the console without SMTP. */
export async function sendDigestEmail(to: string, subject: string, text: string): Promise<void> {
  if (!transport) {
    console.log(`\n[digest] SMTP isn't configured. Monthly summary (${to}):\n${subject}\n${text}\n`);
    return;
  }
  await transport.sendMail({
    from: { name: "Detectline", address: env.contactFrom },
    to,
    envelope: { from: env.contactFrom, to },
    subject: envSubject(oneLine(subject)),
    text,
  });
}
