# PramanPay Backend

Node.js + Express + TypeScript + Prisma API server powering **PramanPay** (POS, PG, Payout, BBPS, UPI QR, Settlements, KYC, and Wallet Ledger).

## Tech Stack
- **Runtime:** Node.js, TypeScript
- **Framework:** Express
- **Database & ORM:** PostgreSQL with Prisma (`prisma/schema.prisma`)
- **Process Manager:** PM2

## Setup & Development
```bash
npm install
npx prisma generate
npm run dev
```

## Production Build
```bash
npm run build
```
Compiles TypeScript into `dist/` via `npx prisma generate && npx tsc`.
