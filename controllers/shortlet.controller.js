const { Shortlets, ShortletBookings, ShortletReviews, Users, Profile } = require("../models");
const { bookingReviewSummary } = require('../utils/shortletReviews');
const { notifySuperAdmins, logAndEmailUser } = require('./notification.controller');
const { withTransaction } = require('../utils/rollback');
const { chargeMarketplacePayment, InsufficientBalanceError } = require('../utils/wallet');
const { verifyTransactionPin } = require('../utils/pin');
const { toKobo, fromKobo } = require('../utils/money');
const {
  PAYOUT_DELAY_MS, DEPOSIT_CLAIM_WINDOW_MS, BookingActionError, todayInLagos, checkInAt, checkOutAt,
  getShortletCommissionPercent, splitKobo, cancellationTerms, presentTerms, cancelBooking,
  validateDepositClaim, fileDepositClaim, resolveDepositClaim, confirmNoDamage, stayEndedAt,
} = require('../utils/shortletSettlement');
const { getActivePolicy, describeStandardPolicy } = require('../utils/cancellationPolicy');
const logger = require('../utils/logger');
const { Op } = require('sequelize');
const cloudinary = require("cloudinary").v2;
const { v4: uuidv4 } = require("uuid");
require("dotenv").config();
const { MAX_LISTING_IMAGES, MAX_LISTING_VIDEOS } = require("../middleware/uploadConfig");

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  secure: true
});

// Upload from buffer (memoryStorage)
function uploadBufferToCloudinary(buffer, mimetype, folder) {
  return new Promise((resolve, reject) => {
    const type = mimetype.startsWith("video") ? "video" : "image";
    const stream = cloudinary.uploader.upload_stream(
      { folder, resource_type: type, public_id: uuidv4() },
      (error, result) => {
        if (error) {
          logger.error('Cloudinary upload error', { error: error.message, folder });
          reject(error);
        } else {
          resolve(result);
        }
      }
    );
    stream.end(buffer);
  });
}

// Best-effort delete of media this app uploaded (shortlets/ folder on our own cloud).
// URLs from anywhere else are ignored. Never throws — a failed delete only leaves an orphan.
function destroyCloudinaryUrls(urls) {
  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  return Promise.all((urls || []).map(async (url) => {
    const m = typeof url === 'string' && url.match(
      /^https?:\/\/res\.cloudinary\.com\/([^/]+)\/(image|video)\/upload\/(?:v\d+\/)?(shortlets\/.+?)(?:\.[a-z0-9]+)?$/i
    );
    if (!m || m[1] !== cloud) return;
    try {
      await cloudinary.uploader.destroy(m[3], { resource_type: m[2].toLowerCase() });
    } catch (error) {
      logger.warn('Cloudinary delete failed', { url, error: error.message });
    }
  }));
}

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

function listingMediaError(imageCount, videoCount) {
  if (imageCount > MAX_LISTING_IMAGES) return `Max ${MAX_LISTING_IMAGES} images allowed`;
  if (videoCount > MAX_LISTING_VIDEOS) return `Max ${MAX_LISTING_VIDEOS} videos allowed`;
  return null;
}

function parseJsonArray(value) {
  if (value === undefined || value === null) return [];
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

const naira = (v) => `₦${Number(v).toLocaleString()}`;

function toNumber(value, fallback = 0) {
  const n = parseFloat(value);
  return isNaN(n) ? fallback : n;
}

function toInt(value, fallback = 0) {
  const n = parseInt(value, 10);
  return isNaN(n) ? fallback : n;
}

function toBoolean(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  return ['true', '1', 'yes'].includes(String(value).toLowerCase());
}

// The refundable caution fee is stored as `securityDeposit`. Hosts may send
// either name; `cautionFee` wins if both are sent. Returns:
//   undefined (not sent) · a number ≥ 0 · NaN (invalid)
function parseCautionFee(body) {
  const raw = body.cautionFee !== undefined && body.cautionFee !== '' ? body.cautionFee : body.securityDeposit;
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (!/^\d+(\.\d{1,2})?$/.test(String(raw).trim())) return NaN;
  return Number(raw);
}

function normalizeTime(value, fallback = '14:00:00') {
  if (value === undefined || value === null || value === '') return fallback;
  const parts = String(value).split(':');
  const hours = String(parts[0] || '0').padStart(2, '0');
  const minutes = String(parts[1] || '0').padStart(2, '0');
  const seconds = String(parts[2] || '0').padStart(2, '0');
  return `${hours}:${minutes}:${seconds}`;
}

function isUUID(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

// Allowed enum values — mirror models/shortlets.js. Validating up front gives
// the client a 400 instead of a DB enum error surfacing as a 500.
const ENUMS = {
  rentalModel: ['entire_place', 'private_room', 'shared_room', 'hotel'],
  propertyType: ['apartment', 'house', 'villa', 'studio', 'condo', 'townhouse', 'bungalow', 'loft'],
  furnishingStatus: ['unfurnished', 'semi_furnished', 'fully_furnished'],
  status: ['available', 'rented', 'pending', 'locked'],
};

function validateEnums(values) {
  for (const [field, allowed] of Object.entries(ENUMS)) {
    const value = values[field];
    if (value !== undefined && value !== null && value !== '' && !allowed.includes(value)) {
      return `${field} must be one of: ${allowed.join(', ')}`;
    }
  }
  return null;
}

function isValidTime(value) {
  if (value === undefined || value === null || value === '') return true;
  return /^([01]?\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(String(value));
}

function parsePagination(limit, offset) {
  const l = parseInt(limit, 10);
  const o = parseInt(offset, 10);
  return {
    limit: Number.isInteger(l) && l > 0 ? Math.min(l, 100) : null,
    offset: Number.isInteger(o) && o >= 0 ? o : null,
  };
}

// Builds the shared filter used by /all and /search.
function buildFilters(query) {
  const {
    location, city, area, propertyType, rentalModel, furnishingStatus, status,
    minPrice, maxPrice, guestCapacity, bedrooms,
  } = query;

  const where = {};

  if (location) {
    const like = { [Op.iLike]: `%${location}%` };
    where[Op.or] = [{ city: like }, { area: like }, { address: like }, { landmark: like }];
  }
  if (city) where.city = { [Op.iLike]: `%${city}%` };
  if (area) where.area = { [Op.iLike]: `%${area}%` };
  if (propertyType) where.propertyType = propertyType;
  if (rentalModel) where.rentalModel = rentalModel;
  if (furnishingStatus) where.furnishingStatus = furnishingStatus;
  if (status) where.status = status;

  const min = parseFloat(minPrice);
  const max = parseFloat(maxPrice);
  if (!isNaN(min) || !isNaN(max)) {
    where.pricePerNight = {};
    if (!isNaN(min)) where.pricePerNight[Op.gte] = min;
    if (!isNaN(max)) where.pricePerNight[Op.lte] = max;
  }

  // "Sleeps at least N" is what users mean when filtering on guests
  const guests = parseInt(guestCapacity, 10);
  if (!isNaN(guests)) where.guestCapacity = { [Op.gte]: guests };
  const beds = parseInt(bedrooms, 10);
  if (!isNaN(beds)) where.bedrooms = beds;

  return where;
}

const LIST_ATTRIBUTES = [
  "id", "slug", "rentalModel", "propertyType", "title", "description",
  "bedrooms", "bathrooms", "livingRooms", "guestCapacity", "furnishingStatus",
  "address", "city", "area", "landmark", "amenities", "images", "videos", "coverImage",
  "pricePerNight", "cleaningFee", "securityDeposit", "minimumStay", "maximumStay",
  "availableFrom", "availableTo", "checkInTime", "checkOutTime",
  "smokingAllowed", "petsAllowed", "partiesAllowed", "houseRules", "earlyCheckoutRefundable", "status", "UserId", "createdAt",
  "ratingAverage", "reviewCount",
];

const OWNER_INCLUDE = [{
  model: Users,
  attributes: ["id", "full_name", "phone_no"],
  include: [{ model: Profile, attributes: ['image', 'verified'] }]
}];

// Accepts either a UUID or a slug. Querying a UUID column with a non-UUID
// string makes Postgres throw, which previously surfaced as a 500.
function findShortletByIdOrSlug(id, options = {}) {
  return isUUID(id)
    ? Shortlets.findByPk(id, options)
    : Shortlets.findOne({ ...options, where: { slug: id } });
}

async function isSuperAdmin(userId) {
  if (!userId) return false;
  const user = await Users.findByPk(userId, { attributes: ['id', 'is_superadmin'] });
  return user?.is_superadmin === true;
}

// ─────────────────────────────────────────────
// POST /shortlet/post  — landlord adds a short let
// ─────────────────────────────────────────────
async function addShortlet(req, res) {
  try {
    const {
      rentalModel, propertyType, title, description, bedrooms, bathrooms, livingRooms,
      guestCapacity, furnishingStatus, address, city, area, landmark,
      amenities, images, videos, coverImage,
      pricePerNight, cleaningFee, minimumStay, maximumStay,
      availableFrom, availableTo, checkInTime, checkOutTime,
      smokingAllowed, petsAllowed, partiesAllowed, houseRules, status, earlyCheckoutRefundable,
    } = req.body;

    if (!title || !description || !propertyType || !rentalModel || !pricePerNight ||
        !address || !city || !availableFrom || !availableTo) {
      return res.status(400).json({
        success: false,
        message: "title, description, propertyType, rentalModel, pricePerNight, address, city, availableFrom and availableTo are required",
      });
    }

    if (req.user.role !== 'landlord') {
      return res.status(403).json({ success: false, message: "Only landlords can add shortlets" });
    }

    const enumError = validateEnums({ rentalModel, propertyType, furnishingStatus, status });
    if (enumError) return res.status(400).json({ success: false, message: enumError });

    if (!isValidTime(checkInTime) || !isValidTime(checkOutTime)) {
      return res.status(400).json({ success: false, message: "checkInTime and checkOutTime must be in HH:MM format" });
    }

    const parsedPricePerNight = toNumber(pricePerNight);
    if (parsedPricePerNight <= 0) {
      return res.status(400).json({ success: false, message: "pricePerNight must be a positive number" });
    }

    const parsedAvailableFrom = new Date(`${availableFrom}`);
    const parsedAvailableTo = new Date(`${availableTo}`);
    if (isNaN(parsedAvailableFrom.getTime()) || isNaN(parsedAvailableTo.getTime())) {
      return res.status(400).json({ success: false, message: "availableFrom and availableTo must be valid dates" });
    }
    if (parsedAvailableTo < parsedAvailableFrom) {
      return res.status(400).json({ success: false, message: "availableTo cannot be earlier than availableFrom" });
    }

    const parsedMinimumStay = toInt(minimumStay, 1) || 1;
    const parsedMaximumStay = toInt(maximumStay, 30) || 30;
    if (parsedMaximumStay < parsedMinimumStay) {
      return res.status(400).json({ success: false, message: "maximumStay cannot be less than minimumStay" });
    }

    const cautionFee = parseCautionFee(req.body);
    if (Number.isNaN(cautionFee)) {
      return res.status(400).json({ success: false, message: "cautionFee must be an amount of 0 or more (use 0 for no caution fee)" });
    }

    const uploadedImagesList = req.files?.images || [];
    const uploadedVideosList = req.files?.videos || [];

    if (uploadedImagesList.length === 0) {
      return res.status(400).json({ success: false, message: "At least one image is required" });
    }
    // Same media rules as rentals: up to 15 images and up to 2 videos
    const mediaError = listingMediaError(uploadedImagesList.length, uploadedVideosList.length);
    if (mediaError) return res.status(400).json({ success: false, message: mediaError });

    const amenitiesData = parseJsonArray(amenities);

    // Upload to Cloudinary before the DB write — Cloudinary is external and
    // not transactional. If the upload fails we never touch the DB.
    const uploadedImages = await Promise.all(
      uploadedImagesList.map((img) => uploadBufferToCloudinary(img.buffer, img.mimetype, "shortlets/images"))
    );
    const uploadedVideos = await Promise.all(
      uploadedVideosList.map((vid) => uploadBufferToCloudinary(vid.buffer, vid.mimetype, "shortlets/videos"))
    );
    const imageUrls = uploadedImages.map((i) => i.secure_url);

    // Single DB write
    const shortlet = await Shortlets.create({
      rentalModel,
      propertyType,
      title,
      description,
      bedrooms: toInt(bedrooms, 0),
      bathrooms: toInt(bathrooms, 0),
      livingRooms: toInt(livingRooms, 0),
      guestCapacity: toInt(guestCapacity, 1),
      furnishingStatus: furnishingStatus || 'unfurnished',
      address,
      city,
      area: area || '',
      landmark,
      amenities: amenitiesData,
      images: imageUrls,
      videos: uploadedVideos.map((v) => v.secure_url),
      // Only accept a cover that is one of the uploaded images
      coverImage: imageUrls.includes(coverImage) ? coverImage : imageUrls[0],
      pricePerNight: parsedPricePerNight,
      cleaningFee: toNumber(cleaningFee),
      securityDeposit: cautionFee ?? 0, // the refundable caution fee
      minimumStay: parsedMinimumStay,
      maximumStay: parsedMaximumStay,
      availableFrom,
      availableTo,
      checkInTime: normalizeTime(checkInTime),
      checkOutTime: normalizeTime(checkOutTime, '11:00:00'),
      smokingAllowed: toBoolean(smokingAllowed),
      petsAllowed: toBoolean(petsAllowed),
      partiesAllowed: toBoolean(partiesAllowed),
      houseRules,
      status: status || 'available',
      // Host's early check-out choice. Cancelling before check-in always
      // follows the RentULO standard policy (admin settings).
      earlyCheckoutRefundable: toBoolean(earlyCheckoutRefundable, true),
      UserId: req.user.userId,
    });

    logger.info('Shortlet created', { shortletId: shortlet.id, userId: req.user.userId });

    const landlord = await Users.findByPk(req.user.userId);
    await logAndEmailUser(req.user.userId, landlord?.email, "Shortlet Added", `Your short let "${title}" has been added successfully.`);
    await notifySuperAdmins(`New shortlet posted by ${landlord?.full_name ?? req.user.userId}: ${title}`, "shortlet");

    return res.status(201).json({ success: true, data: shortlet, message: "Short let property added successfully" });
  } catch (err) {
    logger.error('Error adding shortlet', { error: err.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Error adding shortlet" });
  }
}

// ─────────────────────────────────────────────
// GET /shortlet/all
// ─────────────────────────────────────────────
async function seeAllShortlets(req, res) {
  try {
    const { limit, offset } = parsePagination(req.query.limit, req.query.offset);
    const where = buildFilters(req.query);

    const queryOptions = {
      where,
      attributes: LIST_ATTRIBUTES,
      include: OWNER_INCLUDE,
      order: [['createdAt', 'DESC']],
      distinct: true, // keep count correct with the include
    };
    if (limit !== null) queryOptions.limit = limit;
    if (offset !== null) queryOptions.offset = offset;

    const { count, rows } = await Shortlets.findAndCountAll(queryOptions);

    if (count === 0) {
      return res.status(404).json({ success: false, message: "No shortlets found" });
    }

    return res.status(200).json({ success: true, count, data: rows, message: "Shortlets retrieved successfully" });
  } catch (error) {
    logger.error('Error fetching all shortlets', { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /shortlet/recent  — most recent shortlets (public)
// ─────────────────────────────────────────────
async function seeRecentShortlets(req, res) {
  try {
    const { limit } = parsePagination(req.query.limit);

    const shortlets = await Shortlets.findAll({
      attributes: LIST_ATTRIBUTES,
      include: OWNER_INCLUDE,
      order: [['createdAt', 'DESC']],
      limit: limit ?? 10,
    });

    return res.status(200).json({ success: true, data: shortlets, message: "Recent shortlets retrieved successfully" });
  } catch (error) {
    logger.error('Error fetching recent shortlets', { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /shortlet/get1/:id
// ─────────────────────────────────────────────
async function getShortlet(req, res) {
  try {
    const { id } = req.params;

    const shortlet = await findShortletByIdOrSlug(id, {
      attributes: [...LIST_ATTRIBUTES, "updatedAt"],
      include: OWNER_INCLUDE,
    });

    if (!shortlet) {
      return res.status(404).json({ success: false, message: "Short let not found" });
    }

    const shortletData = shortlet.toJSON();
    return res.status(200).json({
      success: true,
      data: {
        ...shortletData,
        images: shortletData.images || [],
        videos: shortletData.videos || [],
        amenities: shortletData.amenities || [],
        landlord: shortletData.User || { full_name: "User" },
      },
      message: "Short let retrieved successfully",
    });
  } catch (error) {
    logger.error('Error fetching shortlet', { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// PUT /shortlet/update/:id
// ─────────────────────────────────────────────
async function updateShortlet(req, res) {
  try {
    const { id } = req.params;
    const {
      rentalModel, propertyType, title, description, bedrooms, bathrooms, livingRooms,
      guestCapacity, furnishingStatus, address, city, area, landmark,
      amenities, images, videos, coverImage, coverImageIndex,
      pricePerNight, cleaningFee, minimumStay, maximumStay,
      availableFrom, availableTo, checkInTime, checkOutTime,
      smokingAllowed, petsAllowed, partiesAllowed, houseRules, status, earlyCheckoutRefundable,
    } = req.body;

    const shortlet = await findShortletByIdOrSlug(id);
    if (!shortlet) {
      return res.status(404).json({ success: false, message: "Short let not found" });
    }
    if (shortlet.UserId !== req.user.userId || req.user.role !== 'landlord') {
      return res.status(403).json({ success: false, message: "You are not authorized to update this short let" });
    }

    const enumError = validateEnums({ rentalModel, propertyType, furnishingStatus, status });
    if (enumError) return res.status(400).json({ success: false, message: enumError });

    if (!isValidTime(checkInTime) || !isValidTime(checkOutTime)) {
      return res.status(400).json({ success: false, message: "checkInTime and checkOutTime must be in HH:MM format" });
    }

    const parsedPricePerNight = pricePerNight !== undefined ? toNumber(pricePerNight) : toNumber(shortlet.pricePerNight);
    const parsedMinimumStay = minimumStay !== undefined ? toInt(minimumStay, 1) || 1 : toInt(shortlet.minimumStay, 1);
    const parsedMaximumStay = maximumStay !== undefined ? toInt(maximumStay, 30) || 30 : toInt(shortlet.maximumStay, 30);

    if (parsedPricePerNight <= 0) {
      return res.status(400).json({ success: false, message: "pricePerNight must be a positive number" });
    }
    if (parsedMaximumStay < parsedMinimumStay) {
      return res.status(400).json({ success: false, message: "maximumStay cannot be less than minimumStay" });
    }
    // Only affects new bookings: each booking keeps the caution fee it was made with.
    const cautionFee = parseCautionFee(req.body);
    if (Number.isNaN(cautionFee)) {
      return res.status(400).json({ success: false, message: "cautionFee must be an amount of 0 or more (use 0 for no caution fee)" });
    }

    // Media: `images`/`videos` in the body are the existing URLs to keep (omit to keep all);
    // files uploaded as `images`/`videos` (multipart) are appended after them.
    const newImageFiles = req.files?.images || [];
    const newVideoFiles = req.files?.videos || [];
    const currentImages = shortlet.images || [];
    const currentVideos = shortlet.videos || [];
    const keptImages = images !== undefined ? [...new Set(parseJsonArray(images))] : currentImages;
    const keptVideos = videos !== undefined ? [...new Set(parseJsonArray(videos))] : currentVideos;
    // `images`/`videos` choose which existing media to keep (and their order); new media must be uploaded as files.
    if (keptImages.some((u) => !currentImages.includes(u)) || keptVideos.some((u) => !currentVideos.includes(u))) {
      return res.status(400).json({ success: false, message: "images and videos may only list this listing's existing media. Upload new media as files." });
    }
    const mediaChanged = images !== undefined || videos !== undefined || newImageFiles.length > 0 || newVideoFiles.length > 0;
    const totalImages = keptImages.length + newImageFiles.length;
    const totalVideos = keptVideos.length + newVideoFiles.length;

    // A shortlet must always keep at least one image (model: images NOT NULL, required on create)
    if (totalImages === 0) {
      return res.status(400).json({ success: false, message: "At least one image is required" });
    }
    // Same media rules as create, applied to the resulting listing: up to 15 images and up to 2 videos
    if (mediaChanged) {
      const mediaError = listingMediaError(totalImages, totalVideos);
      if (mediaError) return res.status(400).json({ success: false, message: mediaError });
    }

    const updateData = {
      rentalModel: rentalModel || shortlet.rentalModel,
      propertyType: propertyType || shortlet.propertyType,
      title: title || shortlet.title,
      description: description || shortlet.description,
      bedrooms: bedrooms !== undefined ? toInt(bedrooms, 0) : toInt(shortlet.bedrooms, 0),
      bathrooms: bathrooms !== undefined ? toInt(bathrooms, 0) : toInt(shortlet.bathrooms, 0),
      livingRooms: livingRooms !== undefined ? toInt(livingRooms, 0) : toInt(shortlet.livingRooms, 0),
      guestCapacity: guestCapacity !== undefined ? toInt(guestCapacity, 1) : toInt(shortlet.guestCapacity, 1),
      furnishingStatus: furnishingStatus || shortlet.furnishingStatus,
      address: address || shortlet.address,
      city: city || shortlet.city,
      area: area !== undefined ? area : shortlet.area,
      landmark: landmark !== undefined ? landmark : shortlet.landmark,
      amenities: amenities !== undefined ? parseJsonArray(amenities) : shortlet.amenities,
      pricePerNight: parsedPricePerNight,
      cleaningFee: cleaningFee !== undefined ? toNumber(cleaningFee) : toNumber(shortlet.cleaningFee),
      securityDeposit: cautionFee !== undefined ? cautionFee : toNumber(shortlet.securityDeposit),
      minimumStay: parsedMinimumStay,
      maximumStay: parsedMaximumStay,
      checkInTime: checkInTime ? normalizeTime(checkInTime) : shortlet.checkInTime,
      checkOutTime: checkOutTime ? normalizeTime(checkOutTime, '11:00:00') : shortlet.checkOutTime,
      smokingAllowed: smokingAllowed !== undefined ? toBoolean(smokingAllowed) : shortlet.smokingAllowed,
      petsAllowed: petsAllowed !== undefined ? toBoolean(petsAllowed) : shortlet.petsAllowed,
      partiesAllowed: partiesAllowed !== undefined ? toBoolean(partiesAllowed) : shortlet.partiesAllowed,
      houseRules: houseRules !== undefined ? houseRules : shortlet.houseRules,
      images: keptImages,
      videos: keptVideos,
      status: status || shortlet.status,
      // Only affects new bookings — each booking keeps the choice it was made under.
      earlyCheckoutRefundable: earlyCheckoutRefundable !== undefined ? toBoolean(earlyCheckoutRefundable) : shortlet.earlyCheckoutRefundable,
    };

    // Availability dates are only updatable when the new window is valid
    if (availableFrom || availableTo) {
      const nextFrom = availableFrom ? new Date(`${availableFrom}`) : new Date(`${shortlet.availableFrom}`);
      const nextTo = availableTo ? new Date(`${availableTo}`) : new Date(`${shortlet.availableTo}`);
      if (isNaN(nextFrom.getTime()) || isNaN(nextTo.getTime())) {
        return res.status(400).json({ success: false, message: "availableFrom and availableTo must be valid dates" });
      }
      if (nextTo < nextFrom) {
        return res.status(400).json({ success: false, message: "availableTo cannot be earlier than availableFrom" });
      }
      updateData.availableFrom = availableFrom || shortlet.availableFrom;
      updateData.availableTo = availableTo || shortlet.availableTo;

      // Don't let the host shrink the window out from under confirmed guests.
      const stranded = await ShortletBookings.findOne({
        where: {
          shortlet_id: shortlet.id,
          status: 'confirmed',
          [Op.or]: [
            { check_in: { [Op.lt]: updateData.availableFrom } },
            { check_out: { [Op.gt]: updateData.availableTo } },
          ],
        },
      });
      if (stranded) {
        return res.status(409).json({
          success: false,
          message: `There is a confirmed booking from ${stranded.check_in} to ${stranded.check_out} outside the new availability dates. Cancel it first or keep those dates available.`,
        });
      }
    }

    // coverImageIndex picks the cover by position in the resulting images list
    // (kept images first, then new uploads in the order sent) — the only way to
    // choose a just-uploaded image, whose URL the client doesn't know yet.
    let coverIndex;
    if (coverImageIndex !== undefined && coverImageIndex !== '') {
      coverIndex = Number(coverImageIndex);
      if (!Number.isInteger(coverIndex) || coverIndex < 0 || coverIndex >= totalImages) {
        return res.status(400).json({ success: false, message: `coverImageIndex must be a whole number from 0 to ${totalImages - 1}` });
      }
    }

    // Upload new media only after every validation passed — Cloudinary is external and
    // not transactional, so a rejected request never leaves orphaned uploads.
    let newUrls = [];
    if (newImageFiles.length || newVideoFiles.length) {
      const results = await Promise.allSettled([
        ...newImageFiles.map((img) => uploadBufferToCloudinary(img.buffer, img.mimetype, "shortlets/images")),
        ...newVideoFiles.map((vid) => uploadBufferToCloudinary(vid.buffer, vid.mimetype, "shortlets/videos")),
      ]);
      newUrls = results.filter((r) => r.status === 'fulfilled').map((r) => r.value.secure_url);
      if (results.some((r) => r.status === 'rejected')) {
        await destroyCloudinaryUrls(newUrls); // don't leave half of a failed batch behind
        return res.status(502).json({ success: false, message: "Media upload failed. Please try again." });
      }
      const urls = results.map((r) => r.value.secure_url);
      updateData.images = [...keptImages, ...urls.slice(0, newImageFiles.length)];
      updateData.videos = [...keptVideos, ...urls.slice(newImageFiles.length)];
    }

    // Cover must be one of the listing's images; fall back to the first image
    const requestedCover = coverIndex !== undefined
      ? updateData.images[coverIndex]
      : (coverImage !== undefined ? coverImage : shortlet.coverImage);
    updateData.coverImage = updateData.images.includes(requestedCover) ? requestedCover : updateData.images[0];

    try {
      await shortlet.update(updateData);
    } catch (error) {
      await destroyCloudinaryUrls(newUrls); // the listing never pointed at them
      throw error;
    }

    // Saved — now drop the media the host removed. Not awaited: the response doesn't depend on it.
    const removedMedia = [
      ...currentImages.filter((u) => !updateData.images.includes(u)),
      ...currentVideos.filter((u) => !updateData.videos.includes(u)),
    ];
    if (removedMedia.length) destroyCloudinaryUrls(removedMedia);

    const updatedShortlet = await Shortlets.findByPk(shortlet.id, {
      attributes: [...LIST_ATTRIBUTES, "updatedAt"],
      include: OWNER_INCLUDE,
    });

    logger.info('Shortlet updated', { shortletId: shortlet.id, userId: req.user.userId });

    const landlord = await Users.findByPk(req.user.userId, { attributes: ['id', 'email', 'full_name'] });
    await logAndEmailUser(req.user.userId, landlord?.email, "Shortlet Updated", `Your short let "${updatedShortlet.title}" has been updated.`);
    await notifySuperAdmins(`Short let "${updatedShortlet.title}" was updated by ${landlord?.full_name ?? req.user.userId}`, "shortlet");

    return res.status(200).json({ success: true, data: updatedShortlet, message: "Short let updated successfully" });
  } catch (error) {
    logger.error('Error updating shortlet', { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// DELETE /shortlet/delete/:id       — owner (landlord) or super admin
// DELETE /admin/shortlets/:id       — super admin
// ─────────────────────────────────────────────
async function deleteShortlet(req, res) {
  try {
    const { id } = req.params;
    const requesterId = req.user.userId;

    const shortlet = await findShortletByIdOrSlug(id);
    if (!shortlet) {
      return res.status(404).json({ success: false, message: "Short let not found" });
    }

    const isOwner = shortlet.UserId === requesterId && req.user.role === 'landlord';
    const isAdmin = req.adminUser?.is_superadmin === true || (!isOwner && await isSuperAdmin(requesterId));
    if (!isOwner && !isAdmin) {
      return res.status(403).json({ success: false, message: "You are not authorized to delete this short let" });
    }

    const upcomingBooking = await ShortletBookings.findOne({
      where: {
        shortlet_id: shortlet.id,
        [Op.or]: [
          { status: 'confirmed', check_out: { [Op.gt]: todayInLagos() } },
          // a guest who ended early but hasn't left yet
          { status: 'cancelled', actual_check_out: { [Op.gt]: todayInLagos() } },
        ],
      },
    });
    if (upcomingBooking) {
      return res.status(409).json({ success: false, message: "This short let has upcoming bookings and cannot be deleted" });
    }

    const shortletId = shortlet.id;
    const shortletTitle = shortlet.title;
    const ownerId = shortlet.UserId;

    await withTransaction(async (t) => {
      await shortlet.destroy({ transaction: t });
    }, { context: 'deleteShortlet', shortletId, userId: requesterId, byAdmin: !isOwner });

    logger.info('Shortlet deleted', { shortletId, ownerId, deletedBy: requesterId, byAdmin: !isOwner });

    // Non-critical side-effects — always notify the actual owner, not the requester
    const owner = await Users.findByPk(ownerId, { attributes: ['id', 'email', 'full_name'] });
    if (isOwner) {
      await logAndEmailUser(ownerId, owner?.email, "Shortlet Deleted", `Your short let "${shortletTitle}" has been deleted.`);
      await notifySuperAdmins(`Short let "${shortletTitle}" was deleted by ${owner?.full_name ?? ownerId}`, "shortlet");
    } else {
      await logAndEmailUser(ownerId, owner?.email, "Shortlet Removed", `Your short let "${shortletTitle}" was removed by an administrator.`);
      await notifySuperAdmins(`Short let "${shortletTitle}" (owner: ${owner?.full_name ?? ownerId}) was deleted by an admin`, "shortlet");
    }

    return res.status(200).json({ success: true, message: "Short let deleted successfully" });
  } catch (error) {
    logger.error('Error deleting shortlet', { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// Bookings
// ─────────────────────────────────────────────
// Money flow (held payment, host payout, deposit, cancellation policy) lives
// in utils/shortletSettlement.js — see the header comment there.

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

// Strict YYYY-MM-DD check that also rejects impossible dates like 2026-02-31.
function isValidDateOnly(value) {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function dateOnlyToUTC(value) {
  return Date.parse(`${value}T00:00:00Z`);
}

// Two stays overlap when one starts before the other ends. check_out is the
// departure day, so a stay ending on the 5th and one starting on the 5th
// do NOT clash (same-day turnover, like Airbnb).
//
// A stay ended early (cancelled during the stay) still blocks the nights up
// to the guest's actual_check_out; the nights after it are free again.
function overlapWhere(shortlet_id, checkIn, checkOut) {
  return {
    shortlet_id,
    check_in: { [Op.lt]: checkOut },
    [Op.or]: [
      { status: 'confirmed', check_out: { [Op.gt]: checkIn } },
      { status: 'cancelled', actual_check_out: { [Op.gt]: checkIn } },
    ],
  };
}

class BookingConflictError extends Error {}

const BOOKING_SHORTLET_ATTRIBUTES = [
  "id", "slug", "title", "address", "city", "area", "coverImage", "images",
  "pricePerNight", "checkInTime", "checkOutTime", "status", "UserId",
];
const PERSON_ATTRIBUTES = ['id', 'full_name', 'phone_no'];
const REVIEW_INCLUDE = { model: ShortletReviews, as: 'review', required: false };

// Validates a requested stay against the listing's rules and prices it.
// Shared by the quote and booking endpoints so they can never disagree.
// Returns { error: { status, message } } or { stay }.
async function evaluateStay(shortlet, user_id, { checkIn, checkOut, guests: rawGuests }) {
  const fail = (status, message, code) => ({ error: { status, message, code } });
  const guests = rawGuests === undefined || rawGuests === '' ? 1 : toInt(rawGuests, NaN);

  if (!checkIn || !checkOut) return fail(400, "checkIn and checkOut are required");
  if (!isValidDateOnly(checkIn) || !isValidDateOnly(checkOut)) {
    return fail(400, "checkIn and checkOut must be valid dates in YYYY-MM-DD format");
  }
  if (!Number.isInteger(guests) || guests < 1) return fail(400, "guests must be a whole number of at least 1");

  if (shortlet.UserId === user_id) return fail(400, "You cannot book your own short let");
  if (shortlet.status !== 'available') return fail(400, "This short let is not available for booking");

  const nights = Math.round((dateOnlyToUTC(checkOut) - dateOnlyToUTC(checkIn)) / DAY_MS);
  if (nights < 1) return fail(400, "Check-out must be at least one day after check-in");
  // Same-day check-in is allowed only until the listing's check-in time.
  if (checkIn < todayInLagos() || checkInAt({ check_in: checkIn, check_in_time: shortlet.checkInTime }) <= new Date()) {
    return fail(400, "Check-in date is in the past");
  }
  if (checkIn < shortlet.availableFrom || checkOut > shortlet.availableTo) {
    return fail(400, `This short let is only available from ${shortlet.availableFrom} to ${shortlet.availableTo}`);
  }
  if (nights < shortlet.minimumStay) return fail(400, `Minimum stay is ${shortlet.minimumStay} night(s)`);
  if (nights > shortlet.maximumStay) return fail(400, `Maximum stay is ${shortlet.maximumStay} night(s)`);
  if (guests > shortlet.guestCapacity) return fail(400, `This short let sleeps at most ${shortlet.guestCapacity} guest(s)`);

  const clash = await ShortletBookings.findOne({ where: overlapWhere(shortlet.id, checkIn, checkOut) });
  const activePolicy = await getActivePolicy();
  if (clash) return fail(409, "This short let is already booked for some of the selected dates", 'DATES_UNAVAILABLE');

  // Price in kobo to avoid float drift.
  const pricePerNightKobo = toKobo(shortlet.pricePerNight);
  const cleaningFeeKobo = toKobo(shortlet.cleaningFee || 0);
  const securityDepositKobo = toKobo(shortlet.securityDeposit || 0);
  const subtotalKobo = pricePerNightKobo * nights;
  const totalKobo = subtotalKobo + cleaningFeeKobo + securityDepositKobo;
  if (!Number.isSafeInteger(totalKobo) || pricePerNightKobo <= 0) {
    logger.error('Shortlet has an invalid price', { shortlet_id: shortlet.id, pricePerNight: shortlet.pricePerNight });
    return fail(400, "This short let does not have a valid price and cannot be booked yet");
  }

  return {
    stay: {
      checkIn, checkOut, nights, guests,
      checkInTime: shortlet.checkInTime,
      checkOutTime: shortlet.checkOutTime,
      pricePerNightKobo, cleaningFeeKobo, securityDepositKobo, subtotalKobo, totalKobo,
      breakdown: {
        pricePerNight: fromKobo(pricePerNightKobo),
        nights,
        subtotal: fromKobo(subtotalKobo),
        cleaningFee: fromKobo(cleaningFeeKobo),
        securityDeposit: fromKobo(securityDepositKobo),
        securityDepositRefundable: true,
        // Same money as securityDeposit, under its RentULO name.
        cautionFee: fromKobo(securityDepositKobo),
        cautionFeeRefundable: true,
        total: fromKobo(totalKobo),
      },
      cancellationPolicy: describeStandardPolicy(activePolicy.rules, {
        checkInAt: checkInAt({ check_in: checkIn, check_in_time: shortlet.checkInTime }),
        earlyCheckoutRefundable: shortlet.earlyCheckoutRefundable,
      }),
      // Frozen onto the booking: later admin/host changes never affect it.
      policySnapshot: {
        version: activePolicy.version,
        rules: activePolicy.rules,
        earlyCheckoutRefundable: !!shortlet.earlyCheckoutRefundable,
      },
    },
  };
}

function sendError(res, error) {
  return res.status(error.status).json({ success: false, ...(error.code && { code: error.code }), message: error.message, ...(error.details || {}) });
}

// ─────────────────────────────────────────────
// GET /shortlet/availability/:id  — booked ranges for the date picker
// ─────────────────────────────────────────────
async function getShortletAvailability(req, res) {
  try {
    const shortlet = await findShortletByIdOrSlug(req.params.id, {
      attributes: ['id', 'availableFrom', 'availableTo', 'minimumStay', 'maximumStay', 'checkInTime', 'checkOutTime', 'guestCapacity', 'earlyCheckoutRefundable', 'status'],
    });
    if (!shortlet) {
      return res.status(404).json({ success: false, message: "Short let not found" });
    }

    const today = todayInLagos();
    const booked = await ShortletBookings.findAll({
      attributes: ['check_in', 'check_out', 'status', 'actual_check_out'],
      where: {
        shortlet_id: shortlet.id,
        [Op.or]: [
          { status: 'confirmed', check_out: { [Op.gt]: today } },
          { status: 'cancelled', actual_check_out: { [Op.gt]: today } },
        ],
      },
      order: [['check_in', 'ASC']],
    });

    return res.status(200).json({
      success: true,
      data: {
        ...shortlet.toJSON(),
        bookable: shortlet.status === 'available',
        // check_out is the departure day and is free for a new check-in.
        bookedRanges: booked.map((b) => ({ checkIn: b.check_in, checkOut: b.status === 'cancelled' ? b.actual_check_out : b.check_out })),
      },
      message: "Availability retrieved successfully",
    });
  } catch (error) {
    logger.error('Error fetching shortlet availability', { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /shortlet/quote/:id?checkIn=&checkOut=&guests=  — price before paying
// ─────────────────────────────────────────────
async function quoteShortlet(req, res) {
  try {
    const shortlet = await findShortletByIdOrSlug(req.params.id);
    if (!shortlet) {
      return res.status(404).json({ success: false, message: "Short let not found" });
    }
    const { error, stay } = await evaluateStay(shortlet, req.user.userId, req.query);
    if (error) return sendError(res, error);

    return res.status(200).json({
      success: true,
      message: "Quote generated successfully",
      data: {
        shortlet_id: shortlet.id,
        checkIn: stay.checkIn,
        checkOut: stay.checkOut,
        guests: stay.guests,
        checkInTime: stay.checkInTime,
        checkOutTime: stay.checkOutTime,
        ...stay.breakdown,
        cancellationPolicy: stay.cancellationPolicy,
      },
    });
  } catch (error) {
    logger.error('Error quoting shortlet', { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// POST /shortlet/book
// Body: { shortlet_id, checkIn: 'YYYY-MM-DD', checkOut: 'YYYY-MM-DD', guests?, pin }
// Charges the guest's wallet (PIN-protected); the platform holds the money
// until the host payout 10h after check-in.
// ─────────────────────────────────────────────
async function bookShortlet(req, res) {
  try {
    const user_id = req.user.userId;
    const { shortlet_id, pin } = req.body;

    if (!shortlet_id) {
      return res.status(400).json({ success: false, message: "shortlet_id is required" });
    }

    const shortlet = await findShortletByIdOrSlug(String(shortlet_id));
    if (!shortlet) {
      return res.status(404).json({ success: false, message: "Short let not found" });
    }

    const { error, stay } = await evaluateStay(shortlet, user_id, req.body);
    if (error) return sendError(res, error);

    // PIN — required before any money leaves the wallet.
    const pinError = await verifyTransactionPin(user_id, pin, 'booking');
    if (pinError) {
      logger.warn('Shortlet booking blocked by PIN check', { user_id, shortlet_id: shortlet.id, reason: pinError.code });
      return sendError(res, pinError);
    }

    // Commission is the admin-set per-landlord value, frozen on the booking.
    // It applies to nights + cleaning fee; the deposit goes back to the guest.
    const commissionPercent = await getShortletCommissionPercent(shortlet.UserId);
    const { hostKobo, platformKobo } = splitKobo(stay.subtotalKobo + stay.cleaningFeeKobo, commissionPercent);
    const payoutDueAt = new Date(checkInAt({ check_in: stay.checkIn, check_in_time: stay.checkInTime }).getTime() + PAYOUT_DELAY_MS);
    // Deposit is held until 48h after check-out so the host can file a claim.
    const depositRefundDueAt = stay.securityDepositKobo > 0
      ? new Date(checkOutAt({ check_out: stay.checkOut, check_out_time: stay.checkOutTime }).getTime() + DEPOSIT_CLAIM_WINDOW_MS)
      : null;

    let chargeResult;
    try {
      chargeResult = await chargeMarketplacePayment({
        payerUserId: user_id,
        // No landlord here on purpose: the platform holds the full amount
        // until the payout job pays the host.
        landlordUserId: null,
        amount: fromKobo(stay.totalKobo),
        commissionPercent: 100,
        type: 'shortlet booking',
        narration: `Shortlet booking for "${shortlet.title}" (${stay.checkIn} to ${stay.checkOut})`,
        // Runs inside the same DB transaction as the charge: if the dates were
        // taken in the meantime (or anything else fails) the charge rolls back,
        // so a guest is never charged without a booking.
        applyEffects: async (t) => {
          // Serialise bookings for the same shortlet so two guests can't both
          // pass the overlap check for the same nights.
          const fresh = await Shortlets.findByPk(shortlet.id, { transaction: t, lock: t.LOCK.UPDATE });
          if (!fresh || fresh.status !== 'available') throw new BookingConflictError();
          const conflict = await ShortletBookings.findOne({
            where: overlapWhere(shortlet.id, stay.checkIn, stay.checkOut),
            transaction: t,
          });
          if (conflict) throw new BookingConflictError();

          return ShortletBookings.create({
            user_id,
            shortlet_id: shortlet.id,
            host_id: shortlet.UserId,
            check_in: stay.checkIn,
            check_out: stay.checkOut,
            check_in_time: stay.checkInTime,
            check_out_time: stay.checkOutTime,
            nights: stay.nights,
            guests: stay.guests,
            price_per_night: fromKobo(stay.pricePerNightKobo),
            cleaning_fee: fromKobo(stay.cleaningFeeKobo),
            security_deposit: fromKobo(stay.securityDepositKobo),
            total_amount: fromKobo(stay.totalKobo),
            status: 'confirmed',
            commission_percent: commissionPercent,
            host_payout: fromKobo(hostKobo),
            platform_fee: fromKobo(platformKobo),
            payout_status: 'pending',
            payout_due_at: payoutDueAt,
            deposit_status: stay.securityDepositKobo > 0 ? 'held' : 'none',
            deposit_refund_due_at: depositRefundDueAt,
            cancellation_policy: 'standard',
            cancellation_policy_version: stay.policySnapshot.version,
            cancellation_policy_snapshot: stay.policySnapshot,
          }, { transaction: t });
        },
      });
    } catch (error) {
      if (error instanceof InsufficientBalanceError) {
        return res.status(400).json({
          success: false,
          code: 'INSUFFICIENT_BALANCE',
          message: "Insufficient wallet balance. Please top up your wallet to book this short let.",
        });
      }
      if (error instanceof BookingConflictError) {
        return res.status(409).json({ success: false, code: 'DATES_UNAVAILABLE', message: "This short let was just booked for some of the selected dates" });
      }
      if (error.code === 'WALLET_NOT_FOUND' || error.code === 'WALLET_INACTIVE') {
        return res.status(400).json({ success: false, code: error.code, message: "Your wallet is not available. Please contact support." });
      }
      throw error;
    }

    const booking = chargeResult.effects;
    logger.info('Shortlet booked', { user_id, shortlet_id: shortlet.id, booking_id: booking.id, nights: stay.nights, total: stay.breakdown.total });

    // Non-critical notifications
    try {
      const [guest, host] = await Promise.all([
        Users.findByPk(user_id, { attributes: ['id', 'email', 'full_name'] }),
        Users.findByPk(shortlet.UserId, { attributes: ['id', 'email', 'full_name'] }),
      ]);
      const amountText = `₦${Number(stay.breakdown.total).toLocaleString()}`;
      const when = `${stay.checkIn} (check-in from ${stay.checkInTime}) to ${stay.checkOut} (check-out by ${stay.checkOutTime})`;

      const caution = stay.securityDepositKobo > 0 ? naira(fromKobo(stay.securityDepositKobo)) : null;
      await logAndEmailUser(user_id, guest?.email, "Shortlet Booked",
        `Your booking for "${shortlet.title}" from ${when}, ${stay.nights} night(s), ${stay.guests} guest(s), is confirmed. ${amountText} has been deducted from your wallet.${caution ? ` This includes a refundable caution fee of ${caution}, which RentULO holds and refunds to your wallet after check-out once the host confirms there was no damage.` : ''} Cancellation policy (${stay.cancellationPolicy.label}): ${stay.cancellationPolicy.summary}`
      );
      if (host) {
        await logAndEmailUser(host.id, host.email, "New Shortlet Booking",
          `${guest?.full_name ?? 'A guest'} booked your short let "${shortlet.title}" from ${when}, ${stay.nights} night(s), ${stay.guests} guest(s). Your payout of ₦${Number(fromKobo(hostKobo)).toLocaleString()} will be sent to your wallet 10 hours after check-in.${caution ? ` RentULO is holding the guest's ${caution} caution fee; after check-out you'll be asked whether any damage was incurred.` : ''}`
        );
      }
      await notifySuperAdmins(
        `Short let "${shortlet.title}" was booked by ${guest?.full_name ?? user_id} for ${stay.nights} night(s) (${amountText}).`,
        "shortlet"
      );
    } catch (notifyError) {
      logger.error('Shortlet booking notification failed', { error: notifyError.message, booking_id: booking.id });
    }

    return res.status(201).json({
      success: true,
      message: "Short let booked successfully",
      data: guestView(booking),
      walletBalance: chargeResult.payerBalance,
    });
  } catch (error) {
    logger.error('Error booking shortlet', { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// Guests shouldn't see the host's payout or the platform's cut.
// One summary of the caution fee (security deposit) + any damage report,
// identical for guest, host and admin, so every side sees the same facts
// (amount, description, photos/videos, decision, admin note, who got what).
// Only the action flags differ:
//   canInspect — host only: the guest has left, the fee is held and the host
//                hasn't answered "was any damage incurred?" yet
//   canClaim   — host only, while a damage report can be filed
//   canResolve — admin only, while a report is waiting for a decision
function depositClaimSummary(booking, role, now = new Date()) {
  const b = typeof booking.toJSON === 'function' ? booking.toJSON() : booking;
  const deposit = Number(b.security_deposit) || 0;
  const paidToHost = Number(b.deposit_paid_to_host) || 0;
  const resolved = !!b.deposit_claim_resolved_at;
  const windowOpen = b.deposit_status === 'held' && now >= checkInAt(b)
    && (!b.deposit_refund_due_at || now <= new Date(b.deposit_refund_due_at));
  const stayEnded = now >= stayEndedAt(b);
  const canInspect = role === 'host' && windowOpen && stayEnded && !b.deposit_inspection_outcome;
  return {
    depositStatus: b.deposit_status,                   // none · held · claimed · refunded · settled
    securityDeposit: fromKobo(toKobo(b.security_deposit)),
    cautionFee: fromKobo(toKobo(b.security_deposit)),  // same amount, RentULO name
    claimWindowEndsAt: b.deposit_status === 'held' ? b.deposit_refund_due_at : null,
    inspection: {
      outcome: b.deposit_inspection_outcome || null,   // no_damage · damage · null (not answered)
      inspectedAt: b.deposit_inspected_at || null,
      // "Was any damage incurred?" is waiting for the host
      pending: b.deposit_status === 'held' && stayEnded && !b.deposit_inspection_outcome,
    },
    claimed: !!b.deposit_claimed_at,
    claim: b.deposit_claimed_at ? {
      amount: b.deposit_claim_amount,                  // what the host asked for; null = left to the admin
      reason: b.deposit_claim_reason,
      photos: b.deposit_claim_photos || [],
      videos: b.deposit_claim_videos || [],
      claimedAt: b.deposit_claimed_at,
      status: resolved ? 'resolved' : 'pending_review',
      decision: b.deposit_claim_decision,             // approved · partially_approved · rejected · null
      adminNote: b.deposit_claim_note,
      resolvedAt: b.deposit_claim_resolved_at,
      paidToHost: resolved ? fromKobo(toKobo(paidToHost)) : null,
      refundedToGuest: resolved ? fromKobo(toKobo(deposit - paidToHost)) : null,
    } : null,
    canInspect,
    canClaim: role === 'host' && windowOpen && !b.deposit_inspection_outcome,
    canResolve: role === 'admin' && b.deposit_status === 'claimed',
  };
}

// Cancellation record minus the parts a viewer shouldn't see.
function scrubCancellation(details, role) {
  if (!details || typeof details !== 'object') return details ?? null;
  const d = { ...details, amounts: { ...(details.amounts || {}) } };
  if (role !== 'admin') delete d.amounts.platformShare;
  if (role === 'guest') {
    for (const k of ['hostShare', 'alreadyPaidToHost', 'takenBackFromHost', 'hostDebtCreated']) delete d.amounts[k];
    delete d.commissionPercent;
    delete d.hostDebtId;
  }
  return d;
}

function guestView(booking) {
  const json = typeof booking.toJSON === 'function' ? booking.toJSON() : { ...booking };
  json.depositClaim = depositClaimSummary(json, 'guest');
  json.review = bookingReviewSummary(json, 'guest');
  json.cancellation_details = scrubCancellation(json.cancellation_details, 'guest');
  delete json.host_payout;
  delete json.platform_fee;
  delete json.commission_percent;
  delete json.payout_status;
  delete json.payout_due_at;
  delete json.paid_out_at;
  return json;
}

// Hosts see their payout; only the platform's cut is hidden.
function hostView(booking) {
  const json = typeof booking.toJSON === 'function' ? booking.toJSON() : { ...booking };
  json.depositClaim = depositClaimSummary(json, 'host');
  json.review = bookingReviewSummary(json, 'host');
  json.cancellation_details = scrubCancellation(json.cancellation_details, 'host');
  delete json.platform_fee;
  return json;
}

// Admins see every field, including the platform's cut.
function adminView(booking) {
  const json = typeof booking.toJSON === 'function' ? booking.toJSON() : { ...booking };
  json.depositClaim = depositClaimSummary(json, 'admin');
  return json;
}

// ─────────────────────────────────────────────
// GET /shortlet/bookings  — the signed-in guest's shortlet bookings
// ─────────────────────────────────────────────
const BOOKING_STATUSES = ['confirmed', 'cancelled', 'completed'];

// What cancelling right now would mean (before check-in, or ending the stay
// early). Full detail for the cancel dialog: GET /shortlet/bookings/:id/cancellation
function cancellationSummary(booking, role) {
  if (booking.status !== 'confirmed') return { canCancel: false };
  try {
    return presentTerms(cancellationTerms(booking, role), booking);
  } catch (e) {
    return { canCancel: false, reason: e.message, ...(e.code && { code: e.code }) };
  }
}

// Bookings only exist once the wallet charge has succeeded, so a booking is
// always paid; refunds (cancellation and/or security-deposit release) are
// tracked cumulatively in refunded_amount.
function paymentSummary(booking) {
  const totalKobo = toKobo(booking.total_amount);
  const refundedKobo = toKobo(booking.refunded_amount);
  let status = 'paid';
  if (refundedKobo > 0) status = refundedKobo >= totalKobo ? 'refunded' : 'partially_refunded';
  return {
    status,                                   // paid · partially_refunded · refunded
    method: 'wallet',
    amountPaid: fromKobo(totalKobo),
    refundedAmount: fromKobo(refundedKobo),
    netPaid: fromKobo(Math.max(0, totalKobo - refundedKobo)),
    paidAt: booking.createdAt,
  };
}

async function getUserShortletBookings(user_id, { status } = {}) {
  const where = { user_id };
  if (status) where.status = status;
  const bookings = await ShortletBookings.findAll({
    where,
    include: [
      { model: Shortlets, as: 'shortlet', attributes: BOOKING_SHORTLET_ATTRIBUTES },
      { model: Users, as: 'host', attributes: PERSON_ATTRIBUTES },
      REVIEW_INCLUDE,
    ],
    order: [['check_in', 'DESC']],
  });
  return bookings.map((booking) => {
    const data = guestView(booking);
    data.payment = paymentSummary(booking);
    data.cancellation = cancellationSummary(booking, 'guest');
    return data;
  });
}

// ?status=confirmed|cancelled|completed (optional)
async function getMyShortletBookings(req, res) {
  try {
    const { status } = req.query;
    if (status && !BOOKING_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: `status must be one of: ${BOOKING_STATUSES.join(', ')}` });
    }
    const bookings = await getUserShortletBookings(req.user.userId, { status });
    return res.status(200).json({ success: true, message: "Shortlet bookings retrieved successfully", data: bookings });
  } catch (error) {
    logger.error('Error fetching shortlet bookings', { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /shortlet/host/bookings?status=  — bookings on the signed-in host's listings
// ─────────────────────────────────────────────
async function getHostShortletBookings(req, res) {
  try {
    const where = { host_id: req.user.userId };
    if (req.query.status) {
      if (!BOOKING_STATUSES.includes(req.query.status)) {
        return res.status(400).json({ success: false, message: `status must be one of: ${BOOKING_STATUSES.join(', ')}` });
      }
      where.status = req.query.status;
    }
    const bookings = await ShortletBookings.findAll({
      where,
      include: [
        { model: Shortlets, as: 'shortlet', attributes: BOOKING_SHORTLET_ATTRIBUTES },
        { model: Users, as: 'guest', attributes: PERSON_ATTRIBUTES },
        REVIEW_INCLUDE,
      ],
      order: [['check_in', 'DESC']],
    });
    return res.status(200).json({ success: true, message: "Host bookings retrieved successfully", data: bookings.map(hostView) });
  } catch (error) {
    logger.error('Error fetching host shortlet bookings', { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /shortlet/bookings/:bookingId  — guest or host
// ─────────────────────────────────────────────
async function getShortletBooking(req, res) {
  try {
    const { bookingId } = req.params;
    if (!isUUID(bookingId)) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    const user_id = req.user.userId;
    const booking = await ShortletBookings.findOne({
      where: { id: bookingId, [Op.or]: [{ user_id }, { host_id: user_id }] },
      include: [
        { model: Shortlets, as: 'shortlet', attributes: [...BOOKING_SHORTLET_ATTRIBUTES, 'houseRules', 'landmark'] },
        { model: Users, as: 'guest', attributes: PERSON_ATTRIBUTES },
        { model: Users, as: 'host', attributes: PERSON_ATTRIBUTES },
        REVIEW_INCLUDE,
      ],
    });
    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }

    const isGuest = booking.user_id === user_id;
    const data = isGuest ? guestView(booking) : hostView(booking);
    if (isGuest) data.payment = paymentSummary(booking);
    data.cancellation = cancellationSummary(booking, isGuest ? 'guest' : 'host');

    return res.status(200).json({ success: true, message: "Booking retrieved successfully", data });
  } catch (error) {
    logger.error('Error fetching shortlet booking', { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// POST /shortlet/bookings/:bookingId/cancel  — guest or host
// Body: { reason? }
// ─────────────────────────────────────────────
async function cancelShortletBooking(req, res) {
  try {
    const { bookingId } = req.params;
    if (!isUUID(bookingId)) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    const user_id = req.user.userId;

    let result;
    try {
      result = await cancelBooking({
        bookingId,
        actorUserId: user_id,
        reason: req.body?.reason,
        checkOutDate: req.body?.checkOutDate,             // early check-out: the day the guest leaves
        expectedRefundAmount: req.body?.expectedRefundAmount, // the refund the guest saw and confirmed
      });
    } catch (error) {
      if (error instanceof BookingActionError) return sendError(res, error);
      throw error;
    }

    const { booking, cancelledBy, terms, debtKobo } = result;
    logger.info('Shortlet booking cancelled', { booking_id: booking.id, cancelledBy, stage: terms.stage, refund: terms.refundAmount });

    try {
      const [guest, host, shortlet] = await Promise.all([
        Users.findByPk(booking.user_id, { attributes: ['id', 'email', 'full_name'] }),
        booking.host_id ? Users.findByPk(booking.host_id, { attributes: ['id', 'email', 'full_name'] }) : null,
        booking.shortlet_id ? Shortlets.findByPk(booking.shortlet_id, { attributes: ['id', 'title'] }) : null,
      ]);
      const title = shortlet?.title ?? 'your short let';
      const dates = `${booking.check_in} to ${booking.check_out}`;
      const refundText = `₦${Number(terms.refundAmount).toLocaleString()}`;
      const keptText = `₦${Number(terms.nonRefundableAmount).toLocaleString()}`;
      const early = terms.stage === 'during_stay';
      const depositNote = terms.depositHeldForClaims
        ? ' Your caution fee will be refunded after you leave once the host confirms there was no damage (or automatically after 48 hours), unless RentULO approves a damage report.'
        : '';
      const what = early ? `Your stay at "${title}" has been ended early (leaving on ${terms.actualCheckOut}).` : `Your booking for "${title}" (${dates}) has been cancelled.`;

      await logAndEmailUser(booking.user_id, guest?.email, early ? "Shortlet Stay Ended Early" : "Shortlet Booking Cancelled",
        cancelledBy === 'host'
          ? `${early ? `Your host ended your stay at "${title}" early (leaving on ${terms.actualCheckOut}).` : `Your host cancelled your booking for "${title}" (${dates}).`} ${refundText} has been refunded to your wallet.${depositNote}`
          : `${what} ${refundText} has been refunded to your wallet.${terms.fullRefund ? '' : ` Under the ${terms.policy === 'standard' ? 'RentULO' : terms.policy} cancellation policy, ${keptText} is non-refundable.`}${depositNote}`
      );
      if (host) {
        await logAndEmailUser(host.id, host.email, early ? "Shortlet Stay Ended Early" : "Shortlet Booking Cancelled",
          cancelledBy === 'host'
            ? `You ${early ? 'ended the stay early' : 'cancelled the booking'} for "${title}" (${dates}). The guest was refunded ${refundText}.`
            : `${guest?.full_name ?? 'The guest'} ${early ? `ended their stay early (leaving on ${terms.actualCheckOut})` : 'cancelled their booking'} for "${title}" (${dates}). Your earnings for this booking are now ₦${Number(booking.host_payout).toLocaleString()}.${terms.depositHeldForClaims ? ' You can still file a deposit claim for 48 hours after they leave.' : ''}`
        );
        if (debtKobo > 0) {
          await logAndEmailUser(host.id, host.email, "Amount Owed for a Guest Refund",
            `The guest was refunded for unused nights at "${title}", but your wallet didn't have enough to cover your share. You owe ₦${Number(fromKobo(debtKobo)).toLocaleString()}. It will be taken automatically from your wallet as money comes in (payouts, rent, top-ups), and before any withdrawal or transfer.`
          );
        }
      }
      await notifySuperAdmins(`Shortlet booking for "${title}" (${dates}) was ${early ? 'ended early' : 'cancelled'} by the ${cancelledBy}. Refund: ${refundText}.${debtKobo > 0 ? ` The host now owes ₦${Number(fromKobo(debtKobo)).toLocaleString()} (recovered automatically).` : ''}`, "shortlet");
    } catch (notifyError) {
      logger.error('Shortlet cancellation notification failed', { error: notifyError.message, booking_id: booking.id });
    }

    return res.status(200).json({
      success: true,
      message: "Booking cancelled successfully",
      data: cancelledBy === 'guest' ? guestView(booking) : hostView(booking),
      refundAmount: terms.refundAmount,
      // Only shown to the host: how much of their share they still owe.
      ...(cancelledBy === 'host' && debtKobo > 0 && { hostDebtCreated: fromKobo(debtKobo) }),
    });
  } catch (error) {
    logger.error('Error cancelling shortlet booking', { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// Files a damage report against the caution fee: validate → upload the
// evidence → save under a row lock (removing the uploads if that fails) →
// notify the guest and the admins. Shared by the checkout inspection
// ("Yes, damage was incurred") and the older deposit-claim endpoint.
async function fileDamageReport(req, res, { afterCheckout }) {
  const { bookingId } = req.params;
  const hostUserId = req.user.userId;
  const { amount } = req.body || {};
  const reason = req.body?.description ?? req.body?.reason;
  // deposit-claim sends an array of photos; the inspection sends fields.
  const photoFiles = Array.isArray(req.files) ? req.files : (req.files?.photos || []);
  const videoFiles = Array.isArray(req.files) ? [] : (req.files?.videos || []);

  // 1. Check everything BEFORE uploading, so a report that can't be filed
  //    never leaves files behind on Cloudinary.
  try {
    validateDepositClaim(await ShortletBookings.findByPk(bookingId), {
      hostUserId, amount, reason, photoCount: photoFiles.length, videoCount: videoFiles.length, afterCheckout,
    });
  } catch (error) {
    if (error instanceof BookingActionError) return sendError(res, error);
    throw error;
  }

  // 2. Upload the evidence.
  let photos, videos;
  try {
    [photos, videos] = await Promise.all([
      Promise.all(photoFiles.map((f) => uploadBufferToCloudinary(f.buffer, f.mimetype, "deposit-claims"))),
      Promise.all(videoFiles.map((f) => uploadBufferToCloudinary(f.buffer, f.mimetype, "deposit-claims/videos"))),
    ]);
  } catch (error) {
    logger.error('Damage report upload failed', { error: error.message, booking_id: bookingId });
    return res.status(502).json({ success: false, code: 'UPLOAD_FAILED', message: "Couldn't upload the evidence. Please try again." });
  }

  // 3. File the report (re-checked under a row lock). If that fails, remove
  //    what we just uploaded.
  let result;
  try {
    result = await fileDepositClaim({
      bookingId, hostUserId, amount, reason, afterCheckout,
      photos: photos.map((u) => u.secure_url), videos: videos.map((u) => u.secure_url),
    });
  } catch (error) {
    const destroy = (u, resource_type) => cloudinary.uploader.destroy(u.public_id, { resource_type }).catch(() => {});
    Promise.all([...photos.map((u) => destroy(u, 'image')), ...videos.map((u) => destroy(u, 'video'))]).catch(() => {});
    if (error instanceof BookingActionError) return sendError(res, error);
    throw error;
  }
  const { booking } = result;
  logger.info('Shortlet damage report filed', {
    booking_id: booking.id, amount: booking.deposit_claim_amount, photos: booking.deposit_claim_photos.length, videos: booking.deposit_claim_videos.length,
  });

  try {
    const [guest, host] = await Promise.all([
      Users.findByPk(booking.user_id, { attributes: ['id', 'email', 'full_name'] }),
      Users.findByPk(booking.host_id, { attributes: ['id', 'email', 'full_name'] }),
    ]);
    const evidence = `${booking.deposit_claim_photos.length} photo(s) and ${booking.deposit_claim_videos.length} video(s)`;
    await logAndEmailUser(booking.user_id, guest?.email, "Damage Report Submitted",
      `Your host has submitted a damage report for your stay from ${booking.check_in} to ${booking.check_out}. Description: "${booking.deposit_claim_reason}". ${evidence} were attached; you can see them on the booking. Your ${naira(booking.security_deposit)} caution fee stays held while the RentULO team reviews the report and decides the actual damage cost. Any amount not approved will be refunded to your wallet. Contact support if you'd like to share your side.`
    );
    if (host) {
      await logAndEmailUser(host.id, host.email, "Damage Report Received",
        `We've received your damage report for the stay from ${booking.check_in}. The RentULO team will review the evidence and decide the damage cost; you'll be notified of the decision.`
      );
    }
    await notifySuperAdmins(`${host?.full_name ?? 'A host'} submitted a damage report against a ${naira(booking.security_deposit)} caution fee (booking ${booking.id})${booking.deposit_claim_amount ? `, asking for ${naira(booking.deposit_claim_amount)}` : ''}. Review it under deposit claims.`, "shortlet");
  } catch (notifyError) {
    logger.error('Damage report notification failed', { error: notifyError.message, booking_id: booking.id });
  }

  return res.status(200).json({ success: true, message: "Damage report submitted for review", data: hostView(booking) });
}

// ─────────────────────────────────────────────
// POST /shortlet/bookings/:bookingId/deposit-claim  — host only (older endpoint)
// multipart/form-data: amount?, reason, photos (1–5 images). Allowed from check-in until 48h after check-out.
// ─────────────────────────────────────────────
async function claimShortletDeposit(req, res) {
  try {
    if (!isUUID(req.params.bookingId)) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    return await fileDamageReport(req, res, { afterCheckout: false });
  } catch (error) {
    logger.error('Error filing deposit claim', { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// POST /shortlet/bookings/:bookingId/inspection  — host only, after check-out
// "Was any damage incurred during the guest's stay?"
//   { outcome: "no_damage" }  (JSON) → full caution fee refunded to the guest now
//   multipart { outcome: "damage", description, photos[] (≤5 images), videos[] (≤2), amount? }
//     → sent to RentULO admin; the caution fee stays held until they decide
// ─────────────────────────────────────────────
async function inspectShortletStay(req, res) {
  try {
    const { bookingId } = req.params;
    if (!isUUID(bookingId)) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    const outcome = String(req.body?.outcome || '').toLowerCase();

    if (outcome === 'damage') return await fileDamageReport(req, res, { afterCheckout: true });
    if (outcome !== 'no_damage') {
      return res.status(400).json({ success: false, code: 'INVALID_OUTCOME', message: "outcome must be 'no_damage' or 'damage'" });
    }

    let result;
    try {
      result = await confirmNoDamage({ bookingId, hostUserId: req.user.userId });
    } catch (error) {
      if (error instanceof BookingActionError) return sendError(res, error);
      throw error;
    }
    const { booking, refunded } = result;
    logger.info('Shortlet checkout inspection: no damage', { booking_id: booking.id, refunded });

    try {
      const guest = await Users.findByPk(booking.user_id, { attributes: ['id', 'email'] });
      await logAndEmailUser(booking.user_id, guest?.email, "Caution Fee Refunded",
        refunded
          ? `Your host confirmed that no damage was incurred during your stay from ${booking.check_in} to ${booking.check_out}. Your ${naira(booking.security_deposit)} caution fee has been refunded to your wallet.`
          : `Your host confirmed that no damage was incurred during your stay from ${booking.check_in} to ${booking.check_out}. Your ${naira(booking.security_deposit)} caution fee will be refunded as soon as your wallet is available. Contact support if it doesn't arrive.`
      );
    } catch (notifyError) {
      logger.error('No-damage notification failed', { error: notifyError.message, booking_id: booking.id });
    }

    return res.status(200).json({
      success: true,
      message: refunded ? "Caution fee refunded to the guest" : "Inspection saved; the refund will be retried shortly",
      refunded,
      data: hostView(booking),
    });
  } catch (error) {
    logger.error('Error saving checkout inspection', { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /shortlet/host/inspections  — host dashboard: stays that have ended
// and are waiting for "Was any damage incurred?"
// ─────────────────────────────────────────────
async function getHostPendingInspections(req, res) {
  try {
    const today = todayInLagos();
    const bookings = await ShortletBookings.findAll({
      where: {
        host_id: req.user.userId,
        deposit_status: 'held',
        deposit_inspection_outcome: null,
        [Op.or]: [{ check_out: { [Op.lte]: today } }, { actual_check_out: { [Op.lte]: today } }],
      },
      include: [
        { model: Shortlets, as: 'shortlet', attributes: BOOKING_SHORTLET_ATTRIBUTES },
        { model: Users, as: 'guest', attributes: PERSON_ATTRIBUTES },
        REVIEW_INCLUDE,
      ],
      order: [['check_out', 'ASC']],
    });
    const data = bookings.map(hostView).filter((b) => b.depositClaim.canInspect);
    return res.status(200).json({ success: true, count: data.length, data, message: "Pending checkout inspections retrieved successfully" });
  } catch (error) {
    logger.error('Error fetching pending inspections', { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /admin/shortlet-bookings/deposit-claims?status=open|resolved|all  — super admin
// ─────────────────────────────────────────────
async function adminListDepositClaims(req, res) {
  try {
    const status = req.query.status || 'open';
    const where = { deposit_claimed_at: { [Op.ne]: null } };
    if (status === 'open') where.deposit_status = 'claimed';
    else if (status === 'resolved') where.deposit_claim_resolved_at = { [Op.ne]: null };
    else if (status !== 'all') {
      return res.status(400).json({ success: false, message: "status must be one of: open, resolved, all" });
    }
    const claims = await ShortletBookings.findAll({
      where,
      include: [
        { model: Shortlets, as: 'shortlet', attributes: ['id', 'slug', 'title', 'city', 'area'] },
        { model: Users, as: 'guest', attributes: ['id', 'full_name', 'email', 'phone_no'] },
        { model: Users, as: 'host', attributes: ['id', 'full_name', 'email', 'phone_no'] },
      ],
      order: [['deposit_claimed_at', 'ASC']],
    });
    return res.status(200).json({ success: true, count: claims.length, data: claims.map(adminView), message: "Deposit claims retrieved successfully" });
  } catch (error) {
    logger.error('Error listing deposit claims', { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// PUT /admin/shortlet-bookings/:bookingId/deposit-claim  — super admin
// Body: { decision: 'approve' | 'reject', amount?, note? }
// ─────────────────────────────────────────────
async function adminResolveDepositClaim(req, res) {
  try {
    const { bookingId } = req.params;
    if (!isUUID(bookingId)) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    const { decision, amount, note } = req.body || {};
    let result;
    try {
      result = await resolveDepositClaim({ bookingId, decision, amount, note });
    } catch (error) {
      if (error instanceof BookingActionError) return sendError(res, error);
      throw error;
    }
    const { booking, awardKobo, guestKobo } = result;
    logger.info('Shortlet deposit claim resolved', { booking_id: booking.id, decision: booking.deposit_claim_decision, toHost: awardKobo / 100, toGuest: guestKobo / 100 });

    try {
      const [guest, host] = await Promise.all([
        Users.findByPk(booking.user_id, { attributes: ['id', 'email'] }),
        Users.findByPk(booking.host_id, { attributes: ['id', 'email'] }),
      ]);
      const toHost = naira(fromKobo(awardKobo));
      const toGuest = naira(fromKobo(guestKobo));
      const noteText = booking.deposit_claim_note ? ` Note from our team: "${booking.deposit_claim_note}"` : '';
      await logAndEmailUser(booking.user_id, guest?.email, "Damage Report Decided",
        awardKobo > 0
          ? `RentULO reviewed the damage report for your stay from ${booking.check_in} and approved a damage cost of ${toHost}, which was paid to the host from your caution fee. The remaining ${toGuest} has been refunded to your wallet.${noteText}`
          : `RentULO reviewed the damage report for your stay from ${booking.check_in} and rejected it. Your full caution fee of ${toGuest} has been refunded to your wallet.${noteText}`
      );
      if (host) {
        await logAndEmailUser(host.id, host.email, "Damage Report Decided",
          awardKobo > 0
            ? `RentULO reviewed your damage report for the stay from ${booking.check_in} and approved ${toHost}. It has been credited to your wallet, and the rest of the caution fee was refunded to the guest.${noteText}`
            : `RentULO reviewed your damage report for the stay from ${booking.check_in} and rejected it. The caution fee was refunded to the guest.${noteText}`
        );
      }
    } catch (notifyError) {
      logger.error('Deposit claim decision notification failed', { error: notifyError.message, booking_id: booking.id });
    }

    return res.status(200).json({
      success: true,
      message: "Deposit claim resolved",
      data: adminView(booking),
      paidToHost: fromKobo(awardKobo),
      refundedToGuest: fromKobo(guestKobo),
    });
  } catch (error) {
    logger.error('Error resolving deposit claim', { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /admin/shortlet-bookings  — super admin: every booking
// Query: status, deposit_status, shortlet_id, guest_id, host_id, limit (≤100, default 50), offset
// ─────────────────────────────────────────────
const ADMIN_BOOKING_INCLUDE = [
  { model: Shortlets, as: 'shortlet', attributes: ['id', 'slug', 'title', 'address', 'city', 'area', 'coverImage', 'earlyCheckoutRefundable'] },
  { model: Users, as: 'guest', attributes: ['id', 'full_name', 'email', 'phone_no'] },
  { model: Users, as: 'host', attributes: ['id', 'full_name', 'email', 'phone_no'] },
];

async function adminListShortletBookings(req, res) {
  try {
    const { status, deposit_status, shortlet_id, guest_id, host_id } = req.query;
    const where = {};
    if (status) {
      if (!['confirmed', 'completed', 'cancelled'].includes(status)) {
        return res.status(400).json({ success: false, message: "status must be one of: confirmed, completed, cancelled" });
      }
      where.status = status;
    }
    if (deposit_status) {
      if (!['none', 'held', 'claimed', 'refunded', 'settled'].includes(deposit_status)) {
        return res.status(400).json({ success: false, message: "deposit_status must be one of: none, held, claimed, refunded, settled" });
      }
      where.deposit_status = deposit_status;
    }
    for (const [key, col] of [['shortlet_id', 'shortlet_id'], ['guest_id', 'user_id'], ['host_id', 'host_id']]) {
      const v = req.query[key];
      if (v === undefined) continue;
      if (!isUUID(v)) return res.status(400).json({ success: false, message: `${key} must be a valid UUID` });
      where[col] = v;
    }
    const { limit, offset } = parsePagination(req.query.limit, req.query.offset);
    const { count, rows } = await ShortletBookings.findAndCountAll({
      where,
      include: ADMIN_BOOKING_INCLUDE,
      order: [['createdAt', 'DESC']],
      limit: limit || 50,
      offset: offset || 0,
      distinct: true,
    });
    return res.status(200).json({ success: true, count, data: rows.map(adminView), message: "Shortlet bookings retrieved successfully" });
  } catch (error) {
    logger.error('Error listing shortlet bookings (admin)', { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /admin/shortlet-bookings/:bookingId  — super admin: one booking, all fields
// ─────────────────────────────────────────────
async function adminGetShortletBooking(req, res) {
  try {
    const { bookingId } = req.params;
    if (!isUUID(bookingId)) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    const booking = await ShortletBookings.findByPk(bookingId, { include: ADMIN_BOOKING_INCLUDE });
    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    return res.status(200).json({ success: true, data: adminView(booking), message: "Booking retrieved successfully" });
  } catch (error) {
    logger.error('Error fetching shortlet booking (admin)', { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /shortlet/bookings/:bookingId/cancellation?checkOutDate=YYYY-MM-DD
// Read-only preview for the cancel dialog (guest or host): the policy that
// applies to THIS booking with its real deadlines, and exactly what would be
// refunded / kept if they confirmed now.
// ─────────────────────────────────────────────
async function getCancellationPreview(req, res) {
  try {
    const { bookingId } = req.params;
    if (!isUUID(bookingId)) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    const user_id = req.user.userId;
    const booking = await ShortletBookings.findOne({ where: { id: bookingId, [Op.or]: [{ user_id }, { host_id: user_id }] } });
    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    const role = booking.user_id === user_id ? 'guest' : 'host';
    const snapshot = booking.cancellation_policy_snapshot;
    const policy = booking.cancellation_policy === 'standard' && snapshot?.rules
      ? describeStandardPolicy(snapshot.rules, { checkInAt: checkInAt(booking), bookedAt: new Date(booking.createdAt), earlyCheckoutRefundable: snapshot.earlyCheckoutRefundable })
      : { policy: booking.cancellation_policy, label: booking.cancellation_policy, legacy: true };

    let cancellation;
    try {
      cancellation = presentTerms(cancellationTerms(booking, role, new Date(), { checkOutDate: req.query.checkOutDate }), booking);
    } catch (e) {
      if (!(e instanceof BookingActionError)) throw e;
      if (e.code === 'INVALID_CHECKOUT_DATE') return sendError(res, e);
      cancellation = { canCancel: false, code: e.code, reason: e.message };
    }

    return res.status(200).json({
      success: true,
      message: "Cancellation preview",
      data: {
        booking_id: booking.id,
        status: booking.status,
        cancelledBy: role,
        policy,
        cancellation,
        // Send this back as expectedRefundAmount when confirming.
        ...(cancellation.canCancel && { expectedRefundAmount: cancellation.refundAmount }),
      },
    });
  } catch (error) {
    logger.error('Error previewing cancellation', { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /admin/shortlet-bookings/cancellations  — super admin report
// Query: from, to (YYYY-MM-DD, on cancelled_at), cancelled_by (guest|host),
//        shortlet_id, guest_id, host_id, limit (≤100, default 50), offset
// ─────────────────────────────────────────────
async function adminListCancellations(req, res) {
  try {
    const where = { status: 'cancelled' };
    const { from, to, cancelled_by } = req.query;
    if (cancelled_by) {
      if (!['guest', 'host'].includes(cancelled_by)) {
        return res.status(400).json({ success: false, message: "cancelled_by must be guest or host" });
      }
      where.cancelled_by = cancelled_by;
    }
    for (const [key, val] of [['from', from], ['to', to]]) {
      if (val !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(val))) {
        return res.status(400).json({ success: false, message: `${key} must be a date in YYYY-MM-DD format` });
      }
    }
    if (from || to) {
      where.cancelled_at = {};
      if (from) where.cancelled_at[Op.gte] = new Date(`${from}T00:00:00+01:00`);
      if (to) where.cancelled_at[Op.lt] = new Date(new Date(`${to}T00:00:00+01:00`).getTime() + DAY_MS);
    }
    for (const [key, col] of [['shortlet_id', 'shortlet_id'], ['guest_id', 'user_id'], ['host_id', 'host_id']]) {
      const v = req.query[key];
      if (v === undefined) continue;
      if (!isUUID(v)) return res.status(400).json({ success: false, message: `${key} must be a valid UUID` });
      where[col] = v;
    }
    const { limit, offset } = parsePagination(req.query.limit, req.query.offset);
    const { count, rows } = await ShortletBookings.findAndCountAll({
      where,
      include: ADMIN_BOOKING_INCLUDE,
      order: [['cancelled_at', 'DESC']],
      limit: limit || 50,
      offset: offset || 0,
      distinct: true,
    });

    const data = rows.map((b) => {
      const d = b.cancellation_details || {};
      const a = d.amounts || {};
      const cancelledByUser = b.cancelled_by === 'guest' ? b.guest : b.cancelled_by === 'host' ? b.host : null;
      return {
        booking_id: b.id,
        shortlet: b.shortlet,
        guest: b.guest,
        host: b.host,
        checkIn: b.check_in,
        checkOut: b.check_out,
        nights: b.nights,
        originalAmount: b.total_amount,
        cancelledAt: b.cancelled_at,
        cancelledBy: b.cancelled_by,                   // guest | host
        cancelledByUser,                               // who exactly
        reason: b.cancellation_reason,
        stage: d.stage || null,                        // before_check_in | during_stay
        rule: d.rule || null,                          // grace_period | cancellation_window | early_checkout | host_cancelled | legacy_policy
        policy: d.policy || b.cancellation_policy,
        policyVersion: d.policyVersion ?? b.cancellation_policy_version ?? null,
        hoursBeforeCheckIn: d.hoursBeforeCheckIn ?? null,
        refundPercent: d.refundPercent ?? null,        // % of the nights refunded by the rule
        refundedAmount: a.totalRefund ?? null,         // returned to the guest at cancellation
        retainedAmount: a.retained ?? null,            // kept (nights + cleaning not refunded)
        hostShare: a.hostShare ?? b.host_payout,
        platformShare: a.platformShare ?? b.platform_fee,
        securityDepositHeldForClaims: a.securityDepositHeldForClaims ?? null,
        takenBackFromHost: a.takenBackFromHost ?? null,
        hostDebtCreated: a.hostDebtCreated ?? null,
        actualCheckOut: b.actual_check_out,
        transactionRefs: d.transactionRefs || [],
        // Bookings cancelled before the detailed record existed only have the totals.
        detailed: !!b.cancellation_details,
      };
    });
    return res.status(200).json({ success: true, count, data, message: "Cancellations retrieved successfully" });
  } catch (error) {
    logger.error('Error listing cancellations (admin)', { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /admin/shortlets  — super admin oversight
// ─────────────────────────────────────────────
async function adminGetAllShortlets(req, res) {
  try {
    const shortlets = await Shortlets.findAll({
      include: [{ model: Users, attributes: ['id', 'full_name', 'email'] }],
      order: [['createdAt', 'DESC']],
    });
    return res.status(200).json({ success: true, count: shortlets.length, data: shortlets });
  } catch (error) {
    logger.error('Super Admin - getAllShortlets error', { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /shortlet/search
// ─────────────────────────────────────────────
async function searchShortlets(req, res) {
  try {
    const shortlets = await Shortlets.findAll({
      where: buildFilters(req.query),
      attributes: LIST_ATTRIBUTES,
      include: OWNER_INCLUDE,
      order: [['createdAt', 'DESC']],
    });

    return res.status(200).json({ success: true, count: shortlets.length, data: shortlets, message: "Shortlets fetched successfully" });
  } catch (error) {
    logger.error('Search shortlets error', { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

module.exports = {
  addShortlet,
  seeAllShortlets,
  seeRecentShortlets,
  getShortlet,
  updateShortlet,
  deleteShortlet,
  searchShortlets,
  adminGetAllShortlets,
  getShortletAvailability,
  quoteShortlet,
  bookShortlet,
  getMyShortletBookings,
  getUserShortletBookings,
  getHostShortletBookings,
  getShortletBooking,
  cancelShortletBooking,
  claimShortletDeposit,
  inspectShortletStay,
  getHostPendingInspections,
  adminListDepositClaims,
  adminResolveDepositClaim,
  adminListShortletBookings,
  adminGetShortletBooking,
  getCancellationPreview,
  adminListCancellations,
};
