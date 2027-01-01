/**
 * Cover picture for an Instagram reel.
 *
 * Without a cover Instagram uses the reel's first frame, and on talking-head
 * reels that is almost always mid-word with the mouth open (Dec 2026). So every
 * reel now goes out with a cover_url:
 * Make's "Create a reel post" module has no cover picture field, only "Cover frame"
 * (a time in the video), so the payload also carries thumb_offset (ms) whenever
 * the time is known: post.cover_at (seconds, set in the thread) or the automatic pick.
 *
 *   1. post.cover_url  (a ready public URL), or
 *   2. post.cover      (a JPEG in the repo, e.g. content/agent-media/<name>-cover.jpg;
 *                       made in the project thread from a closed-mouth frame), or
 *   3. an automatic frame: scripts/reel_cover.py (MediaPipe face landmarks: mouth
 *      closed, eyes open, no hand on the face); if Python/MediaPipe is missing,
 *      the quietest moment of the voice track. Without ffmpeg, or on any error,
 *      no cover is sent and the reel still goes out (a cover never blocks a post).
 */
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const FACE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'reel_cover.py');

const isHttp = (s) => /^https?:\/\//i.test(String(s || ''));

function hasFfmpeg() {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

/**
 * Seconds of the quietest 0.3 s window between 0.6 s and min(60% of the clip, 30 s).
 * `samples` is mono 16-bit PCM at `rate` Hz.
 */
export function quietestMoment(samples, rate, duration) {
  const step = Math.round(rate / 20);                 // 50 ms blocks
  const blocks = [];
  for (let i = 0; i + step <= samples.length; i += step) {
    let sum = 0;
    for (let j = i; j < i + step; j++) sum += samples[j] * samples[j];
    blocks.push(Math.sqrt(sum / step));
  }
  const win = 6;                                      // 6 x 50 ms = 0.3 s
  const from = Math.ceil(0.6 * 20);
  const to = Math.min(blocks.length - win, Math.floor(Math.min(duration * 0.6, 30) * 20));
  let best = -1, bestVal = Infinity;
  for (let b = from; b <= to; b++) {
    let v = 0;
    for (let k = 0; k < win; k++) v += blocks[b + k];
    if (v < bestVal) { bestVal = v; best = b; }
  }
  return best < 0 ? null : (best + win / 2) / 20;
}

/** Pick a closed-mouth-ish frame from `videoPath` and write it as a JPEG; returns { path, at } or null. */
export function autoCover(videoPath, outDir) {
  const face = join(outDir, 'cover-face.jpg');
  try {
    const at = execFileSync('python3', [FACE_SCRIPT, videoPath, face], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5 * 60 * 1000 }).trim();
    if (existsSync(face)) { console.log(`🖼 Auto cover (face) from ${at} s`); return { path: face, at: Number(at) || 0 }; }
  } catch { /* no MediaPipe or no usable face: audio fallback */ }
  if (!hasFfmpeg()) return null;
  const duration = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', videoPath]).toString().trim()) || 0;
  if (duration < 2) return null;
  const rate = 8000;
  let at = 1;
  try {
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', videoPath, '-vn', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'], { maxBuffer: 64 * 1024 * 1024 });
    const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
    at = quietestMoment(samples, rate, duration) ?? 1;
  } catch { /* no audio track: keep 1 s */ }
  const out = join(outDir, 'cover.jpg');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', at.toFixed(2), '-i', videoPath, '-frames:v', '1', '-q:v', '2', out]);
  console.log(`🖼 Auto cover from ${at.toFixed(2)} s`);
  return existsSync(out) ? { path: out, at } : null;
}

/**
 * Cover for a reel draft: { cover_url, thumb_offset } (either may be missing), or {}.
 *   meta: the draft meta (cover_url / cover / cover_at / video / video_url)
 *   localPath(path): repo path -> absolute path
 *   upload(path, name, type): stores a file on the mock site, returns its URL
 */
export async function reelCover(meta, localPath, upload) {
  const out = {};
  const at = Number(meta.cover_at);
  if (meta.cover_at !== undefined && meta.cover_at !== '' && Number.isFinite(at) && at >= 0) out.thumb_offset = Math.round(at * 1000);
  try {
    if (isHttp(meta.cover_url)) return { ...out, cover_url: meta.cover_url };
    if (meta.cover) {
      if (isHttp(meta.cover)) return { ...out, cover_url: meta.cover };
      if (!/\.jpe?g$/i.test(meta.cover)) throw new Error(`cover must be a JPEG: ${meta.cover}`);
      return { ...out, cover_url: await upload(localPath(meta.cover), meta.cover.split('/').pop(), 'image/jpeg') };
    }
    if (out.thumb_offset !== undefined) return out;   // a time chosen in the thread is enough
    const dir = mkdtempSync(join(tmpdir(), 'cover-'));
    try {
      let video = meta.video && !isHttp(meta.video) ? localPath(meta.video) : '';
      if (!video || !existsSync(video)) {
        const src = meta.video_url || (isHttp(meta.video) ? meta.video : '');
        if (!src || !hasFfmpeg()) return out;
        const res = await fetch(src, { signal: AbortSignal.timeout(60000) });
        if (!res.ok) return out;
        video = join(dir, 'reel.mp4');
        writeFileSync(video, Buffer.from(await res.arrayBuffer()));
      }
      const pick = autoCover(video, dir);
      if (!pick) return out;
      out.thumb_offset = Math.round(pick.at * 1000);
      out.cover_url = await upload(pick.path, `${meta.agent_id || 'reel'}-cover.jpg`, 'image/jpeg');
      return out;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch (e) {
    console.log(`⚠️ Reel cover skipped: ${e.message}`);
    return out;
  }
}
