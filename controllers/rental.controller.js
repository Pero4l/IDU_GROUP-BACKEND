const {
  Rentals,
  Users,
  Notifications,
  Profile,
  Progress,
  WalletTransactions,
  Tenancies,
} = require("../models");
const { initialBreakdown, tenancyDisplayStatus } = require("../utils/tenancy");
const {
  notifySuperAdmins,
  logAndEmailUser,
} = require("./notification.controller");
const { withTransaction } = require("../utils/rollback");
const logger = require("../utils/logger");
const { Op } = require("sequelize");
const cloudinary = require("cloudinary").v2;
const { v4: uuidv4 } = require("uuid");
const jwt = require("jsonwebtoken");
require("dotenv").config();
const { MAX_LISTING_IMAGES, MAX_LISTING_VIDEOS } = require("../middleware/uploadConfig");

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  secure: true,
});

// Upload from buffer (memoryStorage)
function uploadBufferToCloudinary(buffer, mimetype, folder) {
  return new Promise((resolve, reject) => {
    const type = mimetype.startsWith("video") ? "video" : "image";
    const stream = cloudinary.uploader.upload_stream(
      { folder, resource_type: type, public_id: uuidv4() },
      (error, result) => {
        if (error) {
          logger.error("Cloudinary upload error", {
            error: error.message,
            folder,
          });
          reject(error);
        } else {
          resolve(result);
        }
      },
    );
    stream.end(buffer);
  });
}

// Inspection fee is charged to tenants' wallets when they book an inspection,
// so reject anything that isn't a non-negative amount (blank means free).
// Returns { value } or { error }.
function parseInspectionFee(raw) {
  if (raw === undefined || raw === null || raw === "") return { value: 0 };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || !/^\d+(\.\d{1,2})?$/.test(String(raw).trim())) {
    return { error: "inspectionFee must be a non-negative amount with at most 2 decimals (0 = free)" };
  }
  return { value: n };
}

function normalizeAmenities(amenities) {
  if (amenities === undefined || amenities === null || amenities === "") {
    return [];
  }

  if (Array.isArray(amenities)) {
    return amenities
      .flatMap((item) => (Array.isArray(item) ? item : [item]))
      .map((item) => String(item).trim())
      .filter(Boolean);
  }

  if (typeof amenities === "string") {
    const trimmed = amenities.trim();
    if (!trimmed) return [];

    try {
      const parsed = JSON.parse(trimmed);
      return normalizeAmenities(parsed);
    } catch (error) {
      const normalizedString = trimmed
        .replace(/^\[|\]$/g, "")
        .replace(/['"]/g, "")
        .replace(/\s*,\s*/g, ",");

      return normalizedString
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
    }
  }

  if (typeof amenities === "object") {
    return Object.values(amenities)
      .flatMap((value) => (Array.isArray(value) ? value : [value]))
      .map((value) => String(value).trim())
      .filter(Boolean);
  }

  return [String(amenities).trim()].filter(Boolean);
}

// Accepts a UUID or a slug, like GET /rental/get1/:id. Querying the UUID
// column with a slug would make Postgres throw (500), so check the shape first.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function findRentalByIdOrSlug(id, options = {}) {
  return UUID_RE.test(String(id))
    ? Rentals.findByPk(id, options)
    : Rentals.findOne({ ...options, where: { slug: String(id) } });
}

// `basicRent` and `price` are the same thing: the rent per period (month/year)
// without any fees. Either name is accepted; if both are sent they must match.
function resolveBasicRent(price, basicRent) {
  const has = (v) => v !== undefined && v !== null && v !== "";
  if (has(price) && has(basicRent) && Number(price) !== Number(basicRent)) {
    return { error: "price and basicRent are the same field; send one, or send matching values" };
  }
  return { value: has(price) ? price : has(basicRent) ? basicRent : undefined };
}

// ─────────────────────────────────────────────
// POST /rental/post  — landlord adds a rental
// ─────────────────────────────────────────────
async function addRental(req, res) {
  try {
    const {
      title,
      description,
      propertyType,
      location,
      price: rawPrice,
      priceType,
      status,
      amenities,
      legalFee,
      cautionFee,
      brokeFee,
      mgtServiceCharge,
      inspectionFee,
      basicRent,
    } = req.body;
    const images = req.files?.images || [];

    // `basicRent` is another name for `price` (the rent per period, without fees).
    const priceInput = resolveBasicRent(rawPrice, basicRent);
    if (priceInput.error) {
      return res.status(400).json({ success: false, message: priceInput.error });
    }
    const price = priceInput.value;
    const videos = req.files?.videos || [];

    if (
      !title ||
      !description ||
      !propertyType ||
      !location ||
      !price ||
      !priceType ||
      !status ||
      !images
    ) {
      return res.status(400).json({
        success: false,
        message: "All fields are required, including images or videos",
      });
    }

    if (req.user.role !== "landlord") {
      return res
        .status(403)
        .json({ success: false, message: "Only landlords can add rentals" });
    }

    // Up to 15 images and up to 2 videos (same rules as shortlets)
    if (images.length > MAX_LISTING_IMAGES)
      return res
        .status(400)
        .json({ success: false, message: `Max ${MAX_LISTING_IMAGES} images allowed` });
    if (videos.length > MAX_LISTING_VIDEOS)
      return res
        .status(400)
        .json({ success: false, message: `Max ${MAX_LISTING_VIDEOS} videos allowed` });

    const parsedInspectionFee = parseInspectionFee(inspectionFee);
    if (parsedInspectionFee.error) {
      return res.status(400).json({ success: false, message: parsedInspectionFee.error });
    }

    const amenitiesData = normalizeAmenities(amenities);

    // Upload to Cloudinary BEFORE the transaction — Cloudinary is external,
    // not transactional. If the upload fails we never touch the DB.
    const uploadedImages = await Promise.all(
      images.map((img) =>
        uploadBufferToCloudinary(img.buffer, img.mimetype, "posts/images"),
      ),
    );
    const uploadedVideos = await Promise.all(
      videos.map(
        (vid) =>
          new Promise((resolve, reject) => {
            const stream = cloudinary.uploader.upload_stream(
              {
                folder: "posts/videos",
                resource_type: "video",
                public_id: uuidv4(),
              },
              (error, result) => {
                if (error) {
                  logger.error("Video upload error", { error: error.message });
                  reject(error);
                } else resolve(result);
              },
            );
            stream.end(vid.buffer);
          }),
      ),
    );

    // Single DB write
    const rental = await Rentals.create({
      title,
      description,
      propertyType,
      location,
      price,
      priceType,
      status,
      images: uploadedImages.map((i) => i.secure_url),
      videos: uploadedVideos.map((v) => v.secure_url),
      amenities: amenitiesData,
      legalFee: parseFloat(legalFee) || 0.0,
      cautionFee: parseFloat(cautionFee) || 0.0,
      brokeFee: parseFloat(brokeFee) || 0.0,
      mgtServiceCharge: parseFloat(mgtServiceCharge) || 0.0,
      inspectionFee: parsedInspectionFee.value,
      UserId: req.user.userId,
    });

    logger.info("Rental created", {
      rentalId: rental.id,
      userId: req.user.userId,
    });

    const landlord = await Users.findByPk(req.user.userId);
    await logAndEmailUser(
      req.user.userId,
      landlord?.email,
      "Rental Added",
      `Your rental "${title}" has been added successfully.`,
    );
    await notifySuperAdmins(
      `New rental posted by ${landlord?.full_name ?? req.user.userId}: ${title}`,
      "rental",
    );

    return res
      .status(201)
      .json({ success: true, message: "Rental property added successfully" });
  } catch (err) {
    logger.error("Error adding rental", {
      error: err.message,
      userId: req.user?.userId,
    });
    return res
      .status(500)
      .json({ success: false, message: "Error adding rental" });
  }
}

// ─────────────────────────────────────────────
// GET /rental/all
// ─────────────────────────────────────────────
async function seeAllRentals(req, res) {
  try {
    const { limit, offset } = req.query;
    const parsedLimit = limit ? parseInt(limit, 10) : null;
    const parsedOffset = offset ? parseInt(offset, 10) : null;

    const queryOptions = {
      attributes: [
        "id",
        "slug",
        "title",
        "description",
        "propertyType",
        "location",
        "price",
        "priceType",
        "legalFee",
        "cautionFee",
        "brokeFee",
        "mgtServiceCharge",
        "inspectionFee",
        "images",
        "amenities",
        "status",
        "UserId",
        "createdAt",
      ],
      include: [
        {
          model: Users,
          attributes: ["id", "full_name", "phone_no"],
          include: [{ model: Profile, attributes: ["image", "verified"] }],
        },
      ],
      order: [["createdAt", "DESC"]],
    };

    if (parsedLimit !== null) {
      queryOptions.limit = parsedLimit;
    }
    if (parsedOffset !== null) {
      queryOptions.offset = parsedOffset;
    }

    let result;
    if (parsedLimit !== null) {
      result = await Rentals.findAndCountAll(queryOptions);
    } else {
      const rows = await Rentals.findAll(queryOptions);
      result = { count: rows.length, rows };
    }

    const { count, rows } = result;

    if (count === 0) {
      return res
        .status(404)
        .json({ success: false, message: "No rentals found" });
    }

    return res.status(200).json({
      success: true,
      count,
      data: rows,
      message: "Rentals retrieved successfully",
    });
  } catch (error) {
    logger.error("Error fetching all rentals", { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /rental/get1/:id
// ─────────────────────────────────────────────
async function getRental(req, res) {
  try {
    const { id } = req.params;
    const query = {
      attributes: [
        "id",
        "slug",
        "title",
        "description",
        "propertyType",
        "location",
        "price",
        "priceType",
        "legalFee",
        "cautionFee",
        "brokeFee",
        "mgtServiceCharge",
        "inspectionFee",
        "images",
        "videos",
        "amenities",
        "status",
        "UserId",
        "createdAt",
        "updatedAt",
      ],
      include: [
        {
          model: Users,
          attributes: ["id", "full_name", "phone_no"],
          include: [{ model: Profile, attributes: ["image", "verified"] }],
        },
      ],
    };

    const isUUID =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        id,
      );
    const rental = isUUID
      ? await Rentals.findByPk(id, query)
      : await Rentals.findOne({ where: { slug: id }, ...query });

    if (!rental) {
      return res
        .status(404)
        .json({ success: false, message: "Rental not found" });
    }

    const rentalData = rental.toJSON();
    rentalData.basicRent = rentalData.price;
    return res.status(200).json({
      success: true,
      data: {
        ...rentalData,
        images: rentalData.images || [],
        videos: rentalData.videos || [],
        amenities: rentalData.amenities || [],
        landlord: rentalData.User || { full_name: "User" },
      },
      message: "Rental retrieved successfully",
    });
  } catch (error) {
    logger.error("Error fetching rental", { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// PUT /rental/update/:id
// ─────────────────────────────────────────────
async function updateRental(req, res) {
  try {
    const { id } = req.params;
    const {
      title,
      description,
      propertyType,
      location,
      price: rawPrice,
      priceType,
      images,
      videos,
      status,
      amenities,
      legalFee,
      cautionFee,
      brokeFee,
      mgtServiceCharge,
      inspectionFee,
      basicRent,
    } = req.body;

    const priceInput = resolveBasicRent(rawPrice, basicRent);
    if (priceInput.error) {
      return res.status(400).json({ success: false, message: priceInput.error });
    }
    const price = priceInput.value;

    const rental = await findRentalByIdOrSlug(id);
    if (!rental) {
      return res
        .status(404)
        .json({ success: false, message: "Rental not found" });
    }
    if (rental.UserId !== req.user.userId || req.user.role !== "landlord") {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to update this rental",
      });
    }

    let nextInspectionFee = rental.inspectionFee;
    if (inspectionFee !== undefined) {
      const parsed = parseInspectionFee(inspectionFee);
      if (parsed.error) {
        return res.status(400).json({ success: false, message: parsed.error });
      }
      nextInspectionFee = parsed.value;
    }

    const amenitiesData =
      amenities === undefined
        ? normalizeAmenities(rental.amenities || [])
        : normalizeAmenities(amenities);

    // Same caps as posting: up to 15 images and up to 2 videos
    if (Array.isArray(images) && images.length > MAX_LISTING_IMAGES)
      return res.status(400).json({ success: false, message: `Max ${MAX_LISTING_IMAGES} images allowed` });
    if (Array.isArray(videos) && videos.length > MAX_LISTING_VIDEOS)
      return res.status(400).json({ success: false, message: `Max ${MAX_LISTING_VIDEOS} videos allowed` });

    // Single record update — no transaction needed
    await rental.update({
      title: title || rental.title,
      description: description || rental.description,
      propertyType: propertyType || rental.propertyType,
      location: location || rental.location,
      price: price || rental.price,
      priceType: priceType || rental.priceType,
      legalFee: legalFee !== undefined ? parseFloat(legalFee) : rental.legalFee,
      cautionFee:
        cautionFee !== undefined ? parseFloat(cautionFee) : rental.cautionFee,
      brokeFee: brokeFee !== undefined ? parseFloat(brokeFee) : rental.brokeFee,
      mgtServiceCharge:
        mgtServiceCharge !== undefined
          ? parseFloat(mgtServiceCharge)
          : rental.mgtServiceCharge,
      inspectionFee: nextInspectionFee,
      images: images || rental.images,
      videos: videos || rental.videos,
      status: status || rental.status,
      amenities: amenitiesData,
    });

    const updatedRental = await Rentals.findByPk(rental.id, {
      include: [{ model: Users, attributes: ["id", "full_name", "email"] }],
    });

    logger.info("Rental updated", { rentalId: rental.id, userId: req.user.userId });

    if (updatedRental.User) {
      await logAndEmailUser(
        req.user.userId,
        updatedRental.User.email,
        "Rental Updated",
        `Your rental "${updatedRental.title}" has been updated.`,
      );
    }
    await notifySuperAdmins(
      `Rental "${updatedRental.title}" was updated by ${updatedRental.User?.full_name ?? req.user.userId}`,
      "rental",
    );

    return res.status(200).json({
      success: true,
      data: updatedRental,
      message: "Rental updated successfully",
    });
  } catch (error) {
    logger.error("Error updating rental", {
      error: error.message,
      userId: req.user?.userId,
    });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// DELETE /rental/delete/:id
// Wraps destroy + notification in a transaction so if the
// notification DB write fails the rental is NOT deleted.
// ─────────────────────────────────────────────
async function deleteRental(req, res) {
  try {
    const { id } = req.params;
    const requesterId = req.user.userId;

    const rental = await findRentalByIdOrSlug(id);
    if (!rental) {
      return res
        .status(404)
        .json({ success: false, message: "Rental not found" });
    }

    // Owner (landlord) or a super admin may delete
    const isOwner = rental.UserId === requesterId && req.user.role === 'landlord';
    let isAdmin = req.adminUser?.is_superadmin === true;
    if (!isOwner && !isAdmin) {
      const requester = await Users.findByPk(requesterId, { attributes: ['id', 'is_superadmin'] });
      isAdmin = requester?.is_superadmin === true;
    }
    if (!isOwner && !isAdmin) {
      return res.status(403).json({ success: false, message: "You are not authorized to delete this rental" });
    }

    const rentalTitle = rental.title;
    const ownerId = rental.UserId;

    await withTransaction(async (t) => {
      await rental.destroy({ transaction: t });
    }, { context: 'deleteRental', rentalId: rental.id, userId: requesterId, byAdmin: !isOwner });

    logger.info('Rental deleted', { rentalId: rental.id, title: rentalTitle, ownerId, deletedBy: requesterId, byAdmin: !isOwner });

    // Non-critical side-effects — always notify the actual owner
    const owner = await Users.findByPk(ownerId, { attributes: ['id', 'email', 'full_name'] });
    if (isOwner) {
      await logAndEmailUser(ownerId, owner?.email, "Rental Deleted", `Your rental "${rentalTitle}" has been deleted.`);
      await notifySuperAdmins(`Rental "${rentalTitle}" was deleted by ${owner?.full_name ?? ownerId}`, "rental");
    } else {
      await logAndEmailUser(ownerId, owner?.email, "Rental Removed", `Your rental "${rentalTitle}" was removed by an administrator.`);
      await notifySuperAdmins(`Rental "${rentalTitle}" (owner: ${owner?.full_name ?? ownerId}) was deleted by an admin`, "rental");
    }

    return res
      .status(200)
      .json({ success: true, message: "Rental deleted successfully" });
  } catch (error) {
    logger.error('Error deleting rental', { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /rental/search
// ─────────────────────────────────────────────
async function searchRentals(req, res) {
  try {
    const { location } = req.query;
    if (!location)
      return res.status(400).json({
        success: false,
        message: "Search location query parameter is required.",
      });

    const rentals = await Rentals.findAll({
      where: { location: { [Op.iLike]: `%${location}%` } },
      attributes: [
        "id",
        "slug",
        "title",
        "description",
        "propertyType",
        "location",
        "price",
        "priceType",
        "legalFee",
        "cautionFee",
        "brokeFee",
        "mgtServiceCharge",
        "inspectionFee",
        "images",
        "status",
        "UserId",
        "createdAt",
      ],
      include: [
        {
          model: Users,
          attributes: ["id", "full_name", "phone_no"],
          include: [{ model: Profile, attributes: ["image", "verified"] }],
        },
      ],
      order: [["createdAt", "DESC"]],
    });

    let likedRentalIds = new Set();
    if (req.user && req.user.userId) {
      const userLikes = await Progress.findAll({
        where: { user_id: req.user.userId, liked: true },
        attributes: ["rental_id"],
      });
      likedRentalIds = new Set(userLikes.map((like) => like.rental_id));
    }

    const rentalsWithLiked = rentals.map((rental) => {
      const rentalData = rental.toJSON();
      return {
        ...rentalData,
        liked: likedRentalIds.has(rental.id),
        images: rentalData.images || [],
        videos: rentalData.videos || [],
        amenities: rentalData.amenities || [],
      };
    });

    return res.status(200).json({
      success: true,
      message: "Rentals fetched successfully",
      data: rentalsWithLiked,
    });
  } catch (error) {
    logger.error("Search rentals error", { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /rental/recent  — most recent rentals (public)
// ─────────────────────────────────────────────
async function seeRecentRentals(req, res) {
  try {
    const { limit } = req.query;
    const parsedLimit = limit ? parseInt(limit, 10) : 10;

    const rentals = await Rentals.findAll({
      attributes: [
        "id",
        "slug",
        "title",
        "description",
        "propertyType",
        "location",
        "price",
        "priceType",
        "legalFee",
        "cautionFee",
        "brokeFee",
        "mgtServiceCharge",
        "inspectionFee",
        "images",
        "status",
        "UserId",
        "createdAt",
      ],
      include: [
        {
          model: Users,
          attributes: ["id", "full_name", "phone_no"],
          include: [{ model: Profile, attributes: ["image", "verified"] }],
        },
      ],
      order: [["createdAt", "DESC"]],
      limit: parsedLimit,
    });

    return res.status(200).json({
      success: true,
      data: rentals,
      message: "Recent rentals retrieved successfully",
    });
  } catch (error) {
    logger.error("Error fetching recent rentals", { error: error.message });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// ─────────────────────────────────────────────
// GET /rental/recommended  — recommended rentals for the user
// ─────────────────────────────────────────────
async function seeRecommendedRentals(req, res) {
  try {
    const userId = req.user.userId;
    const { limit } = req.query;
    const parsedLimit = limit ? parseInt(limit, 10) : 10;

    // 1. Fetch user to get their state or location
    const user = await Users.findByPk(userId, {
      include: [{ model: Profile, attributes: ["location"] }],
    });

    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    // Determine the search location: prefer user state, fallback to profile location, then Nigeria
    const state = user.state;
    const profileLocation = user.Profile?.location;
    const searchLocation =
      state ||
      (profileLocation ? profileLocation.split(",")[0] : null) ||
      "Nigeria";

    // 2. Fetch all rentals matching this location (case-insensitive)
    const rentals = await Rentals.findAll({
      where: {
        location: { [Op.iLike]: `%${searchLocation.trim()}%` },
      },
      attributes: [
        "id",
        "slug",
        "title",
        "description",
        "propertyType",
        "location",
        "price",
        "priceType",
        "legalFee",
        "cautionFee",
        "brokeFee",
        "mgtServiceCharge",
        "inspectionFee",
        "images",
        "status",
        "UserId",
        "createdAt",
      ],
      include: [
        {
          model: Users,
          attributes: ["id", "full_name", "phone_no"],
          include: [{ model: Profile, attributes: ["image", "verified"] }],
        },
      ],
      order: [["createdAt", "DESC"]],
      limit: parsedLimit,
    });

    // Determine liked status
    const userLikes = await Progress.findAll({
      where: { user_id: userId, liked: true },
      attributes: ["rental_id"],
    });
    const likedRentalIds = new Set(userLikes.map((like) => like.rental_id));

    const rentalsWithLiked = rentals.map((rental) => {
      const rentalData = rental.toJSON();
      return {
        ...rentalData,
        liked: likedRentalIds.has(rental.id),
        images: rentalData.images || [],
        videos: rentalData.videos || [],
        amenities: rentalData.amenities || [],
      };
    });

    return res.status(200).json({
      success: true,
      data: rentalsWithLiked,
      message: `Recommended rentals in ${searchLocation} retrieved successfully`,
    });
  } catch (error) {
    logger.error("Recommended rentals error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error retrieving recommendations",
    });
  }
}

// ═══════════════════════════════════════
// RENTED PROPERTY DETAILS (landlord dashboard)
// ═══════════════════════════════════════

const RENTED_PROPERTY_ATTRIBUTES = [
  "id", "slug", "title", "description", "propertyType", "location", "price",
  "priceType", "legalFee", "cautionFee", "brokeFee", "mgtServiceCharge",
  "images", "amenities", "status", "UserId", "createdAt", "updatedAt",
];

function presentPayment(tx) {
  const meta = tx.meta || {};
  return {
    id: tx.id,
    reference: tx.tx_ref,
    paymentKind: meta.payment_kind ?? "initial",
    amountPaid: Number(tx.amount),
    landlordShare: meta.landlordShare ?? null,
    platformShare: meta.platformShare ?? null,
    paymentStatus: tx.status === "success" ? "paid" : tx.status,
    paymentMethod: "wallet",
    paidAt: tx.createdAt,
  };
}

async function buildRentedPropertyDetails(rental) {
  const tenancy = await Tenancies.findOne({
    where: { rental_id: rental.id, status: "active" },
    order: [["createdAt", "DESC"]],
  });

  const tenant = tenancy
    ? await Users.findByPk(tenancy.tenant_id, {
        attributes: ["id", "full_name", "email", "phone_no", "address", "state", "country"],
        include: [{ model: Profile, attributes: ["image", "phone", "verified"] }],
      })
    : null;

  // The tenant's rent payments for this tenancy (initial + renewals), newest first.
  const paymentRows = tenancy
    ? await WalletTransactions.findAll({
        where: { type: "house rent", role: "payer", status: "success", "meta.tenancy_id": tenancy.id },
        order: [["createdAt", "DESC"]],
      })
    : [];
  const payments = paymentRows.map(presentPayment);

  const property = rental.toJSON();
  delete property.UserId;
  property.basicRent = property.price;
  property.totalInitialPayment = initialBreakdown(rental).total;

  return {
    property,
    tenant: tenant
      ? {
          id: tenant.id,
          fullName: tenant.full_name,
          email: tenant.email,
          phone: tenant.phone_no || tenant.Profile?.phone || null,
          address: tenant.address,
          state: tenant.state,
          country: tenant.country,
          image: tenant.Profile?.image ?? null,
          verified: tenant.Profile?.verified ?? false,
        }
      : null,
    tenancy: {
      id: tenancy?.id ?? null,
      status: tenancyDisplayStatus(tenancy),
      startDate: tenancy?.start_date ?? null,
      endDate: tenancy?.end_date ?? null,
      priceType: rental.priceType,
      // Each renewal charges only this amount (the basic rent).
      renewalAmount: Number(rental.price) || 0,
    },
    // Latest payment (initial or renewal); full list in `payments`.
    transaction: payments[0] ?? null,
    payments,
  };
}

async function canViewRental(rental, userId) {
  if (rental.UserId === userId) return true;
  const requester = await Users.findByPk(userId, { attributes: ["id", "is_superadmin"] });
  return requester?.is_superadmin === true;
}

// GET /rental/rented/:id — one rented property + its tenant and payment (id or slug)
async function getRentedPropertyDetails(req, res) {
  try {
    const { id } = req.params;
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    const query = { attributes: RENTED_PROPERTY_ATTRIBUTES };
    const rental = isUUID
      ? await Rentals.findByPk(id, query)
      : await Rentals.findOne({ where: { slug: id }, ...query });

    if (!rental) {
      return res.status(404).json({ success: false, message: "Rental not found" });
    }
    if (!(await canViewRental(rental, req.user.userId))) {
      return res.status(403).json({ success: false, message: "You can only view tenancy details for your own properties" });
    }
    if (rental.status !== "rented") {
      return res.status(400).json({ success: false, code: "NOT_RENTED", message: "This property has not been rented yet" });
    }

    const data = await buildRentedPropertyDetails(rental);
    return res.status(200).json({ success: true, message: "Rented property details retrieved successfully", data });
  } catch (error) {
    logger.error("Error fetching rented property details", { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

// GET /rental/rented — all of the landlord's rented properties with tenancy details
async function getMyRentedProperties(req, res) {
  try {
    const rentals = await Rentals.findAll({
      where: { UserId: req.user.userId, status: "rented" },
      attributes: RENTED_PROPERTY_ATTRIBUTES,
      order: [["updatedAt", "DESC"]],
    });
    const data = await Promise.all(rentals.map(buildRentedPropertyDetails));
    return res.status(200).json({ success: true, message: "Rented properties retrieved successfully", count: data.length, data });
  } catch (error) {
    logger.error("Error fetching rented properties", { error: error.message, userId: req.user?.userId });
    return res.status(500).json({ success: false, message: "Server error" });
  }
}

module.exports = {
  addRental,
  seeAllRentals,
  getRental,
  updateRental,
  deleteRental,
  searchRentals,
  seeRecentRentals,
  seeRecommendedRentals,
  getRentedPropertyDetails,
  getMyRentedProperties,
};
