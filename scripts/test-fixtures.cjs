// Usage: node scripts/test-fixtures.cjs create | remove
//   create  Adds a clearly labelled TEST course (with an exam scheme), tutor, cohort and
//           student so the student journey can be tried end to end: results -> certificate
//           -> graduation -> alumni registry. Re-running resets their passwords.
//   remove  Deletes everything create added, including what the test student became
//           (alumni record, registry profile and credentials, timetable).
require('dotenv').config({ path: require('node:path').join(__dirname, '..', '.env'), quiet: true, override: true });
const bcrypt = require('bcrypt');
const { connectHccSmsDB, getHccSmsDB } = require('../config/db');

const PASSWORD = 'HccTest@2026';
const COURSE_NAME = 'TEST Course - Certificate in Bartending';
const ADMISSION_NUMBER = 'HCC-TEST-0001';
const TUTOR_EMAIL = 'nyongesaevans881+hcc-test-tutor@gmail.com';
const STUDENT_EMAIL = 'nyongesaevans881+hcc-test-student@gmail.com';
const GROUP_NAME = 'TEST Cohort';

async function create({ Course, Tutor, Group, Student, Timetable }) {
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  const course = await Course.findOneAndUpdate({ name: COURSE_NAME }, {
    $set: {
      description: 'Test course for trying the student journey. Safe to delete.',
      duration: '2 weeks', fee: 1000, cardColor: 'bg-gray-500',
      examScheme: [{ name: 'Theory', weight: 60 }, { name: 'Practical', weight: 40 }]
    },
    $setOnInsert: { enrolledStudents: 0 }
  }, { upsert: true, new: true, runValidators: true });

  const tutor = await Tutor.findOneAndUpdate({ email: TUTOR_EMAIL }, {
    $set: { firstName: 'Test', lastName: 'Tutor', role: 'Tutor', phone: '0700000001', kra: 'TEST-KRA-0001', salary: 0, status: 'active', password: passwordHash, currentCohort: new Date() }
  }, { upsert: true, new: true, runValidators: true });

  const group = await Group.findOneAndUpdate({ groupName: GROUP_NAME }, {
    $set: { tutorId: tutor._id, tutorName: 'Test Tutor', timeSlot: 'Monday', startTime: '09:00', endTime: '12:00', maxCapacity: 15, courses: [COURSE_NAME], status: 'active' }
  }, { upsert: true, new: true, runValidators: true });
  if (!(await Timetable.exists({ groupId: group._id }))) {
    await Timetable.create({ groupId: group._id, tutorName: 'Test Tutor', lessons: [], exams: [], events: [], createdBy: tutor._id });
  }
  await Tutor.updateOne({ _id: tutor._id }, { $addToSet: { groups: group._id } });

  let student = await Student.findOne({ admissionNumber: ADMISSION_NUMBER });
  if (!student) {
    student = await Student.create({
      academicYear: String(new Date().getFullYear()), course: String(course._id), courseName: COURSE_NAME,
      admissionNumber: ADMISSION_NUMBER, admissionDate: new Date(), upfrontFee: 0,
      feeUpdates: [{ amount: 0, previousAmount: 0, changeType: 'initial', timestamp: new Date(), note: 'Test student' }],
      firstName: 'Test', lastName: 'Student', allotment: 'assigned', isCertificateReady: false,
      tutorId: String(tutor._id), tutorName: 'Test Tutor', groupId: group._id, assignedCohort: new Date(),
      gender: 'Female', dateOfBirth: new Date('2000-01-01'), startDate: new Date(), nationality: 'Kenyan',
      email: STUDENT_EMAIL, phoneNumber: '0700000002', nationalId: 'TEST-0001',
      emergencyContact: { firstName: 'Test', lastName: 'Contact', relation: 'Parent', phone: '0700000003' },
      courseFee: 1000, courseDuration: '2 weeks', password: passwordHash,
      exams: [{ name: 'Theory', weight: 60, score: 0 }, { name: 'Practical', weight: 40, score: 0 }]
    });
    await Course.updateOne({ _id: course._id }, { $inc: { enrolledStudents: 1 } });
    await Tutor.updateOne({ _id: tutor._id }, { $inc: { studentCount: 1 } });
  } else {
    student.password = passwordHash;
    await student.save();
  }
  if (!group.students.some(entry => String(entry._id) === String(student._id))) {
    group.students.push({ _id: student._id, firstName: 'Test', lastName: 'Student', courseName: COURSE_NAME, admissionNumber: ADMISSION_NUMBER, email: STUDENT_EMAIL });
    group.currentCapacity = group.students.length;
    await group.save();
  }
  console.log('Test fixtures ready.');
  console.log(`  Student: admission number ${ADMISSION_NUMBER} / password ${PASSWORD}`);
  console.log(`  Tutor:   email ${TUTOR_EMAIL} / password ${PASSWORD}`);
}

async function remove({ Course, Tutor, Group, Student, Timetable, Alumni }) {
  const AlumniProfile = require('../models/alumniProfile');
  const Credential = require('../models/credential');
  const course = await Course.findOne({ name: COURSE_NAME });
  const tutor = await Tutor.findOne({ email: TUTOR_EMAIL });
  const group = await Group.findOne({ groupName: GROUP_NAME });
  const student = await Student.findOne({ admissionNumber: ADMISSION_NUMBER });
  const alumni = await Alumni.find({ admissionNumber: ADMISSION_NUMBER });
  const profiles = await AlumniProfile.find({ admissionNumbers: ADMISSION_NUMBER });
  const credentials = await Credential.deleteMany({ $or: [
    { admissionNumber: ADMISSION_NUMBER },
    ...(student ? [{ sourceStudentId: student._id }] : []),
    { profile: { $in: profiles.map(profile => profile._id) } }
  ] });
  // Only delete registry profiles that held nothing but the test student's records.
  const profileIds = profiles.filter(profile => profile.admissionNumbers.every(number => number === ADMISSION_NUMBER)).map(profile => profile._id);
  const removed = {
    credentials: credentials.deletedCount,
    registryProfiles: (await AlumniProfile.deleteMany({ _id: { $in: profileIds } })).deletedCount,
    alumniRecords: (await Alumni.deleteMany({ _id: { $in: alumni.map(record => record._id) } })).deletedCount,
    student: student ? (await Student.deleteOne({ _id: student._id })).deletedCount : 0,
    timetable: group ? (await Timetable.deleteMany({ groupId: group._id })).deletedCount : 0,
    cohort: group ? (await Group.deleteOne({ _id: group._id })).deletedCount : 0,
    tutor: tutor ? (await Tutor.deleteOne({ _id: tutor._id })).deletedCount : 0,
    course: course ? (await Course.deleteOne({ _id: course._id })).deletedCount : 0
  };
  console.log('Removed test fixtures:', removed);
}

async function main() {
  const command = process.argv[2];
  if (!['create', 'remove'].includes(command)) throw new Error('Usage: node scripts/test-fixtures.cjs create | remove');
  await connectHccSmsDB();
  const models = {
    Course: require('../models/courses'),
    Tutor: require('../models/tutors'),
    Group: require('../models/group'),
    Student: require('../models/student'),
    Timetable: require('../models/timetables'),
    Alumni: require('../models/alumni')
  };
  await (command === 'create' ? create(models) : remove(models));
}

main()
  .catch(error => { console.error(error.message); process.exitCode = 1; })
  .finally(async () => { try { await getHccSmsDB().close(); } catch { /* Not connected. */ } });
