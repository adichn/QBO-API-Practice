import express from "express";
import axios from "axios";
import * as dotenv from "dotenv";
import * as http from "http";

dotenv.config();

// ── Config ────────────────────────────────────────────────────────────────────

const CLIENT_ID = process.env.QBOAPI_CLIENT_ID!;
const CLIENT_SECRET = process.env.QBOAPI_CLIENT_SECRET!;
const REDIRECT_URI = "http://localhost:3000/callback";
const PORT = 3000;

const SCOPES = "com.intuit.quickbooks.accounting";
const AUTH_BASE = "https://appcenter.intuit.com/connect/oauth2";
const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const API_BASE = "https://sandbox-quickbooks.api.intuit.com/v3/company";
const DISCOVERY_URL =
  "https://developer.api.intuit.com/.well-known/openid_sandbox_configuration";

// In-memory token store (good enough for local dev/practice)
let tokens: {
  access_token: string;
  refresh_token: string;
  expires_at: number; // ms epoch
  realm_id: string;
} | null = null;

// ── Helpers ───────────────────────────────────────────────────────────────────

function basicAuthHeader(): string {
  return "Basic " + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");
}

async function exchangeCodeForTokens(code: string, realmId: string): Promise<void> {
  const resp = await axios.post(
    TOKEN_URL,
    new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
    }),
    {
      headers: {
        Authorization: basicAuthHeader(),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
    }
  );

  const data = resp.data;
  tokens = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Date.now() + data.expires_in * 1000,
    realm_id: realmId,
  };
  console.log("✅  Tokens obtained. Access token expires in", data.expires_in, "seconds.");
}

async function refreshAccessToken(): Promise<void> {
  if (!tokens) throw new Error("No tokens stored — authorize first.");

  const resp = await axios.post(
    TOKEN_URL,
    new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
    }),
    {
      headers: {
        Authorization: basicAuthHeader(),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
    }
  );

  const data = resp.data;
  tokens = {
    ...tokens,
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? tokens.refresh_token,
    expires_at: Date.now() + data.expires_in * 1000,
  };
  console.log("🔄  Access token refreshed.");
}

async function ensureFreshToken(): Promise<void> {
  if (!tokens) throw new Error("Not authorized. Visit http://localhost:3000 first.");
  // Refresh 60 s before expiry
  if (Date.now() > tokens.expires_at - 60_000) {
    await refreshAccessToken();
  }
}

async function qboGet<T>(path: string): Promise<T> {
  await ensureFreshToken();
  const url = `${API_BASE}/${tokens!.realm_id}/${path}`;
  const resp = await axios.get<T>(url, {
    headers: {
      Authorization: `Bearer ${tokens!.access_token}`,
      Accept: "application/json",
    },
  });
  return resp.data;
}

async function qboQuery<T>(sql: string): Promise<T> {
  await ensureFreshToken();
  const url = `${API_BASE}/${tokens!.realm_id}/query?query=${encodeURIComponent(sql)}&minorversion=65`;
  const resp = await axios.get<T>(url, {
    headers: {
      Authorization: `Bearer ${tokens!.access_token}`,
      Accept: "application/json",
    },
  });
  return resp.data;
}

// ── Dashboard data fetching ───────────────────────────────────────────────────

async function fetchDashboard(): Promise<string> {
  const [companyRaw, customersRaw, invoicesRaw, accountsRaw] = await Promise.all([
    qboGet<any>("companyinfo/" + tokens!.realm_id),
    qboQuery<any>("SELECT * FROM Customer MAXRESULTS 5"),
    qboQuery<any>("SELECT * FROM Invoice ORDERBY MetaData.LastUpdatedTime DESC MAXRESULTS 5"),
    qboQuery<any>("SELECT * FROM Account MAXRESULTS 5"),
  ]);

  const company = companyRaw.CompanyInfo;
  const customers: any[] = customersRaw.QueryResponse?.Customer ?? [];
  const invoices: any[] = invoicesRaw.QueryResponse?.Invoice ?? [];
  const accounts: any[] = accountsRaw.QueryResponse?.Account ?? [];

  const ts = new Date().toLocaleString();

  const customerRows = customers
    .map((c) => `    • ${c.DisplayName} (Id: ${c.Id})`)
    .join("\n") || "    (none)";

  const invoiceRows = invoices
    .map(
      (inv) =>
        `    • #${inv.DocNumber ?? inv.Id}  $${inv.TotalAmt}  Due: ${inv.DueDate ?? "—"}  Status: ${inv.EmailStatus ?? "—"}`
    )
    .join("\n") || "    (none)";

  const accountRows = accounts
    .map((a) => `    • ${a.Name}  [${a.AccountType}]  Balance: $${a.CurrentBalance ?? 0}`)
    .join("\n") || "    (none)";

  return `
╔══════════════════════════════════════════════════════════╗
║           QuickBooks Online — Live Dashboard             ║
╚══════════════════════════════════════════════════════════╝
  Refreshed: ${ts}

🏢  Company
  Name   : ${company.CompanyName}
  Country: ${company.Country}
  Fiscal : ${company.FiscalYearStartMonth}

👥  Recent Customers (up to 5)
${customerRows}

🧾  Recent Invoices (up to 5, newest first)
${invoiceRows}

🏦  Accounts (up to 5)
${accountRows}
`;
}

// ── Express server ────────────────────────────────────────────────────────────

const app = express();

// Landing page — shows dashboard if authed, otherwise shows auth link
app.get("/", async (_req, res) => {
  if (!tokens) {
    const state = Math.random().toString(36).slice(2);
    const authUrl =
      `${AUTH_BASE}?client_id=${CLIENT_ID}` +
      `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
      `&response_type=code` +
      `&scope=${encodeURIComponent(SCOPES)}` +
      `&state=${state}`;

    res.send(`
      <html><body style="font-family:monospace;padding:2rem">
        <h2>QBO API Practice</h2>
        <p>Not yet authorized. Click below to connect your QuickBooks account.</p>
        <a href="${authUrl}" style="font-size:1.2rem">🔐 Connect to QuickBooks</a>
      </body></html>
    `);
    return;
  }

  try {
    const dashboard = await fetchDashboard();
    res.send(`
      <html><head>
        <meta http-equiv="refresh" content="30">
        <style>body{font-family:monospace;white-space:pre;padding:2rem;background:#111;color:#0f0;}</style>
      </head><body>${dashboard}
      <br><small style="color:#888">Auto-refreshes every 30 s — or <a href="/" style="color:#888">click here</a></small>
      </body></html>
    `);
  } catch (err: any) {
    res.status(500).send(`<pre>Error: ${err.message}</pre>`);
  }
});

// OAuth callback
app.get("/callback", async (req, res) => {
  const { code, realmId, error } = req.query as Record<string, string>;

  if (error) {
    res.send(`<pre>OAuth error: ${error}</pre>`);
    return;
  }

  try {
    await exchangeCodeForTokens(code, realmId);
    res.redirect("/");
  } catch (err: any) {
    res.status(500).send(`<pre>Token exchange failed: ${err.message}</pre>`);
  }
});

// Manual refresh endpoint
app.get("/refresh", async (_req, res) => {
  try {
    await refreshAccessToken();
    res.redirect("/");
  } catch (err: any) {
    res.status(500).send(`<pre>Refresh failed: ${err.message}</pre>`);
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────

const server: http.Server = app.listen(PORT, () => {
  console.log(`\n🚀  Server running at http://localhost:${PORT}`);
  console.log(`   1. Open http://localhost:${PORT} in your browser`);
  console.log(`   2. Click "Connect to QuickBooks" to authorize`);
  console.log(`   3. Dashboard auto-refreshes every 30 s after auth\n`);
});
