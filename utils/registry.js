const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { getRegistryMode } = require('../config/db');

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
  hasCertificate: Boolean(credential.certificate?.storedName),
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

// Groups each person's alumni records (one per course) into one profile, matching on
// national ID, then email, then admission number. Existing registry edits are kept.
const syncFromAlumni = async ({ Alumni, AlumniProfile, Credential }) => {
  const records = await Alumni.find().sort({ graduationDate: 1 }).lean();
  const summary = { alumniRecords: records.length, profilesCreated: 0, profilesUpdated: 0, credentialsCreated: 0, skipped: 0 };

  for (const record of records) {
    if (await Credential.exists({ sourceAlumniId: record._id })) { summary.skipped += 1; continue; }

    const email = record.email ? String(record.email).trim().toLowerCase() : null;
    const nationalId = record.nationalId ? String(record.nationalId).trim() : null;
    const matchers = [
      nationalId && { nationalId },
      email && { email },
      { admissionNumbers: record.admissionNumber }
    ].filter(Boolean);

    let profile = await AlumniProfile.findOne({ $or: matchers });
    if (!profile) {
      profile = new AlumniProfile({
        profileNumber: await newProfileNumber(AlumniProfile),
        firstName: record.firstName,
        lastName: record.lastName,
        gender: record.gender,
        nationalId: nationalId || undefined,
        email: email || undefined,
        phoneNumber: record.phoneNumber,
        location: { country: record.nationality && !/kenya/i.test(record.nationality) ? record.nationality : 'Kenya' }
      });
      summary.profilesCreated += 1;
    } else {
      summary.profilesUpdated += 1;
    }
    if (!profile.admissionNumbers.includes(record.admissionNumber)) profile.admissionNumbers.push(record.admissionNumber);
    if (!profile.sourceAlumniIds.some(id => String(id) === String(record._id))) profile.sourceAlumniIds.push(record._id);
    await profile.save();

    const completedOn = record.graduationDate || undefined;
    await Credential.create({
      credentialId: await newCredentialId(Credential, completedOn ? new Date(completedOn).getFullYear() : undefined),
      profile: profile._id,
      qualification: record.courseName,
      courseName: record.courseName,
      admissionNumber: record.admissionNumber,
      sourceAlumniId: record._id,
      exams: (record.exams || []).filter(exam => exam?.name).map(exam => ({ name: exam.name })),
      completedOn,
      status: 'pending'
    });
    summary.credentialsCreated += 1;
  }
  return summary;
};

module.exports = {
  KENYA_COUNTIES,
  emailConfigured,
  escapeRegex,
  hashCode,
  newClaimCode,
  newCredentialId,
  newProfileNumber,
  ownProfile,
  publicCredential,
  publicProfile,
  publicSiteUrl,
  rateLimit,
  registryUploadDir,
  sendClaimCodeEmail,
  syncFromAlumni
};
