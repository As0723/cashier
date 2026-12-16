import { opcpay } from "opcpay";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

const BASE_URL = process.env.OPCPAY_BASE_URL || "https://ai6666.com/opcpay/api/pay/v1";
const COOKIE_NAME = "opcpay_cashier_session";
const COOKIE_TTL = 60 * 60 * 24 * 30;

function clients() {
  const entries = [
    ["primary", process.env.opcpay_api_key],
    ["secondary", process.env.OPCPAY_API_KEY_2],
  ].filter(([, key]) => typeof key === "string" && key.trim());
  if (!entries.length) throw new Error("PAYMENT_KEYS_NOT_CONFIGURED");
  return entries.map(([source, apiKey]) => ({ source, client: new opcpay({ apiKey, baseURL: BASE_URL }) }));
}

function secret() {
  const value = process.env.OPCPAY_SESSION_SECRET;
  if (!value || value.length < 32) throw new Error("SESSION_SECRET_NOT_CONFIGURED");
  return value;
}

function sign(value) {
  return createHmac("sha256", secret()).update(value).digest("base64url");
}

function getSession(req, res) {
  const cookies = Object.fromEntries((req.headers.cookie || "").split(";").map(part => {
    const i = part.indexOf("=");
    return i < 0 ? ["", ""] : [part.slice(0, i).trim(), decodeURIComponent(part.slice(i + 1).trim())];
  }));
  const token = cookies[COOKIE_NAME] || "";
  const [id, signature] = token.split(".");
  if (id && signature) {
    const expected = sign(id);
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length === b.length && timingSafeEqual(a, b)) return id;
  }
  const idNew = randomUUID();
  const tokenNew = idNew + "." + sign(idNew);
  res.setHeader("Set-Cookie", COOKIE_NAME + "=" + encodeURIComponent(tokenNew) + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + COOKIE_TTL);
  return idNew;
}

function cents(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value * 100);
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[￥¥,\s]/g, "").replace(/^CNY/i, "");
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
  return Math.round(Number(cleaned) * 100);
}

function collectSkus(node, out = [], seen = new Set()) {
  if (!node || typeof node !== "object" || seen.has(node)) return out;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectSkus(item, out, seen);
    return out;
  }
  const sku = node.sku_id ?? node.skuId ?? node.sku;
  const price = node.price ?? node.amount ?? node.sale_price ?? node.unit_price ?? node.original_price;
  const priceCents = cents(price);
  if (sku !== undefined && sku !== null && String(sku).trim() && priceCents !== null) {
    out.push({
      skuId: String(sku),
      priceCents,
      name: String(node.name ?? node.title ?? node.product_name ?? "已配置套餐"),
    });
  }
  for (const value of Object.values(node)) collectSkus(value, out, seen);
  return out;
}

async function readCatalog() {
  const configured = clients();
  const results = await Promise.all(configured.map(async entry => {
    const [capabilities, product] = await Promise.all([
      entry.client.capabilities(),
      entry.client.product(),
    ]);
    return { ...entry, capabilities, product, skus: collectSkus(product) };
  }));
  return results;
}

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

function getBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", chunk => {
      raw += chunk;
      if (raw.length > 16_384) reject(new Error("BODY_TOO_LARGE"));
    });
    req.on("end", () => {
      try { resolve(JSON.parse(raw || "{}")); } catch { reject(new Error("INVALID_JSON")); }
    });
    req.on("error", reject);
  });
}

export default async function handler(req, res) {
  try {
    const pathname = new URL(req.url || "/", "https://cashier.invalid").pathname;
    if (req.method === "GET" && pathname === "/api/internal-catalog" && req.query?.token === process.env.TEMP_CATALOG_READ_TOKEN) {
      const catalogs = await readCatalog();
      const packages = catalogs.flatMap(entry => entry.skus.map(sku => ({ channel: entry.source, name: sku.name, price: (sku.priceCents / 100).toFixed(2), skuId: sku.skuId })));
      return send(res, 200, { packages });
    }

    if (req.method === "GET" && pathname === "/api/health") {
      const catalogs = await readCatalog();
      const total = catalogs.reduce((sum, item) => sum + item.skus.length, 0);
      return send(res, 200, { ok: true, service: "OPCPay cashier", channels: catalogs.length, matchedPackageRecords: total });
    }

    if (req.method === "POST" && pathname === "/api/create-order") {
      const body = await getBody(req);
      const amountCents = cents(body.amount);
      if (amountCents === null || amountCents <= 0) return send(res, 400, { error: "请输入正确金额" });
      if (typeof body.actionId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.actionId)) {
        return send(res, 400, { error: "订单请求无效，请重新提交" });
      }

      const sessionId = getSession(req, res);
      const catalogs = await readCatalog();
      const matches = catalogs.flatMap(entry => entry.skus
        .filter(sku => sku.priceCents === amountCents)
        .map(sku => ({ ...sku, source: entry.source, client: entry.client })));

      if (matches.length === 0) return send(res, 422, { error: "未找到对应套餐，请输入后台已配置的正确金额" });
      if (matches.length !== 1) return send(res, 409, { error: "该金额对应多个套餐，请联系管理员核对后台配置" });

      const match = matches[0];
      const idempotencyKey = "cashier_" + sessionId.replace(/-/g, "") + "_" + body.actionId.replace(/-/g, "");
      const purchase = await match.client.purchase({
        userId: "cashier_" + sessionId,
        idempotencyKey,
        skuId: match.skuId,
      });
      const purchaseUrl = purchase?.purchase_url ?? purchase?.purchaseUrl ?? purchase?.url;
      if (typeof purchaseUrl !== "string" || !/^https:\/\//i.test(purchaseUrl)) {
        return send(res, 502, { error: "一人付未返回有效支付宝购买链接，请稍后重试" });
      }
      return send(res, 200, { ok: true, purchase_url: purchaseUrl });
    }

    return send(res, 404, { error: "接口不存在" });
  } catch (error) {
    const message = String(error?.message || "");
    const safe = message === "PAYMENT_KEYS_NOT_CONFIGURED" ? "尚未配置一人付 API Key" :
      message === "SESSION_SECRET_NOT_CONFIGURED" ? "服务端会话配置尚未完成" :
      message === "BODY_TOO_LARGE" ? "请求内容过大" :
      "暂时无法读取套餐或创建订单，请稍后重试";
    return send(res, 500, { error: safe });
  }
}

if (process.env.NODE_ENV !== "production" && process.argv[1] && process.argv[1].endsWith("/api/index.js")) {
  const { createServer } = await import("node:http");
  const server = createServer((req, res) => handler(req, res));
  server.listen(Number(process.env.PORT || 3000));
}
