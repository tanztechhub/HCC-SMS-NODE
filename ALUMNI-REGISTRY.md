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
| `/admin-dashboard/alumni` | Admins | Alumni list: manage profiles and qualifications, verify or revoke, certificate designs, issue access codes |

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

## Certificates

### When a certificate is issued (live mode)

1. **Results pass and fees are paid.** A current student gets a certificate once they meet the
   graduation screen's requirements:
   - every exam has a passing score (at least half its weight; 0 counts as not entered)
   - fees are paid to within Ksh 100 of the course fee (an overpayment does not hold it back)
   - no borrowed library book is unreturned and no library fee is owed
   - no extra charge (e.g. a breakage, added on the Student Fee screen) is unpaid; each is paid, with a
     receipt, or waived with a reason. The graduate endpoint refuses while one is outstanding.

   `utils/registryStudents.js` then issues a **verified** credential (`sourceStudentId`, verified by
   "Exam results"). It re-checks after every results save (`PUT /students/:id/grades`, exam
   submission, tutor marking), fee update (student and finance routes), student or course edit, and
   library borrow, return or fee. It also re-checks when the student opens their dashboard
   (`GET /students/:admissionNumber/certificate`) and in the admin catch-up sweep. The student
   downloads the PDF from Exams on their dashboard, and the QR or verify page works straight away.
   Their profile is `enrolled: true`: it is kept out of the public directory, alumni sign-in and the
   admin Alumni list. Admins can see these students with the "Current students with a certificate"
   filter.

   A student who has passed but still owes fees or library items sees what is left to clear on their
   Exams page, and no certificate is issued. If an issued certificate stops qualifying (a payment is
   reversed, a book is borrowed), it is **held back**: status `pending` with an admin-only
   `withheldReason`. The verify page shows "awaiting verification" and never the reason. Held-back
   certificates cannot be verified by hand or by "Verify all pending". They are awarded again
   automatically, with the same credential ID and a new award date, once cleared. If results are
   lowered below the pass mark, the credential is revoked, and it is reinstated if they pass again.
2. **Graduation.** The graduation sync links that same credential to the new alumni record
   instead of creating a second one, and clears `enrolled`, so the graduate appears in the
   public registry.

Opening the admin Alumni page also sweeps all students (at most every 5 minutes), to issue
certificates for results entered before this existed.

Certificates are only ever generated from **certificate designs** (`CertificateTemplate`, in
`models/certificateTemplate.js`). There is no upload for individual qualifications. An admin
uploads a blank certificate as PNG or JPG once, under **Certificate designs** on the admin screen.
They place text lines and a QR code on it, and choose which qualifications it covers, or tick
"every qualification without its own design". Every verified qualification that a design covers
gets its PDF drawn on demand in `utils/certificates.js`, so no per-person files are stored.

Text lines use placeholders such as `{fullName}`, `{qualification}`, `{awardedOn}` and
`{credentialId}`. A line is left off when one of its placeholders is empty. Positions are stored
as fractions of the design and sizes as a percentage of its width, so a sharper copy of the same
design can replace it without breaking the layout. The QR code links to the credential's verify
page.

The public `/verify/:credentialId/certificate` serves verified credentials only. Admins can
preview any credential: pending ones are stamped "PREVIEW - NOT VERIFIED" and revoked ones
"REVOKED". **Start from the HCC sample design** uses
`assets/certificates/hcc-sample-background.jpg`. The script font is Great Vibes (OFL, licence
alongside it). Demo resets add the sample design as the default when demo mode has none.

## Modes

`HCC_SMS_REGISTRY_MODE` (default `demo`):

- **demo**: registry collections live in a separate database
  (`HCC_SMS_REGISTRY_DEMO_DB_NAME`, default `<HCC_SMS_DB_NAME>_registry_demo`) filled
  with fictional alumni. Activation codes are shown on screen instead of emailed.
  Seeded alumni marked activated sign in with `Demo@2026`. Reset from the admin
  screen or with `node scripts/registry.cjs seed-demo`.
- **live**: registry collections live in the school database. Graduating a student
  (`POST /students/:id/graduate`) publishes them straight away (`utils/registryGraduates.js`).
  Their qualification is created as **verified**, because graduating is HCC's sign-off.
  Opening the admin Alumni page re-runs the same sync at most every 5 minutes, to catch any
  graduation whose registry step failed. `node scripts/registry.cjs sync-live` does the same
  by hand. The sync groups each person's alumni records into one profile and can be re-run
  safely. Qualifications added by hand on a profile still start as awaiting verification.

### One person, several courses

Each course is its own credential, and one person's credentials share one profile. A course record
(graduation or a passed student) joins an existing profile when any of these match, checked in
order (`findProfileFor` and `groupPeople` in `utils/registry.js`):

1. The same alumni record or admission number
2. The same email, if the names share a part
3. The same full name and phone, or the same full name and date of birth (give or take a day)
4. The same national ID, if the names share at least one part (guards against a mistyped ID)
5. The same phone, if the names share at least two parts. Relatives who share a parent's
   phone usually share only the surname, so they stay separate.

For cases no rule catches, an admin opens the profile and uses **Merge a duplicate**. It lists likely
duplicates (same national ID, email or phone, or a similar name) and has a search box.
Merging (`POST /admin/profiles/:id/merge`) moves the other profile's qualifications, admission
numbers and school records across, fills empty details from it, and deletes it. Credential IDs
don't change, so issued certificates keep verifying. If only the duplicate has an activated account,
that sign-in and its email move across. If both have one, the merge is refused: merge the other way instead.

The admin **Alumni** page (`/admin-dashboard/alumni`) is the registry admin. It replaced the
old Alumni list, and each profile shows the school records behind it (fees, exam scores,
tutor, masterlist details). The `alumnis` collection is still the school's record, used by
reports, the newsletter and feedback.

## Going live checklist

1. Set `HCC_SMS_REGISTRY_MODE=live` in `server/.env` and run `pm2 restart hcc-sms-server --update-env`.
2. Configure `HCC_SMS_EMAIL` / `HCC_SMS_EMAIL_PASSWORD` so alumni receive activation
   codes. Until then, admins issue codes with **Generate access code**.
3. Graduates appear automatically. Past alumni records are picked up by the first sync.
4. Add a certificate design covering the qualifications (or the sample design as the default).

Certificate design images (in `templates/`) are stored on the server disk, not in Git
or Cloudinary, under `HCC_SMS_REGISTRY_UPLOAD_DIR` (default `~/hcc-sms-registry-uploads/<mode>/`).
Include that folder in backups.
