# Voltpark

Parking and EV charging finder with a working database (reports and reservation requests).

## Run locally (Node 22.13+)
    npm start      # http://localhost:4173, data saved in data/voltpark.db (SQLite)

## Deploy publicly (Render, Docker)
1. Push these files to the root of a GitHub repo.
2. Supabase: SQL Editor, run `database.sql` (free Render disks reset, so use Supabase for permanent data).
3. Render, New Web Service from the repo (Docker). Environment: `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `ADMIN_TOKEN` (long random string).
4. Check `/healthz`: it should show `"database":"supabase"`.

## View saved data
    curl -H "Authorization: Bearer YOUR_ADMIN_TOKEN" https://YOUR-SITE/api/admin/reports
    curl -H "Authorization: Bearer YOUR_ADMIN_TOKEN" https://YOUR-SITE/api/admin/reservations

Never commit secret keys. Spots, prices and availability are sample data.
