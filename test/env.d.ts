declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("../src/index");
  }
  interface Env {
    DB: D1Database;
    BUCKET: R2Bucket;
    ASSETS: Fetcher;
    ADMIN_TOKEN: string;
    NOTIFY_WEBHOOK_URL: string;
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}
