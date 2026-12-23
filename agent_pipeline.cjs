const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const BASE_DIR = "C:\\JarVS";
const SANDBOX_DIR = path.join(BASE_DIR, "sandbox");
const PROTECTED_FILES = new Set([
  "server.js",
  "server.cjs",
  "start_jarvs.bat",
  "package.json"
]);

function ensureSandbox() {
  fs.mkdirSync(SANDBOX_DIR, { recursive: true });
}

function resolveSandboxPath(targetPath) {
  ensureSandbox();
  const clean = String(targetPath || "").replace(/^[/\\]+/, "");
  const full = path.resolve(SANDBOX_DIR, clean);
  const root = path.resolve(SANDBOX_DIR) + path.sep;
  if (!full.startsWith(root)) {
    throw new Error("Caminho fora da sandbox bloqueado.");
  }
  const baseName = path.basename(full).toLowerCase();
  if (PROTECTED_FILES.has(baseName)) {
    throw new Error(`Arquivo protegido (${baseName}) exige confirmação manual.`);
  }
  return full;
}

function validateSyntax(filePath) {
  return new Promise((resolve) => {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === ".js" || ext === ".cjs" || ext === ".mjs") {
      execFile(process.execPath, ["-c", filePath], (err, _out, stderr) => {
        resolve({ ok: !err, detail: err ? (stderr || err.message).trim() : "syntax ok" });
      });
      return;
    }
    if (ext === ".py") {
      execFile("python", ["-m", "py_compile", filePath], (err, _out, stderr) => {
        resolve({ ok: !err, detail: err ? (stderr || err.message).trim() : "py_compile ok" });
      });
      return;
    }
    resolve({ ok: true, detail: "sem validador para extensão" });
  });
}

async function callPlanner({ goal, callModel }) {
  const prompt = [
    "Você é o PLANEJADOR da F.R.I.D.A.Y.",
    "Responda APENAS com JSON válido no formato:",
    '{"summary":"...","steps":[{"file":"nome.js","content":"..."}]}',
    "Regras: no máximo 3 arquivos pequenos dentro da sandbox; nunca altere server.cjs ou start_jarvs.bat.",
    `Objetivo: ${goal}`
  ].join("\n");

  const raw = await callModel({ role: "planner", prompt });
  const match = String(raw || "").match(/\{[\s\S]*\}/);
  if (!match) throw new Error("Planejador não retornou JSON válido.");
  const plan = JSON.parse(match[0]);
  if (!Array.isArray(plan.steps)) plan.steps = [];
  return plan;
}

async function runAgentPipeline({ goal, dryRun = false, confirmProtected = false, callModel }) {
  if (!goal || !String(goal).trim()) {
    throw new Error("Objetivo vazio.");
  }

  const lowerGoal = goal.toLowerCase();
  const mentionsProtected = [...PROTECTED_FILES].some((f) => lowerGoal.includes(f));
  if (mentionsProtected && !confirmProtected) {
    return {
      status: "needs_confirmation",
      voice_summary: "Esse pedido cita arquivo crítico do Hub. Confirme antes de eu mexer.",
      plan: [],
      applied: []
    };
  }

  const plan = await callPlanner({ goal, callModel });
  const applied = [];

  if (!dryRun) {
    for (const step of plan.steps.slice(0, 3)) {
      const target = resolveSandboxPath(step.file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(step.content ?? ""), "utf8");
      const check = await validateSyntax(target);
      applied.push({ file: target, check });
    }
  }

  const voiceSummary = dryRun
    ? `Plano pronto com ${plan.steps.length} etapa(s) na sandbox.`
    : `Feito. Apliquei ${applied.length} arquivo(s) na sandbox.`;

  return {
    status: dryRun ? "dry_run" : "done",
    summary: plan.summary || goal,
    plan: plan.steps.map((s) => s.file),
    applied,
    voice_summary: voiceSummary
  };
}

module.exports = { runAgentPipeline, SANDBOX_DIR };