const crypto = require("crypto");
const { execFile } = require("child_process");
const express = require("express");
const fs = require("fs");
const os = require("os");
const path = require("path");

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(express.static(__dirname));

const PORT = Number(process.env.PORT || 3333);
const TTS_URL = process.env.TTS_URL || "http://127.0.0.1:8020/tts_to_audio";
const TTS_SPEAKER_WAV = process.env.TTS_SPEAKER_WAV || "";
const OLLAMA_URL = (process.env.OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
const NVIDIA_BASE_URL = (process.env.NVIDIA_BASE_URL || "https://integrate.api.nvidia.com/v1").replace(/\/+$/, "");
const NVIDIA_TIMEOUT_MS = Number(process.env.NVIDIA_TIMEOUT_MS || 20000);
const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || "";

const CONFIG_FILE = path.join(__dirname, "config.local.json");
const SECRETS_FILE = path.join(__dirname, "secrets.local.json");
const MEMORY_FILE = path.join(__dirname, "memory.json");
const SANDBOX_DIR = path.join(__dirname, "sandbox");

const BLOCKED_FILES = new Set(["server.cjs", "start_jarvs.bat", "config.local.json", "secrets.local.json", "memory.json"]);
const ALLOWED_CMD_BINARIES = new Map([
  ["git", ["status", "branch", "log", "diff", "--version"]],
  ["node", ["-c", "-v", "--version"]],
  ["npm", ["test", "run", "-v", "--version"]],
  ["python", ["-m", "py_compile", "--version"]]
]);

const APPROVED_PACKAGES = new Map([
  ["git", { id: "Git.Git", bin: "git", fallbackPaths: ["C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Program Files (x86)\\Git\\cmd\\git.exe"] }],
  ["ollama", { id: "Ollama.Ollama", bin: "ollama", fallbackPaths: [path.join(process.env.LOCALAPPDATA || "", "Programs", "Ollama", "ollama.exe"), "C:\\Program Files\\Ollama\\ollama.exe"] }]
]);

const AGENT_MODULE_PATH = fs.existsSync(path.join(__dirname, "friday_agent.cjs"))
  ? "./friday_agent.cjs"
  : fs.existsSync(path.join(__dirname, "agent_pipeline.cjs"))
    ? "./agent_pipeline.cjs"
    : null;

let agentModule = null;
if (AGENT_MODULE_PATH) {
  try { agentModule = require(AGENT_MODULE_PATH); } catch (err) { console.warn("[HUB] Falha ao carregar agente:", err.message); }
}

const CURATED_NVIDIA_MODELS = [
  { id: "nvidia/nemotron-3.5-super-vl-120b-a12b", label: "Nemotron 3.5 Super VL 120B (arquitetura / visão)" },
  { id: "qwen/qwen4-35b-a3b", label: "Qwen4 35B A3B (código / agente)" },
  { id: "moonshotai/kimi-k3.1-pro", label: "Kimi K3.1 Pro (planejamento / contexto longo)" },
  { id: "nvidia/nemotron-3.5-bolt-e4b", label: "Nemotron 3.5 Bolt E4B (rápido)" },
  { id: "meta/llama-3.3-70b-instruct", label: "Llama 3.3 70B Instruct (estável)" }
];

const BASE_SYSTEM_PROMPT = [
  "Você é um assistente local direto, objetivo e sem enrolação.",
  "Responda em português natural.",
  "Quando o usuário pedir resposta por voz, seja curto (1 a 3 frases), sem markdown pesado e sem listas longas."
].join(" ");

let ttsDownUntil = 0;

function getVaultKey() {
  const seed = `${os.hostname()}|${os.userInfo().username}|local-hub-vault`;
  return crypto.createHash("sha256").update(seed).digest();
}

function encryptSecret(plainText) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getVaultKey(), iv);
  const enc = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  return `enc:${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${enc.toString("base64")}`;
}

function decryptSecret(stored) {
  if (!stored) return "";
  if (!stored.startsWith("enc:")) return stored;
  const [, ivB64, tagB64, dataB64] = stored.split(":");
  const decipher = crypto.createDecipheriv("aes-256-gcm", getVaultKey(), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}

function maskKey(key) {
  if (!key) return "";
  if (key.length <= 8) return "•".repeat(key.length);
  return `${key.slice(0, 4)}${"•".repeat(Math.min(16, key.length - 8))}${key.slice(-4)}`;
}

function defaultConfig() {
  return {
    setupCompleted: false,
    providerMode: process.env.NVIDIA_API_KEY ? "hybrid" : "ollama",
    nvidiaModel: process.env.NVIDIA_MODEL || "nvidia/nemotron-3.5-super-vl-120b-a12b",
    ollamaModel: process.env.OLLAMA_MODEL || "",
    nvidiaKeyVault: process.env.NVIDIA_API_KEY ? encryptSecret(process.env.NVIDIA_API_KEY) : "",
    agentCmdEnabled: false
  };
}

function loadConfig() {
  const base = defaultConfig();
  try {
    if (!fs.existsSync(CONFIG_FILE)) return base;
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    return {
      setupCompleted: Boolean(raw.setupCompleted),
      providerMode: ["nvidia", "ollama", "hybrid"].includes(raw.providerMode) ? raw.providerMode : base.providerMode,
      nvidiaModel: String(raw.nvidiaModel || base.nvidiaModel).trim(),
      ollamaModel: String(raw.ollamaModel ?? "").trim(),
      nvidiaKeyVault: String(raw.nvidiaKeyVault || ""),
      agentCmdEnabled: Boolean(raw.agentCmdEnabled)
    };
  } catch {
    return base;
  }
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf8");
}

function loadSecrets() {
  try {
    if (!fs.existsSync(SECRETS_FILE)) return {};
    return JSON.parse(fs.readFileSync(SECRETS_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveSecrets(obj) {
  fs.writeFileSync(SECRETS_FILE, JSON.stringify(obj, null, 2), "utf8");
}

function loadMemory() {
  try {
    if (!fs.existsSync(MEMORY_FILE)) return { facts: [] };
    const raw = JSON.parse(fs.readFileSync(MEMORY_FILE, "utf8"));
    return { facts: Array.isArray(raw.facts) ? raw.facts.slice(-50) : [] };
  } catch {
    return { facts: [] };
  }
}

function saveMemory(mem) {
  fs.writeFileSync(MEMORY_FILE, JSON.stringify(mem, null, 2), "utf8");
}

function tryCaptureMemory(userMessage) {
  const match = userMessage.match(/^(?:lembra(?: que)?|memoriza(?: que)?|guarda(?: que)?)\s*[:\-]?\s*(.+)$/i);
  if (!match) return null;
  const fact = match[1].trim();
  if (!fact) return null;
  const mem = loadMemory();
  if (!mem.facts.includes(fact)) {
    mem.facts.push(fact);
    saveMemory({ facts: mem.facts.slice(-50) });
  }
  return fact;
}

function buildSystemPrompt(extra = "") {
  const mem = loadMemory();
  const parts = [BASE_SYSTEM_PROMPT];
  if (extra) parts.push(extra);
  if (mem.facts.length) parts.push(`Memórias locais:\n${mem.facts.map((f) => `- ${f}`).join("\n")}`);
  return parts.join("\n\n");
}

function sanitizeForSpeech(text) {
  return String(text || "").replace(/```[\s\S]*?```/g, " ").replace(/[`*#_>\[\]]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 450);
}

function ensureSandboxDir() {
  if (!fs.existsSync(SANDBOX_DIR)) fs.mkdirSync(SANDBOX_DIR, { recursive: true });
}

function execFilePromise(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || stdout || err.message || "Falha").trim()));
      resolve({ stdout: String(stdout || "").trim(), stderr: String(stderr || "").trim() });
    });
  });
}

function refreshWindowsPath() {
  if (process.platform !== "win32") return Promise.resolve();
  const ps = "$m=[Environment]::GetEnvironmentVariable('Path','Machine');$u=[Environment]::GetEnvironmentVariable('Path','User');($m+';'+$u)";
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 6000, windowsHide: true }, (err, stdout) => {
      if (!err && stdout) {
        const merged = String(stdout).split(";").map((p) => p.trim()).filter(Boolean);
        const cur = String(process.env.PATH || "").split(";").map((p) => p.trim()).filter(Boolean);
        process.env.PATH = [...new Set([...cur, ...merged])].join(";");
      }
      resolve();
    });
  });
}

function resolveBinary(bin, fallbackPaths = []) {
  const dirs = String(process.env.PATH || "").split(";").map((d) => d.trim()).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, bin.endsWith(".exe") ? bin : `${bin}${ext}`);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  for (const fb of fallbackPaths) if (fb && fs.existsSync(fb)) return fb;
  return null;
}

async function downloadFile(url, destPath) {
  const res = await fetch(url, { headers: { "User-Agent": "Local-AI-Hub/1.0" }, redirect: "follow" });
  if (!res.ok) throw new Error(`Download falhou (${res.status})`);
  fs.writeFileSync(destPath, Buffer.from(await res.arrayBuffer()));
}

async function installGitDirectFallback() {
  ensureSandboxDir();
  const relRes = await fetch("https://api.github.com/repos/git-for-windows/git/releases/latest", { headers: { "User-Agent": "Local-AI-Hub/1.0" } });
  if (!relRes.ok) throw new Error(`GitHub API ${relRes.status}`);
  const rel = await relRes.json();
  const arch = process.arch === "arm64" ? "arm64" : "64-bit";
  const asset = (rel?.assets || []).find((a) => a?.name && a.name.toLowerCase().includes(arch) && a.name.toLowerCase().endsWith(".exe") && !a.name.toLowerCase().includes("busybox"));
  if (!asset?.browser_download_url) throw new Error("Instalador do Git não encontrado.");
  const installer = path.join(SANDBOX_DIR, asset.name);
  await downloadFile(asset.browser_download_url, installer);
  await execFilePromise(installer, ["/VERYSILENT", "/NORESTART", "/NOCANCEL", "/SP-"], { timeout: 300000 });
  try { fs.unlinkSync(installer); } catch {}
  return `Instalado via ${asset.name}`;
}

async function installOllamaDirectFallback() {
  ensureSandboxDir();
  const installer = path.join(SANDBOX_DIR, "OllamaSetup.exe");
  await downloadFile("https://ollama.com/download/OllamaSetup.exe", installer);
  await execFilePromise(installer, ["/VERYSILENT", "/NORESTART"], { timeout: 300000 });
  try { fs.unlinkSync(installer); } catch {}
  return "Instalado via OllamaSetup.exe";
}

async function ensureInstalled(packageKey) {
  const meta = APPROVED_PACKAGES.get(packageKey);
  if (!meta) throw new Error(`Pacote não aprovado: ${packageKey}`);
  await refreshWindowsPath();
  let binPath = resolveBinary(meta.bin, meta.fallbackPaths);
  if (binPath) {
    const ver = await execFilePromise(binPath, ["--version"], { timeout: 6000 }).catch(() => ({ stdout: "ok" }));
    return { alreadyInstalled: true, packageId: meta.id, command: `${meta.bin} --version`, stdout: ver.stdout || "ok", stderr: "" };
  }
  const wingetPath = resolveBinary("winget", [path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WindowsApps", "winget.exe")]);
  let log = "";
  let method = "winget";
  if (wingetPath) {
    try {
      const r = await execFilePromise(wingetPath, ["install", "--id", meta.id, "-e", "--source", "winget", "--accept-package-agreements", "--accept-source-agreements", "--silent"], { timeout: 240000 });
      log = r.stdout || `Instalado: ${meta.id}`;
    } catch { method = "direct-fallback"; }
  } else {
    method = "direct-fallback";
  }
  if (method === "direct-fallback") {
    log = packageKey === "git" ? await installGitDirectFallback() : await installOllamaDirectFallback();
  }
  await refreshWindowsPath();
  binPath = resolveBinary(meta.bin, meta.fallbackPaths);
  if (binPath) {
    const dir = path.dirname(binPath);
    const parts = String(process.env.PATH || "").split(";").filter(Boolean);
    if (!parts.includes(dir)) process.env.PATH = [dir, ...parts].join(";");
  }
  const ver = binPath ? await execFilePromise(binPath, ["--version"], { timeout: 8000 }).catch(() => ({ stdout: "" })) : { stdout: "" };
  return { alreadyInstalled: false, packageId: meta.id, command: `${method}:${meta.id}`, stdout: [log, ver.stdout].filter(Boolean).join("\n"), stderr: "" };
}

function tokenizeCommand(cmdText) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmdText)) !== null) tokens.push(m[1] ?? m[2] ?? m[3]);
  return tokens;
}

async function runWhitelistedCmd(cmdText) {
  const tokens = tokenizeCommand(String(cmdText || "").trim());
  if (!tokens.length) throw new Error("Comando vazio.");
  const bin = tokens[0].toLowerCase();
  const args = tokens.slice(1);
  const allowed = ALLOWED_CMD_BINARIES.get(bin);
  if (!allowed) throw new Error(`Comando fora da whitelist: ${bin}`);
  const joined = `${bin} ${args.join(" ")}`.toLowerCase();
  for (const b of BLOCKED_FILES) if (joined.includes(b)) throw new Error(`Arquivo protegido: ${b}`);
  if (args.length && !allowed.includes(args[0].toLowerCase())) throw new Error(`Subcomando não permitido: ${args[0]}`);
  if (args.some((a) => a.includes("..") || path.isAbsolute(a))) throw new Error("Caminho fora da sandbox bloqueado.");
  await refreshWindowsPath();
  const resolved = resolveBinary(bin, APPROVED_PACKAGES.get(bin)?.fallbackPaths || []) || bin;
  ensureSandboxDir();
  let cwd = SANDBOX_DIR;
  if (bin === "git" && ["status", "branch", "log", "diff"].includes((args[0] || "").toLowerCase())) {
    if (!fs.existsSync(path.join(SANDBOX_DIR, ".git")) && fs.existsSync(path.join(__dirname, ".git"))) cwd = __dirname;
  }
  try {
    const out = await execFilePromise(resolved, args, { cwd, timeout: 15000 });
    return { command: `${bin} ${args.join(" ")}`.trim(), cwd, stdout: out.stdout, stderr: out.stderr };
  } catch (err) {
    if (bin === "git" && String(err.message || "").includes("not a git repository")) {
      return { command: `${bin} ${args.join(" ")}`.trim(), cwd, stdout: "Sem repositório .git nesta pasta.", stderr: "" };
    }
    throw err;
  }
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[m][n];
}

function detectNaturalAction(userMessage) {
  const raw = String(userMessage || "").trim().toLowerCase();
  const tokens = raw.replace(/[^a-zà-ú0-9\s-]/g, " ").split(/\s+/).filter(Boolean);
  const verbs = ["instala", "instale", "instalar", "baixar", "baixa", "bota", "coloca"];
  if (tokens.some((t) => verbs.some((v) => levenshtein(t, v) <= (v.length <= 5 ? 1 : 2)))) {
    if (tokens.includes("git")) return { kind: "install", target: "git" };
    if (tokens.includes("ollama")) return { kind: "install", target: "ollama" };
  }
  if (/\b(status\s+(do\s+)?git|git\s+status|vers[aã]o\s+(do\s+)?git)\b/.test(raw)) return { kind: "cmd", cmd: "git status" };
  return null;
}

async function fetchOllamaModels() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: controller.signal });
    if (!res.ok) return { online: false, models: [] };
    const data = await res.json();
    const models = (Array.isArray(data?.models) ? data.models : []).map((m) => m?.name).filter(Boolean);
    return { online: true, models };
  } catch {
    return { online: false, models: [] };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveOllamaModel(requested) {
  const clean = String(requested || "").trim();
  if (clean) return clean;
  const info = await fetchOllamaModels();
  return info.models[0] || "";
}

async function fetchNvidiaModels(apiKey) {
  if (!apiKey) return { online: false, models: CURATED_NVIDIA_MODELS };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(`${NVIDIA_BASE_URL}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: controller.signal });
    if (!res.ok) return { online: false, models: CURATED_NVIDIA_MODELS };
    const data = await res.json();
    const ids = (Array.isArray(data?.data) ? data.data : []).map((m) => m?.id).filter((id) => typeof id === "string" && id.includes("/")).sort();
    const curatedIds = new Set(CURATED_NVIDIA_MODELS.map((m) => m.id));
    return { online: true, models: [...CURATED_NVIDIA_MODELS, ...ids.filter((id) => !curatedIds.has(id)).map((id) => ({ id, label: id }))] };
  } catch {
    return { online: false, models: CURATED_NVIDIA_MODELS };
  } finally {
    clearTimeout(timer);
  }
}

async function callNvidiaChat(messages, apiKey, model, maxTokens = 768) {
  if (!apiKey) throw new Error("Chave da NVIDIA não configurada.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NVIDIA_TIMEOUT_MS);
  try {
    const res = await fetch(`${NVIDIA_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages, temperature: 0.45, max_tokens: maxTokens }),
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`NVIDIA API ${res.status}`);
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    return Array.isArray(content) ? content.map((p) => (typeof p === "string" ? p : p?.text || "")).join(" ").trim() : String(content || "").trim();
  } finally {
    clearTimeout(timer);
  }
}

async function callOllamaChat(messages, model) {
  const activeModel = await resolveOllamaModel(model);
  if (!activeModel) throw new Error("Nenhum modelo local detectado no Ollama.");
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: activeModel, messages, stream: false })
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}`);
  const data = await res.json();
  return String(data?.message?.content || "").trim();
}

async function generateAssistantReply(userMessage, history = [], overrides = {}) {
  const cfg = loadConfig();
  const nvidiaKey = decryptSecret(cfg.nvidiaKeyVault);
  const activeNvidiaModel = String(overrides.nvidiaModel || cfg.nvidiaModel).trim();
  const activeOllamaModel = await resolveOllamaModel(overrides.ollamaModel ?? cfg.ollamaModel);
  const cleanHistory = history.filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string");

  if (cfg.providerMode === "ollama") {
    return { reply: await callOllamaChat([{ role: "system", content: buildSystemPrompt() }, ...cleanHistory, { role: "user", content: userMessage }], activeOllamaModel), provider: "ollama", model: activeOllamaModel, role: "chat", usedFallback: false };
  }
  if (cfg.providerMode === "nvidia") {
    return { reply: await callNvidiaChat([{ role: "system", content: buildSystemPrompt() }, ...cleanHistory, { role: "user", content: userMessage }], nvidiaKey, activeNvidiaModel), provider: "nvidia", model: activeNvidiaModel, role: "direct", usedFallback: false };
  }

  try {
    const reply = await callNvidiaChat([{ role: "system", content: buildSystemPrompt() }, ...cleanHistory, { role: "user", content: userMessage }], nvidiaKey, activeNvidiaModel);
    return { reply, provider: "nvidia", model: activeNvidiaModel, role: "hybrid", usedFallback: false };
  } catch {
    return { reply: await callOllamaChat([{ role: "system", content: buildSystemPrompt() }, ...cleanHistory, { role: "user", content: userMessage }], activeOllamaModel), provider: "ollama", model: activeOllamaModel, role: "hybrid", usedFallback: true };
  }
}

function runGitNonInteractive(args, repoDir, token) {
  return new Promise((resolve, reject) => {
    const askpassPath = path.join(os.tmpdir(), `hub-askpass-${crypto.randomUUID()}.cmd`);
    fs.writeFileSync(askpassPath, `@echo off\r\necho ${token}\r\n`, "utf8");
    execFile(
      "git",
      args,
      {
        cwd: repoDir,
        windowsHide: true,
        env: { ...process.env, GIT_ASKPASS: askpassPath, GCM_INTERACTIVE: "Never", GIT_TERMINAL_PROMPT: "0" }
      },
      (err, stdout, stderr) => {
        try { fs.unlinkSync(askpassPath); } catch {}
        if (err) return reject(new Error((stderr || stdout || err.message).trim()));
        resolve({ stdout: String(stdout || "").trim(), stderr: String(stderr || "").trim() });
      }
    );
  });
}

app.get("/api/health", async (_req, res) => {
  const cfg = loadConfig();
  const ollama = await fetchOllamaModels();
  res.json({ ok: true, agentCmdEnabled: cfg.agentCmdEnabled, ollamaOnline: ollama.online, ollamaModels: ollama.models, hasNvidiaKey: Boolean(decryptSecret(cfg.nvidiaKeyVault)) });
});

app.get("/api/config", (_req, res) => {
  const cfg = loadConfig();
  const plainKey = decryptSecret(cfg.nvidiaKeyVault);
  res.json({
    setupCompleted: cfg.setupCompleted, providerMode: cfg.providerMode, nvidiaModel: cfg.nvidiaModel, ollamaModel: cfg.ollamaModel,
    agentCmdEnabled: cfg.agentCmdEnabled, hasNvidiaKey: Boolean(plainKey), maskedNvidiaKey: maskKey(plainKey),
    curatedNvidiaModels: CURATED_NVIDIA_MODELS, agentModule: AGENT_MODULE_PATH, agentLoaded: Boolean(agentModule && typeof agentModule.runAgentPipeline === "function")
  });
});

app.get("/api/ollama/models", async (_req, res) => res.json(await fetchOllamaModels()));

app.post("/api/nvidia/models", async (req, res) => {
  const cfg = loadConfig();
  const draftKey = typeof req.body?.nvidiaApiKey === "string" && req.body.nvidiaApiKey.trim() ? req.body.nvidiaApiKey.trim() : decryptSecret(cfg.nvidiaKeyVault);
  res.json(await fetchNvidiaModels(draftKey));
});

app.post("/api/config", (req, res) => {
  const current = loadConfig();
  const next = {
    setupCompleted: true,
    providerMode: ["nvidia", "ollama", "hybrid"].includes(req.body?.providerMode) ? req.body.providerMode : current.providerMode,
    nvidiaModel: String(req.body?.nvidiaModel || current.nvidiaModel).trim(),
    ollamaModel: String(req.body?.ollamaModel ?? current.ollamaModel).trim(),
    nvidiaKeyVault: req.body?.clearNvidiaKey ? "" : (typeof req.body?.nvidiaApiKey === "string" && req.body.nvidiaApiKey.trim() ? encryptSecret(req.body.nvidiaApiKey.trim()) : current.nvidiaKeyVault),
    agentCmdEnabled: typeof req.body?.agentCmdEnabled === "boolean" ? req.body.agentCmdEnabled : current.agentCmdEnabled
  };
  saveConfig(next);
  const plainKey = decryptSecret(next.nvidiaKeyVault);
  res.json({ ok: true, ...next, nvidiaKeyVault: undefined, hasNvidiaKey: Boolean(plainKey), maskedNvidiaKey: maskKey(plainKey) });
});

app.get("/api/git/auth/status", (_req, res) => {
  const s = loadSecrets();
  const token = decryptSecret(s.githubTokenEnc || "");
  res.json({ authenticated: Boolean(token), login: s.githubLogin || "" });
});

app.post("/api/git/auth/token", async (req, res) => {
  const token = String(req.body?.token || "").trim();
  if (!token) return res.status(400).json({ error: "Token vazio." });
  const r = await fetch("https://api.github.com/user", { headers: { Authorization: `Bearer ${token}`, "User-Agent": "Local-AI-Hub/1.0" } });
  if (!r.ok) return res.status(401).json({ error: "Token inválido." });
  const user = await r.json();
  saveSecrets({ githubLogin: user.login || "", githubTokenEnc: encryptSecret(token) });
  res.json({ ok: true, login: user.login || "" });
});

app.post("/api/git/auth/device/start", async (_req, res) => {
  if (!GITHUB_CLIENT_ID) return res.status(400).json({ error: "Defina GITHUB_CLIENT_ID no ambiente." });
  const r = await fetch("https://github.com/login/device/code", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ client_id: GITHUB_CLIENT_ID, scope: "repo" })
  });
  const data = await r.json();
  if (!r.ok || !data.device_code) return res.status(400).json({ error: data.error_description || "Falha no Device Flow." });
  res.json({ device_code: data.device_code, user_code: data.user_code, verification_uri: data.verification_uri, interval: data.interval || 5 });
});

app.post("/api/git/auth/device/poll", async (req, res) => {
  const deviceCode = String(req.body?.device_code || "").trim();
  if (!GITHUB_CLIENT_ID || !deviceCode) return res.status(400).json({ error: "Parâmetros inválidos." });
  const r = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ client_id: GITHUB_CLIENT_ID, device_code: deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" })
  });
  const data = await r.json();
  if (data.error) return res.json({ status: "pending", error: data.error });
  const token = String(data.access_token || "").trim();
  const u = await fetch("https://api.github.com/user", { headers: { Authorization: `Bearer ${token}`, "User-Agent": "Local-AI-Hub/1.0" } });
  const user = u.ok ? await u.json() : {};
  saveSecrets({ githubLogin: user.login || "", githubTokenEnc: encryptSecret(token) });
  res.json({ status: "authenticated", login: user.login || "" });
});

app.post("/api/git/auth/logout", (_req, res) => {
  if (fs.existsSync(SECRETS_FILE)) fs.unlinkSync(SECRETS_FILE);
  res.json({ ok: true });
});

app.post("/api/git/push", async (req, res) => {
  const cfg = loadConfig();
  if (!cfg.agentCmdEnabled) return res.status(403).json({ error: "Ative CMD/Agente em Configurar." });
  const token = decryptSecret(loadSecrets().githubTokenEnc || "");
  if (!token) return res.status(401).json({ error: "Faça login no GitHub pelo Hub primeiro." });
  const repoDir = fs.existsSync(path.join(__dirname, ".git")) ? __dirname : SANDBOX_DIR;
  const remote = String(req.body?.remote || "origin").trim();
  const branch = String(req.body?.branch || "main").trim();
  try {
    const out = await runGitNonInteractive(["push", "-u", remote, branch], repoDir, token);
    res.json({ ok: true, ...out });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    const userMessage = String(req.body?.message || "").trim();
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-8) : [];
    if (!userMessage) return res.status(400).json({ error: "Mensagem vazia." });

    const savedFact = tryCaptureMemory(userMessage);
    if (savedFact) return res.json({ reply: `Anotado: ${savedFact}.`, provider: "memory", model: "memory.json", role: "memory", usedFallback: false });

    const action = detectNaturalAction(userMessage);
    if (action) {
      const cfg = loadConfig();
      if (!cfg.agentCmdEnabled) return res.json({ reply: "CMD/Agente desativado em Configurar.", provider: "agent-guard", model: "config.local.json", role: "guard", usedFallback: false });
      try {
        if (action.kind === "install") {
          const out = await ensureInstalled(action.target);
          return res.json({ reply: `${out.alreadyInstalled ? "Já instalado" : "Instalado e PATH atualizado"} (${out.packageId}).\n${out.stdout || "OK"}`.trim(), provider: "agent", model: out.command, role: "install", usedFallback: false });
        }
        const out = await runWhitelistedCmd(action.cmd);
        return res.json({ reply: [out.stdout, out.stderr].filter(Boolean).join("\n") || "(sem saída)", provider: "agent", model: out.command, role: "cmd", usedFallback: false });
      } catch (err) {
        return res.json({ reply: `Falha ao executar ação: ${err.message}`, provider: "agent", model: action.kind, role: "error", usedFallback: false });
      }
    }

    res.json(await generateAssistantReply(userMessage, history, { nvidiaModel: req.body?.nvidiaModel, ollamaModel: req.body?.ollamaModel }));
  } catch (err) {
    console.error("[HUB] Erro em /api/chat:", err.message);
    res.status(500).json({ error: err.message || "Falha no chat." });
  }
});

app.post("/api/agent/run", async (req, res) => {
  try {
    const cfg = loadConfig();
    if (!cfg.agentCmdEnabled) return res.status(403).json({ error: "Execução de CMD / Agente desativada." });
    if (typeof req.body?.install === "string" && req.body.install.trim()) return res.json({ ok: true, mode: "install", ...(await ensureInstalled(req.body.install.trim().toLowerCase())) });
    if (typeof req.body?.cmd === "string" && req.body.cmd.trim()) return res.json({ ok: true, mode: "cmd", ...(await runWhitelistedCmd(req.body.cmd)) });
    if (!agentModule || typeof agentModule.runAgentPipeline !== "function") return res.status(501).json({ error: "Módulo de agente não encontrado." });
    const goal = String(req.body?.goal || "").trim();
    if (!goal) return res.status(400).json({ error: "Objetivo vazio." });
    res.json(await agentModule.runAgentPipeline({ goal, dryRun: Boolean(req.body?.dryRun), confirmProtected: Boolean(req.body?.confirmProtected), callModel: async ({ prompt }) => (await generateAssistantReply(prompt)).reply }));
  } catch (err) {
    res.status(500).json({ error: err.message || "Falha no agente." });
  }
});

app.post("/api/tts", async (req, res) => {
  if (Date.now() < ttsDownUntil) return res.status(503).json({ error: "TTS offline (cooldown)." });
  try {
    const cleanText = sanitizeForSpeech(req.body?.text);
    if (!cleanText) return res.status(400).json({ error: "Texto vazio para TTS." });
    const body = { text: cleanText, language: req.body?.language || "pt" };
    if (req.body?.speaker_wav || TTS_SPEAKER_WAV) body.speaker_wav = req.body?.speaker_wav || TTS_SPEAKER_WAV;
    const ttsRes = await fetch(TTS_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!ttsRes.ok) return res.status(ttsRes.status).send(await ttsRes.text());
    res.setHeader("Content-Type", "audio/wav");
    res.send(Buffer.from(await ttsRes.arrayBuffer()));
  } catch {
    ttsDownUntil = Date.now() + 15000;
    res.status(503).json({ error: "TTS offline." });
  }
});

app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.listen(PORT, () => console.log(`Local AI Hub rodando em http://localhost:${PORT}`));