const assert = require("node:assert/strict");
const test = require("node:test");
const jwt = require("jsonwebtoken");
const authenticateToken = require("../middleware/auth");
const { createAuthRateLimit } = require("../middleware/auth-rate-limit");
const { createRegistrationHandler } = require("../inscription");
const { ObjectId } = require("mongodb");
const { createImportAuth, isValidImportWebhookSecret } = require("../middleware/import-auth");
const {
  buildCodOrder,
  customerSafeOrder,
  createCodOrder,
  OrderValidationError,
  quoteCodOrder,
} = require("../order-service");
const {
  buildEditableProductFields,
  ProductUpdateError,
} = require("../product-update");
const {
  calculateSupplierPricing,
  detectImageType,
  isPublicAddress,
  publicProductDocument,
} = require("../product-import");

function mockResponse() {
  return {
    statusCode: 200,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

test("registration validates email and stores only a bcrypt password hash", async () => {
  let inserted;
  const handler = createRegistrationHandler({
    async insertOne(document) {
      inserted = document;
      return { insertedId: "new-user-id" };
    },
  });
  const response = mockResponse();

  await handler({
    body: { nom: "Test User", email: "person@example.com", password: "passphrase-123" },
  }, response);

  assert.equal(response.statusCode, 201);
  assert.match(inserted.passwordHash, /^\$2[aby]\$/);
  assert.equal(inserted.passwordHash.includes("passphrase-123"), false);
  assert.equal(inserted.role, "customer");

  const invalidResponse = mockResponse();
  await handler({
    body: { nom: "Test User", email: "not-an-email", password: "passphrase-123" },
  }, invalidResponse);
  assert.equal(invalidResponse.statusCode, 400);
});

test("authentication accepts the HttpOnly access cookie and rejects missing credentials", async () => {
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "test-secret-value-that-is-long-enough";
  try {
    const token = jwt.sign(
      { id: "seller-id", role: "seller" },
      process.env.JWT_SECRET,
      { algorithm: "HS256", expiresIn: "1m" },
    );
    const request = { cookies: { bahja_access: token }, headers: {} };
    const response = mockResponse();
    await new Promise((resolve) => authenticateToken(request, response, resolve));
    assert.equal(request.user.role, "seller");

    const missingResponse = mockResponse();
    authenticateToken({ cookies: {}, headers: {} }, missingResponse, () => {
      assert.fail("next should not be called without a token");
    });
    assert.equal(missingResponse.statusCode, 401);

    const bearerResponse = mockResponse();
    authenticateToken({
      cookies: {},
      headers: { authorization: `Bearer ${token}` },
    }, bearerResponse, () => {
      assert.fail("bearer credentials should not be accepted by the browser API");
    });
    assert.equal(bearerResponse.statusCode, 401);
  } finally {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  }
});

test("authentication rate limit rejects attempts after the configured threshold", async () => {
  const previousEnvironment = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  try {
    const middleware = createAuthRateLimit(null);
    const req = { path: `/test-${Date.now()}`, ip: `127.0.0.${Math.floor(Math.random() * 200) + 1}` };
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const response = mockResponse();
      let continued = false;
      await middleware(req, response, () => { continued = true; });
      assert.equal(continued, true);
    }

    const blockedResponse = mockResponse();
    await middleware(req, blockedResponse, () => {
      assert.fail("next should not be called after the limit");
    });
    assert.equal(blockedResponse.statusCode, 429);
    assert.ok(blockedResponse.headers["Retry-After"]);
  } finally {
    if (previousEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnvironment;
  }
});

test("checkout only accepts COD and calculates the total from current product documents", () => {
  const productId = new ObjectId();
  const product = {
    _id: productId,
    name: "Serum",
    status: "active",
    price: 125,
    stock: 5,
    costPrice: 100,
    sourceType: "supplier",
    supplierUrl: "https://supplier.example/item",
    sku: "BS-001",
  };
  const body = {
    name: "Client Test",
    phone: "0612345678",
    city: "Rabat",
    address: "12 rue Exemple",
    paymentMethod: "cod",
    totalAmount: 0.01,
    items: [{ productId: productId.toString(), quantity: 2 }],
  };
  const order = buildCodOrder({
    body,
    products: [product],
    deliveryFeeCents: 1500,
    deliveryEstimate: "2-5 jours",
    idempotencyKey: "59c12c72-43ad-4868-9dd4-2a8021c214fc",
  });

  assert.equal(order.paymentMethod, "cod");
  assert.equal(order.paymentStatus, "unpaid");
  assert.equal(order.status, "pending");
  assert.equal(order.totalAmount, 265);
  assert.equal(order.items[0].costPrice, 100);
  assert.equal(order.items[0].estimatedProfit, 50);
  assert.deepEqual(quoteCodOrder({
    items: body.items,
    products: [product],
    deliveryFeeCents: 1500,
    deliveryEstimate: "2-5 jours",
  }), {
    subtotalAmount: 250,
    deliveryFee: 15,
    deliveryEstimate: "2-5 jours",
    totalAmount: 265,
    paymentMethod: "cod",
  });
  assert.throws(() => buildCodOrder({
    body: { ...body, paymentMethod: "card" },
    products: [product],
    deliveryFeeCents: 0,
    idempotencyKey: "59c12c72-43ad-4868-9dd4-2a8021c214fc",
  }), OrderValidationError);
});

test("supplier centime pricing and customer-facing responses hide private fields and drafts", () => {
  assert.deepEqual(calculateSupplierPricing(10000), {
    costPrice: 100,
    markupPercent: 25,
    price: 125,
    estimatedProfit: 25,
    priceCents: 12500,
    estimatedProfitCents: 2500,
  });

  const privateFields = {
    sku: "BS-001",
    sourceType: "supplier",
    supplierUrl: "https://supplier.example/item",
    costPrice: 100,
    markupPercent: 25,
    estimatedProfit: 25,
  };
  const active = publicProductDocument({
    _id: new ObjectId(),
    name: "Serum",
    status: "active",
    imageUrl: "https://supplier.example/image.png",
    ...privateFields,
  });
  assert.ok(active);
  assert.equal(active.imageUrl, "");
  for (const field of Object.keys(privateFields)) assert.equal(field in active, false);
  assert.equal(publicProductDocument({ status: "draft", ...privateFields }), null);

  const safeOrder = customerSafeOrder({
    _id: new ObjectId(),
    items: [{ name: "Serum", quantity: 1, price: 125, costPrice: 100, supplierUrl: privateFields.supplierUrl, sku: "BS-001" }],
  });
  for (const field of Object.keys(privateFields)) {
    assert.equal(field in safeOrder.items[0], false);
  }
});

test("import rejects incorrect webhook secrets and non-seller cookie sessions", () => {
  const authenticate = (req, res, next) => {
    if (!req.cookies || !req.cookies.bahja_access) {
      return res.status(401).json({ message: "Unauthorized" });
    }
    return next();
  };
  const requireSeller = (req, res, next) => {
    if (req.userRole !== "seller") return res.status(403).json({ message: "Forbidden" });
    return next();
  };
  const middleware = createImportAuth(
    authenticate,
    requireSeller,
    (req) => isValidImportWebhookSecret(req, "expected-import-secret-with-at-least-thirty-two-bytes"),
  );
  const request = (headers = {}, cookies = {}, userRole = "customer") => ({
    headers,
    cookies,
    userRole,
    get(name) { return headers[name.toLowerCase()]; },
  });

  const wrongSecretResponse = mockResponse();
  middleware(request({ "x-import-webhook-secret": "wrong" }), wrongSecretResponse, () => {
    assert.fail("wrong webhook secret must not authorize the import");
  });
  assert.equal(wrongSecretResponse.statusCode, 401);

  const customerResponse = mockResponse();
  middleware(request({}, { bahja_access: "cookie" }), customerResponse, () => {
    assert.fail("customer cookie must not authorize the import");
  });
  assert.equal(customerResponse.statusCode, 403);

  let secretAuthorized = false;
  middleware(request({
    "x-import-webhook-secret": "expected-import-secret-with-at-least-thirty-two-bytes",
  }), mockResponse(), () => {
    secretAuthorized = true;
  });
  assert.equal(secretAuthorized, true);
});

test("invalid image signatures and insufficient stock are rejected", () => {
  assert.equal(detectImageType(Buffer.from("not an image")), null);
  assert.equal(isPublicAddress("127.0.0.1"), false);
  assert.equal(isPublicAddress("8.8.8.8"), true);
  const productId = new ObjectId();
  assert.throws(() => buildCodOrder({
    body: {
      name: "Client Test",
      phone: "+212 612345678",
      city: "Rabat",
      address: "12 rue Exemple",
      paymentMethod: "cod",
      items: [{ productId: productId.toString(), quantity: 2 }],
    },
    products: [{
      _id: productId,
      name: "Serum",
      status: "active",
      price: 125,
      stock: 1,
    }],
    deliveryFeeCents: 0,
    idempotencyKey: "59c12c72-43ad-4868-9dd4-2a8021c214fc",
  }), (error) => error instanceof OrderValidationError && error.statusCode === 409);
});

test("COD checkout commits once and an idempotent retry does not reserve stock twice", async () => {
  const product = {
    _id: new ObjectId(),
    name: "Montre",
    status: "active",
    price: 130,
    stock: 5,
    imageUrl: "/api/product-images/watch.png",
  };
  let savedOrder;
  const products = {
    find() {
      return { toArray: async () => [product] };
    },
    async updateOne(filter, update) {
      if (update.$inc && update.$inc.stock < 0 && product.stock < -update.$inc.stock) {
        return { modifiedCount: 0 };
      }
      if (update.$inc) product.stock += update.$inc.stock;
      if (update.$addToSet?.pendingOrderIds) {
        product.pendingOrderIds = product.pendingOrderIds || [];
        product.pendingOrderIds.push(update.$addToSet.pendingOrderIds);
      }
      if (update.$pull?.pendingOrderIds) {
        product.pendingOrderIds = (product.pendingOrderIds || []).filter(
          (id) => !id.equals(update.$pull.pendingOrderIds),
        );
      }
      return { modifiedCount: 1 };
    },
  };
  const orders = {
    async findOne(query) {
      if (query.idempotencyKey) return savedOrder;
      if (query._id && savedOrder?._id.equals(query._id)) return savedOrder;
      return null;
    },
    async insertOne(document) {
      savedOrder = { ...document, _id: new ObjectId() };
      return { insertedId: savedOrder._id };
    },
    async updateOne(_query, update) {
      Object.assign(savedOrder, update.$set);
      return { modifiedCount: 1 };
    },
  };
  const options = {
    body: {
      name: "Client Test",
      phone: "0612345678",
      city: "Rabat",
      address: "12 rue Exemple",
      paymentMethod: "cod",
      items: [{ productId: product._id.toString(), quantity: 2 }],
    },
    idempotencyKey: "59c12c72-43ad-4868-9dd4-2a8021c214fc",
    products,
    orders,
    deliveryFeeCents: 1500,
    deliveryEstimate: "2-5 jours",
  };

  const created = await createCodOrder(options);
  assert.equal(created.order.checkoutState, "committed");
  assert.equal(created.order.totalAmount, 275);
  assert.equal(product.stock, 3);

  const retry = await createCodOrder(options);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.order.orderNumber, created.order.orderNumber);
  assert.equal(product.stock, 3);
});

test("seller product edits validate public fields and reject invalid pricing or private-field changes", () => {
  const product = {
    status: "active",
    price: 130,
    discountPrice: null,
    stock: 5,
    imageUrl: "/api/product-images/watch.png",
  };
  assert.deepEqual(buildEditableProductFields({
    name: "Montre actualisée",
    price: "125.50",
    discountPrice: "",
    stock: "4",
    description: "Description mise à jour.",
  }, product), {
    name: "Montre actualisée",
    price: 125.5,
    discountPrice: null,
    stock: 4,
    description: "Description mise à jour.",
  });

  assert.throws(() => buildEditableProductFields({
    name: "Montre",
    price: "130",
    discountPrice: "0",
    stock: "4",
  }, product), ProductUpdateError);
  assert.throws(() => buildEditableProductFields({
    name: "Montre",
    price: "0",
    discountPrice: "",
    stock: "4",
  }, product), ProductUpdateError);
  assert.throws(() => buildEditableProductFields({
    sourceType: "supplier",
  }, product), ProductUpdateError);

  const supplierProduct = {
    ...product,
    sourceType: "supplier",
    costPrice: 100,
    markupPercent: 25,
    price: 125,
    estimatedProfit: 25,
  };
  const supplierUpdate = buildEditableProductFields({
    name: "Produit fournisseur",
    costPrice: "120",
    price: "125",
    discountPrice: "",
    stock: "4",
    description: "",
  }, supplierProduct);
  assert.equal(supplierUpdate.costPrice, 120);
  assert.equal(supplierUpdate.markupPercent, 25);
  assert.equal(supplierUpdate.price, 150);
  assert.equal(supplierUpdate.estimatedProfit, 30);
  assert.throws(() => buildEditableProductFields({
    price: "140",
  }, supplierProduct), ProductUpdateError);
});
