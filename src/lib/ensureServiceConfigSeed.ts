import type { PrismaClient } from "@prisma/client";
import { DEFAULT_SERVICES } from "./defaultServices";

export async function ensureServiceConfigSeed(prisma: PrismaClient) {
  const legacyPg = await prisma.serviceConfig.findUnique({ where: { serviceKey: "pg" } });

  for (const service of DEFAULT_SERVICES) {
    const initialEnabled =
      legacyPg && (service.serviceKey === "co_pg1" || service.serviceKey === "cs_pg2")
        ? legacyPg.isEnabled
        : true;

    await prisma.serviceConfig.upsert({
      where: { serviceKey: service.serviceKey },
      update: {
        serviceLabel: service.serviceLabel,
        routePath: service.routePath,
        icon: service.icon,
      },
      create: {
        serviceKey: service.serviceKey,
        serviceLabel: service.serviceLabel,
        routePath: service.routePath,
        icon: service.icon,
        isEnabled: initialEnabled,
      },
    });
  }

  if (legacyPg) {
    const legacyOverrides = await prisma.userServiceOverride.findMany({
      where: { serviceKey: "pg" },
    });

    for (const ov of legacyOverrides) {
      for (const targetKey of ["co_pg1", "cs_pg2"]) {
        await prisma.userServiceOverride.upsert({
          where: { userId_serviceKey: { userId: ov.userId, serviceKey: targetKey } },
          update: {},
          create: {
            userId: ov.userId,
            serviceKey: targetKey,
            isEnabled: ov.isEnabled,
            disabledBy: ov.disabledBy,
          },
        });
      }
    }

    await prisma.userServiceOverride.deleteMany({ where: { serviceKey: "pg" } });
    await prisma.serviceConfig.deleteMany({ where: { serviceKey: "pg" } });
  }
}
