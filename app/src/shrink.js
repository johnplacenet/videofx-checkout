import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

export const videoExtensions = [".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm", ".mpeg", ".mpg", ".wmv", ".mts", ".m2ts"];

const release = "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1";
const builds = {
  "darwin-arm64": "ffmpeg-darwin-arm64.gz",
  "darwin-x64": "ffmpeg-darwin-x64.gz",
  "win32-x64": "ffmpeg-win32-x64.gz",
  "win32-arm64": "ffmpeg-win32-x64.gz",
};

let pendingDownload = null;

export function isVideoExtension(extension) {
  return videoExtensions.includes(String(extension || "").toLowerCase());
}

export function shouldFitVideo(extension, size, limitBytes) {
  const ext = String(extension || "").toLowerCase();
  if (!isVideoExtension(ext) || !limitBytes) return false;
  if (ext !== ".mp4") return true;
  return size >= limitBytes;
}

export function encodeBudget(limitBytes, attempt, previousSize) {
  if (attempt <= 1 || !previousSize) return Math.floor(limitBytes * 0.92);
  return Math.max(64 * 1024, Math.floor(limitBytes * 0.9 * (limitBytes * 0.9) / previousSize));
}

export function bitratesFor(durationSeconds, budgetBytes) {
  const duration = Math.max(Number(durationSeconds) || 0, 0.1);
  const total = Math.floor((budgetBytes * 8) / duration);
  const audio = Math.min(96_000, Math.max(32_000, Math.floor(total * 0.15)));
  const video = Math.max(40_000, total - audio);
  return { video, audio };
}

export function formatMegabytes(size) {
  return (Number(size) / (1024 * 1024)).toFixed(1);
}

const audioExtensions = new Set([".mp3", ".m4a"]);

export function isAudioExtension(extension) {
  return audioExtensions.has(String(extension || "").toLowerCase());
}

export function shouldFitAudio(extension, size, limitBytes) {
  return isAudioExtension(extension) && Boolean(limitBytes) && size >= limitBytes;
}

export function describeFit({ name, extension, size, limitBytes }) {
  const ext = String(extension || "").toLowerCase();
  const video = isVideoExtension(ext);
  const audio = isAudioExtension(ext);
  if ((!video && !audio) || !limitBytes) return "";
  const tooBig = size >= limitBytes;
  const wrongVideo = video && ext !== ".mp4";
  if (!tooBig && !wrongVideo) return "";
  const amount = formatMegabytes(size);
  const limit = formatMegabytes(limitBytes);
  const kind = ext.replace(".", "").toUpperCase();
  if (wrongVideo && tooBig) return `${name} is a ${kind} and it is ${amount} MB. The limit is ${limit} MB. Making a smaller MP4.`;
  if (wrongVideo) return `${name} is a ${kind}, not an MP4. Making it an MP4.`;
  if (video) return `${name} is ${amount} MB. The limit is ${limit} MB. Making a smaller MP4.`;
  return `${name} is ${amount} MB. The limit is ${limit} MB. Making a smaller MP3.`;
}

export function finishedFit({ name, extension, size, limitBytes, outputSize }) {
  const reason = describeFit({ name, extension, size, limitBytes });
  if (!reason) return "";
  const amount = formatMegabytes(outputSize);
  if (isAudioExtension(extension)) return reason.replace("Making a smaller MP3.", `Saved as an MP3 at ${amount} MB.`);
  return reason
    .replace("Making a smaller MP4.", `Saved as an MP4 at ${amount} MB.`)
    .replace("Making it an MP4.", `Saved as an MP4 at ${amount} MB.`);
}

export async function ensureFfmpeg(root, onStatus) {
  const fileName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const bin = path.join(root, ".ffmpeg", fileName);
  if (fs.existsSync(bin)) return bin;
  if (!pendingDownload) {
    pendingDownload = downloadFfmpeg(bin, onStatus).finally(() => {
      pendingDownload = null;
    });
  }
  await pendingDownload;
  return bin;
}

export async function fitVideo({ inputPath, limitBytes, outputPath, root, onStatus }) {
  const extension = path.extname(inputPath).toLowerCase();
  const size = fs.statSync(inputPath).size;
  if (!shouldFitVideo(extension, size, limitBytes)) return { path: inputPath, size, fitted: false };
  const mp4Path = path.extname(outputPath).toLowerCase() === ".mp4" ? outputPath : `${outputPath}.mp4`;
  const tooBig = size >= limitBytes;
  onStatus?.(tooBig
    ? "This video is too big. Making a smaller MP4."
    : "Making this video an MP4.");
  const ffmpeg = await ensureFfmpeg(root, onStatus);
  fs.mkdirSync(path.dirname(mp4Path), { recursive: true });
  if (!tooBig && await canCopy(ffmpeg, inputPath) && await copyToMp4(ffmpeg, inputPath, mp4Path, limitBytes)) {
    const copied = fs.statSync(mp4Path).size;
    onStatus?.(`Ready. The MP4 is ${formatMegabytes(copied)} MB.`);
    return { path: mp4Path, size: copied, fitted: true };
  }
  const duration = await probeDuration(ffmpeg, inputPath);
  let budget = tooBig ? encodeBudget(limitBytes, 1) : limitBytes;
  let lastSize = 0;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (attempt === 1 && !tooBig) await encodeQuality(ffmpeg, inputPath, mp4Path);
    else await encodeVideo(ffmpeg, inputPath, mp4Path, bitratesFor(duration, budget));
    lastSize = fs.statSync(mp4Path).size;
    if (lastSize > 0 && lastSize < limitBytes) {
      onStatus?.(`Ready. The MP4 is ${formatMegabytes(lastSize)} MB.`);
      return { path: mp4Path, size: lastSize, fitted: true };
    }
    budget = encodeBudget(limitBytes, attempt + 1, lastSize);
  }
  throw fitError("This video could not be made small enough.");
}

export async function fitAudio({ inputPath, limitBytes, outputPath, root, onStatus }) {
  const extension = path.extname(inputPath).toLowerCase();
  const size = fs.statSync(inputPath).size;
  if (!shouldFitAudio(extension, size, limitBytes)) return { path: inputPath, size, fitted: false };
  const mp3Path = path.extname(outputPath).toLowerCase() === ".mp3" ? outputPath : `${outputPath}.mp3`;
  onStatus?.("Making the smaller MP3 now.");
  const ffmpeg = await ensureFfmpeg(root, onStatus);
  const duration = await probeDuration(ffmpeg, inputPath);
  fs.mkdirSync(path.dirname(mp3Path), { recursive: true });
  let budget = encodeBudget(limitBytes, 1);
  let lastSize = 0;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await encodeAudio(ffmpeg, inputPath, mp3Path, Math.floor((budget * 8) / Math.max(duration, 0.1)));
    lastSize = fs.statSync(mp3Path).size;
    if (lastSize > 0 && lastSize < limitBytes) return { path: mp3Path, size: lastSize, fitted: true };
    budget = encodeBudget(limitBytes, attempt + 1, lastSize);
  }
  throw fitError("This music could not be made small enough.");
}

function encodeAudio(ffmpeg, inputPath, outputPath, bitrate) {
  const audioK = Math.max(16, Math.round(bitrate / 1000));
  return run(ffmpeg, [
    "-y", "-nostdin", "-hide_banner", "-i", inputPath,
    "-vn", "-c:a", "libmp3lame", "-b:a", `${audioK}k`,
    outputPath,
  ]).then(({ code }) => {
    if (code === 0 && fs.existsSync(outputPath)) return;
    throw fitError("This music could not be made into an MP3.");
  });
}

async function canCopy(ffmpeg, inputPath) {
  const { stdout, stderr } = await run(ffmpeg, ["-hide_banner", "-i", inputPath]);
  return /Video:\s*(h264|avc1)/i.test(`${stdout}\n${stderr}`);
}

async function copyToMp4(ffmpeg, inputPath, outputPath, limitBytes) {
  const result = await run(ffmpeg, ["-y", "-nostdin", "-hide_banner", "-i", inputPath, "-c", "copy", "-movflags", "+faststart", outputPath]);
  return result.code === 0 && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0 && fs.statSync(outputPath).size < limitBytes;
}

function encodeQuality(ffmpeg, inputPath, outputPath) {
  return encode(ffmpeg, inputPath, outputPath, null, true, true);
}

async function downloadFfmpeg(bin, onStatus) {
  const asset = builds[`${process.platform}-${process.arch}`];
  if (!asset) throw fitError("This computer cannot prepare videos yet.");
  onStatus?.("Getting the video tool. This happens once.");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const response = await fetch(`${release}/${asset}`, { headers: { "user-agent": "videofx-automator" } });
  if (!response.ok) throw fitError("The video tool could not be downloaded. Try again.");
  const partial = `${bin}.partial`;
  await pipeline(Readable.fromWeb(response.body), createGunzip(), fs.createWriteStream(partial));
  fs.chmodSync(partial, 0o755);
  fs.renameSync(partial, bin);
}

function probeDuration(ffmpeg, inputPath) {
  return run(ffmpeg, ["-hide_banner", "-i", inputPath]).then(({ stdout, stderr }) => {
    const match = `${stdout}\n${stderr}`.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    const seconds = match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : 0;
    if (!Number.isFinite(seconds) || seconds <= 0) throw fitError("This video could not be read.");
    return seconds;
  });
}

async function encodeVideo(ffmpeg, inputPath, outputPath, rates) {
  try {
    await encode(ffmpeg, inputPath, outputPath, rates, true);
  } catch (error) {
    if (!error.noAudio) throw error;
    await encode(ffmpeg, inputPath, outputPath, rates, false);
  }
}

function encode(ffmpeg, inputPath, outputPath, rates, withAudio, quality) {
  const args = ["-y", "-nostdin", "-hide_banner", "-i", inputPath, "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p"];
  if (quality) args.push("-crf", "20");
  else {
    const videoK = Math.max(40, Math.round(rates.video / 1000));
    args.push("-b:v", `${videoK}k`, "-maxrate", `${videoK}k`, "-bufsize", `${videoK * 2}k`);
  }
  if (withAudio) args.push("-c:a", "aac", "-b:a", `${Math.max(32, Math.round(rates.audio / 1000))}k`);
  else args.push("-an");
  args.push("-movflags", "+faststart", outputPath);
  return run(ffmpeg, args).then(({ code, stderr }) => {
    if (code === 0 && fs.existsSync(outputPath)) return;
    const failure = fitError("This video could not be made into an MP4.");
    if (/matches no streams|does not contain any stream|audio/i.test(stderr)) failure.noAudio = true;
    throw failure;
  });
}

function run(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 12_000_000 }, (error, stdout, stderr) => {
      if (error && error.code === "ENOENT") {
        reject(fitError("The video tool could not be started."));
        return;
      }
      resolve({ code: error ? error.code ?? 1 : 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function fitError(message) {
  const error = new Error(message);
  error.fit = true;
  return error;
}
