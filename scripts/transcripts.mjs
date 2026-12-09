// Best-effort: fetch auto-captions with yt-dlp for videos that don't have a transcript yet, and fill
// metadata the keyless RSS sync can't get (length, stream status, start time). Videos without captions
// are transcribed locally with whisper.cpp when it is installed (the daily enrich job), never in CI.
// YouTube sometimes blocks datacenter IPs (e.g. GitHub Actions); failures are skipped.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { VIDEOS_JSON, TRANSCRIPTS, readJSON, writeJSON, parseVtt } from './lib.mjs';

const videos = readJSON(VIDEOS_JSON, []);
const todo = videos.filter((v) => (!v.transcript && !v.noTranscript) || !v.duration).slice(0, 15);
const WHISPER_MODEL = path.join(os.homedir(), '.hal/models/ggml-small.en.bin');
const canWhisper = !process.env.GITHUB_ACTIONS && fs.existsSync(WHISPER_MODEL);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kiah-vtt-'));
let got = 0;

for (const v of todo) {
  try {
    execFileSync('yt-dlp', ['--no-update', '--skip-download', '--write-info-json', '--write-auto-subs', '--write-subs', '--sub-langs', 'en.*,en', '--sub-format', 'vtt',
      '-o', path.join(tmp, '%(id)s.%(ext)s'), `https://www.youtube.com/watch?v=${v.id}`], { stdio: 'pipe', timeout: 90000 });
  } catch { /* blocked or no captions yet */ }
  const info = readJSON(path.join(tmp, `${v.id}.info.json`), null);
  if (info && !v.duration) {
    v.duration = Math.round(info.duration || 0);
    if (info.live_status === 'was_live') v.type = 'stream';
    if (info.release_timestamp) v.publishedAt = new Date(info.release_timestamp * 1000).toISOString();
  }
  if (v.transcript) continue;
  let f = [`${v.id}.en-orig.vtt`, `${v.id}.en.vtt`].map((n) => path.join(tmp, n)).find((p) => fs.existsSync(p));
  if (!f && canWhisper && info && v.type !== 'short') {
    try {
      execFileSync('yt-dlp', ['--no-update', '-f', 'bestaudio', '-x', '--audio-format', 'wav', '--postprocessor-args', '-ar 16000 -ac 1',
        '-o', path.join(tmp, '%(id)s.%(ext)s'), `https://www.youtube.com/watch?v=${v.id}`], { stdio: 'pipe', timeout: 900000 });
      execFileSync('whisper-cli', ['-m', WHISPER_MODEL, '-f', path.join(tmp, `${v.id}.wav`), '-ovtt', '-of', path.join(tmp, `${v.id}.en`), '-t', '8', '-np'],
        { stdio: 'pipe', timeout: 3600000 });
      f = path.join(tmp, `${v.id}.en.vtt`);
      console.log(`transcripts: whisper ${v.id}`);
    } catch { f = null; }
  }
  if (!f || !fs.existsSync(f)) continue;
  const paras = parseVtt(fs.readFileSync(f, 'utf8'));
  if (!paras.length) continue;
  writeJSON(path.join(TRANSCRIPTS, `${v.id}.json`), paras);
  v.transcript = true;
  got++;
}

writeJSON(VIDEOS_JSON, videos);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`transcripts: ${got}/${todo.length} fetched`);
