/**
 * proxy.js — 拍照识别用的本地转发服务
 *
 * 作用：把浏览器发来的图片，转给智谱 GLM-4V，再把识别结果整理成 JSON 返回。
 * 为什么需要它：API Key 绝对不能写进网页（按 F12 就能看到），必须放在这层服务里。
 *
 * 用法：
 *   1) 准备 key（二选一）
 *      - 设环境变量：  PowerShell  $env:ZHIPU_API_KEY="你的key"
 *                      cmd         set ZHIPU_API_KEY=你的key
 *      - 或新建同目录文件 zhipu-key.txt，把 key 粘进去（一行）
 *   2) node proxy.js
 *   3) 浏览器里把 index.html 的 AI_CFG.mock 改成 false
 *
 * 换别家的模型：改 API / MODEL 两个常量即可（通义、豆包都是 OpenAI 兼容格式）。
 */

const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = 8899;
const TIMEOUT = 30000;
const MAX_BODY = 6 * 1024 * 1024;

/**
 * 两家都支持，环境变量 AI_PROVIDER 切换：
 *   set AI_PROVIDER=dashscope   （阿里云百炼 / 通义千问）
 *   不设或 zhipu               （智谱 GLM）
 * 两家的接口都是 OpenAI 兼容格式，只有地址、模型名、key 文件名不同。
 */
const PROVIDERS = {
  zhipu: {
    label: "智谱 GLM",
    api: "https://open.bigmodel.cn/api/paas/v4/chat/completions",
    model: "glm-4v-flash",          // 免费档；更准可用 glm-4.5v / glm-4v-plus
    keyEnv: "ZHIPU_API_KEY",
    keyFile: "zhipu-key.txt",
  },
  dashscope: {
    label: "阿里云百炼（通义）",
    api: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
    model: "qwen3-vl-plus",         // 实测可用；qwen-vl-plus/max 在本账号未开通
    keyEnv: "DASHSCOPE_API_KEY",
    keyFile: "dashscope-key.txt",
  },
};

const P = PROVIDERS[(process.env.AI_PROVIDER || "dashscope").toLowerCase()] || PROVIDERS.dashscope;
const API = P.api;
const MODEL = P.model;

const PROMPT = `你是家居物品识别助手。看这张照片，判断它是什么居家物品。

只返回 JSON，不要任何解释、不要 markdown 代码块：
{
  "name": "物品通用名称，10 字以内，如 Type-C 充电器",
  "category": "只能从以下选一个：生活用品/药品/电子配件/食品/洗护/文具/其他",
  "qty": 1,
  "expireDate": "包装上的有效期，格式 YYYY-MM-DD；看不到或不确定填 null",
  "note": "一句话补充，如颜色、规格、开封后保质期",
  "confidence": 0.0 到 1.0 之间的数字，表示你对 name 的把握
}

规则：
1. 看不清是什么就填 "name": "未识别物品"，confidence 填 0.2 以下
2. expireDate 必须是包装上真实印的日期，不要推算、不要猜
3. 如果包装上写的是「生产日期 + 保质期 24 个月」，可以算，但要在 note 里写明「按生产日期推算」
4. 不要返回 JSON 以外的任何字符`;

function getKey() {
  if (process.env[P.keyEnv]) return process.env[P.keyEnv].trim();
  const f = path.join(__dirname, P.keyFile);
  if (fs.existsSync(f)) return fs.readFileSync(f, "utf8").trim();
  return "";
}

function parseJSON(text) {
  if (!text) return null;
  if (typeof text === "object") return text;
  const s = String(text).replace(/```json/gi, "").replace(/```/g, "").trim();
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
}

/* 模型字段 → 前端表单字段 */
function normalize(o) {
  if (!o) return null;
  const CATS = ["生活用品", "药品", "电子配件", "食品", "洗护", "文具", "其他"];
  const cat = CATS.indexOf(o.category) > -1 ? o.category : "其他";
  const exp = typeof o.expireDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.expireDate)
    ? o.expireDate : null;
  return {
    name: (o.name || "").toString().slice(0, 24) || null,
    category: cat,
    qty: Math.max(1, Math.min(999, parseInt(o.qty, 10) || 1)),
    expireAt: exp,
    note: (o.note || "").toString().slice(0, 60),
    confidence: typeof o.confidence === "number" ? o.confidence : null,
  };
}

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
}

function send(res, code, obj) {
  cors(res);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  if (req.method === "OPTIONS") { cors(res); res.writeHead(204); res.end(); return; }

  if (req.method === "GET" && (req.url === "/" || req.url === "/health")) {
    send(res, 200, { ok: true, provider: P.label, model: MODEL, key: getKey() ? "已配置" : "缺少 key" });
    return;
  }

  if (req.method !== "POST" || !req.url.startsWith("/recognize")) {
    send(res, 404, { ok: false, err: "not found" });
    return;
  }

  let size = 0;
  const chunks = [];
  req.on("data", c => {
    size += c.length;
    if (size > MAX_BODY) { req.destroy(); return; }
    chunks.push(c);
  });

  req.on("end", async () => {
    const key = getKey();
    if (!key) {
      send(res, 500, { ok: false, err: "没有配置 " + P.keyEnv + "，把 key 写进 " + P.keyFile + " 或设环境变量" });
      return;
    }

    let image = "";
    try { image = (JSON.parse(Buffer.concat(chunks).toString("utf8")) || {}).image || ""; }
    catch (e) { send(res, 400, { ok: false, err: "body 不是合法 JSON" }); return; }
    if (!image) { send(res, 400, { ok: false, err: "缺少 image 字段" }); return; }

    const started = Date.now();
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), TIMEOUT);

      const r = await fetch(API, {
        method: "POST",
        signal: ctl.signal,
        headers: { "Authorization": "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: MODEL,
          messages: [{
            role: "user",
            content: [
              { type: "image_url", image_url: { url: image } },
              { type: "text", text: PROMPT }
            ]
          }],
          temperature: 0.1,
        })
      });
      clearTimeout(timer);

      const text = await r.text();
      if (!r.ok) {
        console.log("[识别失败]", r.status, text.slice(0, 300));
        send(res, 502, { ok: false, err: "模型返回 " + r.status, detail: text.slice(0, 300) });
        return;
      }

      let content = "";
      try {
        const j = JSON.parse(text);
        content = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "";
      } catch (e) { content = text; }

      const data = normalize(parseJSON(content));
      console.log(`[识别] ${((Date.now() - started) / 1000).toFixed(1)}s →`, data && data.name, data && data.confidence);

      if (!data || !data.name) {
        send(res, 200, { ok: true, data: null, raw: content.slice(0, 400) });
        return;
      }
      send(res, 200, { ok: true, data });
    } catch (e) {
      const msg = e.name === "AbortError" ? "超时（" + TIMEOUT / 1000 + "秒）" : String(e.message || e);
      console.log("[识别异常]", msg);
      send(res, 500, { ok: false, err: msg });
    }
  });
});

server.listen(PORT, "127.0.0.1", () => {
  const k = getKey();
  console.log("识别代理已启动： http://127.0.0.1:" + PORT);
  console.log("服务商：" + P.label);
  console.log("模型：" + MODEL + "  key：" + (k ? "已配置（" + k.slice(0, 6) + "…）" : "✗ 未找到"));
  if (!k) {
    console.log("→ 把 key 写进 " + P.keyFile + "（同目录），或设环境变量 " + P.keyEnv);
    console.log("→ 想换另一家： set AI_PROVIDER=dashscope 后重启");
  }
});
