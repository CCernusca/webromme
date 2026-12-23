// Client configuration.
//
// SERVER_URL is the base URL of the Cloudflare Worker. Set PRODUCTION_SERVER_URL
// to your deployed Worker (see ARCHITECTURE.md, "Setup guide").
// For testing, ?server=<url> in the page URL overrides it.

const PRODUCTION_SERVER_URL = "https://webromme-server.ccern.workers.dev";
const LOCAL_SERVER_URL = "http://localhost:8787";

function resolveServerUrl() {
  const override = new URLSearchParams(location.search).get("server");
  if (override) return override.replace(/\/$/, "");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  return local ? LOCAL_SERVER_URL : PRODUCTION_SERVER_URL;
}

export const SERVER_URL = resolveServerUrl();
