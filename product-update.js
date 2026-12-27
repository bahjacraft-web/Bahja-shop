const { calculateSupplierPricing } = require("./product-import");

class ProductUpdateError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProductUpdateError";
    this.statusCode = 400;
  }
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function parseAmount(value, label, { allowEmpty = false } = {}) {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new ProductUpdateError(`${label} est invalide.`);
  }
  const raw = typeof value === "string" ? value.trim() : value;
  if (raw === "" && allowEmpty) return null;

  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount < 0 || !Number.isSafeInteger(Math.round(amount * 100))) {
    throw new ProductUpdateError(`${label} est invalide.`);
  }
  return Math.round(amount * 100) / 100;
}

function buildEditableProductFields(body, product) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ProductUpdateError("Les informations du produit sont invalides.");
  }

  const allowedFields = new Set([
    "name",
    "price",
    "discountPrice",
    "stock",
    "description",
    "costPrice",
  ]);
  if (Object.keys(body).some((field) => !allowedFields.has(field))) {
    throw new ProductUpdateError("Un champ du produit ne peut pas être modifié.");
  }
  if (Object.keys(body).length === 0) {
    throw new ProductUpdateError("Aucune modification de produit n'a été fournie.");
  }

  const updates = {};
  if (hasOwn(body, "name")) {
    if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 120) {
      throw new ProductUpdateError("Le nom est requis (120 caractères maximum).");
    }
    updates.name = body.name.trim();
  }
  if (hasOwn(body, "price")) {
    const price = parseAmount(body.price, "Le prix", {
      allowEmpty: product.status === "draft",
    });
    if (product.sourceType === "supplier") {
      const currentPrice = product.price === null || product.price === undefined
        ? null
        : Number(product.price);
      const pricesMatch = price === null
        ? currentPrice === null || (product.status === "draft" && currentPrice === 0)
        : currentPrice !== null &&
          Math.round(price * 100) === Math.round(currentPrice * 100);
      if (!pricesMatch) {
        throw new ProductUpdateError("Pour un produit fournisseur, modifiez le coût afin de recalculer le prix.");
      }
    } else {
      updates.price = price;
    }
  }
  if (hasOwn(body, "costPrice")) {
    if (product.sourceType !== "supplier") {
      throw new ProductUpdateError("Le coût fournisseur ne s'applique pas à ce produit.");
    }
    const costPrice = parseAmount(body.costPrice, "Le coût fournisseur", {
      allowEmpty: product.status === "draft",
    });
    if (costPrice === null) {
      updates.costPrice = null;
      updates.markupPercent = null;
      updates.price = null;
      updates.estimatedProfit = null;
    } else {
      const costCents = Math.round(costPrice * 100);
      if (costCents <= 0) {
        throw new ProductUpdateError("Le coût fournisseur doit être supérieur à 0.");
      }
      const pricing = calculateSupplierPricing(costCents);
      updates.costPrice = pricing.costPrice;
      updates.markupPercent = pricing.markupPercent;
      updates.price = pricing.price;
      updates.estimatedProfit = pricing.estimatedProfit;
    }
  }
  if (hasOwn(body, "discountPrice")) {
    updates.discountPrice = parseAmount(body.discountPrice, "Le prix remisé", {
      allowEmpty: true,
    });
  }
  if (hasOwn(body, "stock")) {
    const stock = typeof body.stock === "string" && body.stock.trim() === ""
      ? NaN
      : Number(body.stock);
    if (!Number.isSafeInteger(stock) || stock < 0) {
      throw new ProductUpdateError("Le stock doit être un entier positif ou nul.");
    }
    updates.stock = stock;
  }
  if (hasOwn(body, "description")) {
    if (typeof body.description !== "string" || body.description.length > 5000) {
      throw new ProductUpdateError("La description ne doit pas dépasser 5000 caractères.");
    }
    updates.description = body.description.trim();
  }

  const price = hasOwn(updates, "price") ? updates.price : product.price;
  const discountPrice = hasOwn(updates, "discountPrice")
    ? updates.discountPrice
    : product.discountPrice ?? null;
  const stock = hasOwn(updates, "stock") ? updates.stock : product.stock;

  if (
    discountPrice !== null &&
    (typeof price !== "number" || price <= 0 || discountPrice <= 0 || discountPrice > price)
  ) {
    throw new ProductUpdateError("Le prix remisé doit être supérieur à 0 et ne pas dépasser le prix normal.");
  }
  if (
    product.status === "active" &&
    (typeof price !== "number" || price <= 0 || !Number.isSafeInteger(stock) || stock < 0)
  ) {
    throw new ProductUpdateError("Un produit actif doit avoir un prix positif et un stock entier valide.");
  }

  return updates;
}

module.exports = {
  buildEditableProductFields,
  ProductUpdateError,
};
