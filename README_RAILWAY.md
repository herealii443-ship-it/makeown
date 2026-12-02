# ALI MD on Railway

This project serves the ALI MD WhatsApp bot and the supplied pairing website from one Express service. The frontend is in `public/` and calls same-origin `/api/*` endpoints; the old Vercel rewrites are intentionally not included.

Railway uses the `PORT` environment variable automatically. Set `APP_URL` to the generated Railway public URL after creating the domain. Add the required runtime variables from `.env.example`, especially `OWNER_NUMBER`, `MASTER_OWNER_NUMBERS`, `CLUSTER_SECRET`, and `MONGODB_URI` when persistent session backup is desired.
