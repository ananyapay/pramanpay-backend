import nodemailer from "nodemailer";

export interface SendOtpOptions {
  toEmail: string;
  otp: string;
  userName?: string;
  ipAddress?: string;
  userAgent?: string;
}

/**
 * Creates and returns the active nodemailer SMTP transport instance
 */
export function getTransporter(portOverride?: number) {
  const rawUser = process.env.SMTP_USER || "sanjayparmar@ananyapay.com";
  const user = rawUser.replace(/@yourdomain\.com$/i, "").trim();
  const rawPass = process.env.SMTP_PASS || "quat chnt dzou vhks";
  const pass = rawPass.replace(/\s+/g, "").trim();
  const host = process.env.SMTP_HOST || "smtp.gmail.com";
  const port = portOverride || Number(process.env.SMTP_PORT || 587);

  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: {
      user,
      pass,
    },
    connectionTimeout: 10000, // 10s timeout
    greetingTimeout: 10000,
    socketTimeout: 15000,
    tls: {
      rejectUnauthorized: false,
    },
  });
}

/**
 * Safely masks an email address for UI or logs (e.g. s***r@ananyapay.com)
 */
export function maskEmail(email: string): string {
  if (!email || !email.includes("@")) return email || "";
  const [localPart, domain] = email.split("@");
  if (localPart.length <= 2) {
    return `${localPart[0]}*@${domain}`;
  }
  const first = localPart[0];
  const last = localPart[localPart.length - 1];
  return `${first}${"*".repeat(Math.max(3, localPart.length - 2))}${last}@${domain}`;
}

/**
 * Sends a 2FA Login OTP Email branded for PramanPay
 */
export async function sendLoginOtpEmail(options: SendOtpOptions): Promise<{ success: boolean; messageId?: string; error?: string }> {
  const { toEmail, otp, userName = "Partner", ipAddress, userAgent } = options;

  try {
    const transporter = getTransporter();
    const rawUser = process.env.SMTP_USER || "sanjayparmar@ananyapay.com";
    const senderEmail = rawUser.replace(/@yourdomain\.com$/i, "").trim();
    const fromAddress = `"PramanPay Security" <${senderEmail}>`;

    const htmlContent = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>PramanPay Login Verification</title>
  <style>
    body {
      margin: 0;
      padding: 0;
      background-color: #0b0f19;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      color: #e2e8f0;
    }
    .wrapper {
      width: 100%;
      table-layout: fixed;
      background-color: #0b0f19;
      padding: 40px 10px;
    }
    .main-card {
      max-width: 540px;
      margin: 0 auto;
      background: #131b2e;
      border: 1px solid #1e293b;
      border-radius: 20px;
      overflow: hidden;
      box-shadow: 0 20px 40px rgba(0, 0, 0, 0.6);
    }
    .header-banner {
      background: linear-gradient(135deg, #7c3aed 0%, #4f46e5 100%);
      padding: 32px 24px;
      text-align: center;
    }
    .brand-title {
      color: #ffffff;
      font-size: 26px;
      font-weight: 800;
      letter-spacing: -0.5px;
      margin: 0;
    }
    .brand-tagline {
      color: rgba(255, 255, 255, 0.85);
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 2px;
      text-transform: uppercase;
      margin-top: 4px;
    }
    .content-body {
      padding: 36px 32px;
    }
    .greeting {
      font-size: 16px;
      font-weight: 600;
      color: #f8fafc;
      margin-bottom: 12px;
    }
    .text-muted {
      font-size: 14px;
      line-height: 1.6;
      color: #94a3b8;
      margin-bottom: 24px;
    }
    .otp-box {
      background: #090d16;
      border: 2px dashed #7c3aed;
      border-radius: 14px;
      padding: 20px;
      text-align: center;
      margin: 28px 0;
    }
    .otp-code {
      font-family: 'Courier New', Courier, monospace;
      font-size: 38px;
      font-weight: 800;
      letter-spacing: 12px;
      color: #a78bfa;
      padding-left: 12px;
      margin: 0;
    }
    .otp-expiry {
      font-size: 12px;
      color: #cbd5e1;
      margin-top: 8px;
      font-weight: 500;
    }
    .security-alert {
      background: rgba(239, 68, 68, 0.08);
      border-left: 4px solid #ef4444;
      border-radius: 8px;
      padding: 14px 16px;
      font-size: 12px;
      line-height: 1.5;
      color: #fca5a5;
      margin-top: 24px;
    }
    .meta-details {
      background: #0f172a;
      border: 1px solid #1e293b;
      border-radius: 10px;
      padding: 14px;
      margin-top: 20px;
      font-size: 11px;
      color: #64748b;
    }
    .footer {
      text-align: center;
      padding: 24px 32px;
      background: #090d16;
      border-top: 1px solid #1e293b;
      font-size: 11px;
      color: #475569;
    }
  </style>
</head>
<body>
  <div class="wrapper">
    <div class="main-card">
      <div class="header-banner">
        <h1 class="brand-title">PramanPay</h1>
        <div class="brand-tagline">Digital &bull; Secure &bull; Payments</div>
      </div>
      
      <div class="content-body">
        <div class="greeting">Hello ${userName},</div>
        <div class="text-muted">
          A sign-in attempt was initiated for your PramanPay Partner account. To complete the authentication and secure your session, enter the one-time verification code below:
        </div>

        <div class="otp-box">
          <div class="otp-code">${otp}</div>
          <div class="otp-expiry">⏳ Code expires in <strong>5 minutes</strong></div>
        </div>

        <div class="security-alert">
          <strong>Security Notice:</strong> Never share this verification code with anyone, including PramanPay staff or customer care executives. We will never ask for your OTP.
        </div>

        ${
          ipAddress || userAgent
            ? `
        <div class="meta-details">
          <strong>Request context:</strong><br/>
          ${ipAddress ? `&bull; IP Address: ${ipAddress}<br/>` : ""}
          ${userAgent ? `&bull; Device: ${userAgent.slice(0, 100)}<br/>` : ""}
          &bull; Time: ${new Date().toUTCString()}
        </div>`
            : ""
        }
      </div>

      <div class="footer">
        &copy; ${new Date().getFullYear()} PramanPay Digital Solutions. All rights reserved.<br/>
        This is an automated system security notification. Do not reply directly to this email.
      </div>
    </div>
  </div>
</body>
</html>
    `;

    const mailPayload = {
      from: fromAddress,
      to: toEmail,
      subject: `[PramanPay] ${otp} is your verification code for login`,
      text: `Hello ${userName},\n\nYour PramanPay login verification code is: ${otp}\n\nThis code will expire in 5 minutes.\nIf you did not request this code, please secure your account immediately.\n\n© PramanPay Digital Solutions`,
      html: htmlContent,
    };

    try {
      const info = await transporter.sendMail(mailPayload);
      console.log(`[SMTP Success] Sent OTP to ${toEmail} via primary port (MessageId: ${info.messageId})`);
      return { success: true, messageId: info.messageId };
    } catch (primaryErr: any) {
      console.warn(`[SMTP Warning] Primary port delivery failed (${primaryErr.message}). Attempting Port 465 SSL fallback...`);
      const fallbackTransporter = getTransporter(465);
      const fallbackInfo = await fallbackTransporter.sendMail(mailPayload);
      console.log(`[SMTP Success] Sent OTP to ${toEmail} via Port 465 SSL fallback! (MessageId: ${fallbackInfo.messageId})`);
      return { success: true, messageId: fallbackInfo.messageId };
    }
  } catch (err: any) {
    console.error(`[SMTP Critical Error] Failed to send OTP email to ${toEmail}:`, err);
    return { success: false, error: err?.message || String(err) };
  }
}
