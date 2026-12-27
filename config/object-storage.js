const {
  CreateBucketCommand,
  HeadBucketCommand,
  S3Client,
} = require("@aws-sdk/client-s3");

let client;

function getObjectStorage() {
  const { S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY } = process.env;
  if (
    !S3_ENDPOINT ||
    !S3_BUCKET ||
    !S3_ACCESS_KEY ||
    !S3_SECRET_KEY ||
    S3_ACCESS_KEY.includes("replace-with") ||
    S3_SECRET_KEY.includes("replace-with")
  ) {
    return null;
  }

  if (!client) {
    client = new S3Client({
      endpoint: S3_ENDPOINT,
      region: process.env.S3_REGION || "us-east-1",
      forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== "false",
      credentials: {
        accessKeyId: S3_ACCESS_KEY,
        secretAccessKey: S3_SECRET_KEY,
      },
    });
  }

  return { client, bucket: S3_BUCKET };
}

async function ensureBucketExists(storage) {
  try {
    await storage.client.send(new HeadBucketCommand({ Bucket: storage.bucket }));
  } catch (error) {
    const notFound = error.name === "NotFound" || error.$metadata?.httpStatusCode === 404;
    if (!notFound) {
      throw error;
    }

    await storage.client.send(new CreateBucketCommand({ Bucket: storage.bucket }));
  }
}

module.exports = { getObjectStorage, ensureBucketExists };
