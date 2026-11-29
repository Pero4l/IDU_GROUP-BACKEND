const express = require('express');
const router = express.Router();

const { rentalUpload: upload, uploadFields, MAX_LISTING_IMAGES, MAX_LISTING_VIDEOS, MAX_VIDEO_SIZE } = require('../middleware/uploadConfig');
const { authMiddleware } = require('../middleware/authUserMiddleware');
const { getLocationMiddleware } = require('../middleware/getLocationMiddleware');
const { requireProfileCompletion } = require('../middleware/requireProfileCompletion');
const { addRental, seeAllRentals, getRental, updateRental, deleteRental, searchRentals, seeRecentRentals, seeRecommendedRentals, getRentedPropertyDetails, getMyRentedProperties } = require('../controllers/rental.controller');

// Define expected file fields and max counts for rental images and videos
// Upload errors (too many files, wrong type, too big) return 400
const rentalUploadFields = uploadFields(upload, [
  { name: 'images', maxCount: MAX_LISTING_IMAGES },
  { name: 'videos', maxCount: MAX_LISTING_VIDEOS }
], { maxFileSizeMB: MAX_VIDEO_SIZE / 1024 / 1024 });

router.post('/post', authMiddleware, requireProfileCompletion, rentalUploadFields, addRental);
router.get('/all', authMiddleware, requireProfileCompletion, seeAllRentals);
router.get('/recent', seeRecentRentals);
router.get('/recommended', authMiddleware, requireProfileCompletion, seeRecommendedRentals);
// Landlord dashboard: rented property + tenant + payment
router.get('/rented', authMiddleware, requireProfileCompletion, getMyRentedProperties);
router.get('/rented/:id', authMiddleware, requireProfileCompletion, getRentedPropertyDetails);
router.get('/get1/:id', authMiddleware, requireProfileCompletion, getRental);
router.put('/update/:id', authMiddleware, requireProfileCompletion, updateRental);
router.delete('/delete/:id', authMiddleware, requireProfileCompletion, deleteRental);
router.get('/search', authMiddleware, getLocationMiddleware, requireProfileCompletion, searchRentals);

module.exports = router;