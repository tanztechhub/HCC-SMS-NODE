const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { getRegistryMode } = require('../config/db');
const { templateCovers } = require('./certificateCoverage');

const KENYA_COUNTIES = [
  'Baringo', 'Bomet', 'Bungoma', 'Busia', 'Elgeyo-Marakwet', 'Embu', 'Garissa', 'Homa Bay', 'Isiolo', 'Kajiado',
  'Kakamega', 'Kericho', 'Kiambu', 'Kilifi', 'Kirinyaga', 'Kisii', 'Kisumu', 'Kitui', 'Kwale', 'Laikipia',
  'Lamu', 'Machakos', 'Makueni', 'Mandera', 'Marsabit', 'Meru', 'Migori', 'Mombasa', "Murang'a", 'Nairobi',
  'Nakuru', 'Nandi', 'Narok', 'Nyamira', 'Nyandarua', 'Nyeri', 'Samburu', 'Siaya', 'Taita-Taveta', 'Tana River',
  'Tharaka-Nithi', 'Trans Nzoia', 'Turkana', 'Uasin Gishu', 'Vihiga', 'Wajir', 'West Pokot'
];

// Crockford-style alphabet: no 0/O or 1/I/L, so IDs survive being read aloud or typed from paper.
const ID_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const randomCode = (length) => Array.from(crypto.randomBytes(length), byte => ID_ALPHABET[byte % ID_ALPHABET.length]).join('');

const uniqueId = async (Model, field, makeId) => {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = makeId();
    if (!(await Model.exists({ [field]: id }))) return id;
  }
  throw new Error(`Could not allocate a unique ${field}`);
};

const newProfileNumber = (AlumniProfile) => uniqueId(AlumniProfile, 'profileNumber', () => `AL-${randomCode(6)}`);
const newCredentialId = (Credential, year = new Date().getFullYear()) =>
  uniqueId(Credential, 'credentialId', () => `HCC-${year}-${randomCode(6)}`);

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hashCode = (code) => crypto.createHash('sha256').update(String(code)).digest('hex');
const newClaimCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

const registryUploadDir = () => path.resolve(
  process.env.HCC_SMS_REGISTRY_UPLOAD_DIR || path.join(os.homedir(), 'hcc-sms-registry-uploads'),
  getRegistryMode()
);

const publicSiteUrl = () => (process.env.HCC_SMS_PUBLIC_URL || 'https://hcc.tanzhotelms.com').replace(/\/$/, '');

// ---- What the public may see. Contact details never leave through these. ----

const publicCredential = (credential) => ({
  credentialId: credential.credentialId,
  qualification: credential.qualification,
  courseName: credential.courseName,
  level: credential.level,
  exams: (credential.exams || []).map(exam => ({ name: exam.name, date: exam.date, result: exam.result })),
  completedOn: credential.completedOn,
  awardedOn: credential.awardedOn,
  status: credential.status,
  verifiedAt: credential.verifiedAt,
  // Certificates are generated from the design covering the qualification, once verified.
  hasCertificate: credential.status === 'verified' && templateCovers(credential.qualification),
  verifyUrl: `${publicSiteUrl()}/verify/${credential.credentialId}`
});

// Contact details are included only on the full profile page (withContact) and only
// when the alumnus has opted in; search results never carry them.
const publicProfile = (profile, credentials = [], { withContact = false } = {}) => ({
  profileNumber: profile.profileNumber,
  contact: withContact && profile.visibility?.showContact === true
    ? { email: profile.email || null, phoneNumber: profile.phoneNumber || null }
    : null,
  firstName: profile.firstName,
  lastName: profile.lastName,
  about: profile.about,
  location: profile.visibility?.showLocation === false ? null : {
    town: profile.location?.town,
    county: profile.location?.county,
    country: profile.location?.country
  },
  employment: profile.visibility?.showEmployment === false ? null : {
    employer: profile.employment?.employer,
    jobTitle: profile.employment?.jobTitle,
    startedOn: profile.employment?.startedOn
  },
  qualifications: credentials.filter(credential => credential.status === 'verified').map(publicCredential)
});

// What a signed-in alumnus sees about themselves (no password or claim fields).
const ownProfile = (profile, credentials = []) => ({
  ...publicProfile(profile, [], { withContact: true }),
  location: { town: profile.location?.town, county: profile.location?.county, country: profile.location?.country },
  employment: {
    employer: profile.employment?.employer,
    jobTitle: profile.employment?.jobTitle,
    startedOn: profile.employment?.startedOn,
    updatedAt: profile.employment?.updatedAt
  },
  email: profile.email,
  phoneNumber: profile.phoneNumber,
  admissionNumbers: profile.admissionNumbers,
  visibility: profile.visibility,
  qualifications: credentials.map(publicCredential)
});

// ---- Small in-memory rate limiter for login, claim and lookup endpoints. ----

const rateLimit = ({ windowMs, max, keyPrefix }) => {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
  }, windowMs).unref();
  return (req, res, next) => {
    const key = `${keyPrefix}:${req.ip}`;
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ success: false, message: 'Too many attempts. Please wait a few minutes and try again.' });
    }
    return next();
  };
};

// ---- Email ----

const emailConfigured = () => Boolean(process.env.HCC_SMS_EMAIL && process.env.HCC_SMS_EMAIL_PASSWORD);

const sendClaimCodeEmail = async (profile, code) => {
  const { transporter } = require('./emailService');
  await transporter.sendMail({
    from: `"HCC Alumni Registry" <${process.env.HCC_SMS_EMAIL}>`,
    to: profile.email,
    subject: 'Your HCC Alumni Registry access code',
    text: `Hello ${profile.firstName},\n\nYour HCC Alumni Registry access code is ${code}. It expires in 15 minutes.\n\nIf you did not request this, you can ignore this email.\n\nHospitality Competence Center Africa`,
    html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;border-top:4px solid #cc4400;padding:24px;color:#232833">
      <h2 style="margin:0 0 12px">HCC Alumni Registry</h2>
      <p>Hello ${String(profile.firstName).replace(/[<>&"]/g, '')},</p>
      <p>Your access code is:</p>
      <p style="font-size:30px;font-weight:700;letter-spacing:6px;color:#cc4400;margin:12px 0">${code}</p>
      <p style="color:#707986;font-size:13px">It expires in 15 minutes. If you did not request this, you can ignore this email.</p>
      <p style="color:#707986;font-size:12px">Hospitality Competence Center Africa</p></div>`
  });
};

// ---- Live mode: build registry profiles from the school's alumni records. ----

// The masterlist uses "-" (and similar) for unknown values; treat those as empty.
const realValue = (value) => {
  const text = value == null ? '' : String(value).trim();
  return /^[\s\-–—_.]*$|^(n\/?a|none|null|nil|undefined)$/i.test(text) ? null : text;
};

// Graduates from the admission flow passed; masterlist imports carry their sheet result.
const isPassing = (record) => record.recordOrigin !== 'masterlist' || /^pass/i.test(record.importSource?.result || '');

// "WSET Level 2 Award in Wines (On-site)" -> "WSET Level 2 Award in Wines": the award is the same either way.
const qualificationName = (courseName) => String(courseName || '').replace(/\s*\((online|on-site)\)\s*$/i, '').trim();

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// WSET on-site exams sit on the last day of the cohort. Masterlist cohorts look like
// "WSET LEVEL 2 ON-SITE: 6th - 7th Mar" (year from the sheet) or
// "May Cohort L2WI - 20/05/2026 - 22/05/2026".
const examDateFromCohort = (source) => {
  const cohort = String(source?.cohort || '');
  const numeric = [...cohort.matchAll(/(\d{1,2})\/(\d{1,2})\/(\d{4})/g)].pop();
  if (numeric) return new Date(Date.UTC(Number(numeric[3]), Number(numeric[2]) - 1, Number(numeric[1])));
  const dates = cohort.includes(':') ? cohort.slice(cohort.indexOf(':') + 1) : cohort;
  const year = Number(source?.sheet) || (source?.startDate ? new Date(source.startDate).getUTCFullYear() : null);
  const month = [...dates.toLowerCase().matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/g)].pop();
  const days = [...dates.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\b/g)].map(match => Number(match[1])).filter(day => day >= 1 && day <= 31);
  if (year && month && days.length) return new Date(Date.UTC(year, MONTHS.indexOf(month[1]), days.pop()));
  return source?.startDate ? new Date(source.startDate) : undefined;
};

const examDateFor = (record) => record.recordOrigin === 'masterlist'
  ? examDateFromCohort(record.importSource)
  : (record.graduationDate ? new Date(record.graduationDate) : undefined);

// Nationality is free text in school records and sometimes holds an email or a number;
// only something that reads like a country name is shown publicly as the country.
const countryFrom = (nationality) => {
  const value = realValue(nationality);
  if (!value || /kenya/i.test(value) || !/^[A-Za-z][A-Za-z .'-]{1,39}$/.test(value)) return 'Kenya';
  return value;
};

const nameKey = (record) => `${record.firstName} ${record.lastName}`.toLowerCase().replace(/\s+/g, ' ').trim();
const nameParts = (record) => new Set(nameKey(record).split(' ').filter(part => part.length > 1));

// Day number of a date of birth. Masterlist re-entries of the same person sometimes
// differ by a day (typing slips), so matches allow one day either way.
const birthDay = (value) => {
  const time = value ? new Date(value).getTime() : NaN;
  return Number.isNaN(time) ? null : Math.round(time / 86400000);
};

// Last nine digits, so 0712..., +254712... and 254712... compare equal.
const phoneKey = (value) => {
  const digits = realValue(value)?.replace(/\D/g, '').slice(-9);
  return digits?.length === 9 ? digits : null;
};
// National ID or passport number without spaces or dashes; too short to be real is ignored.
const idKey = (value) => {
  const text = realValue(value)?.replace(/[\s-]/g, '').toUpperCase();
  return text && text.length >= 6 ? text : null;
};
const sharedParts = (a, b) => [...a].filter(part => b.has(part)).length;
// The same national ID is the same person if the names agree at all (guards against a
// mistyped ID). A shared phone needs two name parts in common: relatives who share a
// parent's phone usually share only the surname.
const ID_NAME_PARTS = 1;
const PHONE_NAME_PARTS = 2;

// Groups course records into people. Same email counts only when the names share a
// part (guards against shared family or office addresses); otherwise same full name
// plus the same phone or date of birth, the same national ID, or the same phone with
// a similar name (e.g. "Ian Kinoti" and "Ian Kinoti Mbuvi").
const groupPeople = (records) => {
  const people = [];
  const byEmail = new Map();
  const byNamePhone = new Map();
  const byNameBirth = new Map();
  const byId = new Map();
  const byPhone = new Map();
  const sorted = [...records].sort((a, b) => (examDateFor(a)?.getTime() || 0) - (examDateFor(b)?.getTime() || 0));
  for (const record of sorted) {
    const email = realValue(record.email)?.toLowerCase();
    const validEmail = email && email.includes('@') ? email : null;
    const phone = realValue(record.phoneNumber);
    const phoneDigits = phone ? phone.replace(/\D/g, '').slice(-9) : null;
    const namePhone = phoneDigits && phoneDigits.length === 9 ? `${nameKey(record)}|${phoneDigits}` : null;

    let person = validEmail ? byEmail.get(validEmail) : null;
    if (person && ![...nameParts(record)].some(part => person.nameParts.has(part))) person = null;
    const born = birthDay(record.dateOfBirth);
    if (!person && namePhone) person = byNamePhone.get(namePhone) || null;
    if (!person && born !== null) {
      for (const day of [born, born - 1, born + 1]) {
        person = byNameBirth.get(`${nameKey(record)}|${day}`) || null;
        if (person) break;
      }
    }
    const parts = nameParts(record);
    const id = idKey(record.nationalId);
    if (!person && id) {
      const match = byId.get(id);
      if (match && sharedParts(parts, match.nameParts) >= ID_NAME_PARTS) person = match;
    }
    const phoneDigitsKey = phoneKey(record.phoneNumber);
    if (!person && phoneDigitsKey) {
      person = (byPhone.get(phoneDigitsKey) || []).find(match => sharedParts(parts, match.nameParts) >= PHONE_NAME_PARTS) || null;
    }
    if (!person) {
      person = { records: [], email: null, phone: null, nameParts: new Set() };
      people.push(person);
    }
    person.records.push(record);
    nameParts(record).forEach(part => person.nameParts.add(part));
    if (validEmail) { person.email = person.email || validEmail; if (!byEmail.has(validEmail)) byEmail.set(validEmail, person); }
    if (phone) person.phone = phone;
    if (namePhone) byNamePhone.set(namePhone, person);
    if (born !== null) byNameBirth.set(`${nameKey(record)}|${born}`, person);
    if (id && !byId.has(id)) byId.set(id, person);
    if (phoneDigitsKey) {
      const sharing = byPhone.get(phoneDigitsKey) || [];
      if (!sharing.includes(person)) byPhone.set(phoneDigitsKey, [...sharing, person]);
    }
  }
  return people;
};

// Finds the registry profile a person's records belong to: by the records themselves or an
// admission number, then email, then national ID, then phone with a similar name (same rules
// as groupPeople). names is a Set of lower-case name parts.
const findProfileFor = async (AlumniProfile, { sourceIds = [], admissionNumbers = [], email, nationalId, phone, names }) => {
  const direct = sourceIds.length || admissionNumbers.length
    ? await AlumniProfile.findOne({ $or: [{ sourceAlumniIds: { $in: sourceIds } }, { admissionNumbers: { $in: admissionNumbers } }] })
    : null;
  if (direct) return direct;
  if (email) {
    const byEmail = await AlumniProfile.findOne({ email });
    if (byEmail) return byEmail;
  }
  const profileParts = (profile) => nameParts(profile);
  const id = idKey(nationalId);
  if (id) {
    const candidates = await AlumniProfile.find({ nationalId: { $in: [...new Set([id, realValue(nationalId)])] } });
    const match = candidates.find(profile => sharedParts(names, profileParts(profile)) >= ID_NAME_PARTS);
    if (match) return match;
  }
  const digits = phoneKey(phone);
  if (digits) {
    // Matches the last nine digits whatever the stored format (spaces, +254, leading 0).
    const pattern = new RegExp(`${digits.split('').join('\\D*')}\\D*$`);
    const candidates = await AlumniProfile.find({ phoneNumber: pattern });
    const match = candidates.find(profile => sharedParts(names, profileParts(profile)) >= PHONE_NAME_PARTS);
    if (match) return match;
  }
  return null;
};

// Possible duplicates of a profile, for the admin "Merge a duplicate" list: the same national
// ID, email or phone, or two name parts in common. Each comes with the reasons it matched.
const findDuplicateProfiles = async (AlumniProfile, profile, limit = 10) => {
  const parts = [...nameParts(profile)].filter(part => part.length > 2);
  const id = idKey(profile.nationalId);
  const digits = phoneKey(profile.phoneNumber);
  const email = realValue(profile.email)?.toLowerCase();
  const or = [
    ...(id ? [{ nationalId: { $in: [...new Set([id, realValue(profile.nationalId)])] } }] : []),
    ...(email ? [{ email }] : []),
    ...(digits ? [{ phoneNumber: new RegExp(`${digits.split('').join('\\D*')}\\D*$`) }] : []),
    ...parts.flatMap(part => {
      const pattern = new RegExp(`(^|\\s)${escapeRegex(part)}(\\s|$)`, 'i');
      return [{ firstName: pattern }, { lastName: pattern }];
    })
  ];
  if (!or.length) return [];
  const candidates = await AlumniProfile.find({ _id: { $ne: profile._id }, isDemo: profile.isDemo ? true : { $ne: true }, $or: or }).limit(300);
  const own = nameParts(profile);
  return candidates.map(candidate => {
    const common = sharedParts(own, nameParts(candidate));
    const reasons = [];
    if (id && idKey(candidate.nationalId) === id) reasons.push('Same national ID');
    if (email && candidate.email === email) reasons.push('Same email');
    if (digits && phoneKey(candidate.phoneNumber) === digits) reasons.push('Same phone');
    if (common >= 2) reasons.push(common === own.size && common === nameParts(candidate).size ? 'Same name' : 'Similar name');
    // A shared surname alone is not a reason, but shared name parts rank the matches.
    const score = reasons.length * 10 + common;
    return { profile: candidate, reasons, score };
  })
    .filter(item => item.reasons.length)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
};

// Merges a duplicate profile into another: its qualifications, admission numbers and school
// records move across, empty details are filled from it, and the duplicate is deleted.
// Credential IDs do not change, so issued certificates keep verifying. The kept profile keeps
// its own sign-in; the duplicate's is carried over only when the kept one has none.
const mergeProfiles = async ({ AlumniProfile, Credential, keep, drop }) => {
  if (String(keep._id) === String(drop._id)) throw new Error('Choose a different profile to merge.');
  if (Boolean(keep.isDemo) !== Boolean(drop.isDemo)) throw new Error('Demo and real profiles cannot be merged.');
  const emails = [keep.email, drop.email];
  for (const value of drop.admissionNumbers || []) if (!keep.admissionNumbers.includes(value)) keep.admissionNumbers.push(value);
  for (const value of drop.sourceAlumniIds || []) if (!keep.sourceAlumniIds.some(id => String(id) === String(value))) keep.sourceAlumniIds.push(value);
  for (const field of ['gender', 'nationalId', 'phoneNumber', 'about']) if (!realValue(keep[field]) && realValue(drop[field])) keep[field] = drop[field];
  if (!keep.email && drop.email) keep.email = drop.email;
  if (!keep.photo?.url && drop.photo?.url) keep.photo = drop.photo;
  if (!keep.location?.town && !keep.location?.county && (drop.location?.town || drop.location?.county)) keep.location = drop.location;
  if (!keep.employment?.employer && drop.employment?.employer) keep.employment = drop.employment;
  if (!keep.account?.passwordHash && drop.account?.passwordHash) {
    keep.account = drop.account;
    // They sign in with this email, so it comes along with the account.
    if (drop.email) keep.email = drop.email;
  }
  // Graduated under either record: the person is an alumnus.
  keep.enrolled = Boolean(keep.enrolled && drop.enrolled);
  const moved = await Credential.updateMany({ profile: drop._id }, { $set: { profile: keep._id } });
  await AlumniProfile.deleteOne({ _id: drop._id });
  await keep.save();
  return { moved: moved.modifiedCount, droppedEmail: emails.find(email => email && email !== keep.email) || null };
};

// Builds registry profiles from the school's alumni records: one profile per person,
// one pending credential per passed course. Safe to re-run; existing edits are kept.
// verifiedBy: set when the records are graduations HCC has already signed off, so the
// qualifications are published straight away instead of waiting for verification.
const syncFromAlumni = async ({ Alumni, AlumniProfile, Credential, dryRun = false, verifiedBy }) => {
  const records = await Alumni.find().lean();
  const summary = { dryRun, alumniRecords: records.length, notPassed: 0, people: 0, profilesCreated: 0, profilesUpdated: 0, credentialsCreated: 0, skipped: 0 };

  const passing = records.filter(isPassing);
  summary.notPassed = records.length - passing.length;
  const people = groupPeople(passing);
  summary.people = people.length;

  for (const person of people) {
    const pending = [];
    for (const record of person.records) {
      if (await Credential.exists({ sourceAlumniId: record._id })) summary.skipped += 1;
      else pending.push(record);
    }
    if (!pending.length) continue;

    const ids = person.records.map(record => record._id);
    const admissionNumbers = person.records.map(record => record.admissionNumber).filter(Boolean);
    const latest = person.records[person.records.length - 1];
    let profile = await findProfileFor(AlumniProfile, {
      sourceIds: ids, admissionNumbers, email: person.email, phone: person.phone, names: person.nameParts,
      nationalId: [...person.records].reverse().map(record => realValue(record.nationalId)).find(Boolean)
    });
    if (!profile) {
      const employer = realValue(latest.importSource?.company);
      profile = new AlumniProfile({
        profileNumber: await newProfileNumber(AlumniProfile),
        firstName: String(latest.firstName).trim(),
        lastName: String(latest.lastName).trim(),
        gender: realValue(latest.gender) || undefined,
        nationalId: realValue(latest.nationalId) || undefined,
        email: person.email || undefined,
        phoneNumber: person.phone || undefined,
        location: { country: countryFrom(latest.nationality) },
        employment: employer ? { employer, updatedAt: new Date() } : undefined
      });
      summary.profilesCreated += 1;
    } else {
      summary.profilesUpdated += 1;
    }
    // Graduated: a profile created while they were a student now joins the directory.
    profile.enrolled = false;
    const withPhoto = [...person.records].reverse().find(record => record.profileImage);
    if (withPhoto && profile.photo?.url !== withPhoto.profileImage) profile.photo = { url: withPhoto.profileImage, publicId: withPhoto.profilePicPublicId };
    for (const record of person.records) {
      if (record.admissionNumber && !profile.admissionNumbers.includes(record.admissionNumber)) profile.admissionNumbers.push(record.admissionNumber);
      if (!profile.sourceAlumniIds.some(id => String(id) === String(record._id))) profile.sourceAlumniIds.push(record._id);
    }
    if (dryRun) continue;
    await profile.save();

    for (const record of pending) {
      // Certificate already issued while they were a student: link it, don't duplicate it.
      const issued = profile._id && await Credential.findOne({
        profile: profile._id, admissionNumber: record.admissionNumber, sourceStudentId: { $exists: true }, sourceAlumniId: { $exists: false }
      });
      if (issued) {
        issued.sourceAlumniId = record._id;
        // Held back for fees or library items: graduating means those were cleared.
        if (verifiedBy && issued.withheldReason) {
          const now = new Date();
          issued.set({ status: 'verified', withheldReason: undefined, awardedOn: now, verifiedAt: now, verifiedBy });
        }
        await issued.save();
        summary.credentialsLinked = (summary.credentialsLinked || 0) + 1;
        continue;
      }
      const examDate = examDateFor(record);
      const result = realValue(record.importSource?.result);
      const exams = record.recordOrigin === 'masterlist'
        ? [{ name: 'WSET examination', date: examDate, result: result || undefined }]
        : (record.exams || []).filter(exam => exam?.name).map(exam => ({ name: exam.name }));
      await Credential.create({
        credentialId: await newCredentialId(Credential, examDate ? examDate.getUTCFullYear() : undefined),
        profile: profile._id,
        qualification: qualificationName(record.courseName),
        courseName: record.courseName,
        admissionNumber: record.admissionNumber,
        sourceAlumniId: record._id,
        exams,
        completedOn: examDate,
        // Graduated in this system: the graduation date is the award date.
        awardedOn: record.recordOrigin === 'masterlist' ? undefined : examDate,
        ...(verifiedBy
          ? { status: 'verified', verifiedAt: new Date(), verifiedBy }
          : { status: 'pending' })
      });
      summary.credentialsCreated += 1;
    }
  }
  if (dryRun) summary.credentialsCreated = people.reduce((total, person) => total + person.records.length, 0) - summary.skipped;
  return summary;
};

module.exports = {
  KENYA_COUNTIES,
  emailConfigured,
  escapeRegex,
  findDuplicateProfiles,
  findProfileFor,
  hashCode,
  mergeProfiles,
  nameParts,
  newClaimCode,
  newCredentialId,
  newProfileNumber,
  ownProfile,
  publicCredential,
  publicProfile,
  publicSiteUrl,
  qualificationName,
  rateLimit,
  realValue,
  registryUploadDir,
  sendClaimCodeEmail,
  syncFromAlumni,
  // Exported for the import preview script.
  examDateFromCohort,
  groupPeople,
  isPassing,
  qualificationName
};
