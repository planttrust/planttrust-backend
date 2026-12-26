// Shared email sender. Without SMTP_URL (local development) emails are only printed to the console.
import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../config/env';

export interface Email {
  to: string;
  subject: string;
  text: string;
}

// Made once, on first use.
let transport: Transporter | null = null;

export async function sendEmail(email: Email): Promise<void> {
  if (!env.SMTP_URL) {
    if (env.NODE_ENV === 'production') {
      // Never print links in production logs: they work like passwords.
      console.warn(`Email to ${email.to} not sent: SMTP_URL is not set`);
    } else {
      console.info(
        `\n--- Email (not sent, SMTP_URL is empty) ---\nTo: ${email.to}\nSubject: ${email.subject}\n\n${email.text}\n---\n`,
      );
    }
    return;
  }
  transport ??= nodemailer.createTransport(env.SMTP_URL);
  await transport.sendMail({ from: env.EMAIL_FROM, ...email });
}
