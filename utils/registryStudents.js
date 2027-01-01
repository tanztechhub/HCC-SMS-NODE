const { getRegistryMode } = require('../config/db');
const { findProfileFor, nameParts, newCredentialId, newProfileNumber, qualificationName, realValue } = require('./registry');

// A student earns their certificate once every exam has a passing result (at least half
// its weight; a score of 0 counts as not yet entered, as on the graduation screen) and
// they meet the graduation screen's other requirements: fees paid and library books
// returned with no library fees owed. An overpayment does not hold it back. The
// credential is verified straight away, so the student can download it and its QR code
// verifies, but their profile stays out of the public directory (enrolled) until they
// graduate. Live mode only, like graduation sync.
const RESULTS_AMENDED = 'Exam results were amended below the pass mark.';
// Same allowance as the graduation screen's fee check.
const FEE_TOLERANCE = 100;

const studentPassed = (student) => Array.isArray(student.exams) && student.exams.length > 0
  && student.exams.every(exam => exam.weight > 0 && exam.score > 0 && exam.score >= exam.weight / 2);

// What the student still owes before the certificate is theirs (empty when nothing).
const outstandingRequirements = (student) => {
  const reasons = [];
  const balance = (Number(student.courseFee) || 0) - (Number(student.upfrontFee) || 0);
  if (balance > FEE_TOLERANCE) reasons.push(`Fee balance of Ksh ${balance.toLocaleString('en-KE')}.`);
  const books = student.borrowedBooks || [];
  if (books.some(book => book.returnDate == null)) reasons.push('A borrowed library book has not been returned.');
  if (books.some(book => book.accruedFee > 0)) reasons.push('Library fees are owed.');
  for (const charge of outstandingCharges(student)) {
    reasons.push(`Unpaid charge: ${charge.name} (Ksh ${Number(charge.amount).toLocaleString('en-KE')}).`);
  }
  return reasons;
};

// Extra charges (breakages and the like) not yet paid or waived.
const outstandingCharges = (student) => (student.extraCharges || []).filter(charge => charge.status === 'outstanding');

const findOrCreateProfile = async (AlumniProfile, student) => {
  const email = realValue(student.email)?.toLowerCase();
  // A returning alumnus taking another course joins their existing profile.
  let profile = await findProfileFor(AlumniProfile, {
    admissionNumbers: [student.admissionNumber], email,
    nationalId: student.nationalId, phone: student.phoneNumber, names: nameParts(student)
  });
  if (!profile) {
    profile = new AlumniProfile({
      profileNumber: await newProfileNumber(AlumniProfile),
      firstName: String(student.firstName).trim(),
      lastName: String(student.lastName).trim(),
      gender: realValue(student.gender) || undefined,
      nationalId: realValue(student.nationalId) || undefined,
      email: email || undefined,
      phoneNumber: realValue(student.phoneNumber) || undefined,
      location: { country: 'Kenya' },
      enrolled: true
    });
  }
  if (!profile.admissionNumbers.includes(student.admissionNumber)) profile.admissionNumbers.push(student.admissionNumber);
  if (student.profileImage && profile.photo?.url !== student.profileImage) profile.photo = { url: student.profileImage, publicId: student.profilePicPublicId };
  await profile.save();
  return profile;
};

// Issues, updates or withdraws the student's certificate to match their current results.
// Safe to call repeatedly; returns the credential (or null when there is none).
const issueStudentCertificate = async (student) => {
  if (getRegistryMode() !== 'live' || !student?._id) return null;
  // Required lazily: the models bind to the registry connection when first loaded.
  const AlumniProfile = require('../models/alumniProfile');
  const Credential = require('../models/credential');

  const credential = await Credential.findOne({ sourceStudentId: student._id });
  if (!studentPassed(student)) {
    if (credential?.status === 'verified') {
      credential.set({ status: 'revoked', revokedAt: new Date(), revokedReason: RESULTS_AMENDED });
      await credential.save();
    }
    return credential;
  }

  // Passed, but fees or library items are outstanding: nothing is issued yet, and a
  // certificate already issued waits as pending (the verify page shows "awaiting
  // verification", never the reason) until they are cleared.
  const outstanding = outstandingRequirements(student);
  if (outstanding.length) {
    const withheldReason = outstanding.join(' ');
    const withdrawable = credential && (credential.status === 'verified'
      || (credential.status === 'revoked' && credential.revokedReason === RESULTS_AMENDED)
      || (credential.status === 'pending' && credential.withheldReason));
    if (withdrawable && credential.withheldReason !== withheldReason) {
      credential.set({ status: 'pending', withheldReason, revokedAt: undefined, revokedReason: undefined });
      await credential.save();
    }
    return credential;
  }

  const details = {
    qualification: qualificationName(student.courseName),
    courseName: student.courseName,
    admissionNumber: student.admissionNumber,
    exams: student.exams.map(exam => ({ name: exam.name, result: 'Pass' }))
  };
  if (credential) {
    // Keep the profile photo current (students can change theirs before graduating).
    if (student.profileImage) {
      await AlumniProfile.updateOne({ _id: credential.profile, 'photo.url': { $ne: student.profileImage } },
        { $set: { photo: { url: student.profileImage, publicId: student.profilePicPublicId } } });
    }
    credential.set(details);
    // Withdrawn only because results dipped below the pass mark: reinstate it.
    if (credential.status === 'revoked' && credential.revokedReason === RESULTS_AMENDED) {
      credential.set({ status: 'verified', revokedAt: undefined, revokedReason: undefined });
    }
    // Held back until fees and library items were cleared: awarded now that they are.
    if (credential.status === 'pending' && credential.withheldReason) {
      const now = new Date();
      credential.set({ status: 'verified', withheldReason: undefined, awardedOn: now, verifiedAt: now, verifiedBy: 'Exam results' });
    }
    await credential.save();
    return credential;
  }

  const profile = await findOrCreateProfile(AlumniProfile, student);
  const now = new Date();
  try {
    return await Credential.create({
      ...details,
      credentialId: await newCredentialId(Credential),
      profile: profile._id,
      sourceStudentId: student._id,
      completedOn: now,
      awardedOn: now,
      status: 'verified',
      verifiedAt: now,
      verifiedBy: 'Exam results'
    });
  } catch (error) {
    // Two saves for the same student raced; the other one issued it.
    if (error.code === 11000) return Credential.findOne({ sourceStudentId: student._id });
    throw error;
  }
};

// For routes that change what the certificate depends on (results, fees, course, library
// items): issues, holds back or withdraws it to match. Never fails the save itself.
const refreshStudentCertificate = (student) => issueStudentCertificate(student)
  .catch(error => console.error(`Certificate update failed for ${student.admissionNumber}: ${error.message}`));

// Catch-up for students whose results were entered before this existed, or whose
// issue step failed. At most every few minutes; triggered from the admin Alumni page.
const CATCH_UP_INTERVAL = 5 * 60 * 1000;
let lastSweep = 0;
let sweeping = null;
const issueForAllStudents = () => {
  if (getRegistryMode() !== 'live') return Promise.resolve(null);
  if (sweeping) return sweeping;
  if (Date.now() - lastSweep < CATCH_UP_INTERVAL) return Promise.resolve(null);
  sweeping = (async () => {
    const Student = require('../models/student');
    const students = await Student.find().select('firstName lastName gender nationalId email phoneNumber admissionNumber courseName exams courseFee upfrontFee borrowedBooks extraCharges profileImage profilePicPublicId');
    for (const student of students) await issueStudentCertificate(student);
    lastSweep = Date.now();
  })().finally(() => { sweeping = null; });
  return sweeping;
};

module.exports = { issueForAllStudents, issueStudentCertificate, outstandingCharges, outstandingRequirements, refreshStudentCertificate, studentPassed };
