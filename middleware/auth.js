const jwt = require("jsonwebtoken");

function authenticateToken(req, res, next) {
  const token = req.cookies && req.cookies.bahja_access;

  if (!token) {
    return res.status(401).json({ message: "Accès refusé : jeton manquant." });
  }

  jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] }, (err, decodedUser) => {
    if (err) {
      return res.status(403).json({ message: "Jeton invalide ou expiré." });
    }

    // 4. Attacher les infos de l'utilisateur à la requête et passer à la suite
    req.user = decodedUser;
    next();
  });
}

function requireSeller(req, res, next) {
  if (req.user.role !== "seller") {
    return res.status(403).json({ message: "Accès réservé aux vendeurs." });
  }
  next();
}

module.exports = authenticateToken;
module.exports.requireSeller = requireSeller;
