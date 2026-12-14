/** Shared stand-in fetch for bootstrap preflight tests. */

export const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
export const ZONE_ID = "4f8b3c2d1e0a9b8c7d6e5f4a3b2c1d0e";

/**
 * @returns {typeof fetch}
 */
export function bootstrapStandInFetch() {
  return async (url, init = {}) => {
    const pathStr = String(url);
    const auth = init.headers?.Authorization ?? "";
    if (!/^Bearer \S+$/.test(auth)) {
      return {
        ok: false,
        status: 401,
        statusText: "Unauthorized",
        json: async () => ({ success: false, errors: [{ code: 10000, message: "stand-in: missing bearer token" }], messages: [] }),
      };
    }
    if (pathStr.includes(`/accounts/${ACCOUNT_ID}/tokens/verify`)) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          errors: [],
          messages: [],
          result: { id: "cf-token-id", status: "active" },
        }),
      };
    }
    if (pathStr.includes(`/accounts/${ACCOUNT_ID}/tokens/cf-token-id`)) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          result: {
            id: "cf-token-id",
            policies: [
              {
                effect: "allow",
                resources: { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: "*" },
                permission_groups: [{ name: "Account API Tokens Write" }],
              },
            ],
          },
        }),
      };
    }
    if (pathStr.includes("/user/tokens/verify")) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          errors: [],
          messages: [],
          result: { id: "cf-user-token-id", status: "active" },
        }),
      };
    }
    if (pathStr.includes(`/accounts/${ACCOUNT_ID}/r2/buckets`)) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          errors: [],
          messages: [],
          result: { buckets: [{ name: "existing-bucket", creation_date: "2024-01-01T00:00:00.000Z" }] },
        }),
      };
    }
    if (pathStr.includes("/zones?")) {
      const query = new URL(pathStr).searchParams;
      if (query.get("name") !== "grandkru.com") {
        throw new Error(`bootstrap stand-in fetch: zone lookup must filter by name: ${pathStr}`);
      }
      if (query.has("account.id") && query.get("account.id") !== ACCOUNT_ID) {
        throw new Error(`bootstrap stand-in fetch: zone lookup account.id mismatch: ${pathStr}`);
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          errors: [],
          messages: [],
          result: [
            {
              id: ZONE_ID,
              name: "grandkru.com",
              account: { id: ACCOUNT_ID, name: "Example account" },
            },
          ],
        }),
      };
    }
    if (pathStr.includes("api.github.com/repos/")) {
      return {
        ok: true,
        json: async () => ({ permissions: { admin: true } }),
      };
    }
    if (pathStr.startsWith("https://api.doppler.com/v3/configs/config?")) {
      const config = new URL(pathStr).searchParams.get("config");
      const environments = { prd: "prd", bootstrap: "bootstrap" };
      if (!(config in environments)) {
        return { ok: false, status: 404, json: async () => ({ messages: ["Could not find requested config"], success: false }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ config: { name: config, root: true, environment: environments[config], project: "queerglobal" }, success: true }),
      };
    }
    if (pathStr.startsWith("https://api.doppler.com/v3/projects")) {
      const u = new URL(pathStr);
      if (u.pathname !== "/v3/projects/project" || !u.searchParams.get("project")) {
        throw new Error(`bootstrap stand-in fetch: Doppler project lookup must be /v3/projects/project?project=: ${pathStr}`);
      }
      return { ok: true, json: async () => ({ project: { id: u.searchParams.get("project"), name: "queerglobal" } }) };
    }
    throw new Error(`bootstrap stand-in fetch: unexpected url ${url}`);
  };
}

/**
 * @param {(url: string) => Promise<Response> | Response | undefined} override
 * @returns {typeof fetch}
 */
export function fetchWith(override) {
  const base = bootstrapStandInFetch();
  return async (url, init) => {
    const custom = await override(String(url));
    if (custom !== undefined) {
      return custom;
    }
    return base(url, init);
  };
}
