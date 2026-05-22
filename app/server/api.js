#!/usr/bin/env node

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const querystring = require("querystring");
const { spawn, spawnSync } = require("child_process");

const APP_NAME = "xinZip";
const JSON_TYPE = "application/json; charset=utf-8";
const SEVENZIP_COMMANDS = ["7z", "7zz", "7za", "7zr"];
const COMMON_ARCHIVE_EXTENSIONS = /\.(7z|zip|tar|gz|bz2|xz)$/i;
const RAR_VOLUME_PATTERN = /^(.*)\.part(\d+)\.rar$/i;
const ZIP_DOT_VOLUME_PATTERN = /^(.*)\.zip\.(\d{3,})$/i;
const ZIP_VOLUME_PATTERN = /^(.*)\.zip$/i;
const ZIP_NEXT_VOLUME_PATTERN = /^(.*)\.z(\d{2,})$/i;
const SPLIT_VOLUME_PATTERN = /^(.*)\.001$/i;

const BUNDLED_SEVENZIP_BY_ARCH = {
  x64: path.join(__dirname, "..", "vendor", "7zip", "linux-x64", "7zz"),
};

function sendJson(body, statusCode = 200) {
  if (statusCode !== 200) {
    console.log(`Status: ${statusCode}`);
  }
  console.log(`Content-Type: ${JSON_TYPE}`);
  console.log("Cache-Control: no-store");
  console.log("");
  console.log(JSON.stringify(body));
}

function readRequestBody() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

function parseJsonBody(rawBody) {
  if (!rawBody) {
    return {};
  }

  try {
    return JSON.parse(rawBody);
  } catch (error) {
    return {};
  }
}

function normalizeApiName(query, body) {
  return String(query.api || query._api || body.api || "").trim();
}

function getRuntimeDir() {
  const candidates = [
    process.env.TRIM_PKGTMP,
    process.env.TRIM_PKGVAR,
    path.join(os.tmpdir(), APP_NAME),
  ];

  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }

    try {
      fs.mkdirSync(candidate, { recursive: true });
      return candidate;
    } catch (error) {
      continue;
    }
  }

  return os.tmpdir();
}

function getJobsDir() {
  const jobsDir = path.join(getRuntimeDir(), "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  return jobsDir;
}

function getJobPath(jobId) {
  if (!/^[a-f0-9]{24,64}$/i.test(jobId || "")) {
    throw new Error("无效的任务 ID");
  }

  return path.join(getJobsDir(), `${jobId}.json`);
}

function readJob(jobId) {
  const jobPath = getJobPath(jobId);
  if (!fs.existsSync(jobPath)) {
    return null;
  }

  return JSON.parse(fs.readFileSync(jobPath, "utf8"));
}

function writeJob(job) {
  fs.writeFileSync(getJobPath(job.id), JSON.stringify(job, null, 2));
}

function nowIso() {
  return new Date().toISOString();
}

function isReadableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }

    fs.accessSync(filePath, fs.constants.R_OK);
    return true;
  } catch (error) {
    return false;
  }
}

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }

    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch (error) {
    return false;
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseArchiveSelection(filePath) {
  const basename = path.basename(filePath);
  const rarMatch = basename.match(RAR_VOLUME_PATTERN);
  if (rarMatch) {
    const partNumber = Number(rarMatch[2]);
    if (!Number.isFinite(partNumber) || partNumber < 1) {
      return null;
    }

    return {
      kind: "rar",
      basename,
      seriesStem: rarMatch[1],
      outputStem: rarMatch[1],
      partNumber,
    };
  }

  const zipDotMatch = basename.match(ZIP_DOT_VOLUME_PATTERN);
  if (zipDotMatch) {
    const partNumber = Number(zipDotMatch[2]);
    if (!Number.isFinite(partNumber) || partNumber < 1) {
      return null;
    }

    return {
      kind: "zip",
      volumeStyle: "zip-dot",
      basename,
      seriesStem: `${zipDotMatch[1]}.zip`,
      outputStem: zipDotMatch[1],
      partNumber,
    };
  }

  const zipMatch = basename.match(ZIP_VOLUME_PATTERN);
  if (zipMatch) {
    return {
      kind: "zip",
      volumeStyle: "zip",
      basename,
      seriesStem: zipMatch[1],
      outputStem: zipMatch[1],
      partNumber: 1,
    };
  }

  const zipNextMatch = basename.match(ZIP_NEXT_VOLUME_PATTERN);
  if (zipNextMatch) {
    const nextPartNumber = Number(zipNextMatch[2]);
    if (!Number.isFinite(nextPartNumber) || nextPartNumber < 1) {
      return null;
    }

    return {
      kind: "zip",
      volumeStyle: "zip",
      basename,
      seriesStem: zipNextMatch[1],
      outputStem: zipNextMatch[1],
      partNumber: nextPartNumber + 1,
    };
  }

  const splitMatch = basename.match(SPLIT_VOLUME_PATTERN);
  if (splitMatch) {
    const seriesStem = splitMatch[1];
    return {
      kind: "split",
      volumeStyle: "split",
      basename,
      seriesStem,
      outputStem: seriesStem.replace(COMMON_ARCHIVE_EXTENSIONS, ""),
      partNumber: 1,
    };
  }

  return null;
}

function getPartNumber(fileName, kind) {
  if (kind === "rar") {
    const match = fileName.match(/\.part(\d+)\.rar$/i);
    return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
  }

  if (kind === "zip") {
    const zipDotMatch = fileName.match(/\.zip\.(\d{3,})$/i);
    if (zipDotMatch) {
      return Number(zipDotMatch[1]);
    }

    if (/\.zip$/i.test(fileName)) {
      return 1;
    }

    const nextMatch = fileName.match(/\.z(\d{2,})$/i);
    return nextMatch ? Number(nextMatch[1]) + 1 : Number.MAX_SAFE_INTEGER;
  }

  const match = fileName.match(/\.([0-9]{3,})$/i);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function getFirstVolumeMessage(selection) {
  if (selection.kind === "rar") {
    return "请选择 RAR 第一卷 .part1.rar 文件开始解压";
  }

  if (selection.kind === "zip") {
    return selection.volumeStyle === "zip-dot"
      ? "请选择 ZIP 第一卷 .zip.001 文件开始解压"
      : "请选择 ZIP 第一卷 .zip 文件开始解压";
  }

  return "请选择第一卷 .001 文件开始解压";
}

function assertSafeAbsolutePath(filePath) {
  if (!filePath || typeof filePath !== "string") {
    throw new Error("缺少文件路径参数");
  }

  if (!path.isAbsolute(filePath)) {
    throw new Error("文件路径必须是绝对路径");
  }

  const normalized = path.normalize(filePath);
  const selection = parseArchiveSelection(normalized);
  if (!selection) {
    throw new Error("当前版本仅支持右键选择 .001、.zip 或 .part1.rar 分卷首卷文件");
  }

  if (selection.partNumber !== 1) {
    throw new Error(getFirstVolumeMessage(selection));
  }

  if (!isReadableFile(normalized)) {
    throw new Error("文件不存在或没有读取权限");
  }

  return normalized;
}

function findSevenZip() {
  const envPath = process.env.XINZIP_SEVENZIP_PATH;
  if (envPath && isExecutableFile(envPath)) {
    return { path: envPath, source: "env" };
  }

  const bundledPath = BUNDLED_SEVENZIP_BY_ARCH[process.arch];
  if (bundledPath && isExecutableFile(bundledPath)) {
    return { path: bundledPath, source: "bundled" };
  }

  for (const command of SEVENZIP_COMMANDS) {
    const result = spawnSync("sh", ["-c", `command -v ${command}`], {
      encoding: "utf8",
      timeout: 3000,
    });

    if (result.status === 0 && result.stdout.trim()) {
      return { path: result.stdout.trim().split("\n")[0], source: "system" };
    }
  }

  return null;
}

function listParts(filePath) {
  const selection = parseArchiveSelection(filePath);
  if (!selection) {
    return [];
  }

  const dir = path.dirname(filePath);
  const escapedStem = escapeRegExp(selection.seriesStem);
  const partPattern = selection.kind === "rar"
    ? new RegExp(`^${escapedStem}\\.part\\d+\\.rar$`, "i")
    : selection.kind === "zip"
      ? selection.volumeStyle === "zip-dot"
        ? new RegExp(`^${escapedStem}\\.\\d{3,}$`, "i")
        : new RegExp(`^${escapedStem}(?:\\.zip|\\.z\\d{2,})$`, "i")
      : new RegExp(`^${escapedStem}\\.\\d{3,}$`, "i");

  return fs
    .readdirSync(dir)
    .filter((name) => partPattern.test(name))
    .sort((a, b) => {
      const diff = getPartNumber(a, selection.kind) - getPartNumber(b, selection.kind);
      return diff !== 0 ? diff : a.localeCompare(b, undefined, { numeric: true });
    })
    .map((name) => path.join(dir, name));
}

function deriveOutputDir(filePath) {
  const dir = path.dirname(filePath);
  const selection = parseArchiveSelection(filePath);
  const basename = selection
    ? selection.outputStem
    : path.basename(filePath)
      .replace(/\.zip\.(\d{3,})$/i, "")
      .replace(/\.001$/i, "")
      .replace(/\.(7z|zip|rar|tar|gz|bz2|xz)$/i, "");
  const safeBase = basename.replace(/[<>:"/\\|?*\x00-\x1F]/g, "_");
  let outputDir = path.join(dir, safeBase);
  let index = 2;

  while (fs.existsSync(outputDir)) {
    outputDir = path.join(dir, `${safeBase}_${index}`);
    index += 1;
  }

  return outputDir;
}

function removeDirIfExists(dirPath) {
  if (!dirPath) {
    return;
  }

  try {
    if (fs.existsSync(dirPath)) {
      fs.rmSync(dirPath, { recursive: true, force: true });
    }
  } catch (error) {
    throw new Error("无法清理旧的解压目录，请检查目录权限");
  }
}

function toClientFile(filePath) {
  const stat = fs.statSync(filePath);
  return {
    path: filePath,
    name: path.basename(filePath),
    size: stat.size,
    modified: stat.mtime.toISOString(),
  };
}

function getInfo(query) {
  const filePath = assertSafeAbsolutePath(query.path);
  const parts = listParts(filePath);
  const sevenZip = findSevenZip();

  return {
    success: true,
    code: 200,
    data: {
      filePath,
      fileName: path.basename(filePath),
      directory: path.dirname(filePath),
      outputDir: deriveOutputDir(filePath),
      partCount: parts.length,
      parts: parts.map(toClientFile),
      tool: sevenZip
        ? { available: true, path: sevenZip.path, source: sevenZip.source }
        : { available: false, path: "", source: "" },
    },
  };
}

function createJob(filePath, password, preferredOutputDir) {
  const sevenZip = findSevenZip();
  if (!sevenZip) {
    throw new Error("未找到内置或系统 7z/7zz/7za/7zr 命令，无法解压分卷压缩包");
  }

  const parts = listParts(filePath);
  if (parts.length === 0) {
    throw new Error("未找到分卷文件");
  }

  if (path.normalize(parts[0]) !== filePath) {
    throw new Error(getFirstVolumeMessage(parseArchiveSelection(filePath)));
  }

  const outputDir = preferredOutputDir
    ? path.normalize(preferredOutputDir)
    : deriveOutputDir(filePath);

  removeDirIfExists(outputDir);
  fs.mkdirSync(outputDir, { recursive: true });

  const job = {
    id: crypto.randomBytes(16).toString("hex"),
    status: "running",
    filePath,
    outputDir,
    hadPassword: Boolean(password),
    partCount: parts.length,
    startedAt: nowIso(),
    finishedAt: null,
    exitCode: null,
    signal: null,
    log: "",
    error: "",
  };

  writeJob(job);

  const passwordFile = path.join(getJobsDir(), `${job.id}.password`);
  fs.writeFileSync(passwordFile, password, { mode: 0o600 });

  const child = spawn(process.execPath, [__filename, "--worker", job.id], {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      XINZIP_SEVENZIP_PATH: sevenZip.path,
      XINZIP_ARCHIVE_PATH: filePath,
      XINZIP_OUTPUT_DIR: outputDir,
      XINZIP_PASSWORD_FILE: passwordFile,
    },
  });

  child.unref();
  return job;
}

function runWorker() {
  const jobId = process.argv[3];
  const sevenZipPath = process.env.XINZIP_SEVENZIP_PATH;
  const filePath = process.env.XINZIP_ARCHIVE_PATH;
  const outputDir = process.env.XINZIP_OUTPUT_DIR;
  const passwordFile = process.env.XINZIP_PASSWORD_FILE || "";
  const job = readJob(jobId);

  if (!job || !sevenZipPath || !filePath || !outputDir) {
    process.exit(1);
  }

  let password = "";
  if (passwordFile) {
    try {
      password = fs.readFileSync(passwordFile, "utf8");
      fs.unlinkSync(passwordFile);
    } catch (error) {
      password = "";
    }
  }

  const args = [
    "x",
    "-y",
    "-bsp1",
    "-bb1",
    `-o${outputDir}`,
    filePath,
  ];

  if (password) {
    args.splice(args.length - 1, 0, `-p${password}`);
  }

  const child = spawn(sevenZipPath, args, {
    cwd: path.dirname(filePath),
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const appendLog = (chunk) => {
    const current = readJob(job.id);
    if (!current || current.status !== "running") {
      return;
    }

    const nextLog = `${current.log}${chunk.toString("utf8")}`;
    current.log = nextLog.slice(-20000);
    writeJob(current);
  };

  child.stdout.on("data", appendLog);
  child.stderr.on("data", appendLog);
  child.on("error", (error) => {
    const current = readJob(job.id) || job;
    current.status = "failed";
    current.error = error.message;
    current.finishedAt = nowIso();
    if (!current.hadPassword) {
      removeDirIfExists(current.outputDir);
    }
    writeJob(current);
  });
  child.on("close", (code, signal) => {
    const current = readJob(job.id) || job;
    current.status = code === 0 ? "success" : "failed";
    current.exitCode = code;
    current.signal = signal;
    current.finishedAt = nowIso();
    if (code !== 0 && !current.error) {
      current.error = "解压失败，请检查分卷是否完整、密码是否正确或目标目录权限。";
    }
    if (code !== 0 && !current.hadPassword) {
      removeDirIfExists(current.outputDir);
    }
    writeJob(current);
  });
}

function extract(body) {
  const filePath = assertSafeAbsolutePath(body.path);
  const password = typeof body.password === "string" ? body.password : "";
  const outputDir = typeof body.outputDir === "string" ? body.outputDir.trim() : "";
  const job = createJob(filePath, password, outputDir);

  return {
    success: true,
    code: 200,
    msg: "解压任务已开始",
    data: {
      jobId: job.id,
      outputDir: job.outputDir,
      partCount: job.partCount,
    },
  };
}

function getStatus(query) {
  const job = readJob(query.jobId);
  if (!job) {
    throw new Error("任务不存在或已过期");
  }

  return {
    success: true,
    code: 200,
    data: job,
  };
}

async function main() {
  if (process.argv[2] === "--worker") {
    runWorker();
    return;
  }

  try {
    const query = querystring.parse(process.env.QUERY_STRING || "");
    const rawBody = await readRequestBody();
    const body = parseJsonBody(rawBody);
    const api = normalizeApiName(query, body);

    let result;
    if (api === "info") {
      result = getInfo(query);
    } else if (api === "extract") {
      result = extract(body);
    } else if (api === "status") {
      result = getStatus(query);
    } else {
      result = {
        success: false,
        code: 404,
        msg: "不存在的接口",
      };
    }

    sendJson(result, result.code === 404 ? 404 : 200);
  } catch (error) {
    sendJson(
      {
        success: false,
        code: 500,
        msg: error.message || "调用错误",
      },
      200,
    );
  }
}

main();
