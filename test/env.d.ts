import type { Env as WorkerEnv } from "../src/index";

declare global {
  namespace Cloudflare {
    // Give `env` from cloudflare:test the Worker's Env shape.
    interface Env extends WorkerEnv {}
  }
}

export {};
