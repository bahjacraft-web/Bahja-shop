require("dotenv").config();
const fs = require("node:fs/promises");
const path = require("node:path");
const { createMongoClient } = require("../config/mongodb");
const { ensureBucketExists, getObjectStorage } = require("../config/object-storage");
const { ensureSupplierSkuIndex, importProducts } = require("../product-import");

async function main() {
  const samplePath = path.join(__dirname, "..", "data", "sample-products.json");
  const items = JSON.parse(await fs.readFile(samplePath, "utf8"));
  const seedImages = new Map();
  for (const item of items) {
    const imagePath = path.join(__dirname, "..", "seed-images", `${item.sku}.png`);
    try {
      seedImages.set(item.sku, await fs.readFile(imagePath));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  const mongoClient = createMongoClient();
  try {
    await mongoClient.connect();
    const products = mongoClient
      .db(process.env.MONGO_DATABASE || "app")
      .collection("products");
    await ensureSupplierSkuIndex(products);
    const results = await importProducts({
      products,
      items,
      draftRequested: true,
      seedImages,
      storage: getObjectStorage(),
      ensureBucketExists,
    });
    const imported = results.filter((result) => result.success).length;
    console.log(`Imported ${imported}/${results.length} sample products as drafts.`);
    for (const result of results.filter((entry) => !entry.success)) {
      console.error(`${result.sku || "unknown"}: ${result.message}`);
    }
    if (imported !== results.length) process.exitCode = 1;
  } finally {
    await mongoClient.close();
  }
}

main().catch((error) => {
  console.error(`Sample product import failed: ${error.message}`);
  process.exitCode = 1;
});
