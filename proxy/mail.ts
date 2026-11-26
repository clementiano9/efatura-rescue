import type { Config } from "./config.ts";
import type { PayStats } from "./storage.ts";

const RESEND_URL = "https://api.resend.com/emails";

export type Mail = { to: string; subject: string; text: string; idempotencyKey?: string };
export type SaleLine = { sessionId: string; amountCents: number | null; method: string; email: string; name: string; country: string };

export const formatCode = (code: string) => code.replace(/(.{4})(?=.)/g, "$1-");
const euros = (cents: number, lang: "pt" | "en") => `${(cents / 100).toFixed(2).replace(".", lang === "pt" ? "," : ".")} EUR`;

// True when Resend accepted the message. Nothing is logged or stored here.
export async function sendMail(config: Config, fetcher: typeof fetch, mail: Mail): Promise<boolean> {
  try {
    const res = await fetcher(RESEND_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        "Content-Type": "application/json",
        ...(mail.idempotencyKey ? { "Idempotency-Key": mail.idempotencyKey } : {}),
      },
      body: JSON.stringify({ from: config.mailFrom, to: [mail.to], subject: mail.subject, text: mail.text }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function recoveryMail(lang: "pt" | "en", codes: string[], season: string): Pick<Mail, "subject" | "text"> {
  const list = codes.map(formatCode).join("\n");
  if (lang === "pt") {
    return {
      subject: "O seu código e-Fatura Rescue",
      text: `O seu código de desbloqueio do IRS ${season}:\n\n${list}\n\nAbra as opções da extensão, escolha "Já pagou? Introduza o código" e cole o código.\n\nSe não pediu este email, pode ignorá-lo.`,
    };
  }
  return {
    subject: "Your e-Fatura Rescue code",
    text: `Your unlock code for IRS ${season}:\n\n${list}\n\nOpen the extension options, choose "Already paid? Enter your code" and paste the code.\n\nIf you did not ask for this email, you can ignore it.`,
  };
}

export function salesMail(day: string, stats: PayStats, lines: SaleLine[]): Pick<Mail, "subject" | "text"> {
  const rows = lines.map((l) => `- ${l.amountCents === null ? "?" : euros(l.amountCents, "pt")} | ${l.method} | ${l.sessionId} | ${l.email || "(sem email)"}${l.name ? ` | ${l.name}` : ""}${l.country ? ` | ${l.country}` : ""}`);
  return {
    subject: `e-Fatura Rescue: vendas de ${day} (${stats.paid})`,
    text: [
      `Dia ${day} (UTC)`,
      `Vendas: ${stats.paid} | Total: ${euros(stats.sales_cents, "pt")} | Reembolsos: ${stats.refunds} | Chargebacks: ${stats.chargebacks} | Recuperações: ${stats.recovery_succeeded}`,
      "",
      "Faturas a emitir no Portal das Finanças:",
      ...(rows.length ? rows : ["(nenhuma venda paga neste dia)"]),
    ].join("\n"),
  };
}
