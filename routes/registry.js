const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const asyncHandler = require('express-async-handler');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const mongoose = require('mongoose');
const protect = require('../middleware/auth');
const { getRegistryMode } = require('../config/db');
const AlumniProfile = require('../models/alumniProfile');
const Credential = require('../models/credential');
const Alumni = require('../models/alumni');
const Admin = require('../models/admin');
const Course = require('../models/courses');
const {
  KENYA_COUNTIES, emailConfigured, escapeRegex, hashCode, newClaimCode, newCredentialId, newProfileNumber,
  ownProfile, publicCredential, publicProfile, publicSiteUrl, rateLimit, registryUploadDir, sendClaimCodeEmail, syncFromAlumni
} = require('../utils/registry');
const { DEMO_PASSWORD, seedDemoRegistry } = require('../utils/registryDemoSeed');

const router = express.Router();

const CERTIFICATE_TYPES = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png' };
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, callback) => callback(null, Boolean(CERTIFICATE_TYPES[file.mimetype]))
});

const isDemo = () => getRegistryMode() === 'demo';
const isObjectId = (value) => mongoose.isValidObjectId(value);
const clean = (value, max = 120) => (typeof value === 'string' ? value.trim().slice(0, max) : undefined);
const toDate = (value) => {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
};
const fail = (res, status, message) => res.status(status).json({ success: false, message });

const requireRole = (role) => [protect, (req, res, next) => (
  req.user?.role === role ? next() : fail(res, 403, 'You do not have access to this action.')
)];
const requireAdmin = requireRole('admin');
const requireAlumni = requireRole('alumni');

const adminName = async (req) => {
  const admin = isObjectId(req.user.id) ? await Admin.findById(req.user.id).select('username').lean() : null;
  return admin?.username || 'HCC admin';
};

const signAlumniToken = (profile) => jwt.sign(
  { id: profile._id, role: 'alumni' },
  process.env.HCC_SMS_JWT_SECRET,
  { expiresIn: '7d' }
);

const findByIdentifier = (identifier) => {
  const value = clean(identifier, 120);
  if (!value) return null;
  return AlumniProfile.findOne(value.includes('@')
    ? { email: value.toLowerCase() }
    : { admissionNumbers: new RegExp(`^${escapeRegex(value)}$`, 'i') });
};

const certificatePath = (storedName) => path.join(registryUploadDir(), path.basename(storedName));

const sendCertificate = async (res, credential, disposition = 'inline') => {
  const file = credential.certificate;
  if (!file?.storedName) return fail(res, 404, 'No certificate file has been attached.');
  try {
    const data = await fs.readFile(certificatePath(file.storedName));
    const extension = CERTIFICATE_TYPES[file.mimeType] || '';
    res.set({
      'Content-Type': file.mimeType,
      'Content-Disposition': `${disposition}; filename="${credential.credentialId}${extension}"`,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff'
    });
    return res.send(data);
  } catch (error) {
    if (error.code === 'ENOENT') return fail(res, 404, 'The certificate file is missing. Please contact HCC.');
    throw error;
  }
};

const removeCertificateFile = async (storedName) => {
  if (!storedName) return;
  await fs.rm(certificatePath(storedName), { force: true });
};

const readCredentialInput = (body) => {
  const exams = Array.isArray(body.exams) ? body.exams.slice(0, 10).map(exam => ({
    name: clean(exam?.name, 80),
    date: toDate(exam?.date),
    result: clean(exam?.result, 60)
  })).filter(exam => exam.name) : undefined;
  return {
    qualification: clean(body.qualification, 160),
    courseName: clean(body.courseName ?? body.qualification, 160),
    level: clean(body.level, 60),
    admissionNumber: clean(body.admissionNumber, 60),
    exams,
    completedOn: toDate(body.completedOn),
    awardedOn: toDate(body.awardedOn)
  };
};

const applyContactAndCareer = (profile, body) => {
  if (body.phoneNumber !== undefined) profile.phoneNumber = clean(body.phoneNumber, 30);
  if (body.about !== undefined) profile.about = clean(body.about, 400);
  if (body.location) {
    profile.location = {
      town: clean(body.location.town, 80),
      county: KENYA_COUNTIES.includes(body.location.county) ? body.location.county : undefined,
      country: clean(body.location.country, 60) || 'Kenya'
    };
  }
  if (body.employment) {
    profile.employment = {
      employer: clean(body.employment.employer, 120),
      jobTitle: clean(body.employment.jobTitle, 120),
      startedOn: toDate(body.employment.startedOn),
      updatedAt: new Date()
    };
  }
  if (body.visibility) {
    profile.visibility = {
      listed: body.visibility.listed !== false,
      showEmployment: body.visibility.showEmployment !== false,
      showLocation: body.visibility.showLocation !== false,
      showContact: body.visibility.showContact === true
    };
  }
};

const setEmail = async (profile, email) => {
  const value = clean(email, 120)?.toLowerCase();
  if (!value) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return 'Enter a valid email address.';
  if (await AlumniProfile.exists({ email: value, _id: { $ne: profile._id } })) return 'That email is already used by another alumni profile.';
  profile.email = value;
  return null;
};

// =====================================================================
// PUBLIC: search, profiles and credential verification
// =====================================================================

const searchLimit = rateLimit({ windowMs: 60 * 1000, max: 120, keyPrefix: 'registry-search' });
const verifyLimit = rateLimit({ windowMs: 60 * 1000, max: 60, keyPrefix: 'registry-verify' });

router.get('/config', searchLimit, asyncHandler(async (req, res) => {
  const listedIds = await AlumniProfile.distinct('_id', { 'visibility.listed': { $ne: false } });
  const [qualifications, counties] = await Promise.all([
    Credential.distinct('qualification', { status: 'verified', profile: { $in: listedIds } }),
    AlumniProfile.distinct('location.county', { _id: { $in: listedIds }, 'visibility.showLocation': { $ne: false } })
  ]);
  res.json({
    success: true,
    data: {
      mode: getRegistryMode(),
      siteUrl: publicSiteUrl(),
      qualifications: qualifications.sort(),
      counties: counties.filter(Boolean).sort(),
      allCounties: KENYA_COUNTIES
    }
  });
}));

router.get('/search', searchLimit, asyncHandler(async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(48, Math.max(1, Number.parseInt(req.query.limit, 10) || 12));
  const q = clean(req.query.q, 80);
  const qualification = clean(req.query.qualification, 160);
  const county = clean(req.query.county, 60);
  const town = clean(req.query.town, 80);

  const credentialFilter = { status: 'verified' };
  if (qualification) credentialFilter.qualification = qualification;
  const profileIds = await Credential.distinct('profile', credentialFilter);

  const filter = { _id: { $in: profileIds }, 'visibility.listed': { $ne: false } };
  const and = [];
  // Alumni who hide their location must never be matched by a location search.
  if (county || town) filter['visibility.showLocation'] = { $ne: false };
  if (county) filter['location.county'] = new RegExp(`^${escapeRegex(county)}$`, 'i');
  if (town) filter['location.town'] = new RegExp(escapeRegex(town), 'i');
  for (const term of (q || '').split(/\s+/).filter(Boolean).slice(0, 5)) {
    const pattern = new RegExp(escapeRegex(term), 'i');
    and.push({ $or: [
      { firstName: pattern },
      { lastName: pattern },
      { 'employment.employer': pattern, 'visibility.showEmployment': { $ne: false } },
      { 'employment.jobTitle': pattern, 'visibility.showEmployment': { $ne: false } }
    ] });
  }
  if (and.length) filter.$and = and;

  const [total, profiles] = await Promise.all([
    AlumniProfile.countDocuments(filter),
    AlumniProfile.find(filter).sort({ lastName: 1, firstName: 1 }).skip((page - 1) * limit).limit(limit).lean()
  ]);
  const credentials = await Credential.find({ profile: { $in: profiles.map(profile => profile._id) }, status: 'verified' })
    .sort({ completedOn: -1 }).lean();
  const byProfile = new Map();
  for (const credential of credentials) {
    const key = String(credential.profile);
    byProfile.set(key, [...(byProfile.get(key) || []), credential]);
  }

  res.json({
    success: true,
    data: profiles.map(profile => publicProfile(profile, byProfile.get(String(profile._id)) || [])),
    pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
    mode: getRegistryMode()
  });
}));

router.get('/profiles/:profileNumber', searchLimit, asyncHandler(async (req, res) => {
  const profile = await AlumniProfile.findOne({ profileNumber: String(req.params.profileNumber).toUpperCase(), 'visibility.listed': { $ne: false } }).lean();
  const credentials = profile ? await Credential.find({ profile: profile._id, status: 'verified' }).sort({ completedOn: -1 }).lean() : [];
  if (!profile || credentials.length === 0) return fail(res, 404, 'This alumni profile is not available.');
  res.json({ success: true, data: publicProfile(profile, credentials, { withContact: true }), mode: getRegistryMode() });
}));

router.get('/verify/:credentialId', verifyLimit, asyncHandler(async (req, res) => {
  const credential = await Credential.findOne({ credentialId: String(req.params.credentialId).trim().toUpperCase() }).lean();
  if (!credential) return fail(res, 404, 'No HCC credential matches this ID. Check the ID and try again.');
  const profile = await AlumniProfile.findById(credential.profile).lean();
  if (!profile) return fail(res, 404, 'No HCC credential matches this ID. Check the ID and try again.');
  // Holder name and qualification are shown even for unlisted alumni: verifying a
  // certificate someone presented is the purpose of the registry.
  res.json({
    success: true,
    data: {
      credential: publicCredential(credential),
      holder: {
        firstName: profile.firstName,
        lastName: profile.lastName,
        profileNumber: profile.visibility?.listed === false ? null : profile.profileNumber
      },
      revokedReason: credential.status === 'revoked' ? credential.revokedReason : undefined
    },
    mode: getRegistryMode()
  });
}));

router.get('/verify/:credentialId/certificate', verifyLimit, asyncHandler(async (req, res) => {
  const credential = await Credential.findOne({ credentialId: String(req.params.credentialId).trim().toUpperCase(), status: 'verified' }).lean();
  if (!credential) return fail(res, 404, 'No verified credential matches this ID.');
  return sendCertificate(res, credential, req.query.download ? 'attachment' : 'inline');
}));

// =====================================================================
// ALUMNI ACCOUNT: claim with a one-time code, sign in, edit own details
// =====================================================================

const claimStartLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 6, keyPrefix: 'registry-claim-start' });
const signInLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 15, keyPrefix: 'registry-sign-in' });

router.post('/account/claim/start', claimStartLimit, asyncHandler(async (req, res) => {
  const profile = await findByIdentifier(req.body.identifier);
  const generic = isDemo() || emailConfigured()
    ? 'If your details match an HCC alumni record, an access code has been sent to the email address HCC has on file.'
    : 'If your details match an HCC alumni record, please contact HCC to receive your access code.';
  const response = { success: true, message: generic };

  if (profile) {
    const code = newClaimCode();
    profile.claim = { codeHash: hashCode(code), expiresAt: new Date(Date.now() + 15 * 60 * 1000), attempts: 0, issuedBy: 'self' };
    await profile.save();
    if (isDemo()) {
      // Demo mode: fictional alumni have no real inbox, so the code is shown on screen.
      response.demoCode = code;
    } else if (emailConfigured() && profile.email) {
      try { await sendClaimCodeEmail(profile, code); } catch (error) { console.error('[registry] claim email failed:', error.message); }
    }
  }
  res.json(response);
}));

router.post('/account/claim/complete', signInLimit, asyncHandler(async (req, res) => {
  const { code, password } = req.body;
  if (typeof password !== 'string' || password.length < 8) return fail(res, 400, 'Choose a password of at least 8 characters.');
  const profile = await findByIdentifier(req.body.identifier);
  const claim = profile?.claim;
  if (!profile || !claim?.codeHash || !claim.expiresAt || claim.expiresAt < new Date()) {
    return fail(res, 400, 'This code is invalid or has expired. Request a new code.');
  }
  if (claim.attempts >= 5) return fail(res, 400, 'Too many wrong codes. Request a new code.');
  if (hashCode(String(code || '').trim()) !== claim.codeHash) {
    profile.claim.attempts += 1;
    await profile.save();
    return fail(res, 400, 'That code is not correct.');
  }
  profile.account = { passwordHash: await bcrypt.hash(password, 10), claimedAt: profile.account?.claimedAt || new Date(), lastLoginAt: new Date() };
  profile.claim = undefined;
  await profile.save();
  res.json({ success: true, message: 'Your alumni account is ready.', token: signAlumniToken(profile), data: { firstName: profile.firstName, lastName: profile.lastName } });
}));

router.post('/account/login', signInLimit, asyncHandler(async (req, res) => {
  const profile = await findByIdentifier(req.body.identifier);
  const valid = profile?.account?.passwordHash && typeof req.body.password === 'string'
    && await bcrypt.compare(req.body.password, profile.account.passwordHash);
  if (!valid) return fail(res, 401, 'Those details do not match an activated alumni account. First time here? Activate your account.');
  profile.account.lastLoginAt = new Date();
  await profile.save();
  res.json({ success: true, token: signAlumniToken(profile), data: { firstName: profile.firstName, lastName: profile.lastName } });
}));

router.get('/account/me', requireAlumni, asyncHandler(async (req, res) => {
  const profile = isObjectId(req.user.id) ? await AlumniProfile.findById(req.user.id) : null;
  if (!profile) return fail(res, 404, 'Alumni profile not found.');
  const credentials = await Credential.find({ profile: profile._id, status: { $ne: 'revoked' } }).sort({ completedOn: -1 }).lean();
  res.json({ success: true, data: ownProfile(profile, credentials), mode: getRegistryMode() });
}));

router.put('/account/me', requireAlumni, asyncHandler(async (req, res) => {
  const profile = isObjectId(req.user.id) ? await AlumniProfile.findById(req.user.id) : null;
  if (!profile) return fail(res, 404, 'Alumni profile not found.');
  if (req.body.email !== undefined) {
    const error = await setEmail(profile, req.body.email);
    if (error) return fail(res, 400, error);
  }
  // Names and qualifications stay under HCC's control; only these fields are accepted here.
  applyContactAndCareer(profile, req.body);
  await profile.save();
  const credentials = await Credential.find({ profile: profile._id, status: { $ne: 'revoked' } }).sort({ completedOn: -1 }).lean();
  res.json({ success: true, message: 'Your profile has been updated.', data: ownProfile(profile, credentials) });
}));

router.put('/account/password', requireAlumni, asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const profile = isObjectId(req.user.id) ? await AlumniProfile.findById(req.user.id) : null;
  if (!profile?.account?.passwordHash) return fail(res, 404, 'Alumni profile not found.');
  if (typeof newPassword !== 'string' || newPassword.length < 8) return fail(res, 400, 'Choose a password of at least 8 characters.');
  if (!(await bcrypt.compare(String(currentPassword || ''), profile.account.passwordHash))) return fail(res, 400, 'Your current password is not correct.');
  profile.account.passwordHash = await bcrypt.hash(newPassword, 10);
  await profile.save();
  res.json({ success: true, message: 'Password changed.' });
}));

// =====================================================================
// ADMIN: HCC manages profiles, qualifications, verification and files
// =====================================================================

const adminProfile = (profile) => {
  const plain = profile.toObject ? profile.toObject() : { ...profile };
  const hasClaimCode = Boolean(plain.claim?.codeHash && plain.claim.expiresAt > new Date());
  delete plain.claim;
  return { ...plain, account: { claimedAt: plain.account?.claimedAt, lastLoginAt: plain.account?.lastLoginAt }, hasClaimCode };
};

router.get('/admin/overview', requireAdmin, asyncHandler(async (req, res) => {
  const [profiles, listed, claimed, statusCounts, certificates] = await Promise.all([
    AlumniProfile.countDocuments(),
    AlumniProfile.countDocuments({ 'visibility.listed': { $ne: false } }),
    AlumniProfile.countDocuments({ 'account.claimedAt': { $exists: true } }),
    Credential.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    Credential.countDocuments({ 'certificate.storedName': { $exists: true } })
  ]);
  const credentials = Object.fromEntries(['pending', 'verified', 'revoked'].map(status => [status, statusCounts.find(row => row._id === status)?.count || 0]));
  res.json({
    success: true,
    data: {
      mode: getRegistryMode(),
      emailConfigured: emailConfigured(),
      siteUrl: publicSiteUrl(),
      demoPassword: isDemo() ? DEMO_PASSWORD : undefined,
      alumniRecords: await Alumni.countDocuments(),
      profiles, listed, claimed, certificates, credentials
    }
  });
}));

router.get('/admin/qualifications', requireAdmin, asyncHandler(async (req, res) => {
  const [courses, used] = await Promise.all([Course.distinct('name'), Credential.distinct('qualification')]);
  // Drop the delivery-mode suffix so "(Online)" and "(On-site)" share one qualification name.
  const names = new Set([...courses.map(name => String(name).replace(/\s*\((online|on-site)\)\s*$/i, '')), ...used].filter(Boolean));
  res.json({ success: true, data: [...names].sort() });
}));

router.get('/admin/profiles', requireAdmin, asyncHandler(async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
  const filter = {};
  const q = clean(req.query.q, 80);
  if (q) {
    const pattern = new RegExp(escapeRegex(q), 'i');
    const credentialMatches = await Credential.distinct('profile', { $or: [{ credentialId: pattern }, { qualification: pattern }] });
    filter.$or = [{ firstName: pattern }, { lastName: pattern }, { email: pattern }, { phoneNumber: pattern },
      { admissionNumbers: pattern }, { profileNumber: pattern }, { 'employment.employer': pattern }, { _id: { $in: credentialMatches } }];
  }
  if (req.query.filter === 'pending') filter._id = { $in: await Credential.distinct('profile', { status: 'pending' }) };
  if (req.query.filter === 'unclaimed') filter['account.claimedAt'] = { $exists: false };
  if (req.query.filter === 'hidden') filter['visibility.listed'] = false;

  const [total, profiles] = await Promise.all([
    AlumniProfile.countDocuments(filter),
    AlumniProfile.find(filter).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit)
  ]);
  const counts = await Credential.aggregate([
    { $match: { profile: { $in: profiles.map(profile => profile._id) } } },
    { $group: { _id: { profile: '$profile', status: '$status' }, count: { $sum: 1 } } }
  ]);
  const statusFor = (id) => Object.fromEntries(counts.filter(row => String(row._id.profile) === String(id)).map(row => [row._id.status, row.count]));
  res.json({
    success: true,
    data: profiles.map(profile => ({ ...adminProfile(profile), credentialCounts: statusFor(profile._id) })),
    pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) }
  });
}));

router.get('/admin/profiles/:id', requireAdmin, asyncHandler(async (req, res) => {
  const profile = isObjectId(req.params.id) ? await AlumniProfile.findById(req.params.id) : null;
  if (!profile) return fail(res, 404, 'Alumni profile not found.');
  const credentials = await Credential.find({ profile: profile._id }).sort({ completedOn: -1 }).lean();
  res.json({ success: true, data: { ...adminProfile(profile), credentials } });
}));

router.post('/admin/profiles', requireAdmin, asyncHandler(async (req, res) => {
  const firstName = clean(req.body.firstName, 60);
  const lastName = clean(req.body.lastName, 60);
  if (!firstName || !lastName) return fail(res, 400, 'First and last name are required.');
  const profile = new AlumniProfile({
    profileNumber: await newProfileNumber(AlumniProfile),
    firstName, lastName,
    gender: clean(req.body.gender, 20),
    nationalId: clean(req.body.nationalId, 30),
    admissionNumbers: clean(req.body.admissionNumber, 60) ? [clean(req.body.admissionNumber, 60)] : [],
    isDemo: isDemo()
  });
  if (req.body.email) {
    const error = await setEmail(profile, req.body.email);
    if (error) return fail(res, 400, error);
  }
  applyContactAndCareer(profile, req.body);
  await profile.save();
  res.status(201).json({ success: true, message: 'Alumni profile created.', data: adminProfile(profile) });
}));

router.put('/admin/profiles/:id', requireAdmin, asyncHandler(async (req, res) => {
  const profile = isObjectId(req.params.id) ? await AlumniProfile.findById(req.params.id) : null;
  if (!profile) return fail(res, 404, 'Alumni profile not found.');
  for (const field of ['firstName', 'lastName']) {
    if (req.body[field] !== undefined) {
      const value = clean(req.body[field], 60);
      if (!value) return fail(res, 400, 'First and last name are required.');
      profile[field] = value;
    }
  }
  if (req.body.gender !== undefined) profile.gender = clean(req.body.gender, 20);
  if (req.body.nationalId !== undefined) profile.nationalId = clean(req.body.nationalId, 30);
  if (Array.isArray(req.body.admissionNumbers)) profile.admissionNumbers = req.body.admissionNumbers.map(value => clean(value, 60)).filter(Boolean);
  if (req.body.email !== undefined) {
    const error = await setEmail(profile, req.body.email);
    if (error) return fail(res, 400, error);
  }
  applyContactAndCareer(profile, req.body);
  await profile.save();
  res.json({ success: true, message: 'Alumni profile updated.', data: adminProfile(profile) });
}));

router.delete('/admin/profiles/:id', requireAdmin, asyncHandler(async (req, res) => {
  const profile = isObjectId(req.params.id) ? await AlumniProfile.findById(req.params.id) : null;
  if (!profile) return fail(res, 404, 'Alumni profile not found.');
  const credentials = await Credential.find({ profile: profile._id }).lean();
  await Promise.all(credentials.map(credential => removeCertificateFile(credential.certificate?.storedName)));
  await Credential.deleteMany({ profile: profile._id });
  await profile.deleteOne();
  res.json({ success: true, message: 'Alumni profile and its credentials were deleted.' });
}));

router.post('/admin/profiles/:id/claim-code', requireAdmin, asyncHandler(async (req, res) => {
  const profile = isObjectId(req.params.id) ? await AlumniProfile.findById(req.params.id) : null;
  if (!profile) return fail(res, 404, 'Alumni profile not found.');
  const code = newClaimCode();
  profile.claim = { codeHash: hashCode(code), expiresAt: new Date(Date.now() + 7 * 86400000), attempts: 0, issuedBy: await adminName(req) };
  await profile.save();
  const identifier = profile.admissionNumbers[0] || profile.email;
  res.json({
    success: true,
    message: 'Share this code with the alumnus. It works once and expires in 7 days.',
    data: { code, identifier, expiresAt: profile.claim.expiresAt, activateUrl: `${publicSiteUrl()}/alumni/portal/login?activate=1` }
  });
}));

router.post('/admin/profiles/:id/credentials', requireAdmin, asyncHandler(async (req, res) => {
  const profile = isObjectId(req.params.id) ? await AlumniProfile.findById(req.params.id) : null;
  if (!profile) return fail(res, 404, 'Alumni profile not found.');
  const input = readCredentialInput(req.body);
  if (!input.qualification) return fail(res, 400, 'Qualification is required.');
  const year = (input.completedOn || input.awardedOn || new Date()).getFullYear();
  const credential = await Credential.create({ ...input, credentialId: await newCredentialId(Credential, year), profile: profile._id, isDemo: isDemo() });
  if (input.admissionNumber && !profile.admissionNumbers.includes(input.admissionNumber)) {
    profile.admissionNumbers.push(input.admissionNumber);
    await profile.save();
  }
  res.status(201).json({ success: true, message: 'Qualification added. Verify it to publish it.', data: credential });
}));

router.put('/admin/credentials/:id', requireAdmin, asyncHandler(async (req, res) => {
  const credential = isObjectId(req.params.id) ? await Credential.findById(req.params.id) : null;
  if (!credential) return fail(res, 404, 'Credential not found.');
  const input = readCredentialInput(req.body);
  for (const [key, value] of Object.entries(input)) {
    if (req.body[key] !== undefined || (key === 'courseName' && req.body.qualification !== undefined)) credential[key] = value;
  }
  if (!credential.qualification) return fail(res, 400, 'Qualification is required.');
  await credential.save();
  res.json({ success: true, message: 'Qualification updated.', data: credential });
}));

router.delete('/admin/credentials/:id', requireAdmin, asyncHandler(async (req, res) => {
  const credential = isObjectId(req.params.id) ? await Credential.findById(req.params.id) : null;
  if (!credential) return fail(res, 404, 'Credential not found.');
  await removeCertificateFile(credential.certificate?.storedName);
  await credential.deleteOne();
  res.json({ success: true, message: 'Qualification deleted.' });
}));

const verifyCredential = async (credential, verifiedBy) => {
  credential.status = 'verified';
  credential.verifiedAt = new Date();
  credential.verifiedBy = verifiedBy;
  credential.awardedOn = credential.awardedOn || credential.completedOn || new Date();
  credential.revokedAt = undefined;
  credential.revokedReason = undefined;
  await credential.save();
};

router.post('/admin/credentials/bulk-verify', requireAdmin, asyncHandler(async (req, res) => {
  // allPending verifies every qualification awaiting verification (used after an import).
  const ids = req.body.allPending === true
    ? await Credential.distinct('_id', { status: 'pending' })
    : (Array.isArray(req.body.ids) ? req.body.ids : []).filter(isObjectId).slice(0, 500);
  const verifiedBy = await adminName(req);
  const credentials = await Credential.find({ _id: { $in: ids }, status: 'pending' });
  for (const credential of credentials) await verifyCredential(credential, verifiedBy);
  res.json({ success: true, message: `${credentials.length} qualification(s) verified.`, data: { verified: credentials.length } });
}));

router.post('/admin/credentials/:id/verify', requireAdmin, asyncHandler(async (req, res) => {
  const credential = isObjectId(req.params.id) ? await Credential.findById(req.params.id) : null;
  if (!credential) return fail(res, 404, 'Credential not found.');
  await verifyCredential(credential, await adminName(req));
  res.json({ success: true, message: 'Qualification verified and published.', data: credential });
}));

router.post('/admin/credentials/:id/revoke', requireAdmin, asyncHandler(async (req, res) => {
  const credential = isObjectId(req.params.id) ? await Credential.findById(req.params.id) : null;
  if (!credential) return fail(res, 404, 'Credential not found.');
  const reason = clean(req.body.reason, 300);
  if (!reason) return fail(res, 400, 'Give a reason for revoking. Employers will see it on the verify page.');
  credential.status = 'revoked';
  credential.revokedAt = new Date();
  credential.revokedReason = reason;
  await credential.save();
  res.json({ success: true, message: 'Qualification revoked.', data: credential });
}));

router.post('/admin/credentials/:id/certificate', requireAdmin, upload.single('certificate'), asyncHandler(async (req, res) => {
  const credential = isObjectId(req.params.id) ? await Credential.findById(req.params.id) : null;
  if (!credential) return fail(res, 404, 'Credential not found.');
  if (!req.file) return fail(res, 400, 'Upload a PDF, JPG or PNG certificate up to 8 MB.');
  const extension = CERTIFICATE_TYPES[req.file.mimetype];
  const storedName = `${credential.credentialId}-${crypto.randomBytes(6).toString('hex')}${extension}`;
  await fs.mkdir(registryUploadDir(), { recursive: true });
  await fs.writeFile(certificatePath(storedName), req.file.buffer, { mode: 0o640 });
  const previous = credential.certificate?.storedName;
  credential.certificate = {
    originalName: clean(req.file.originalname, 160),
    storedName,
    mimeType: req.file.mimetype,
    size: req.file.size,
    sha256: crypto.createHash('sha256').update(req.file.buffer).digest('hex'),
    uploadedAt: new Date(),
    uploadedBy: await adminName(req)
  };
  await credential.save();
  if (previous && previous !== storedName) await removeCertificateFile(previous);
  res.json({ success: true, message: 'Certificate attached.', data: credential });
}));

router.get('/admin/credentials/:id/certificate', requireAdmin, asyncHandler(async (req, res) => {
  const credential = isObjectId(req.params.id) ? await Credential.findById(req.params.id).lean() : null;
  if (!credential) return fail(res, 404, 'Credential not found.');
  return sendCertificate(res, credential);
}));

router.delete('/admin/credentials/:id/certificate', requireAdmin, asyncHandler(async (req, res) => {
  const credential = isObjectId(req.params.id) ? await Credential.findById(req.params.id) : null;
  if (!credential) return fail(res, 404, 'Credential not found.');
  await removeCertificateFile(credential.certificate?.storedName);
  credential.certificate = undefined;
  await credential.save();
  res.json({ success: true, message: 'Certificate removed.', data: credential });
}));

router.post('/admin/sync', requireAdmin, asyncHandler(async (req, res) => {
  if (isDemo()) return fail(res, 400, 'The registry is in demo mode. Switch to live mode before importing real alumni records.');
  const summary = await syncFromAlumni({ Alumni, AlumniProfile, Credential });
  res.json({ success: true, message: `Imported ${summary.credentialsCreated} new qualification(s).`, data: summary });
}));

router.post('/admin/demo/reset', requireAdmin, asyncHandler(async (req, res) => {
  if (!isDemo()) return fail(res, 400, 'Demo data can only be reset in demo mode.');
  const certificates = await Credential.find({ isDemo: true, 'certificate.storedName': { $exists: true } }).lean();
  await Promise.all(certificates.map(credential => removeCertificateFile(credential.certificate.storedName)));
  const summary = await seedDemoRegistry({ AlumniProfile, Credential });
  res.json({ success: true, message: `Demo registry reset with ${summary.profiles} alumni and ${summary.credentials} qualifications.`, data: summary });
}));

router.use((error, req, res, next) => {
  if (error instanceof multer.MulterError) {
    return fail(res, 400, error.code === 'LIMIT_FILE_SIZE' ? 'Certificate files must be 8 MB or smaller.' : error.message);
  }
  return next(error);
});

module.exports = router;
