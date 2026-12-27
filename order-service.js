const crypto = require("node:crypto");
const { ObjectId } = require("mongodb");

class OrderValidationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "OrderValidationError";
    this.statusCode = statusCode;
  }
}

function normalizeMoroccanPhone(value) {
  if (typeof value !== "string") return null;
  const compact = value.trim().replace(/[\s().-]/g, "");
  const international = compact.replace(/^00212/, "+212");
  if (/^0[67]\d{8}$/.test(international)) return `+212${international.slice(1)}`;
  if (/^\+212[67]\d{8}$/.test(international)) return international;
  return null;
}

function validateDeliveryDetails(details) {
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    throw new OrderValidationError("Les informations de livraison sont requises.");
  }
  const name = typeof details.name === "string" ? details.name.trim() : "";
  const city = typeof details.city === "string" ? details.city.trim() : "";
  const address = typeof details.address === "string" ? details.address.trim() : "";
  const phone = normalizeMoroccanPhone(details.phone);

  if (name.length < 2 || name.length > 100) {
    throw new OrderValidationError("Le nom doit contenir de 2 à 100 caractères.");
  }
  if (!phone) {
    throw new OrderValidationError("Saisissez un numéro marocain valide (06/07 ou +2126/+2127).");
  }
  if (
    city.length < 2 ||
    city.length > 100 ||
    !/^[\p{L}\p{M}][\p{L}\p{M}\s.'’\-]{1,99}$/u.test(city)
  ) {
    throw new OrderValidationError("Saisissez une ville valide.");
  }
  if (address.length < 5 || address.length > 300) {
    throw new OrderValidationError("L'adresse complète doit contenir de 5 à 300 caractères.");
  }
  return { name, phone, city, address };
}

function valueToCents(value, label, { allowZero = false } = {}) {
  if (typeof value !== "number") {
    throw new OrderValidationError(`${label} n'est pas valide.`, 409);
  }
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || (!allowZero && amount === 0)) {
    throw new OrderValidationError(`${label} n'est pas valide.`, 409);
  }
  const cents = Math.round(amount * 100);
  if (!Number.isSafeInteger(cents) || (!allowZero && cents <= 0)) {
    throw new OrderValidationError(`${label} n'est pas valide.`, 409);
  }
  return cents;
}

function parseDeliveryFeeCents(value = process.env.DELIVERY_FEE_MAD || "0") {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || amount > 5000) {
    throw new Error("DELIVERY_FEE_MAD doit être compris entre 0 et 5000.");
  }
  return Math.round(amount * 100);
}

function normalizeCartItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 30) {
    throw new OrderValidationError("Le panier doit contenir de 1 à 30 lignes.");
  }

  const quantities = new Map();
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new OrderValidationError("Une ligne du panier est invalide.");
    }
    const productId = typeof item.productId === "string" ? item.productId : "";
    const quantity = item.quantity;
    if (!ObjectId.isValid(productId)) {
      throw new OrderValidationError("Un produit du panier est invalide.");
    }
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99) {
      throw new OrderValidationError("Chaque quantité doit être un entier de 1 à 99.");
    }
    const key = productId.toLowerCase();
    const combined = (quantities.get(key)?.quantity || 0) + quantity;
    if (combined > 99) throw new OrderValidationError("La quantité maximale par produit est 99.");
    quantities.set(key, { productId, quantity: combined });
  }
  return [...quantities.values()];
}

function quoteCodOrder({ items, products, deliveryFeeCents, deliveryEstimate }) {
  const cartItems = normalizeCartItems(items);
  const productsById = new Map(products.map((product) => [product._id.toString(), product]));
  let subtotalCents = 0;
  for (const cartItem of cartItems) {
    const product = productsById.get(cartItem.productId);
    if (!product || product.status !== "active") {
      throw new OrderValidationError("Un produit n'est plus disponible.", 409);
    }
    if (!Number.isSafeInteger(product.stock) || product.stock < cartItem.quantity) {
      throw new OrderValidationError(`Stock insuffisant pour ${product.name || product.title}.`, 409);
    }
    subtotalCents += valueToCents(
      product.discountPrice ?? product.price,
      "Le prix du produit",
    ) * cartItem.quantity;
  }
  const totalCents = subtotalCents + deliveryFeeCents;
  if (
    !Number.isSafeInteger(subtotalCents) ||
    !Number.isSafeInteger(deliveryFeeCents) ||
    !Number.isSafeInteger(totalCents)
  ) {
    throw new OrderValidationError("Le montant de la commande est invalide.");
  }
  return {
    subtotalAmount: subtotalCents / 100,
    deliveryFee: deliveryFeeCents / 100,
    deliveryEstimate,
    totalAmount: totalCents / 100,
    paymentMethod: "cod",
  };
}

function buildCodOrder({
  body,
  products,
  deliveryFeeCents,
  deliveryEstimate = process.env.DELIVERY_ESTIMATE || "2–5 jours ouvrables",
  idempotencyKey,
  customerId = null,
}) {
  if (body.paymentMethod !== "cod") {
    throw new OrderValidationError("Seul le paiement à la livraison est accepté.");
  }
  if (
    typeof idempotencyKey !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)
  ) {
    throw new OrderValidationError("Clé de commande invalide.");
  }

  const delivery = validateDeliveryDetails(body);
  const cartItems = normalizeCartItems(body.items);
  const productsById = new Map(products.map((product) => [product._id.toString(), product]));
  const orderItems = [];
  let subtotalCents = 0;

  for (const cartItem of cartItems) {
    const product = productsById.get(cartItem.productId);
    if (!product || product.status !== "active") {
      throw new OrderValidationError("Un produit n'est plus disponible.", 409);
    }
    if (!Number.isSafeInteger(product.stock) || product.stock < cartItem.quantity) {
      throw new OrderValidationError(`Stock insuffisant pour ${product.name || product.title}.`, 409);
    }

    const unitPriceCents = valueToCents(
      product.discountPrice ?? product.price,
      "Le prix du produit",
    );
    const lineTotalCents = unitPriceCents * cartItem.quantity;
    if (!Number.isSafeInteger(lineTotalCents)) {
      throw new OrderValidationError("Le montant de la commande est trop élevé.");
    }
    const unitCostCents = product.costPrice === null || product.costPrice === undefined
      ? null
      : valueToCents(product.costPrice, "Le coût du produit", { allowZero: true });

    subtotalCents += lineTotalCents;
    orderItems.push({
      productId: product._id,
      name: product.name || product.title,
      imageUrl: product.imageUrl || "",
      quantity: cartItem.quantity,
      price: unitPriceCents / 100,
      supplierUrl: product.sourceType === "supplier" ? product.supplierUrl : "",
      costPrice: unitCostCents === null ? null : unitCostCents / 100,
      estimatedProfit: unitCostCents === null
        ? null
        : ((unitPriceCents - unitCostCents) * cartItem.quantity) / 100,
      lineTotal: lineTotalCents / 100,
    });
  }

  if (!Number.isSafeInteger(deliveryFeeCents) || deliveryFeeCents < 0) {
    throw new OrderValidationError("Les frais de livraison ne sont pas configurés.");
  }
  const totalCents = subtotalCents + deliveryFeeCents;
  if (!Number.isSafeInteger(subtotalCents) || !Number.isSafeInteger(totalCents)) {
    throw new OrderValidationError("Le montant de la commande est trop élevé.");
  }
  const now = new Date();
  return {
    orderNumber: `BH-${crypto.randomBytes(5).toString("hex").toUpperCase()}`,
    idempotencyKey,
    customerId,
    delivery,
    items: orderItems,
    subtotalAmount: subtotalCents / 100,
    deliveryFee: deliveryFeeCents / 100,
    deliveryEstimate,
    totalAmount: totalCents / 100,
    paymentMethod: "cod",
    paymentStatus: "unpaid",
    status: "pending",
    checkoutState: "reserving",
    inventoryMarkersCleared: false,
    createdAt: now,
    updatedAt: now,
  };
}

function customerSafeOrder(order) {
  return {
    _id: order._id,
    orderNumber: order.orderNumber,
    items: (order.items || []).map((item) => ({
      productId: item.productId,
      name: item.name,
      imageUrl: item.imageUrl,
      quantity: item.quantity,
      price: item.price,
      lineTotal: item.lineTotal,
    })),
    subtotalAmount: order.subtotalAmount,
    deliveryFee: order.deliveryFee,
    deliveryEstimate: order.deliveryEstimate,
    totalAmount: order.totalAmount,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    status: order.status,
    createdAt: order.createdAt,
  };
}

async function releaseOrderReservations(order, products) {
  for (const item of order.items || []) {
    await products.updateOne(
      { _id: item.productId, pendingOrderIds: order._id },
      {
        $inc: { stock: item.quantity },
        $pull: { pendingOrderIds: order._id },
      },
    );
  }
}

async function recoverPendingOrders(orders, products) {
  const cursor = orders.find({ checkoutState: "reserving" });
  for await (const order of cursor) {
    await releaseOrderReservations(order, products);
    await orders.updateOne(
      { _id: order._id, checkoutState: "reserving" },
      {
        $set: {
          checkoutState: "failed",
          failureReason: "checkout_interrupted",
          inventoryMarkersCleared: true,
          updatedAt: new Date(),
        },
      },
    );
  }

  const cleanupCursor = orders.find({
    checkoutState: "committed",
    inventoryMarkersCleared: { $ne: true },
  });
  for await (const order of cleanupCursor) {
    for (const item of order.items || []) {
      await products.updateOne(
        { _id: item.productId },
        { $pull: { pendingOrderIds: order._id } },
      );
    }
    await orders.updateOne(
      { _id: order._id, checkoutState: "committed" },
      { $set: { inventoryMarkersCleared: true } },
    );
  }
}

async function createCodOrder({
  body,
  idempotencyKey,
  customerId = null,
  products,
  orders,
  deliveryFeeCents,
  deliveryEstimate,
}) {
  const existing = await orders.findOne({ idempotencyKey });
  if (existing) {
    if (existing.checkoutState === "committed") {
      return { order: existing, duplicate: true };
    }
    throw new OrderValidationError("Cette soumission est déjà en cours ou a échoué. Actualisez le panier.", 409);
  }

  const cartItems = normalizeCartItems(body.items);
  const productIds = cartItems.map((item) => new ObjectId(item.productId));
  const productDocuments = await products.find({
    _id: { $in: productIds },
    status: "active",
  }).toArray();
  const order = buildCodOrder({
    body,
    products: productDocuments,
    deliveryFeeCents,
    deliveryEstimate,
    idempotencyKey,
    customerId,
  });

  let inserted;
  try {
    inserted = await orders.insertOne(order);
  } catch (error) {
    if (error.code === 11000) {
      const racedOrder = await orders.findOne({ idempotencyKey });
      if (racedOrder?.checkoutState === "committed") {
        return { order: racedOrder, duplicate: true };
      }
      throw new OrderValidationError("Cette commande est déjà en cours.", 409);
    }
    throw error;
  }
  order._id = inserted.insertedId;

  try {
    for (const item of order.items) {
      const reservation = await products.updateOne(
        {
          _id: item.productId,
          status: "active",
          stock: { $gte: item.quantity },
        },
        {
          $inc: { stock: -item.quantity },
          $addToSet: { pendingOrderIds: order._id },
        },
      );
      if (reservation.modifiedCount !== 1) {
        throw new OrderValidationError(`Stock insuffisant pour ${item.name}.`, 409);
      }
    }

    const committed = await orders.updateOne(
      { _id: order._id, checkoutState: "reserving" },
      { $set: { checkoutState: "committed", updatedAt: new Date() } },
    );
    if (committed.modifiedCount !== 1) {
      throw new Error("La commande n'a pas pu être confirmée.");
    }
    order.checkoutState = "committed";
  } catch (error) {
    try {
      await releaseOrderReservations(order, products);
      await orders.updateOne(
        { _id: order._id, checkoutState: "reserving" },
        {
          $set: {
            checkoutState: "failed",
            failureReason: error.statusCode === 409 ? "insufficient_stock" : "checkout_failed",
            inventoryMarkersCleared: true,
            updatedAt: new Date(),
          },
        },
      );
    } catch (rollbackError) {
      console.error(JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "error",
        event: "checkout_rollback_failed",
        orderId: order._id.toString(),
      }));
      throw new Error("La réservation de stock doit être reprise. La commande n'a pas été confirmée.");
    }
    throw error;
  }

  try {
    for (const item of order.items) {
      await products.updateOne(
        { _id: item.productId },
        { $pull: { pendingOrderIds: order._id } },
      );
    }
    await orders.updateOne(
      { _id: order._id, checkoutState: "committed" },
      { $set: { inventoryMarkersCleared: true } },
    );
    order.inventoryMarkersCleared = true;
  } catch (error) {
    console.error(JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "warn",
      event: "checkout_marker_cleanup_deferred",
      orderId: order._id.toString(),
    }));
  }
  return { order, duplicate: false };
}

async function cancelOrderAndRestoreStock({ order, orders, products, leaseToken }) {
  if (!leaseToken) {
    const now = new Date();
    leaseToken = crypto.randomUUID();
    const claim = await orders.updateOne(
      {
        _id: order._id,
        status: { $ne: "cancelled" },
        $or: [
          { cancellationState: { $ne: "restoring" } },
          { cancellationLeaseUntil: { $lt: now } },
        ],
      },
      {
        $set: {
          cancellationState: "restoring",
          cancellationLeaseToken: leaseToken,
          cancellationLeaseUntil: new Date(now.getTime() + 60000),
        },
      },
    );
    if (claim.modifiedCount !== 1) {
      const current = await orders.findOne({ _id: order._id });
      if (current?.status === "cancelled" && current.restockApplied) return current;
      throw new OrderValidationError("L'annulation est déjà en cours; réessayez dans un instant.", 409);
    }
  }

  try {
    for (const item of order.items || []) {
      if (!item.productId || !Number.isSafeInteger(item.quantity) || item.quantity < 1) {
        throw new Error("Une ligne de commande ne contient pas les données de stock requises.");
      }
      const restored = await products.updateOne(
        {
          _id: item.productId,
          pendingRestockOrderIds: { $ne: order._id },
        },
        {
          $inc: { stock: item.quantity },
          $addToSet: { pendingRestockOrderIds: order._id },
        },
      );
      if (restored.modifiedCount !== 1) {
        const alreadyRestored = await products.findOne({
          _id: item.productId,
          pendingRestockOrderIds: order._id,
        }, { projection: { _id: 1 } });
        if (!alreadyRestored) {
          throw new Error("Un produit de la commande est introuvable pour restaurer le stock.");
        }
      }
    }

    const completed = await orders.updateOne(
      { _id: order._id, cancellationLeaseToken: leaseToken },
      {
        $set: {
          status: "cancelled",
          restockApplied: true,
          cancellationState: "complete",
          updatedAt: new Date(),
        },
        $unset: { cancellationLeaseToken: "", cancellationLeaseUntil: "" },
      },
    );
    if (completed.modifiedCount !== 1) {
      throw new Error("L'annulation a changé pendant la restauration du stock.");
    }

    try {
      for (const item of order.items || []) {
        await products.updateOne(
          { _id: item.productId },
          { $pull: { pendingRestockOrderIds: order._id } },
        );
      }
    } catch (cleanupError) {
      console.error(JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "warn",
        event: "cancellation_marker_cleanup_deferred",
        orderId: order._id.toString(),
      }));
    }
    return orders.findOne({ _id: order._id });
  } catch (error) {
    await orders.updateOne(
      { _id: order._id, cancellationLeaseToken: leaseToken },
      { $set: { cancellationLeaseUntil: new Date(0) } },
    );
    throw error;
  }
}

async function recoverPendingCancellations(orders, products) {
  const cursor = orders.find({
    status: { $ne: "cancelled" },
    cancellationState: "restoring",
  });
  for await (const order of cursor) {
    const leaseToken = crypto.randomUUID();
    await orders.updateOne(
      { _id: order._id, status: { $ne: "cancelled" }, cancellationState: "restoring" },
      {
        $set: {
          cancellationLeaseToken: leaseToken,
          cancellationLeaseUntil: new Date(Date.now() + 60000),
        },
      },
    );
    const leased = await orders.findOne({ _id: order._id, cancellationLeaseToken: leaseToken });
    if (!leased) continue;
    await cancelOrderAndRestoreStock({ order: leased, orders, products, leaseToken });
  }
}

module.exports = {
  OrderValidationError,
  buildCodOrder,
  cancelOrderAndRestoreStock,
  createCodOrder,
  customerSafeOrder,
  normalizeCartItems,
  normalizeMoroccanPhone,
  parseDeliveryFeeCents,
  quoteCodOrder,
  recoverPendingCancellations,
  recoverPendingOrders,
  validateDeliveryDetails,
};
