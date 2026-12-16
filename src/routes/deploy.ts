import { Router, Request, Response } from "express";
import { spawn } from "child_process";

const router = Router();
const DEPLOY_SECRET = process.env.DEPLOY_SECRET || "praman_deploy_secret_2026";

router.post("/deploy-webhook", (req: Request, res: Response) => {
  const secret = req.query.secret || req.headers["x-deploy-secret"];
  
  if (secret !== DEPLOY_SECRET) {
    return res.status(403).json({ error: "Invalid deployment secret token" });
  }

  // Only deploy on push to main
  const ref = req.body?.ref;
  if (ref && !ref.includes("main")) {
    return res.json({ message: "Ignored push to non-main branch", ref });
  }

  // Acknowledge webhook immediately so GitHub does not timeout
  res.json({
    success: true,
    message: "Auto-deploy triggered successfully. Build running in background.",
    timestamp: new Date().toISOString(),
  });

  // Spawn detached process so it continues even if backend is restarted
  const child = spawn("bash", ["/var/www/codezen/deploy.sh"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
});

export default router;

