# ALI MD — Railway Bot + Pairing Website

This project runs the ALI MD WhatsApp bot and the supplied pairing website from one Express service on Railway. The frontend is served from `public/` and uses same-origin `/api/*` routes; no Vercel rewrite or Heroku deployment files are required.

## Railway deployment

Deploy the repository/ZIP with `npm start`. Railway supplies `PORT` automatically. After deployment, generate a Railway domain and set `APP_URL` to that exact HTTPS URL.

Required configuration:

```env
BOT_NAME=ALI MD
OWNER_NAME=ADMIN
OWNER_NUMBER=923077033684
MASTER_OWNER_NUMBERS=923077033684
NEWSLETTER_JID=120363414146747659@newsletter
CLUSTER_SECRET=replace_with_a_strong_secret
```

`MONGODB_URI` is recommended for persistent session backup. Runtime session/auth files are intentionally excluded from this archive and are created by the app after pairing.
