import { Database, SqliteDatabase, makeServer, s3Store } from "./index.js";
import { ec2Hosts } from "./ec2.js";
import { fileURLToPath } from "node:url";

function env(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Missing environment variable " + name);
  return value;
}

const sqlitePath = process.env.JAUNT_SQLITE_PATH;
if (sqlitePath && process.env.DATABASE_URL) throw new Error("Set either JAUNT_SQLITE_PATH or DATABASE_URL");
const db = sqlitePath ? new SqliteDatabase(sqlitePath) : new Database(env("DATABASE_URL"));
const storage = s3Store({
  bucket: env("JAUNT_BUCKET"), endpoint: process.env.JAUNT_S3_ENDPOINT,
  region: process.env.JAUNT_S3_REGION ?? (process.env.JAUNT_S3_ENDPOINT ? "auto" : process.env.AWS_REGION ?? "us-east-1"),
  accessKeyId: process.env.JAUNT_S3_ACCESS_KEY, secretAccessKey: process.env.JAUNT_S3_SECRET_KEY,
});
const ec2 = process.env.JAUNT_EC2_REGIONS ? ec2Hosts(env("JAUNT_AWS_ACCOUNT"), JSON.parse(process.env.JAUNT_EC2_REGIONS)) : undefined;
const server = await makeServer({
  db, storage, owners: JSON.parse(env("JAUNT_OWNER_TOKENS")), hosts: JSON.parse(process.env.JAUNT_HOST_TOKENS ?? "[]"),
  corsOrigins: process.env.JAUNT_CORS_ORIGINS?.split(","),
  web: process.env.JAUNT_WEB_DIR === "off" ? undefined : {
    directory: process.env.JAUNT_WEB_DIR ?? fileURLToPath(new URL("../../../web/dist/", import.meta.url)),
    objectOrigins: process.env.JAUNT_WEB_OBJECT_ORIGINS?.split(",").map((origin) => origin.trim()),
  },
  allowPlaintext: process.env.JAUNT_ALLOW_PLAINTEXT === "1", logger: true,
  revokedRuntimes: process.env.JAUNT_REVOKED_RUNTIMES?.split(",").map((value) => value.trim()).filter(Boolean),
  hostProvider: ec2,
});
await server.listen({ host: process.env.JAUNT_BIND ?? "127.0.0.1", port: Number(process.env.JAUNT_PORT ?? 8787) });
let collecting = false;
const timer = setInterval(() => {
  if (collecting) return;
  collecting = true;
  void db.collect(storage, Number(process.env.JAUNT_RETENTION_DAYS ?? 30))
    .catch((error) => server.log.error(error)).finally(() => { collecting = false; });
}, 60 * 60 * 1000);
timer.unref();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    clearInterval(timer);
    void server.close().finally(() => db.close());
  });
}
