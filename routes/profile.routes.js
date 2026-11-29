const express = require('express');
const router = express.Router();

const { imageUpload: upload, uploadFields, MAX_IMAGE_SIZE } = require('../middleware/uploadConfig');
const { authMiddleware } = require('../middleware/authUserMiddleware');
const { updateProfile, getUserProfile } = require('../controllers/profile.controller');

// Define expected file fields and max counts for profile update
// Upload errors (too many files, wrong type, too big) return 400
const profileUploadFields = uploadFields(upload, [
  { name: 'profileImage', maxCount: 1 },
  { name: 'coverImage', maxCount: 1 }
], { maxFileSizeMB: MAX_IMAGE_SIZE / 1024 / 1024 });

// Profile endpoints
router.put('/update', authMiddleware, profileUploadFields, updateProfile);
router.get('/get1/:id', authMiddleware, getUserProfile);

module.exports = router;
