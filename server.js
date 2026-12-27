require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { ObjectId } = require("mongodb");
const crypto = require("crypto");
const multer = require("multer");
const {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} = require("@aws-sdk/client-s3");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const authenticateToken = require("./middleware/auth");
const requireSeller = authenticateToken.requireSeller;
const Redis = require("ioredis");
const { createAuthRateLimit } = require("./middleware/auth-rate-limit");
const { createImportAuth, isValidImportWebhookSecret } = require("./middleware/import-auth");
const { createOrderRateLimit } = require("./middleware/order-rate-limit");
const { createMongoClient, pingMongo } = require("./config/mongodb");
const { ensureBucketExists, getObjectStorage } = require("./config/object-storage");
const {
  detectImageType,
  ensureSupplierSkuIndex,
  imageHostAllowlist,
  importProducts,
  publicProductDocument,
} = require("./product-import");
const {
  buildEditableProductFields,
  ProductUpdateError,
} = require("./product-update");
const {
  OrderValidationError,
  cancelOrderAndRestoreStock,
  createCodOrder,
  customerSafeOrder,
  normalizeCartItems,
  parseDeliveryFeeCents,
  quoteCodOrder,
  recoverPendingCancellations,
  recoverPendingOrders,
} = require("./order-service");
const {
  createRegistrationHandler,
  verifyPassword,
} = require("./inscription");
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", process.env.TRUST_PROXY === "1" ? 1 : false);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "https://cdn.tailwindcss.com"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://cdn.tailwindcss.com"],
      imgSrc: ["'self'", "data:", "blob:"],
      connectSrc: ["'self'"],
      fontSrc: ["'self'", "data:"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
    },
  },
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: false,
  referrerPolicy: { policy: "strict-origin-when-cross-origin" },
}));
app.use(cookieParser());
app.use(express.json({ limit: "64kb" }));
app.use(express.static("public"));

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter(req, file, callback) {
    const allowedTypes = ["image/jpeg", "image/png", "image/webp"];
    if (!allowedTypes.includes(file.mimetype)) {
      return callback(new Error("Format refusé. Utilisez JPG, PNG ou WEBP."));
    }
    return callback(null, true);
  },
});

function parseProductImage(req, res, next) {
  imageUpload.single("image")(req, res, (error) => {
    if (error) {
      const message = error instanceof multer.MulterError
        ? error.code === "LIMIT_FILE_SIZE"
          ? "L'image ne doit pas dépasser 5 Mo."
          : "Le fichier image est invalide."
        : error.message;
      return res.status(400).json({ message });
    }
    next();
  });
}

const mongoClient = createMongoClient();
const redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL) : null;
const authRateLimit = createAuthRateLimit(redis);
const orderRateLimit = createOrderRateLimit(redis);
const requireImportAccess = createImportAuth();

function optionalAuthenticateToken(req, res, next) {
  if (!req.cookies || !req.cookies.bahja_access) return next();
  return authenticateToken(req, res, next);
}

function requireSameOriginForMutations(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    return next();
  }

  const isImportEndpoint =
    req.method === "POST" &&
    (req.path === "/admin/products/import-trending" ||
      req.path === "/admin/products/import-trending/upload");
  if (isImportEndpoint && isValidImportWebhookSecret(req)) return next();

  const origin = req.get("origin");
  if (!origin) {
    if (isImportEndpoint) {
      return res.status(403).json({ message: "Une origine valide ou un secret webhook est requis." });
    }
    return next();
  }

  try {
    const originUrl = new URL(origin);
    if (
      !["http:", "https:"].includes(originUrl.protocol) ||
      originUrl.origin !== `${req.protocol}://${req.get("host")}`
    ) {
      return res.status(403).json({ message: "Origine de requête refusée." });
    }
  } catch (error) {
    return res.status(403).json({ message: "Origine de requête invalide." });
  }

  return next();
}

app.use("/api", requireSameOriginForMutations);

function accessCookieOptions(req) {
  return {
    httpOnly: true,
    secure: req.secure || process.env.COOKIE_SECURE === "true",
    sameSite: "strict",
    path: "/",
    maxAge: 60 * 60 * 1000,
  };
}

app.get("/health", async (req, res) => {
  const checks = { mongo: "down", redis: "down" };

  try {
    await pingMongo(mongoClient);
    checks.mongo = "up";
  } catch (error) {
    return res.status(503).json({ status: "degraded", checks });
  }

  if (!redis) {
    checks.redis = "disabled";
  } else {
    try {
      await redis.ping();
      checks.redis = "up";
    } catch (error) {
      return res.status(503).json({ status: "degraded", checks });
    }
  }

  return res.json({ status: "ok", checks });
});

async function startServer() {
  if (
    !process.env.JWT_SECRET ||
    Buffer.byteLength(process.env.JWT_SECRET) < 32 ||
    process.env.JWT_SECRET.includes("replace-with")
  ) {
    throw new Error("JWT_SECRET must be set to at least 32 bytes");
  }
  if (process.env.NODE_ENV === "production" && !redis) {
    throw new Error("REDIS_URL is required in production for authentication rate limiting");
  }

  await mongoClient.connect();
  const database = mongoClient.db(process.env.MONGO_DATABASE || "app");
  const users = database.collection(process.env.MONGO_COLLECTION || "users");
  const products = database.collection("products");
  const orders = database.collection("commendes");
  const deliveryFeeCents = parseDeliveryFeeCents();
  const deliveryEstimate = process.env.DELIVERY_ESTIMATE || "2–5 jours ouvrables";
  await users.createIndex({ email: 1 }, { unique: true });
  await ensureSupplierSkuIndex(products);
  const duplicateOrderKeys = await orders.aggregate([
    { $match: { idempotencyKey: { $type: "string" } } },
    { $group: { _id: "$idempotencyKey", count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 1 },
  ]).toArray();
  if (duplicateOrderKeys.length) {
    throw new Error("Des clés de commande sont déjà en double; résolvez-les avant de créer l'index.");
  }
  await orders.createIndex(
    { idempotencyKey: 1 },
    {
      name: "unique_order_idempotency_key",
      unique: true,
      partialFilterExpression: { idempotencyKey: { $type: "string" } },
    },
  );
  await recoverPendingOrders(orders, products);
  await recoverPendingCancellations(orders, products);

  app.post("/api/register", authRateLimit, createRegistrationHandler(users));
  app.post(
    "/api/admin/products",
    authenticateToken,
    requireSeller,
    parseProductImage,
    async (req, res) => {
    const {
      name,
      categoryId,
      description = "",
      price,
      discountPrice,
      stock,
      status = "active",
    } = req.body;

    const parsedPrice = Number(price);
    const parsedStock = Number(stock);
    const parsedDiscountPrice =
      discountPrice === "" || discountPrice === undefined || discountPrice === null
        ? null
        : Number(discountPrice);

    if (typeof name !== "string" || !name.trim() || name.trim().length > 120) {
      return res.status(400).json({ message: "Le nom du produit est requis (120 caractères maximum)." });
    }
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      return res.status(400).json({ message: "Le prix doit être un nombre positif ou nul." });
    }
    if (!Number.isInteger(parsedStock) || parsedStock < 0) {
      return res.status(400).json({ message: "Le stock doit être un entier positif ou nul." });
    }
    if (
      parsedDiscountPrice !== null &&
      (!Number.isFinite(parsedDiscountPrice) ||
        parsedDiscountPrice < 0 ||
        parsedDiscountPrice > parsedPrice)
    ) {
      return res.status(400).json({ message: "Le prix remisé doit être compris entre 0 et le prix normal." });
    }
    if (typeof description !== "string" || description.length > 5000) {
      return res.status(400).json({ message: "La description ne doit pas dépasser 5000 caractères." });
    }
    if (!req.file) {
      return res.status(400).json({ message: "Importez une image pour ce produit." });
    }
    const detectedImage = detectImageType(req.file.buffer);
    if (!detectedImage) {
      return res.status(400).json({ message: "Le contenu du fichier n'est pas une image JPG, PNG ou WEBP valide." });
    }
    if (!getObjectStorage()) {
      return res.status(503).json({ message: "Le stockage d'images n'est pas configuré. Configurez MinIO ou un stockage S3." });
    }
    let parsedImageUrl = "";
    if (status !== "active" && status !== "draft") {
      return res.status(400).json({ message: "Le statut doit être active ou draft." });
    }
    if (categoryId !== undefined && categoryId !== "" && typeof categoryId !== "string") {
      return res.status(400).json({ message: "La catégorie est invalide." });
    }

    const slug = name
      .trim()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");

    try {
      const baseSlug = slug || "produit";
      let uniqueSlug = baseSlug;
      let suffix = 2;
      while (await products.findOne({ slug: uniqueSlug }, { projection: { _id: 1 } })) {
        uniqueSlug = `${baseSlug}-${suffix++}`;
      }

      let uploadedKey;
      if (detectedImage) {
        const storage = getObjectStorage();
        uploadedKey = `${crypto.randomUUID()}.${detectedImage.extension}`;
        await ensureBucketExists(storage);
        await storage.client.send(new PutObjectCommand({
          Bucket: storage.bucket,
          Key: uploadedKey,
          Body: req.file.buffer,
          ContentLength: req.file.size,
          ContentType: detectedImage.contentType,
          CacheControl: "public, max-age=31536000, immutable",
        }));
        parsedImageUrl = `/api/product-images/${uploadedKey}`;
      }

      const product = {
        sellerId: new ObjectId(req.user.id),
        sourceType: "own",
        categoryId: categoryId ? categoryId.trim() : null,
        name: name.trim(),
        slug: uniqueSlug,
        description: description.trim(),
        price: parsedPrice,
        discountPrice: parsedDiscountPrice,
        stock: parsedStock,
        imageUrl: parsedImageUrl,
        status,
        createdAt: new Date(),
      };
      let result;
      try {
        result = await products.insertOne(product);
      } catch (error) {
        if (uploadedKey) {
          const storage = getObjectStorage();
          await storage.client.send(new DeleteObjectCommand({
            Bucket: storage.bucket,
            Key: uploadedKey,
          }));
        }
        throw error;
      }

      return res.status(201).json({
        message: status === "active" ? "Produit ajouté à la boutique." : "Brouillon enregistré.",
        product: { ...product, _id: result.insertedId },
      });
    } catch (error) {
      console.error("Erreur ajout produit:", error);
      const unavailable = error.name === "ECONNREFUSED" ||
        error.code === "ECONNREFUSED" ||
        error.$metadata?.httpStatusCode >= 500;
      return res.status(unavailable ? 503 : 500).json({
        message: unavailable
          ? "Stockage d'images indisponible. Vérifiez que MinIO/S3 est démarré."
          : "Impossible d'enregistrer le produit.",
      });
    }
  });
  app.patch(
    "/api/admin/products/:id",
    authenticateToken,
    requireSeller,
    parseProductImage,
    async (req, res) => {
      if (!ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ message: "Identifiant produit invalide." });
      }

      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? req.body
        : {};
      let product;
      let updates;
      try {
        product = await products.findOne({ _id: new ObjectId(req.params.id) });
        if (!product) return res.status(404).json({ message: "Produit introuvable." });
        updates = buildEditableProductFields(body, product);
      } catch (error) {
        if (error instanceof ProductUpdateError) {
          return res.status(error.statusCode).json({ message: error.message });
        }
        console.error("Erreur lecture produit vendeur:", error);
        return res.status(500).json({ message: "Impossible de charger le produit." });
      }

      let detectedImage = null;
      let storage = null;
      if (req.file) {
        detectedImage = detectImageType(req.file.buffer);
        if (!detectedImage) {
          return res.status(400).json({ message: "Le contenu du fichier n'est pas une image JPG, PNG ou WEBP valide." });
        }
        storage = getObjectStorage();
        if (!storage) {
          return res.status(503).json({ message: "Le stockage d'images n'est pas configuré." });
        }
      }

      if (updates.name && updates.name !== (product.name || product.title)) {
        const baseSlug = updates.name
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || "produit";
        let uniqueSlug = baseSlug;
        let suffix = 2;
        while (await products.findOne(
          { slug: uniqueSlug, _id: { $ne: product._id } },
          { projection: { _id: 1 } },
        )) {
          uniqueSlug = `${baseSlug}-${suffix++}`;
        }
        updates.slug = uniqueSlug;
      }

      let uploadedKey;
      try {
        if (req.file && detectedImage && storage) {
          uploadedKey = `${crypto.randomUUID()}.${detectedImage.extension}`;
          await ensureBucketExists(storage);
          await storage.client.send(new PutObjectCommand({
            Bucket: storage.bucket,
            Key: uploadedKey,
            Body: req.file.buffer,
            ContentLength: req.file.size,
            ContentType: detectedImage.contentType,
            CacheControl: "public, max-age=31536000, immutable",
          }));
          updates.imageUrl = `/api/product-images/${uploadedKey}`;
        }

        if (product.status === "active" && !updates.imageUrl && !product.imageUrl) {
          return res.status(400).json({ message: "Un produit actif doit conserver une image." });
        }

        const result = await products.updateOne(
          { _id: product._id },
          { $set: { ...updates, updatedAt: new Date() } },
        );
        if (result.matchedCount !== 1) {
          if (uploadedKey && storage) {
            await storage.client.send(new DeleteObjectCommand({
              Bucket: storage.bucket,
              Key: uploadedKey,
            }));
          }
          return res.status(404).json({ message: "Produit introuvable." });
        }
      } catch (error) {
        if (uploadedKey && storage) {
          try {
            await storage.client.send(new DeleteObjectCommand({
              Bucket: storage.bucket,
              Key: uploadedKey,
            }));
          } catch (cleanupError) {
            console.error("Erreur nettoyage de la nouvelle image produit:", cleanupError);
          }
        }
        console.error("Erreur modification produit:", error);
        const unavailable = error.name === "ECONNREFUSED" ||
          error.code === "ECONNREFUSED" ||
          error.$metadata?.httpStatusCode >= 500;
        return res.status(unavailable ? 503 : 500).json({
          message: unavailable
            ? "Stockage d'images indisponible. Vérifiez que le service S3 est démarré."
            : "Impossible de modifier le produit.",
        });
      }

      try {
        const updatedProduct = await products.findOne({ _id: product._id });
        if (!updatedProduct) return res.status(404).json({ message: "Produit introuvable." });
        return res.json({ message: "Produit modifié.", product: updatedProduct });
      } catch (error) {
        console.error("Erreur relecture produit modifié:", error);
        return res.status(500).json({ message: "Le produit a été modifié, mais sa relecture a échoué." });
      }
    },
  );
  app.post(
    "/api/admin/products/import-trending",
    requireImportAccess,
    async (req, res) => {
      if (!Array.isArray(req.body)) {
        return res.status(400).json({ message: "Le corps doit être un tableau JSON de produits." });
      }

      try {
        const results = await importProducts({
          products,
          items: req.body,
          draftRequested: req.query.draft === "true",
          storage: getObjectStorage(),
          ensureBucketExists,
          redis,
          allowlist: imageHostAllowlist(),
        });
        const failed = results.filter((result) => !result.success).length;
        return res.status(failed === results.length ? 422 : failed ? 207 : 200).json({
          imported: results.length - failed,
          failed,
          results,
        });
      } catch (error) {
        return res.status(400).json({ message: error.message || "Import impossible." });
      }
    },
  );
  app.post(
    "/api/admin/products/import-trending/upload",
    requireImportAccess,
    parseProductImage,
    async (req, res) => {
      let item;
      try {
        item = JSON.parse(req.body.product || "");
      } catch {
        return res.status(400).json({ message: "Le produit envoyé est invalide." });
      }
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return res.status(400).json({ message: "Le produit envoyé doit être un objet JSON." });
      }

      try {
        const sku = typeof item.sku === "string" ? item.sku.trim().toUpperCase() : "";
        const results = await importProducts({
          products,
          items: [item],
          draftRequested: req.query.draft === "true",
          storage: getObjectStorage(),
          ensureBucketExists,
          redis,
          allowlist: imageHostAllowlist(),
          seedImages: req.file && sku ? new Map([[sku, req.file.buffer]]) : new Map(),
        });
        const result = results[0];
        return res.status(result.success ? 201 : 422).json(result);
      } catch (error) {
        return res.status(400).json({ message: error.message || "Import impossible." });
      }
    },
  );
  app.get("/api/product-images/:key", async (req, res) => {
    if (!/^[0-9a-f-]{36}\.(jpg|png|webp)$/i.test(req.params.key)) {
      return res.status(400).json({ message: "Clé d'image invalide." });
    }

    const storage = getObjectStorage();
    if (!storage) {
      return res.status(503).json({ message: "Le stockage d'images n'est pas configuré." });
    }

    try {
      const object = await storage.client.send(new GetObjectCommand({
        Bucket: storage.bucket,
        Key: req.params.key,
      }));
      res.set("Content-Type", object.ContentType || "application/octet-stream");
      res.set("Cache-Control", object.CacheControl || "public, max-age=86400");
      object.Body.on("error", (error) => {
        console.error("Erreur de lecture image:", error);
        res.destroy(error);
      });
      return object.Body.pipe(res);
    } catch (error) {
      if (error.name === "NoSuchKey" || error.$metadata?.httpStatusCode === 404) {
        return res.status(404).json({ message: "Image introuvable." });
      }
      console.error("Erreur de lecture stockage image:", error);
      return res.status(503).json({ message: "Stockage d'images indisponible." });
    }
  });
  app.get("/api/admin/products", authenticateToken, requireSeller, async (req, res) => {
    try {
      const items = await products
        .find({})
        .sort({ createdAt: -1 })
        .limit(100)
        .toArray();
      return res.json({ products: items });
    } catch (error) {
      console.error("Erreur chargement produits vendeur:", error);
      return res.status(500).json({ message: "Impossible de charger les produits." });
    }
  });
  app.patch("/api/admin/products/:id/status", authenticateToken, requireSeller, async (req, res) => {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Identifiant produit invalide." });
    }
    const { status } = req.body || {};
    if (!["active", "draft"].includes(status)) {
      return res.status(400).json({ message: "Le statut doit être active ou draft." });
    }
    try {
      const product = await products.findOne({ _id: new ObjectId(req.params.id) });
      if (!product) return res.status(404).json({ message: "Produit introuvable." });
      if (
        status === "active" &&
        (!product.imageUrl ||
          !Number.isFinite(Number(product.price)) ||
          Number(product.price) <= 0 ||
          !Number.isSafeInteger(product.stock) ||
          product.stock < 0 ||
          (product.sourceType === "supplier" &&
            (!Number.isFinite(Number(product.costPrice)) || Number(product.costPrice) <= 0))
        )
      ) {
        return res.status(400).json({ message: "Ajoutez une image, un prix, un coût fournisseur et un stock valide avant publication." });
      }
      await products.updateOne(
        { _id: product._id },
        { $set: { status, updatedAt: new Date() } },
      );
      return res.json({ message: status === "active" ? "Produit publié." : "Produit masqué." });
    } catch (error) {
      console.error("Erreur statut produit:", error);
      return res.status(500).json({ message: "Impossible de modifier le statut du produit." });
    }
  });
  app.get("/api/admin/stats", authenticateToken, requireSeller, async (req, res) => {
      try {
        const [activeProducts, usersCount, codOrderCount, completedOrders, recentOrders] = await Promise.all([
          products.countDocuments({ status: "active" }),
          users.countDocuments({ role: "customer" }),
          orders.countDocuments({
            paymentMethod: "cod",
            $or: [{ checkoutState: "committed" }, { checkoutState: { $exists: false } }],
          }),
          orders.find({
            status: "delivered",
            paymentStatus: "paid",
            $or: [{ checkoutState: "committed" }, { checkoutState: { $exists: false } }],
          }).toArray(),
          orders.find({
            $or: [{ checkoutState: "committed" }, { checkoutState: { $exists: false } }],
          }).sort({ createdAt: -1 }).limit(8).toArray(),
        ]);
        const totalRevenue = completedOrders.reduce(
          (sum, order) => sum + Math.round(Number(order.totalAmount || 0) * 100),
          0,
        ) / 100;
        const estimatedProfit = completedOrders.reduce(
          (sum, order) => sum + (order.items || []).reduce(
            (itemSum, item) => itemSum + Math.round(Number(item.estimatedProfit || 0) * 100),
            0,
          ),
          0,
        ) / 100;

        return res.json({
          activeProducts,
          customers: usersCount,
          totalCodOrders: codOrderCount,
          totalRevenue,
          estimatedProfit,
          recentOrders,
        });
      } catch (error) {
        console.error("Erreur statistiques:", error);
        return res.status(500).json({ message: "Impossible de charger les statistiques." });
      }
  });
  app.get("/api/admin/orders", authenticateToken, requireSeller, async (req, res) => {
    try {
      const recentOrders = await orders.find({
        $or: [{ checkoutState: "committed" }, { checkoutState: { $exists: false } }],
      }).sort({ createdAt: -1 }).limit(100).toArray();
      return res.json({ orders: recentOrders });
    } catch (error) {
      console.error("Erreur chargement commandes vendeur:", error);
      return res.status(500).json({ message: "Impossible de charger les commandes." });
    }
  });
  app.patch("/api/admin/orders/:id", authenticateToken, requireSeller, async (req, res) => {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Identifiant commande invalide." });
    }
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? req.body
      : {};
    const allowedStatuses = ["pending", "confirmed", "shipped", "delivered", "cancelled"];
    if (
      (body.status !== undefined && !allowedStatuses.includes(body.status)) ||
      (body.paymentStatus !== undefined && !["unpaid", "paid"].includes(body.paymentStatus)) ||
      (body.status === undefined && body.paymentStatus === undefined)
    ) {
      return res.status(400).json({ message: "Statut de commande ou de paiement invalide." });
    }
    try {
      const orderId = new ObjectId(req.params.id);
      let order = await orders.findOne({
        _id: orderId,
        $or: [{ checkoutState: "committed" }, { checkoutState: { $exists: false } }],
      });
      if (!order) return res.status(404).json({ message: "Commande introuvable." });
      if (order.status === "cancelled" && body.status && body.status !== "cancelled") {
        return res.status(409).json({ message: "Une commande annulée ne peut pas être réactivée." });
      }

      if (body.status === "cancelled" && order.status !== "cancelled") {
        order = await cancelOrderAndRestoreStock({ order, orders, products });
      } else {
        const updates = { updatedAt: new Date() };
        if (body.status !== undefined) updates.status = body.status;
        if (body.paymentStatus !== undefined) updates.paymentStatus = body.paymentStatus;
        await orders.updateOne({ _id: orderId }, { $set: updates });
        order = await orders.findOne({ _id: orderId });
      }

      if (body.paymentStatus !== undefined && order.paymentStatus !== body.paymentStatus) {
        await orders.updateOne({ _id: orderId }, { $set: { paymentStatus: body.paymentStatus } });
        order.paymentStatus = body.paymentStatus;
      }
      return res.json({ order });
    } catch (error) {
      if (error instanceof OrderValidationError) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      console.error("Erreur modification commande:", error);
      return res.status(503).json({ message: error.message || "Impossible de modifier la commande." });
    }
  });
  app.post("/api/checkout/quote", async (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? req.body
      : {};
    try {
      const cartItems = normalizeCartItems(body.items);
      const items = await products.find({
        _id: { $in: cartItems.map((item) => new ObjectId(item.productId)) },
        status: "active",
      }).toArray();
      return res.json(quoteCodOrder({
        items: body.items,
        products: items,
        deliveryFeeCents,
        deliveryEstimate,
      }));
    } catch (error) {
      if (error instanceof OrderValidationError) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      console.error("Erreur calcul devis commande:", error);
      return res.status(500).json({ message: "Impossible de calculer le total." });
    }
  });
  app.post("/api/orders", orderRateLimit, optionalAuthenticateToken, async (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? req.body
      : {};
    try {
      const result = await createCodOrder({
        body,
        idempotencyKey: req.get("Idempotency-Key"),
        customerId: req.user ? new ObjectId(req.user.id) : null,
        products,
        orders,
        deliveryFeeCents,
        deliveryEstimate,
      });
      return res.status(result.duplicate ? 200 : 201).json({
        message: "Commande confirmée. Le paiement se fera à la livraison.",
        order: customerSafeOrder(result.order),
      });
    } catch (error) {
      if (error instanceof OrderValidationError) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      console.error("Erreur création commande:", error);
      return res.status(503).json({ message: error.message || "Impossible d'enregistrer la commande." });
    }
  });
  app.get("/api/my/orders", authenticateToken, async (req, res) => {
    try {
      const customerOrders = await orders.find({
        customerId: new ObjectId(req.user.id),
        checkoutState: "committed",
      }).sort({ createdAt: -1 }).limit(50).toArray();
      return res.json({ orders: customerOrders.map(customerSafeOrder) });
    } catch (error) {
      console.error("Erreur chargement commandes client:", error);
      return res.status(500).json({ message: "Impossible de charger vos commandes." });
    }
  });
  app.get("/api/products", async (req, res) => {
    try {
      const products = mongoClient
        .db(process.env.MONGO_DATABASE || "app")
        .collection("products");
      const items = await products
        .find({ status: "active" })
        .sort({ createdAt: -1 })
        .limit(50)
        .toArray();
      return res.json({ products: items.map(publicProductDocument).filter(Boolean) });
    } catch (error) {
      console.error("Erreur produit:", error);
      return res.status(500).json({ message: "Impossible de charger les produits." });
    }
  });

// Route publique : Connexion et génération du JWT
app.post("/api/login", authRateLimit, async (req, res) => {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
  ? req.body
  : {};
  const { email, password } = body;

  if (
    typeof email !== "string" ||
  !email.trim() ||
  email.trim().length > 254 ||
  !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
  typeof password !== "string" ||
  password.length < 8 ||
  Buffer.byteLength(password, "utf8") > 72 ||
  password.includes("\0")
  ) {
    return res.status(400).json({
      message: "email et password sont requis.",
    });
  }

  try {
    const normalizedEmail = email.trim().toLowerCase();
    const user = await users.findOne({ email: normalizedEmail });

    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      return res.status(401).json({
        message: "Email ou mot de passe incorrect.",
      });
    }

    const token = jwt.sign(
      {
        id: user._id.toString(),
        email: user.email,
        name: user.name || user.nom,
        role: user.role || "customer",
      },
      process.env.JWT_SECRET,
      { expiresIn: "1h", algorithm: "HS256" },
    );

    res.cookie("bahja_access", token, accessCookieOptions(req));
    return res.json({
      message: "Connexion réussie.",
      utilisateur: {
        id: user._id,
        nom: user.nom,
        name: user.name || user.nom,
        email: user.email,
        role: user.role || "customer",
      },
    });
  } catch (error) {
    console.error("Erreur de connexion:", error);
    return res.status(500).json({ message: "Erreur lors de la connexion." });
  }
});

app.get("/api/session", authenticateToken, (req, res) => {
  return res.json({
    utilisateur: {
      id: req.user.id,
      name: req.user.name,
      email: req.user.email,
      role: req.user.role,
    },
  });
});

app.post("/api/logout", (req, res) => {
  res.clearCookie("bahja_access", {
    httpOnly: true,
    secure: req.secure || process.env.COOKIE_SECURE === "true",
    sameSite: "strict",
    path: "/",
  });
  return res.json({ message: "Déconnexion réussie." });
});

// Route protégée : Le middleware s'exécute avant le contrôleur
app.get("/api/profil", authenticateToken, (req, res) => {
  // req.user contient le payload décodé par le middleware
  res.json({
    message: "Accès autorisé aux données protégées.",
    utilisateur: req.user,
  });
});

app.use("/api", (req, res) => {
  return res.status(404).json({ message: "Route API introuvable." });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);

  const status = error.status === 413 || error.type === "entity.too.large"
    ? 413
    : error instanceof SyntaxError && "body" in error
      ? 400
      : 500;
  if (status === 500) {
    console.error(JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      event: "request_failed",
      method: req.method,
      path: req.path,
    }));
  }

  return res.status(status).json({
    message: status === 413
      ? "La requête est trop volumineuse."
      : status === 400
        ? "Le JSON de la requête est invalide."
        : "Une erreur interne est survenue.",
  });
});

const port = process.env.PORT || 3000;

  const server = app.listen(port, () => {
    console.log(`Serveur démarré sur le port ${port}`);
  });

  return server;
}

startServer().catch((error) => {
  console.error("Impossible de démarrer MongoDB:", error);
  process.exit(1);
});
