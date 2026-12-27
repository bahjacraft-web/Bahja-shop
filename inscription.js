const crypto = require("crypto");
const { promisify } = require("util");
const bcrypt = require("bcrypt");

const scrypt = promisify(crypto.scrypt);

async function hashPassword(password) {
  return bcrypt.hash(password, 12);
}

async function verifyPassword(password, passwordHash) {
  if (typeof passwordHash !== "string") {
    return false;
  }

  if (passwordHash.startsWith("$2")) {
    return bcrypt.compare(password, passwordHash);
  }

  const [salt, storedHash] = passwordHash.split(":");
  if (!salt || !storedHash) {
    return false;
  }

  const derivedKey = await scrypt(password, salt, 64);
  const suppliedHash = Buffer.from(storedHash, "hex");

  return (
    suppliedHash.length === derivedKey.length &&
    crypto.timingSafeEqual(suppliedHash, derivedKey)
  );
}

function createRegistrationHandler(collection) {
  return async (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? req.body
      : {};
    const { nom, email, password } = body;
    const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";

    if (
      typeof nom !== "string" ||
      !nom.trim() ||
      nom.trim().length > 100 ||
      typeof email !== "string" ||
      normalizedEmail.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) ||
      typeof password !== "string" ||
      password.length < 8 ||
      Buffer.byteLength(password, "utf8") > 72 ||
      password.includes("\0")
    ) {
      return res.status(400).json({
        message: "Nom (100 caractères max), email valide et mot de passe (8 à 72 octets) requis.",
      });
    }

    try {
      const passwordHash = await hashPassword(password);
      const result = await collection.insertOne({
        name: nom.trim(),
        nom: nom.trim(),
        email: normalizedEmail,
        passwordHash,
        role: "customer",
        phone: "",
        address: "",
        avatarUrl: "",
        createdAt: new Date(),
      });

      return res.status(201).json({
        message: "Utilisateur inscrit.",
        utilisateur: {
          id: result.insertedId,
          nom: nom.trim(),
          email: normalizedEmail,
        },
      });
    } catch (error) {
      if (error && error.code === 11000) {
        return res.status(409).json({ message: "Cet email est déjà utilisé." });
      }

      console.error("Erreur d'inscription:", error);
      return res.status(500).json({ message: "Erreur lors de l'inscription." });
    }
  };
}

module.exports = { createRegistrationHandler, verifyPassword };