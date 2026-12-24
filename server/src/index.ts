import { buildApp } from "./app.js";
import { readEnv } from "./config.js";

const env = readEnv();
const app = await buildApp(env);
await app.listen({ port: env.port, host: env.host });
console.log(`AirMessage is running at ${env.publicUrl}`);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    setTimeout(() => process.exit(0), 3000).unref();
    void app.close().then(() => process.exit(0));
  });
