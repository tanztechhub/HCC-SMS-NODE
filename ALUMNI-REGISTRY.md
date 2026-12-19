# Alumni registry

A public, searchable directory of HCC alumni with verifiable digital credentials.
API routes live in `routes/registry.js`, mounted at `/hcc-sms/registry`.

## Pages (client)

| Path | Who | Purpose |
|---|---|---|
| `/alumni` | Public | Search by name or job title, qualification, county and town |
| `/alumni/:profileNumber` | Public | Alumnus profile with verified qualifications |
| `/verify`, `/verify/:credentialId` | Public | Check a certificate by its credential ID; shows a QR code |
| `/alumni/portal/login`, `/alumni/portal` | Alumni | Activate with a one-time code, then edit contact, employment, location and privacy |
| `/admin-dashboard/alumni-registry` | Admins | Manage profiles and qualifications, verify or revoke, attach certificates, issue access codes, website embed snippet |

Add `?embed=1` to any public page to drop the header and footer for an iframe on
the HCC website. The page reports its height via `postMessage`, and the admin
screen provides the ready-made snippet.

## Data and privacy

- `AlumniProfile`: one per person. Alumni may edit only phone, email, about,
  location, employment and visibility. Names and qualifications are admin-only.
- `Credential`: one per qualification, with exams (name, date, result). Only
  `verified` credentials appear publicly. `pending` and `revoked` still resolve
  on the verify page with that status, and revoked ones show the reason.
- National ID is never public. Email and phone are hidden by default. They appear on the
  public profile page (never in search results) only when the alumnus turns on
  `visibility.showContact`.
- Alumni can hide themselves from search; their credentials still verify by ID.
  Hiding location also removes them from location searches.

## Modes

`HCC_SMS_REGISTRY_MODE` (default `demo`):

- **demo**: registry collections live in a separate database
  (`HCC_SMS_REGISTRY_DEMO_DB_NAME`, default `<HCC_SMS_DB_NAME>_registry_demo`) filled
  with fictional alumni. Activation codes are shown on screen instead of emailed.
  Seeded alumni marked activated sign in with `Demo@2026`. Reset from the admin
  screen or with `node scripts/registry.cjs seed-demo`.
- **live**: registry collections live in the school database. Import graduated
  students with **Import from alumni records** (or `node scripts/registry.cjs sync-live`).
  This groups each person's alumni records into one profile (national ID, then email,
  then admission number). It can be re-run safely, and imported qualifications start as
  awaiting verification.

## Going live checklist

1. Set `HCC_SMS_REGISTRY_MODE=live` in `server/.env` and run `pm2 restart hcc-sms-server --update-env`.
2. Configure `HCC_SMS_EMAIL` / `HCC_SMS_EMAIL_PASSWORD` so alumni receive activation
   codes. Until then, admins issue codes with **Generate access code**.
3. Import alumni records, review and verify qualifications, and attach certificate scans.
4. Print each credential ID (and the QR code from its verify page) on issued certificates.

Certificate files are stored on the server disk, not in Git or Cloudinary, under
`HCC_SMS_REGISTRY_UPLOAD_DIR` (default `~/hcc-sms-registry-uploads/<mode>/`).
Include that folder in backups.
