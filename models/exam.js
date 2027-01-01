const mongoose = require('mongoose');
const { getHccSmsDB } = require('../config/db');

const hccSmsConnection = getHccSmsDB();
const hccSmsModel = (name, schema, collection) => {
  if (!schema) {
    return hccSmsConnection.model(name);
  }

  return hccSmsConnection.models[name] || hccSmsConnection.model(name, schema, collection);
};

// Question Schema for different types
const questionSchema = new mongoose.Schema({
  questionId: {
    type: String,
    required: true // Unique identifier within exam
  },
  type: {
    type: String,
    enum: ['multipleChoice', 'essay', 'matching', 'experimental'],
    required: true
  },
  question: {
    type: String,
    required: true
  },
  marks: {
    type: Number,
    required: true,
    min: 1
  },
  
  // Multiple Choice specific
  choices: [{
    _id: false,
    text: String,
    isCorrect: Boolean
  }],
  
  // Essay specific
  maxCharacters: {
    type: Number,
    default: null // null means unlimited
  },
  
  // Matching specific - New Schema
  leftLabel: {
    type: String,
    default: 'Left Column'
  },
  rightLabel: {
    type: String,
    default: 'Right Column'
  },
  rows: {
    type: Number,
    default: 1 // Number of row pairs for student to fill
  },
  allowStudentAddRows: {
    type: Boolean,
    default: false // If true, student can add extra rows beyond tutor-set count
  },
  
  // Legacy Matching specific (keeping for backward compatibility)
  matchingLeft: [{
    _id: false,
    id: String,
    text: String
  }],
  matchingRight: [{
    _id: false,
    id: String,
    text: String
  }],
  matchingPairs: [{
    _id: false,
    left: String,
    right: String
  }],
  
  // Experimental/Short Answer specific
  sections: [{
    _id: false,
    name: String,
    marks: Number
  }],

  // Seconds the student gets on this question when the exam is timed per question
  timeLimitSeconds: {
    type: Number,
    min: 10,
    max: 3600,
    default: null
  },

  createdAt: {
    type: Date,
    default: Date.now
  }
});

// Main Exam Schema
const examSchema = new mongoose.Schema({
  examName: {
    type: String,
    required: true,
    trim: true
  },
  courseId: {
    type: mongoose.Schema.Types.ObjectId,
    required: true,
    ref: 'Course'
  },
  courseName: {
    type: String,
    required: true
  },
  tutorId: {
    type: mongoose.Schema.Types.ObjectId,
    required: true,
    ref: 'Tutor'
  },
  tutorName: {
    type: String,
    required: true
  },
  description: {
    type: String,
    default: ''
  },
  answerMode: {
    type: String,
    enum: ['student', 'tutor'],
    default: 'student'
  },
  questions: [questionSchema],
  // Timed exams show one question at a time and move on when its time runs out.
  // 'all' gives every question secondsPerQuestion; 'each' uses each question's timeLimitSeconds.
  // Exams saved before this setting existed have no mode: all-multiple-choice ones run at 90s a question.
  timing: {
    mode: {
      type: String,
      enum: ['none', 'all', 'each']
    },
    secondsPerQuestion: {
      type: Number,
      min: 10,
      max: 3600
    }
  },
  totalMarks: {
    type: Number,
    default: 0
  },
  
  // Exam settings
  isPublished: {
    type: Boolean,
    default: false
  },
  allowAutoMarking: {
    type: Boolean,
    default: false // true only if all questions are multipleChoice
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  updatedAt: {
    type: Date,
    default: Date.now
  }
}, {
  timestamps: true
});

// Virtual to calculate if exam can be auto-marked
examSchema.virtual('canAutoMark').get(function() {
  if (!this.questions || this.questions.length === 0) return false;
  return this.questions.every(q => q.type === 'multipleChoice');
});

// Pre-save middleware to update canAutoMark
examSchema.pre('save', function(next) {
  this.allowAutoMarking = this.canAutoMark;
  this.totalMarks = this.questions.reduce((sum, q) => sum + q.marks, 0);
  next();
});

module.exports = hccSmsModel('Exam', examSchema);
