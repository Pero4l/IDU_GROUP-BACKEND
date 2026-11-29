const multer = require("multer");

const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/avif"];
const ALLOWED_VIDEO_TYPES = ["video/mp4", "video/quicktime", "video/webm"];

const MAX_IMAGE_SIZE = 5 * 1024 * 1024; // 5MB
const MAX_VIDEO_SIZE = 50 * 1024 * 1024; // 50MB

// Per-listing media caps, shared by rental and shortlet posts (routes + controllers)
const MAX_LISTING_IMAGES = 15;
const MAX_LISTING_VIDEOS = 2;

// Profile uploads: images only
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_SIZE },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_IMAGE_TYPES.includes(file.mimetype)) {
      return cb(new Error("Only JPEG, PNG, WEBP, or AVIF images are allowed"));
    }
    cb(null, true);
  },
});

// Rental uploads: images + videos, validated per field
const rentalUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VIDEO_SIZE },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === "images") {
      if (!ALLOWED_IMAGE_TYPES.includes(file.mimetype)) {
        return cb(new Error("Only JPEG, PNG, WEBP, or AVIF images are allowed"));
      }
      return cb(null, true);
    }
    if (file.fieldname === "videos") {
      if (!ALLOWED_VIDEO_TYPES.includes(file.mimetype)) {
        return cb(new Error("Only MP4, MOV, or WEBM videos are allowed"));
      }
      return cb(null, true);
    }
    cb(new Error("Unexpected file field"));
  },
});

// Shortlet uploads: images + videos, validated per field (same rules as rentals)
const shortletUpload = rentalUpload;

// Deposit claim evidence: 1–5 images in the "photos" field.
const MAX_CLAIM_PHOTOS = 5;
const claimPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_SIZE, files: MAX_CLAIM_PHOTOS },
  fileFilter: (req, file, cb) => {
    if (file.fieldname !== "photos") return cb(new Error('Upload the photos in the "photos" field'));
    if (!ALLOWED_IMAGE_TYPES.includes(file.mimetype)) {
      return cb(new Error("Only JPEG, PNG, WEBP, or AVIF images are allowed"));
    }
    cb(null, true);
  },
}).array("photos", MAX_CLAIM_PHOTOS);

// Wraps it so a bad file is a clean 400 instead of falling through to the
// global error handler as a 500.
function depositClaimPhotos(req, res, next) {
  claimPhotoUpload(req, res, (err) => {
    if (!err) return next();
    let message = err.message;
    if (err.code === "LIMIT_FILE_SIZE") message = "Each photo must be 5MB or smaller";
    if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") message = `Attach at most ${MAX_CLAIM_PHOTOS} photos in the "photos" field`;
    return res.status(400).json({ success: false, code: "INVALID_PHOTOS", message });
  });
}

// Checkout inspection: "damage" reports carry up to 5 images ("photos") and
// up to 2 videos ("videos"). JSON bodies ("no_damage") pass straight through.
const MAX_CLAIM_VIDEOS = 2;
const inspectionUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VIDEO_SIZE, files: MAX_CLAIM_PHOTOS + MAX_CLAIM_VIDEOS },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === "photos") {
      if (!ALLOWED_IMAGE_TYPES.includes(file.mimetype)) return cb(new Error("Only JPEG, PNG, WEBP, or AVIF images are allowed in \"photos\""));
      return cb(null, true);
    }
    if (file.fieldname === "videos") {
      if (!ALLOWED_VIDEO_TYPES.includes(file.mimetype)) return cb(new Error("Only MP4, MOV, or WEBM videos are allowed in \"videos\""));
      return cb(null, true);
    }
    cb(new Error('Upload evidence in the "photos" and "videos" fields'));
  },
}).fields([
  { name: "photos", maxCount: MAX_CLAIM_PHOTOS },
  { name: "videos", maxCount: MAX_CLAIM_VIDEOS },
]);

function inspectionEvidence(req, res, next) {
  inspectionUpload(req, res, (err) => {
    if (!err) {
      // Images share the 50MB video limit in multer; hold them to 5MB here.
      const big = (req.files?.photos || []).find((f) => f.size > MAX_IMAGE_SIZE);
      if (big) return res.status(400).json({ success: false, code: "INVALID_PHOTOS", message: "Each photo must be 5MB or smaller" });
      return next();
    }
    let message = err.message;
    if (err.code === "LIMIT_FILE_SIZE") message = "Each video must be 50MB or smaller";
    if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") {
      message = `Attach at most ${MAX_CLAIM_PHOTOS} photos ("photos") and ${MAX_CLAIM_VIDEOS} videos ("videos")`;
    }
    return res.status(400).json({ success: false, code: "INVALID_PHOTOS", message });
  });
}

// multer.fields() wrapped so every upload problem (too many files, file too big,
// wrong type, unknown field, malformed form) is a clean 400 with a readable
// message, instead of reaching the global error handler as a 500 (whose message
// is hidden in production).
const PLAIN_FIELD_NAMES = new Set(["images", "videos", "photos"]);
function uploadFields(upload, fields, { maxFileSizeMB } = {}) {
  const middleware = upload.fields(fields);
  return (req, res, next) => {
    middleware(req, res, (err) => {
      if (!err) return next();
      let message = err.message || "Could not read the uploaded files";
      if (err.code === "LIMIT_FILE_SIZE") {
        message = maxFileSizeMB ? `Each file must be ${maxFileSizeMB}MB or smaller` : "A file is too large";
      } else if (err.code === "LIMIT_UNEXPECTED_FILE") {
        const field = fields.find((f) => f.name === err.field);
        if (!field) message = `Unexpected file field "${err.field}"`;
        else if (PLAIN_FIELD_NAMES.has(field.name)) message = `Max ${field.maxCount} ${field.name} allowed`;
        else message = `Upload at most ${field.maxCount} file(s) in "${field.name}"`;
      }
      return res.status(400).json({ success: false, code: "INVALID_UPLOAD", message });
    });
  };
}

module.exports = {
  imageUpload, rentalUpload, shortletUpload, depositClaimPhotos, inspectionEvidence, uploadFields,
  MAX_LISTING_IMAGES, MAX_LISTING_VIDEOS, MAX_IMAGE_SIZE, MAX_VIDEO_SIZE,
};
