import { sendLoginOtpEmail, getTransporter } from "../services/emailService";

async function run() {
  const targetEmail = process.argv[2] || "sanjayparmar@ananyapay.com";
  console.log(`[Diagnostic] Testing SMTP connection to ${targetEmail}...`);

  try {
    const transporter = getTransporter();
    console.log(`[Diagnostic] Verifying transporter credentials...`);
    await transporter.verify();
    console.log(`[Diagnostic] Transporter verify succeeded!`);

    console.log(`[Diagnostic] Sending test OTP email...`);
    const res = await sendLoginOtpEmail({
      toEmail: targetEmail,
      otp: "123456",
      userName: "Diagnostic Test",
      ipAddress: "127.0.0.1",
    });

    console.log(`[Diagnostic] Result:`, res);
    if (res.success) {
      console.log(`\n SUCCESS! Email sent with MessageId: ${res.messageId}`);
      console.log(`Please check Inbox AND Spam folder for: ${targetEmail}`);
    } else {
      console.error(`\n FAILED to send email:`, res.error);
    }
  } catch (err: any) {
    console.error(`\n CRITICAL SMTP ERROR:`, err);
  }
}

run();
