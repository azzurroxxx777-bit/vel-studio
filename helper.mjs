#!/usr/bin/env node
// Помощник студии «Диспетчер Вэл»: связывает сайт с Claude, Codex и Gemini,
// которые уже стоят на этом компьютере и работают по твоей подписке.
//
// Он умеет ровно пять вещей:
//   - посмотреть, какие из этих программ есть;
//   - задать модели вопрос с сайта и вернуть ответ;
//   - попросить Codex или Gemini нарисовать картинку и вернуть её;
//   - открыть окно входа самой программы;
//   - открыть общедоступную страницу интернета: новость, источник факта, ссылку
//     на образец. Без твоих входов на сайты; адреса домашней сети закрыты.
// Команд с сайта он не выполняет, твоих файлов не читает и не отправляет, паролей
// и ключей не видит, сам себя не обновляет. Из файлов берёт один: картинку,
// которую программа только что нарисовала по этому заданию. Модель тоже работает
// без доступа к файлам и командам: только текст задания, картинки к нему и поиск
// в интернете.
//
// Слушает он только этот компьютер и отвечает одному сайту — тому, с которого
// его поставили, и только по ключу из команды установки.
//
// Это один файл без чужих библиотек, чтобы его можно было прочитать целиком.
//
//   node helper.mjs open <сайт> <ключ>  открыть этот компьютер для студии в браузере
//   node helper.mjs pair <сайт> <код>   подключить к студии на сервере
//   node helper.mjs start               запустить в фоне
//   node helper.mjs status              что видно на этом компьютере
//   node helper.mjs remove              отключить и убрать всё за собой

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { homedir, hostname, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = 3;
const ME = fileURLToPath(import.meta.url);
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const HOME = homedir();
const LOCAL = process.env.LOCALAPPDATA ?? join(HOME, "AppData", "Local");
const DIR = process.env.VEL_HELPER_DIR ?? (WIN ? join(LOCAL, "VelStudio") : MAC ? join(HOME, "Library", "Application Support", "VelStudio") : join(HOME, ".local", "share", "vel-studio-helper"));
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

const NAME = (process.env.VEL_HELPER_NAME || hostname()).slice(0, 60);
const OS = WIN ? "Windows" : MAC ? "macOS" : "Linux";

const load = () => {
  try {
    return JSON.parse(readFileSync(join(DIR, "helper.json"), "utf8"));
  } catch {
    return null;
  }
};
const save = (cfg) => writeFileSync(join(DIR, "helper.json"), JSON.stringify(cfg), { mode: 0o600 });

/** Журнал: когда, какая программа, сколько секунд. Самих заданий и ответов в нём нет. */
function log(text) {
  const f = join(DIR, "helper.log");
  try {
    if (existsSync(f) && statSync(f).size > 500000) renameSync(f, `${f}.old`);
    appendFileSync(f, `${new Date().toLocaleString("ru-RU")}  ${text}\n`);
  } catch {
    /* журнал не важнее работы */
  }
}

// ------------------------------------------------------------------ запуск программ
/** npm кладёт на Windows обёртку .cmd, а её Node напрямую не запускает: берём из неё настоящий файл. */
export function unwrap(file, text = null) {
  if (!/\.(cmd|bat)$/i.test(file)) return { bin: file, pre: [] };
  const inside = [...(text ?? readFileSync(file, "utf8")).matchAll(/"%~?dp0%?\\([^"%]+\.(?:exe|cjs|mjs|js))"/gi)].map((m) => m[1]).filter((p) => !/(^|\\)node\.exe$/i.test(p)).pop();
  if (!inside) return null;
  const real = join(dirname(file), ...inside.split("\\"));
  return /\.exe$/i.test(real) ? { bin: real, pre: [] } : { bin: process.execPath, pre: [real] };
}

/** Где искать: PATH сейчас, PATH из окна, где помощника ставили, и обычные места установки. */
function places() {
  const nvm = join(HOME, ".nvm", "versions", "node");
  const usual = WIN
    ? [join(HOME, ".local", "bin"), join(process.env.APPDATA ?? join(HOME, "AppData", "Roaming"), "npm"), join(LOCAL, "agy", "bin"), join(LOCAL, "Programs", "OpenAI", "Codex", "bin")]
    : [join(HOME, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", join(HOME, ".npm-global", "bin"), join(HOME, ".volta", "bin"), join(HOME, ".bun", "bin"), ...(existsSync(nvm) ? readdirSync(nvm).reverse().map((v) => join(nvm, v, "bin")) : [])];
  return [...new Set([...(process.env.PATH ?? "").split(delimiter), ...(load()?.path ?? "").split(delimiter), ...usual].filter(Boolean))];
}
function where(name) {
  for (const d of places()) for (const e of WIN ? [".exe", ".cmd"] : [""]) {
    const f = join(d, name + e);
    if (!existsSync(f)) continue;
    const hit = unwrap(f);
    if (hit) return hit;
  }
  return null;
}

function kill(child) {
  if (!child.pid) return;
  if (WIN) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
  else try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    /* уже закончила */
  }
}

/** С ключом или чужим адресом в окружении программы молча пошли бы мимо подписки и списали бы деньги. */
function clean() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|CLAUDECODE|CLAUDE_CODE_(?!OAUTH_TOKEN|GIT_BASH_PATH).*|OPENAI_API_KEY|OPENAI_BASE_URL|CODEX_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY)$/i.test(k)) delete env[k];
  return env;
}

function run({ bin, pre }, args, { cwd = tmpdir(), stdin = "", ms = 40000, signal } = {}) {
  return new Promise((ok) => {
    let out = "";
    let err = "";
    let why = "";
    const child = spawn(bin, [...pre, ...args], { cwd, env: clean(), windowsHide: true, detached: !WIN });
    const stop = (w) => {
      why ||= w;
      kill(child);
    };
    const t = setTimeout(() => stop("time"), ms);
    const halt = () => stop("stop");
    signal?.addEventListener("abort", halt, { once: true });
    const end = (code) => {
      clearTimeout(t);
      signal?.removeEventListener("abort", halt);
      ok({ code, out, err, why });
    };
    child.on("error", (e) => {
      err += e.message;
      end(-1);
    });
    child.on("close", end);
    child.stdout.setEncoding("utf8").on("data", (d) => out.length < 32e6 && (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => err.length < 2e6 && (err += d));
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
    if (signal?.aborted) halt();
  });
}

// ------------------------------------------------------------------ программы
const rows = (out) => String(out).split("\n").flatMap((l) => {
  try {
    return l.trim() ? [JSON.parse(l)] : [];
  } catch {
    return [];
  }
});

/** Итог Claude: текст ответа или причина отказа словами самой программы. */
export function readClaude(out) {
  const all = rows(out);
  const r = all.findLast((x) => x.type === "result");
  const stop = all.some((x) => x.type === "rate_limit_event" && x.rate_limit_info?.status === "rejected");
  if (!r) return { text: "", why: stop ? "usage limit" : "нет ответа" };
  if (r.is_error || r.subtype !== "success") return { text: "", why: `${stop ? "usage limit. " : ""}${r.result || (r.errors ?? []).join("; ") || r.subtype}` };
  return { text: r.structured_output ? JSON.stringify(r.structured_output) : String(r.result ?? ""), why: "" };
}

/** Итог Gemini. */
export function readAgy(out) {
  const last = rows(out).findLast((e) => e.event === "result")?.result;
  if (!last) return { text: "", why: "нет ответа", id: null };
  if (last.status !== "SUCCESS") return { text: "", why: last.error || last.status, id: last.conversation_id };
  return { text: last.structured_output ? JSON.stringify(last.structured_output) : String(last.response ?? ""), why: "", id: last.conversation_id };
}

/** Что выключить у Codex: всё, чем он трогает компьютер. Поиску нужен code_mode_host, его не трогаем. */
const TOUCH = /shell|exec|browser|computer_use|plugin|^apps$|multi_agent|hooks|goals|image_generation|view_image|skill|memories|workspace_dep|worktrees|tool_suggest|sleep_tool|js_repl|artifact|in_app_browser/;
const DRAW = "image_generation"; // остаётся включённым, только когда просят картинку
export const turnOff = (list) => String(list).split("\n").map((l) => l.trim().split(/\s+/)).filter((x) => x.length > 1 && x.at(-1) === "true" && TOUCH.test(x[0])).map((x) => x[0]);
let codexHas = { at: 0, list: null };
/** Старая версия списка не знает, и закрыть ей файлы нечем: тогда отказ, а не работа с открытыми. */
async function codexOff(p, draw) {
  if (Date.now() - codexHas.at > 600000) {
    const { out } = await run(p, ["features", "list"]);
    codexHas = { at: Date.now(), list: /^shell_tool\s/m.test(out) ? turnOff(out) : null };
  }
  if (!codexHas.list || (draw && !codexHas.list.includes(DRAW))) return null;
  return codexHas.list.filter((f) => !draw || f !== DRAW).flatMap((f) => ["--disable", f]);
}

const KINDS = [["png", /^\x89PNG/], ["jpg", /^\xff\xd8\xff/], ["webp", /^RIFF[^]{4}WEBP/]];
/**
 * Картинка, которую программа нарисовала в этом разговоре. Папка названа номером
 * разговора, поэтому других файлов в ней нет; вид проверяем по содержимому.
 * `given` — образцы из задания: Gemini кладёт рядом их копии.
 */
export function takePicture(dir, given = []) {
  const found = [];
  const walk = (d) => {
    for (const x of existsSync(d) ? readdirSync(d, { withFileTypes: true }) : []) {
      const f = join(d, x.name);
      if (x.isDirectory()) walk(f);
      if (!x.isFile() || statSync(f).size > 30e6) continue;
      const b = readFileSync(f);
      const ext = KINDS.find(([, sign]) => sign.test(b.subarray(0, 12).toString("latin1")))?.[0];
      if (ext && !given.some((g) => b.equals(g))) found.push({ at: statSync(f).mtimeMs, ext, data: b.toString("base64") });
    }
  };
  walk(dir);
  const last = found.sort((a, b) => b.at - a.at)[0];
  return last ? { ext: last.ext, data: last.data } : null;
}
const NUMBER = /^[0-9a-f-]{36}$/; // номер разговора: из него складывается путь, поэтому только такой

const SAY = "Задание целиком в сообщении. Ответ — только JSON по схеме, без вопросов и пояснений.";
const MIME = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

export const PROGRAMS = {
  claude: {
    name: "Claude", cmd: "claude", login: ["auth", "login"],
    async state(p) {
      const r = await run(p, ["auth", "status"]);
      const j = JSON.parse(r.out.slice(r.out.indexOf("{")));
      return j.loggedIn ? { state: "ready", plan: String(j.subscriptionType ?? "").slice(0, 20) } : { state: "login" };
    },
    async ask(p, t, dir, signal) {
      const tool = t.search ? "WebSearch,WebFetch" : ""; // из инструментов только поиск, и тот по просьбе
      const args = ["-p", ...(t.model ? ["--model", t.model] : []), "--effort", t.effort, "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--system-prompt", SAY, "--tools", tool, ...(tool ? ["--allowedTools", tool] : []), "--disable-slash-commands", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--permission-prompts", "none", ...(t.schema ? ["--json-schema", JSON.stringify(t.schema)] : [])];
      const content = [{ type: "text", text: t.prompt }, ...t.images.map((x) => ({ type: "image", source: { type: "base64", media_type: MIME[x.ext], data: x.data } }))];
      const r = await run(p, args, { cwd: dir, stdin: `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`, ms: t.ms, signal });
      const { text, why } = readClaude(r.out);
      return { ...r, text, said: `${why}\n${r.err}` };
    },
  },
  codex: {
    name: "Codex", cmd: "codex", login: ["login"],
    async state(p) {
      return { state: (await run(p, ["login", "status"])).code === 0 ? "ready" : "login" };
    },
    async ask(p, t, dir, signal) {
      const off = await codexOff(p, t.draw);
      if (!off) return { text: "", said: "unknown option: features" };
      const files = await put(dir, t.images);
      const answer = join(dir, "answer.txt");
      const work = join(dir, "work");
      mkdirSync(work);
      const args = ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--ephemeral", "--ignore-user-config", "--ignore-rules", ...off, "-c", "tools.view_image=false", "-c", `model_reasoning_effort="${t.effort}"`, ...(t.search ? ["-c", "tools.web_search=true"] : []), ...(t.model ? ["--model", t.model] : []), "-C", work, "-o", answer, ...files.flatMap((f) => ["-i", f])];
      if (t.schema) {
        await writeFile(join(dir, "schema.json"), JSON.stringify(t.schema));
        args.push("--output-schema", join(dir, "schema.json"));
      }
      if (t.draw) {
        const r = await run(p, [...args, "--json", "-"], { cwd: work, stdin: t.prompt, ms: t.ms, signal });
        const all = rows(r.out);
        const id = all.find((x) => x.type === "thread.started")?.thread_id;
        const said = all.map((x) => (x.type === "error" || x.type === "turn.failed" ? x.message ?? x.error?.message : x.item?.type === "agent_message" ? x.item.text : "")).filter(Boolean).join("\n");
        if (!NUMBER.test(id ?? "")) return { ...r, text: "", said: `${r.err}\n${said}` };
        const made = join(process.env.CODEX_HOME || join(HOME, ".codex"), "generated_images", id);
        const image = takePicture(made);
        rmSync(made, { recursive: true, force: true });
        return { ...r, text: "", image, said: `${r.err}\n${said}` };
      }
      const r = await run(p, [...args, "-"], { cwd: work, stdin: t.prompt, ms: t.ms, signal });
      const text = r.code === 0 ? await readFile(answer, "utf8").catch(() => "") : "";
      return { ...r, text, said: `${r.err}\n${r.out}` };
    },
  },
  gemini: {
    name: "Gemini", cmd: "agy", login: ["login"],
    async state(p) {
      const r = await run(p, ["login", "--status"], { ms: 60000 });
      if (/unexpected argument|unknown (command|flag)/i.test(r.err + r.out)) return { state: "old" };
      return { state: r.code === 0 ? "ready" : "login" };
    },
    async ask(p, t, dir, signal) {
      const work = join(dir, "work");
      mkdirSync(work);
      const names = (await put(work, t.images)).map((f) => f.slice(work.length + 1));
      // Права на один запуск: команды, запись, браузер и подключения закрыты; читать можно только эту пустую папку.
      const rights = { agentMode: "", toolPermission: "request-review", permissions: { allow: t.search ? ["read_url(*)"] : [], deny: ["command(*)", "write_file(*)", "execute_url(*)", "mcp(*)"] } };
      const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--no-server", "--disable-slash-commands", "--log-file", join(dir, "agy.log"), "--settings", JSON.stringify(rights), "--effort", t.effort, ...(t.model ? ["--model", t.model] : [])];
      if (t.schema) {
        await writeFile(join(dir, "schema.json"), JSON.stringify(t.schema));
        args.push("--json-schema", join(dir, "schema.json"));
      }
      const lead = names.length ? `Картинки к заданию лежат в текущей папке, сначала открой каждую и рассмотри, порядок как в задании: ${names.join(", ")}.\n\n` : "";
      const r = await run(p, args, { cwd: work, stdin: `${JSON.stringify({ event: "user", message: { content: lead + t.prompt } })}\n`, ms: t.ms, signal });
      const { text, why, id } = readAgy(r.out);
      const known = NUMBER.test(id ?? "");
      const image = t.draw && known ? takePicture(join(HOME, ".gemini", "antigravity-cli", "brain", id), t.images.map((x) => Buffer.from(x.data, "base64"))) : null;
      if (known) for (const x of [`conversations/${id}.db`, `conversations/${id}.db-wal`, `conversations/${id}.db-shm`, `brain/${id}`]) rmSync(join(HOME, ".gemini", "antigravity-cli", x), { recursive: true, force: true });
      return { ...r, text, image, said: `${why}\n${t.draw ? text : ""}\n${r.err}` };
    },
  },
};

const put = (dir, images) => Promise.all(images.map(async (x, i) => {
  const f = join(dir, `${String(i + 1).padStart(2, "0")}.${x.ext}`);
  await writeFile(f, Buffer.from(x.data, "base64"));
  return f;
}));

/** Что стоит на компьютере и готово ли к работе. */
export async function look() {
  const all = await Promise.all(Object.entries(PROGRAMS).map(async ([id, x]) => {
    const p = where(x.cmd);
    if (!p) return [id, { state: "none" }];
    return [id, await x.state(p).catch((e) => ({ state: "fail", why: String(e.message).slice(0, 200) }))];
  }));
  return Object.fromEntries(all);
}

/** Почему программа не ответила: одно из слов, которые понимает сайт. */
export function reason(said, why = "") {
  if (why === "stop") return "STOP";
  if (why === "time") return "TIME";
  if (/unknown (option|argument|feature)|unexpected argument|unrecognized (option|argument|subcommand)/i.test(said)) return "OLD";
  if (/usage limit|rate limit|hit your .{0,20}limit|quota|exhausted|\b429\b/i.test(said)) return "LIMIT";
  if (/not eligible|not (currently )?available in your (location|country|region)|unsupported.{0,20}(country|region)/i.test(said)) return "PLACE";
  if (/not logged in|(log|sign) ?in|authenticat|oauth|credential|\b401\b|api key/i.test(said)) return "LOGIN";
  return "ERROR";
}

/** Задание с сайта. Берём только известные поля известного вида: сайту верим не больше, чем нужно. */
export function accept(t) {
  const str = (v, max) => typeof v === "string" && v.length <= max;
  if (!Object.hasOwn(PROGRAMS, t?.brain) || !str(t.prompt, 3e6) || !t.prompt) throw new Error("непонятное задание");
  const images = Array.isArray(t.images) ? t.images : [];
  if (images.length > 12 || images.some((x) => !Object.hasOwn(MIME, x?.ext) || !str(x.data, 12e6) || !/^[A-Za-z0-9+/=]*$/.test(x.data))) throw new Error("непонятные картинки");
  return {
    brain: t.brain, prompt: t.prompt, images: images.map(({ ext, data }) => ({ ext, data })), search: t.search === true,
    schema: t.schema && typeof t.schema === "object" ? t.schema : null, draw: t.draw === true,
    model: str(t.model, 80) && /^[a-z0-9][\w.:/-]*$/i.test(t.model) ? t.model : null,
    effort: ["low", "medium", "high"].includes(t.effort) ? t.effort : "medium",
    ms: Math.min(1800000, Math.max(60000, Number(t.ms) || 900000)),
  };
}

export async function ask(raw, signal) {
  const t = accept(raw);
  const x = PROGRAMS[t.brain];
  if (t.draw && t.brain === "claude") return { ok: false, code: "CANT" };
  const p = where(x.cmd);
  if (!p) return { ok: false, code: "NONE" };
  const dir = await mkdtemp(join(tmpdir(), "vel-")); // пустая папка: рядом нет ничьих файлов и правил
  try {
    const r = await x.ask(p, t, dir, signal);
    if (t.draw ? r.image && !r.why : r.text.trim() && !r.why) return t.draw ? { ok: true, image: r.image } : { ok: true, text: r.text };
    const code = reason(r.said, r.why);
    // Программа отработала, а картинки нет: отказалась рисовать такое или не умеет.
    return { ok: false, code: t.draw && r.code === 0 && code === "ERROR" ? "BLANK" : code, tail: r.said.trim().split(/\r?\n/).slice(-12).join("\n").replaceAll(HOME, "~").slice(-1500) };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Вход делает сама программа в своём окне. Помощник окно только открывает. */
function signIn(id) {
  const x = PROGRAMS[id];
  const p = x && where(x.cmd);
  if (!p) return false;
  const line = [p.bin, ...p.pre, ...x.login].map((a) => (/^[\w.-]+$/.test(a) ? a : `"${a}"`)).join(" ");
  const go = (bin, args, more = {}) => spawn(bin, args, { env: clean(), detached: true, stdio: "ignore", ...more }).on("error", (e) => log(`окно входа не открылось: ${e.message}`)).unref();
  if (WIN) go("cmd.exe", ["/d", "/s", "/c", `start "Вход: ${x.name}" cmd.exe /d /s /k "${line} & echo. & echo Когда вход закончен, это окно можно закрыть."`], { windowsVerbatimArguments: true, windowsHide: true });
  else if (MAC) {
    const f = join(DIR, `login-${id}.command`);
    writeFileSync(f, `#!/bin/sh\nclear\n${line}\n`, { mode: 0o700 });
    go("open", [f]);
  } else {
    const term = ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"].find((n) => places().some((d) => existsSync(join(d, n))));
    if (!term) return false;
    go(term, term === "gnome-terminal" ? ["--", "sh", "-c", line] : ["-e", "sh", "-c", line]);
  }
  return true;
}

// ------------------------------------------------------------------ страницы интернета
// Адрес мог прислать посторонний, поэтому всё внутреннее закрыто: сам компьютер,
// домашняя сеть, роутер. Проверяется адрес, с которым соединяемся, а не имя: имя
// могли направить внутрь уже после проверки. Этим же кодом ходит в сеть сервер.
const INNER = new net.BlockList();
for (const [a, n] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]]) INNER.addSubnet(a, n, "ipv4");
for (const [a, n] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]) INNER.addSubnet(a, n, "ipv6");
const WORLD = new net.BlockList(); // у IPv6 проще назвать внешнее: всё прочее — петля, частное или переходники на IPv4
WORLD.addSubnet("2000::", 3, "ipv6");

export function outside(ip) {
  const v = net.isIP(ip);
  if (v === 4) return !INNER.check(ip, "ipv4");
  return v === 6 && WORLD.check(ip, "ipv6") && !INNER.check(ip, "ipv6");
}
const closed = (host) => Object.assign(new Error(`адрес закрыт: ${host}`), { code: "CLOSED" });

/** Замена обычного поиска имени: отдаёт соединению только внешние адреса. */
export function find(host, options, done) {
  lookup(host, { ...options, all: true }, (e, all) => {
    if (e) return done(e);
    const ok = all.filter((x) => outside(x.address));
    if (!ok.length) return done(closed(host));
    if (options.all) done(null, ok);
    else done(null, ok[0].address, ok[0].family);
  });
}

export function check(url, pass) {
  if (!["http:", "https:"].includes(url.protocol)) throw closed(url.protocol);
  if (pass?.includes(url.host)) return false;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.port || url.username || url.password || (net.isIP(host) && !outside(host))) throw closed(url.host); // чужие порты — это службы, а не сайты
  return true;
}

function once(url, { method, headers, body, signal, max, pass }) {
  const guarded = check(url, pass);
  return new Promise((ok, no) => {
    const req = (url.protocol === "https:" ? https : http).request(url, { method, signal, agent: false, headers: { "Accept-Encoding": "gzip, deflate, br", ...headers, ...(body == null ? {} : { "Content-Length": Buffer.byteLength(body) }) }, ...(guarded ? { lookup: find } : {}) }, (res) => {
      const to = res.headers.location;
      if (to && [301, 302, 303, 307, 308].includes(res.statusCode)) {
        res.destroy();
        return ok({ status: res.statusCode, to });
      }
      const open = { gzip: createGunzip, "x-gzip": createGunzip, deflate: createInflate, br: createBrotliDecompress }[res.headers["content-encoding"]?.trim().toLowerCase()];
      const out = open ? res.pipe(open()) : res;
      const parts = [];
      let size = 0;
      res.on("error", no);
      out.on("error", no);
      out.on("data", (x) => {
        parts.push(x);
        if ((size += x.length) > max) { // предел после распаковки: килобайт архива бывает и гигабайтом нулей
          res.destroy();
          no(new Error("страница слишком большая"));
        }
      });
      out.on("end", () => ok({ status: res.statusCode, type: res.headers["content-type"] ?? "", bytes: Buffer.concat(parts) }));
    });
    req.on("error", no);
    req.end(body);
  });
}

/** Страница или файл по чужой ссылке. Каждая переадресация проверяется заново. `pass` — узлы для тестов. */
export async function visit(link, { ms = 20000, max = 12e6, method = "GET", headers = {}, body = null, signal, pass } = {}) {
  const until = AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
  let url = new URL(link);
  for (let hop = 0; hop < 7; hop++) {
    const r = await once(url, { method, headers, body, signal: until, max, pass });
    if (!r.to) return { ...r, ok: r.status >= 200 && r.status < 300, url: url.href };
    url = new URL(r.to, url);
    if (r.status === 303 || (r.status < 303 && method === "POST")) [method, body] = ["GET", null];
  }
  throw new Error("слишком много переадресаций");
}

// Называемся собой: издания отвечают так же, а TikTok отдаёт страницу, которую «браузеру» показывать не стал бы без проверки.
const UA = { "User-Agent": "Mozilla/5.0 (compatible; VelStudio/2)", "Accept-Language": "ru,en;q=0.8" };
const opened = [];
/** Страница для студии в браузере. Отправить можно одно: запрос к Google Новостям, который раскрывает ссылку на статью. */
async function page({ url, form }, signal) {
  const now = Date.now();
  while (opened[0] < now - 3600000) opened.shift();
  if (opened.push(now) > 1500) throw new Error("слишком много страниц за час"); // выпуск новостей открывает около двухсот
  if (typeof url !== "string" || url.length > 4000) throw new Error("непонятный адрес");
  const send = typeof form === "string" && form.length < 20000 && new URL(url).origin === "https://news.google.com";
  return visit(url, { ms: 25000, max: 30e6, signal, headers: { ...UA, ...(send ? { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" } : {}) }, ...(send ? { method: "POST", body: form } : {}) });
}

// ------------------------------------------------------------------ студия в браузере
// Сайт открыт на этом же компьютере и приходит сюда сам, напрямую.
export const PORTS = [47215, 47216, 47217];
const print = (s) => createHash("sha256").update(s).digest("hex");

async function read(req, max = 150e6) {
  const parts = [];
  let size = 0;
  for await (const x of req) {
    if ((size += x.length) > max) throw new Error("слишком большое задание");
    parts.push(x);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
}

/** `on` — что умеем: { state, ask, page, login, leave }. Кого пускать, перечитываем на каждом запросе. */
export async function serve(on, doors = () => load()?.doors ?? [], ports = PORTS) {
  const server = http.createServer(async (req, res) => {
    const site = req.headers.origin ?? "";
    const mine = doors().filter((d) => d.site === site);
    // Чужая страница могла направить своё имя на этот адрес: имя узла тоже сверяем.
    if (!mine.length || !/^127\.0\.0\.1:\d+$/.test(req.headers.host ?? "")) return res.writeHead(403).end();
    res.setHeader("Access-Control-Allow-Origin", site);
    res.setHeader("Vary", "Origin");
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "OPTIONS") return res.writeHead(204, { "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "authorization, content-type", "Access-Control-Allow-Private-Network": "true", "Access-Control-Max-Age": "600" }).end();
    const key = /^Bearer ([\w-]{32,60})$/.exec(req.headers.authorization ?? "")?.[1];
    const does = req.method === "POST" && Object.hasOwn(on, req.url.slice(1)) ? on[req.url.slice(1)] : null;
    if (!key || !mine.some((d) => d.key === print(key))) return res.writeHead(401).end();
    if (!does) return res.writeHead(404).end();
    const gone = new AbortController();
    res.on("close", () => gone.abort()); // вкладку закрыли: ответ никому не нужен, программу останавливаем
    try {
      await does({ body: await read(req), res, signal: gone.signal, door: { site, key: print(key) } });
    } catch (e) {
      if (!res.headersSent) res.writeHead(422, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, code: "ERROR", message: e.message }));
    }
  });
  server.requestTimeout = 0;
  for (const port of ports) if (await new Promise((ok) => {
    server.once("error", () => ok(false));
    server.listen(port, "127.0.0.1", () => ok(true));
  })) return server;
  return null; // все три заняты чужими программами
}

// ------------------------------------------------------------------ студия на сервере
async function call(site, key, path, body, ms = 60000, signal = null) {
  const r = await fetch(`${site}/helper/${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Vel": "1", ...(key ? { Authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body), signal: AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw Object.assign(new Error(j?.error?.message ?? `сайт ответил ${r.status}`), { status: r.status });
  return j;
}

const PIPE = WIN ? `\\\\.\\pipe\\vel-studio-${createHash("sha256").update(DIR).digest("hex").slice(0, 16)}` : join(DIR, "helper.sock");

/** Остановить того, кто уже работает. Возвращает true, если он был. */
const stopOther = () => new Promise((ok) => {
  const s = net.connect(PIPE, () => s.end("stop"));
  s.on("error", () => ok(false));
  s.on("close", () => setTimeout(() => ok(true), 700));
});

/** Второй такой же помощник не нужен: место занимает тот, кто первым открыл свой канал. */
const single = (onstop) => new Promise((ok, no) => {
  const s = net.createServer((c) => c.on("error", () => {}).on("data", (d) => String(d) === "stop" && onstop()));
  s.on("error", no);
  if (!WIN) rmSync(PIPE, { force: true });
  s.listen(PIPE, () => ok(s));
});

async function work() {
  const cfg = load();
  if (!cfg?.key && !cfg?.doors?.length) return console.log("Компьютер ещё не подключён. Возьми команду на сайте студии.");
  if (!WIN && await stopOther()) await wait(300);
  const tasks = new Map();
  await single(() => {
    for (const ac of tasks.values()) ac.abort();
    setTimeout(() => process.exit(0), 300);
  }).catch(() => process.exit(0)); // уже работает
  let programs = await look();
  let looked = Date.now();
  let quick = 0; // до этого времени проверяем часто: человек сейчас входит в программу
  let looking = null;
  let poke = null; // оборвать ожидание, чтобы сразу рассказать сайту новое
  const recheck = () => (looking ??= look().then((now) => {
    looking = null;
    looked = Date.now();
    if (JSON.stringify(now) === JSON.stringify(programs)) return;
    programs = now;
    poke?.abort();
  }));
  log(`запущен, ${Object.entries(programs).map(([k, v]) => `${k}: ${v.state}`).join(", ")}`);

  const answer = async (t, signal) => {
    const from = Date.now();
    const r = await ask(t, signal).catch((e) => ({ ok: false, code: "ERROR", tail: e.message }));
    log(`${String(t?.brain).slice(0, 12)}: ${r.ok ? (r.image ? "картинка готова" : "ответ готов") : r.code}, ${Math.round((Date.now() - from) / 1000)} с`);
    if (r.code === "LOGIN" || r.code === "OLD") recheck();
    return r;
  };
  if (cfg.doors?.length) {
    const json = (res, body) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    const s = await serve({
      async state({ body, res }) {
        if (body.look || Date.now() - looked > 600000) await recheck();
        json(res, { v: VERSION, name: NAME, os: OS, programs });
      },
      async ask({ body, res, signal }) {
        // Модель думает минутами. Пробелы перед ответом не дают браузеру решить, что связь умерла.
        res.writeHead(200, { "Content-Type": "application/json" }).write(" ");
        const beat = setInterval(() => res.write(" "), 10000);
        const r = await answer(body, signal).finally(() => clearInterval(beat));
        res.end(JSON.stringify(r));
      },
      async page({ body, res, signal }) {
        const p = await page(body, signal);
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Access-Control-Expose-Headers": "X-Page-Status, X-Page-Url, X-Page-Type", "X-Page-Status": p.status, "X-Page-Url": p.url, "X-Page-Type": String(p.type).replace(/[^\x20-\x7e]/g, "") }).end(p.bytes);
      },
      login: async ({ body, res }) => json(res, { ok: Object.hasOwn(PROGRAMS, body.brain) && signIn(body.brain) }),
      async leave({ res, door }) {
        const now = load() ?? {};
        // «Отключить» обещает убрать помощника с компьютера, поэтому уходят ключи всех браузеров этого сайта:
        // иначе после чистки браузера он остался бы здесь навсегда.
        const doors = (now.doors ?? []).filter((d) => d.site !== door.site);
        json(res, { ok: true });
        await wait(300);
        if (doors.length || now.key) return save({ ...now, doors });
        await cleanUp();
        process.exit(0);
      },
    });
    log(s ? `студия в браузере: порт ${s.address().port}` : "порты для студии в браузере заняты");
  }
  if (!cfg.key) return; // остаётся только дверь: дальше сайт приходит сам

  const take = async (t) => {
    const ac = new AbortController();
    tasks.set(t.id, ac);
    const r = await answer(t, ac.signal);
    // Ответ стоил минут работы и лимита: сеть пропала — ждём её, а не выбрасываем.
    for (let i = 0; i < 40 && !ac.signal.aborted; i++) {
      try {
        await call(cfg.site, cfg.key, "result", { id: t.id, ...r }, 120000);
        break;
      } catch (e) {
        if (e.status && e.status < 500) break;
        await wait(Math.min(15000, 1000 * 2 ** i));
      }
    }
    tasks.delete(t.id);
  };

  for (let pause = 1000; ; ) {
    try {
      if (Date.now() - looked > (Date.now() < quick ? 4000 : 600000)) recheck();
      poke = new AbortController();
      const r = await call(cfg.site, cfg.key, "poll", { v: VERSION, programs, running: [...tasks.keys()], short: Date.now() < quick }, 60000, poke.signal);
      pause = 1000;
      for (const id of r.stop ?? []) tasks.get(id)?.abort();
      for (const t of r.tasks ?? []) if (!tasks.has(t.id)) take(t);
      if (r.look) recheck();
      if (r.login && signIn(r.login)) quick = Date.now() + 600000;
    } catch (e) {
      if (poke?.signal.aborted) continue;
      if (e.status === 410) { // компьютер отключили на сайте
        const { site, key, ...rest } = load() ?? {};
        if (rest.doors?.length) return save(rest); // студии в браузере помощник ещё нужен
        await cleanUp();
        process.exit(0);
      }
      await wait(e.status === 401 ? 600000 : pause); // сайт нас не узнал: подождём, вдруг вспомнит
      pause = Math.min(60000, pause * 2);
    }
  }
}

// ------------------------------------------------------------------ установка
const quiet = (bin, args) => new Promise((ok) => spawn(bin, args, { stdio: "ignore", windowsHide: true }).on("error", () => ok(false)).on("close", (c) => ok(c === 0)));

/** Запуск вместе с компьютером: ярлык в «Автозагрузке», а не служба. Его видно и можно удалить руками. */
export async function autostart(on) {
  if (process.env.VEL_HELPER_DIR) return false; // пробный запуск следов не оставляет
  if (WIN) {
    const lnk = join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "Vel Studio.lnk");
    if (!on) return rmSync(lnk, { force: true }), true;
    const q = (s) => `'${s.replaceAll("'", "''")}'`;
    return quiet("powershell.exe", ["-NoProfile", "-Command", `$s=(New-Object -ComObject WScript.Shell).CreateShortcut(${q(lnk)});$s.TargetPath=${q(process.execPath)};$s.Arguments=${q(`"${ME}" start`)};$s.WorkingDirectory=${q(DIR)};$s.WindowStyle=7;$s.Save()`]);
  }
  if (MAC) {
    const f = join(HOME, "Library", "LaunchAgents", "ru.vel-studio.helper.plist");
    await quiet("launchctl", ["unload", f]);
    if (!on) return rmSync(f, { force: true }), true;
    mkdirSync(dirname(f), { recursive: true });
    const x = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
    writeFileSync(f, `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>ru.vel-studio.helper</string><key>ProgramArguments</key><array><string>${x(process.execPath)}</string><string>${x(ME)}</string><string>start</string></array><key>RunAtLoad</key><true/><key>AbandonProcessGroup</key><true/></dict></plist>\n`);
    return true;
  }
  const f = join(HOME, ".config", "autostart", "vel-studio.desktop");
  if (!on) return rmSync(f, { force: true }), true;
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, `[Desktop Entry]\nType=Application\nName=Vel Studio\nExec="${process.execPath}" "${ME}" start\nNoDisplay=true\n`);
  return true;
}

const start = () => spawn(process.execPath, [ME, "run"], { cwd: DIR, detached: true, stdio: "ignore", windowsHide: true }).unref();

const WORD = { ready: "готов", login: "стоит, нужен вход", old: "стоит, нужно обновить: agy update", none: "не установлен", fail: "не отвечает" };
const show = (programs) => {
  for (const [id, s] of Object.entries(programs)) console.log(`  ${PROGRAMS[id].name.padEnd(8)}${WORD[s.state] ?? s.state}`);
};

const SITE = /^https?:\/\/[^\s/]+$/;
const lame = () => console.log("Команда неполная. Скопируй её на сайте ещё раз целиком.");
async function settle(cfg) {
  mkdirSync(DIR, { recursive: true });
  await stopOther();
  save({ ...load(), ...cfg, path: process.env.PATH });
  await autostart(true);
  start();
}

async function pair(site, code) {
  if (!SITE.test(site ?? "") || !/^[A-Z0-9]{6,20}$/.test(code ?? "")) return lame();
  const r = await call(site, null, "pair", { code, name: NAME, os: OS, v: VERSION });
  await settle({ site, key: r.key });
  console.log(`\nКомпьютер подключён к студии, вход «${r.login}».\n`);
  show(await look());
  console.log("\nВернись на сайт: он уже видит этот компьютер. Окно можно закрыть.");
}

/** Студия в браузере: ключ придумал сам сайт, здесь от него остаётся только отпечаток. */
async function open(site, key) {
  if (!SITE.test(site ?? "") || !/^[\w-]{32,60}$/.test(key ?? "")) return lame();
  const door = { site, key: print(key) };
  // У каждого браузера свой ключ, поэтому прежние остаются.
  await settle({ doors: [...(load()?.doors ?? []).filter((d) => d.site !== site || d.key !== door.key), door].slice(-8) });
  console.log(`\nКомпьютер готов работать со студией ${site}\n`);
  show(await look());
  console.log("\nВернись в браузер. Спросит доступ к приложениям на этом компьютере - нажми «Разрешить». Это окно можно закрыть.");
}

/** Убрать за собой автозапуск и файлы. Только свои: папку могли указать и чужую. */
async function cleanUp() {
  process.chdir(tmpdir()); // Windows не удаляет папку, в которой кто-то работает
  await autostart(false);
  const mine = ["helper.json", "helper.log", "helper.log.old", "helper.sock", "helper.mjs", "node", ...Object.keys(PROGRAMS).map((k) => `login-${k}.command`)];
  for (const x of mine) try {
    rmSync(join(DIR, x), { recursive: true, force: true });
  } catch {
    /* Windows не даёт удалить node, которым запущен сам помощник: его уберёт строка ниже */
  }
  if (WIN && existsSync(join(DIR, "node"))) spawn("cmd.exe", ["/d", "/s", "/c", `"ping -n 4 127.0.0.1 >nul & rmdir /s /q "${join(DIR, "node")}" & rmdir "${DIR}""`], { windowsVerbatimArguments: true, windowsHide: true, detached: true, stdio: "ignore", cwd: tmpdir() }).unref();
  else try {
    rmdirSync(DIR);
  } catch {
    /* в папке осталось чужое */
  }
}

async function remove() {
  const cfg = load();
  if (cfg?.key) await call(cfg.site, cfg.key, "leave", {}).catch(() => {});
  await stopOther();
  await cleanUp();
  console.log("Компьютер отключён, помощник удалён.");
}

const same = (a, b) => realpathSync(a).toLowerCase() === realpathSync(b).toLowerCase(); // Windows не различает буквы диска
if (process.argv[1] && existsSync(process.argv[1]) && same(process.argv[1], ME)) {
  const [what, ...rest] = process.argv.slice(2);
  const does = { open: () => open(...rest), pair: () => pair(...rest), run: work, start, remove, status: async () => show(await look()) }[what];
  if (!does) console.log("Команды: open, pair, start, status, remove");
  else await Promise.resolve(does()).catch((e) => {
    console.log(`Не получилось: ${e.message}`);
    process.exitCode = 1;
  });
}
