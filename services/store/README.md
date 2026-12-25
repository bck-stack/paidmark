# paidmark-store

A key-value store on a Cloudflare Worker and D1. The live server runs on a host
without a disk, so invoices under way, webhook deliveries and locked files are
kept here. Without `PAIDMARK_STORE_URL` and `PAIDMARK_STORE_TOKEN` the server
uses a file in `.data` instead and needs none of this.

Files travel here sealed by the seller's browser. Their keys and sealed offers
are encrypted by the server with `PAIDMARK_WEBHOOK_SECRET`, which this store
never sees.

```bash
npx wrangler d1 execute paidmark-store --remote --file schema.sql
npx wrangler secret put STORE_TOKEN
npx wrangler deploy
```
