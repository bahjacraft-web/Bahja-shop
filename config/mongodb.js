const { MongoClient } = require("mongodb");

function createMongoClient() {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) {
    throw new Error("MONGODB_URI is required");
  }

  return new MongoClient(uri);
}

async function pingMongo(mongoClient) {
  await mongoClient.db(process.env.MONGO_DATABASE || "app").command({ ping: 1 });
}

module.exports = { createMongoClient, pingMongo };
