const crypto = require("node:crypto");
const dns = require("node:dns").promises;
const https = require("node:https");
const net = require("node:net");
const {
  DeleteObjectCommand,
  PutObjectCommand,
} = require("@aws-sdk/client-s3");

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES_PER_PRODUCT = 5;
const IMAGE_TIMEOUT_MS = 8000;

const blockedAddresses = new net.BlockList();
[
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10],
  ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
].forEach(([address, prefix]) => blockedAddresses.addSubnet(address, prefix, "ipv4"));

const blockedIpv6Addresses = new net.BlockList();
[
  ["::", 128], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b:1::", 48],
  ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16],
  ["3fff::", 20], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
].forEach(([address, prefix]) => blockedIpv6Addresses.addSubnet(address, prefix, "ipv6"));

function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer)) return null;
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    return { extension: "png", contentType: "image/png" };
  }
  if (buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) {
    return { extension: "jpg", contentType: "image/jpeg" };
  }
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return { extension: "webp", contentType: "image/webp" };
  }
  return null;
}

function imageHostAllowlist(value = process.env.IMAGE_HOST_ALLOWLIST || "") {
  return new Set(
    value.split(",")
      .map((host) => host.trim().toLowerCase().replace(/\.$/, ""))
      .filter(Boolean),
  );
}

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !blockedAddresses.check(address, "ipv4");
  if (family === 6) {
    const globalUnicast = new net.BlockList();
    globalUnicast.addSubnet("2000::", 3, "ipv6");
    return globalUnicast.check(address, "ipv6") &&
      !blockedIpv6Addresses.check(address, "ipv6");
  }
  return false;
}

function parseSupplierImageUrl(value, allowlist) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("L'URL de l'image fournisseur est invalide.");
  }

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    !allowlist.has(host)
  ) {
    throw new Error("L'hôte de cette image HTTPS n'est pas autorisé.");
  }
  url.hash = "";
  return { url, host };
}

async function requestImage(url, host, addresses, signal) {
  const address = addresses[0];
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };

    const request = https.request(url, {
      method: "GET",
      agent: false,
      servername: host,
      lookup(_hostname, options, callback) {
        const selected = options && options.family
          ? addresses.find((item) => item.family === options.family)
          : address;
        if (!selected) {
          callback(new Error("Aucune adresse IP publique compatible."));
          return;
        }
        if (options && options.all) callback(null, [selected]);
        else callback(null, selected.address, selected.family);
      },
    }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        finish(new Error("Le serveur image a refusé la requête ou effectué une redirection."));
        return;
      }

      const declaredLength = Number(response.headers["content-length"]);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
        response.destroy();
        finish(new Error("L'image distante dépasse 5 Mo."));
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      response.on("data", (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_IMAGE_BYTES) {
          response.destroy(new Error("L'image distante dépasse 5 Mo."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => finish(null, Buffer.concat(chunks)));
      response.on("error", (error) => finish(error));
    });

    signal.addEventListener("abort", () => request.destroy(new Error("Délai image dépassé.")), {
      once: true,
    });
    request.setTimeout(IMAGE_TIMEOUT_MS, () => request.destroy(new Error("Délai image dépassé.")));
    request.on("error", (error) => finish(error));
    request.end();
  });
}

async function downloadSupplierImage(value, allowlist = imageHostAllowlist()) {
  const { url, host } = parseSupplierImageUrl(value, allowlist);
  const controller = new AbortController();
  let timeout;
  const timedOut = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(new Error("Téléchargement de l'image expiré."));
    }, IMAGE_TIMEOUT_MS);
  });

  try {
    const download = (async () => {
      let addresses;
      try {
        addresses = net.isIP(host)
          ? [{ address: host, family: net.isIP(host) }]
          : await dns.lookup(host, { all: true, verbatim: true });
      } catch {
        throw new Error("Impossible de résoudre l'hôte autorisé de l'image fournisseur.");
      }
      if (
        controller.signal.aborted ||
        !addresses.length ||
        addresses.some((item) => !isPublicAddress(item.address))
      ) {
        throw new Error("L'hôte de l'image ne résout pas vers des adresses IP publiques.");
      }

      let buffer;
      try {
        buffer = await requestImage(url, host, addresses, controller.signal);
      } catch {
        throw new Error("L'image fournisseur n'a pas pu être téléchargée; vérifiez HTTPS et les redirections.");
      }
      if (!buffer.length || buffer.length > MAX_IMAGE_BYTES || !detectImageType(buffer)) {
        throw new Error("Le contenu distant n'est pas une image JPG, PNG ou WEBP valide.");
      }
      return buffer;
    })();

    return await Promise.race([download, timedOut]);
  } finally {
    clearTimeout(timeout);
  }
}

function toPositiveCents(value, label) {
  if (value === "" || value === null || value === undefined) return null;
  if (
    typeof value !== "number" &&
    (typeof value !== "string" || !/^\d+(?:\.\d{1,2})?$/.test(value.trim()))
  ) {
    throw new Error(`${label} doit être un nombre positif valide.`);
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0 || numeric > 10000000) {
    throw new Error(`${label} doit être un nombre positif valide.`);
  }
  const cents = Math.round(numeric * 100);
  if (!Number.isSafeInteger(cents) || cents <= 0) {
    throw new Error(`${label} doit être exprimé en centimes valides.`);
  }
  return cents;
}

function validateImportProduct(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error("Chaque produit importé doit être un objet JSON.");
  }
  const sku = typeof item.sku === "string" ? item.sku.trim().toUpperCase() : "";
  const title = typeof item.title === "string" ? item.title.trim() : "";
  const description = item.description === undefined ? "" : item.description;
  const categorySlug = item.categorySlug === undefined ? "" : item.categorySlug;
  const supplierUrl = item.supplierUrl === undefined ? "" : item.supplierUrl;

  if (!/^[A-Z0-9][A-Z0-9._-]{0,63}$/.test(sku)) {
    throw new Error("Le SKU doit contenir 1 à 64 caractères alphanumériques, tirets, points ou underscores.");
  }
  if (!title || title.length > 120) {
    throw new Error("Le titre est obligatoire et limité à 120 caractères.");
  }
  if (typeof description !== "string" || description.length > 5000) {
    throw new Error("La description doit être un texte de 5000 caractères maximum.");
  }
  if (
    typeof categorySlug !== "string" ||
    categorySlug.length > 80 ||
    (categorySlug && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(categorySlug))
  ) {
    throw new Error("La catégorie doit être un slug valide.");
  }
  if (typeof supplierUrl !== "string") {
    throw new Error("L'URL fournisseur est invalide.");
  }
  if (supplierUrl.length > 2048) throw new Error("L'URL fournisseur est trop longue.");
  if (supplierUrl) {
    let parsedSupplierUrl;
    try {
      parsedSupplierUrl = new URL(supplierUrl);
    } catch {
      throw new Error("L'URL fournisseur est invalide.");
    }
    if (
      parsedSupplierUrl.protocol !== "https:" ||
      parsedSupplierUrl.username ||
      parsedSupplierUrl.password
    ) {
      throw new Error("L'URL fournisseur doit utiliser HTTPS.");
    }
  }

  const costPriceCents = toPositiveCents(item.costPrice, "Le coût");
  let stock = null;
  if (item.stock !== "" && item.stock !== null && item.stock !== undefined) {
    if (
      typeof item.stock !== "number" &&
      (typeof item.stock !== "string" || !/^\d+$/.test(item.stock.trim()))
    ) {
      throw new Error("Le stock doit être un entier positif ou nul.");
    }
    stock = Number(item.stock);
    if (!Number.isSafeInteger(stock) || stock < 0 || stock > 1000000) {
      throw new Error("Le stock doit être un entier positif ou nul.");
    }
  }

  const imageUrls = [];
  if (item.imageUrl !== undefined && item.imageUrl !== "") {
    if (typeof item.imageUrl !== "string" || item.imageUrl.length > 2048) {
      throw new Error("L'URL de l'image est invalide.");
    }
    imageUrls.push(item.imageUrl);
  }
  if (item.imageUrls !== undefined) {
    if (!Array.isArray(item.imageUrls)) throw new Error("imageUrls doit être un tableau.");
    for (const imageUrl of item.imageUrls) {
      if (typeof imageUrl !== "string" || !imageUrl.trim() || imageUrl.length > 2048) {
        throw new Error("Chaque URL d'image doit être un texte non vide.");
      }
      imageUrls.push(imageUrl);
    }
  }
  const uniqueImageUrls = [...new Set(imageUrls.map((value) => value.trim()))];
  if (uniqueImageUrls.length > MAX_IMAGES_PER_PRODUCT) {
    throw new Error(`Un produit accepte au maximum ${MAX_IMAGES_PER_PRODUCT} images.`);
  }

  return {
    sku,
    title,
    description: description.trim(),
    categorySlug,
    supplierUrl: supplierUrl.trim(),
    costPriceCents,
    stock,
    imageUrls: uniqueImageUrls,
  };
}

function calculateSupplierPricing(costPriceCents) {
  if (!Number.isSafeInteger(costPriceCents) || costPriceCents <= 0) {
    throw new Error("Le coût doit être positif et exprimé en centimes.");
  }
  const priceCents = Math.round((costPriceCents * 125) / 100);
  return {
    costPrice: costPriceCents / 100,
    markupPercent: 25,
    price: priceCents / 100,
    estimatedProfit: (priceCents - costPriceCents) / 100,
    priceCents,
    estimatedProfitCents: priceCents - costPriceCents,
  };
}

function publicProductDocument(product) {
  if (!product || product.status !== "active") return null;
  const isShopImage = (value) =>
    typeof value === "string" &&
    /^\/api\/product-images\/[0-9a-f-]{36}\.(jpg|png|webp)$/i.test(value);
  const imageUrls = Array.isArray(product.imageUrls)
    ? product.imageUrls.filter(isShopImage)
    : [];
  return {
    _id: product._id,
    name: product.name || product.title,
    title: product.title || product.name,
    slug: product.slug,
    description: product.description || "",
    price: product.price,
    discountPrice: product.discountPrice ?? null,
    imageUrl: isShopImage(product.imageUrl) ? product.imageUrl : "",
    imageUrls,
    stock: product.stock,
    status: product.status,
    categoryId: product.categoryId || null,
    categorySlug: product.categorySlug || null,
    createdAt: product.createdAt,
  };
}

async function uploadProductImage(buffer, storage, ensureBucketExists) {
  const imageType = detectImageType(buffer);
  if (!imageType || buffer.length > MAX_IMAGE_BYTES) {
    throw new Error("Le contenu du fichier n'est pas une image JPG, PNG ou WEBP valide de 5 Mo maximum.");
  }
  if (!storage) throw new Error("Le stockage d'images n'est pas configuré.");

  const key = `${crypto.randomUUID()}.${imageType.extension}`;
  await ensureBucketExists(storage);
  await storage.client.send(new PutObjectCommand({
    Bucket: storage.bucket,
    Key: key,
    Body: buffer,
    ContentLength: buffer.length,
    ContentType: imageType.contentType,
    CacheControl: "public, max-age=31536000, immutable",
  }));
  return { key, url: `/api/product-images/${key}` };
}

async function writeImportedProduct(products, normalized, imageUrls, draftRequested) {
  const costPriceCents = normalized.costPriceCents;
  const pricing = costPriceCents === null ? null : calculateSupplierPricing(costPriceCents);
  const isComplete = imageUrls.length > 0 && costPriceCents !== null && normalized.stock !== null;
  const fields = {
    importedSku: true,
    sourceType: "supplier",
    sku: normalized.sku,
    title: normalized.title,
    name: normalized.title,
    description: normalized.description,
    imageUrls,
    imageUrl: imageUrls[0] || "",
    supplierUrl: normalized.supplierUrl,
    categorySlug: normalized.categorySlug,
    costPrice: pricing ? pricing.costPrice : null,
    markupPercent: pricing ? pricing.markupPercent : null,
    price: pricing ? pricing.price : null,
    estimatedProfit: pricing ? pricing.estimatedProfit : null,
    stock: normalized.stock,
    updatedAt: new Date(),
  };
  const update = { $set: fields, $setOnInsert: { createdAt: new Date() } };
  if (draftRequested || !isComplete) {
    update.$set.status = "draft";
  } else {
    update.$setOnInsert.status = "active";
  }

  try {
    return await products.updateOne(
      { sku: normalized.sku, importedSku: true },
      update,
      { upsert: true },
    );
  } catch (error) {
    if (error.code !== 11000) throw error;
    return products.updateOne(
      { sku: normalized.sku, importedSku: true },
      { $set: fields },
    );
  }
}

async function cacheImportedSku(redis, sku) {
  if (!redis || redis.status !== "ready") return;
  let timeout;
  try {
    await Promise.race([
      redis.set(`product-import:sku:${sku}`, "1", "EX", 900),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Redis cache timeout")), 300);
      }),
    ]);
  } catch (error) {
    console.warn(JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "warn",
      event: "product_import_cache_unavailable",
    }));
  } finally {
    clearTimeout(timeout);
  }
}

async function importProducts({
  products,
  items,
  draftRequested = false,
  storage,
  ensureBucketExists,
  redis,
  allowlist = imageHostAllowlist(),
  seedImages = new Map(),
}) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) {
    throw new Error("Envoyez un tableau contenant de 1 à 50 produits.");
  }

  const results = [];
  for (const item of items) {
    const uploadedKeys = [];
    try {
      const normalized = validateImportProduct(item);
      const buffers = [];
      const seedImage = seedImages.get(normalized.sku);
      if (seedImage) buffers.push(seedImage);
      for (const url of normalized.imageUrls) {
        buffers.push(await downloadSupplierImage(url, allowlist));
      }
      if (buffers.length > MAX_IMAGES_PER_PRODUCT) {
        throw new Error(`Un produit accepte au maximum ${MAX_IMAGES_PER_PRODUCT} images.`);
      }

      const storedImageUrls = [];
      if (buffers.length) {
        if (!storage) throw new Error("Le stockage d'images n'est pas configuré.");
        for (const buffer of buffers) {
          if (!detectImageType(buffer) || buffer.length > MAX_IMAGE_BYTES) {
            throw new Error("Le contenu du fichier n'est pas une image JPG, PNG ou WEBP valide de 5 Mo maximum.");
          }
          let uploaded;
          try {
            uploaded = await uploadProductImage(buffer, storage, ensureBucketExists);
          } catch {
            throw new Error("Le stockage S3/MinIO est indisponible.");
          }
          uploadedKeys.push(uploaded.key);
          storedImageUrls.push(uploaded.url);
        }
      }

      try {
        await writeImportedProduct(products, normalized, storedImageUrls, draftRequested);
      } catch {
        throw new Error("Impossible d'enregistrer le produit dans MongoDB.");
      }
      await cacheImportedSku(redis, normalized.sku);
      results.push({ sku: normalized.sku, success: true });
    } catch (error) {
      if (storage && uploadedKeys.length) {
        for (const key of uploadedKeys) {
          try {
            await storage.client.send(new DeleteObjectCommand({
              Bucket: storage.bucket,
              Key: key,
            }));
          } catch (cleanupError) {
            console.error(JSON.stringify({
              timestamp: new Date().toISOString(),
              level: "error",
              event: "product_import_image_cleanup_failed",
            }));
          }
        }
      }
      results.push({
        sku: typeof item?.sku === "string" ? item.sku : "",
        success: false,
        message: error.message || "Import du produit impossible.",
      });
    }
  }
  return results;
}

async function ensureSupplierSkuIndex(products) {
  const duplicates = await products.aggregate([
    { $match: { importedSku: true, sku: { $type: "string" } } },
    { $group: { _id: "$sku", count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 1 },
  ]).toArray();
  if (duplicates.length) {
    throw new Error("Des SKU fournisseur sont déjà en double; résolvez-les avant de créer l'index unique.");
  }
  await products.createIndex(
    { sku: 1 },
    {
      name: "unique_imported_supplier_sku",
      unique: true,
      partialFilterExpression: { importedSku: true, sku: { $type: "string" } },
    },
  );
}

module.exports = {
  calculateSupplierPricing,
  detectImageType,
  downloadSupplierImage,
  ensureSupplierSkuIndex,
  imageHostAllowlist,
  importProducts,
  isPublicAddress,
  publicProductDocument,
  uploadProductImage,
  validateImportProduct,
};
