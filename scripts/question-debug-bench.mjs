import { createServer, loadEnv } from "vite";

/**
 * Callable Node entry point for the TypeScript debug bench.
 * GEMINI_API_KEY may be set in the shell or in the project's .env.local file.
 */
export async function runQuestionDebugBench(request) {
  const env = loadEnv("development", process.cwd(), "");
  for (const key of ["GEMINI_API_KEY", "GEMINI_DRAFT_MODEL", "GEMINI_SUPPORT_MODEL", "GEMINI_ENABLE_GOOGLE_SEARCH"]) {
    if (process.env[key] === undefined && env[key] !== undefined) process.env[key] = env[key];
  }

  const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: "custom",
    logLevel: "error"
  });

  try {
    const bench = await server.ssrLoadModule("/src/server/questionDebugBench.ts");
    return await bench.runQuestionDebugBench(request);
  } finally {
    await server.close();
  }
}
