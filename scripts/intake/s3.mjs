// The S3 adapter. @aws-sdk/client-s3 comes from the Lambda nodejs22.x runtime; it is imported lazily so the unit tests never need it.
import { IntakeError } from "./errors.mjs";

export function createS3() {
  let sdk, client;
  const load = async () => { sdk ||= await import("@aws-sdk/client-s3"); client ||= new sdk.S3Client({}); return { sdk, client }; };
  return {
    async getText(bucket, key) {
      try {
        const { sdk, client } = await load();
        const r = await client.send(new sdk.GetObjectCommand({ Bucket: bucket, Key: key }));
        return await r.Body.transformToString("utf-8");
      } catch (e) {
        throw new IntakeError(e?.name === "NoSuchKey" ? "s3_not_found" : "s3_get_failed");
      }
    },
    async putText(bucket, key, body, contentType) {
      try {
        const { sdk, client } = await load();
        await client.send(new sdk.PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
      } catch { throw new IntakeError("s3_put_failed"); }
    },
  };
}
