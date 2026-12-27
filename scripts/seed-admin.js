require("dotenv").config();
const bcrypt = require("bcrypt");
const { createMongoClient } = require("../config/mongodb");

async function main() {
  const email = process.env.ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD;

  if (
    !email ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
    !password ||
    password === "your-secure-password-here" ||
    password.includes("replace-with") ||
    Buffer.byteLength(password, "utf8") < 12 ||
    Buffer.byteLength(password, "utf8") > 72
  ) {
    throw new Error("Set a valid ADMIN_EMAIL and a unique ADMIN_PASSWORD of 12 to 72 bytes");
  }

  const mongoClient = createMongoClient();
  await mongoClient.connect();

  try {
    const databaseName = process.env.MONGO_DATABASE || "app";
    const users = mongoClient.db(databaseName).collection("users");
    const passwordHash = await bcrypt.hash(password, 12);
    const normalizedEmail = email.trim().toLowerCase();

    await users.updateOne(
      { email: normalizedEmail },
      {
        $set: {
          email: normalizedEmail,
          role: "seller",
          passwordHash,
          updatedAt: new Date(),
        },
        $setOnInsert: {
          name: "Bahja Shop Admin",
          createdAt: new Date(),
          phone: "",
          address: "",
        },
      },
      { upsert: true },
    );

    await users.createIndex({ email: 1 }, { unique: true });
    console.log(JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "info",
      event: "seller_seeded",
      email: normalizedEmail,
    }));
  } finally {
    await mongoClient.close();
  }
}

main().catch((error) => {
  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: "error",
    event: "seller_seed_failed",
    message: error.message,
  }));
  process.exit(1);
});
