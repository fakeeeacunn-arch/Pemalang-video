import { GoogleGenAI, LiveServerMessage, Modality } from '@google/genai';
import { spawn } from 'child_process';
import crypto from 'crypto';
import 'dotenv/config';
import express from 'express';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const DEFAULT_STYLE =
  'Warm, friendly, expressive young Indonesian male tour guide storytelling with natural conversational cadence, clear Indonesian pronunciation, and lighthearted warmth.';
const DEFAULT_VOICE = 'Puck';
const MAX_CACHE_ENTRIES = 80;
const DISK_CACHE_DIR = path.resolve(__dirname, '.tts-cache');

interface CachedAudio {
  audioBase64: string;
  mimeType: string;
}

const ttsCache = new Map<string, CachedAudio>();
const inFlightRequests = new Map<string, Promise<CachedAudio>>();

function createGeminiClient(apiVersion?: string): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY belum dikonfigurasi pada server.');
  }
  return new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('quota');
}

function isAuthError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes('API_KEY_INVALID') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('GEMINI_API_KEY')
  );
}

function wrapPcmWithWavHeader(
  pcm: Buffer,
  sampleRate = 24000,
  channels = 1,
  bitsPerSample = 16,
): Buffer {
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 4, 'ascii');
  header.write('fmt ', 12, 4, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 4, 'ascii');
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

function normalizeToPlayableWav(base64Data: string, rawMimeType?: string): CachedAudio {
  const buf = Buffer.from(base64Data, 'base64');
  const hasRiffHeader =
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE';

  if (hasRiffHeader) {
    return { audioBase64: base64Data, mimeType: 'audio/wav' };
  }

  const rateMatch = rawMimeType?.match(/rate=(\d+)/i);
  const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
  const wavBuf = wrapPcmWithWavHeader(buf, Number.isFinite(sampleRate) ? sampleRate : 24000);
  return {
    audioBase64: wavBuf.toString('base64'),
    mimeType: 'audio/wav',
  };
}

function getCacheHash(cacheKey: string): string {
  return crypto.createHash('sha256').update(cacheKey).digest('hex').slice(0, 24);
}

async function readDiskCache(hash: string): Promise<CachedAudio | null> {
  try {
    const wavPath = path.join(DISK_CACHE_DIR, `${hash}.wav`);
    const buf = await fs.readFile(wavPath);
    if (buf.length > 44 && buf.subarray(0, 4).toString('ascii') === 'RIFF') {
      return { audioBase64: buf.toString('base64'), mimeType: 'audio/wav' };
    }
  } catch {
    // Cache miss
  }
  return null;
}

async function writeDiskCache(hash: string, audio: CachedAudio): Promise<void> {
  try {
    await fs.mkdir(DISK_CACHE_DIR, { recursive: true });
    const wavPath = path.join(DISK_CACHE_DIR, `${hash}.wav`);
    await fs.writeFile(wavPath, Buffer.from(audio.audioBase64, 'base64'));
  } catch {
    // Non-fatal disk cache write failure
  }
}

async function requestGeminiTtsV1Alpha(
  model: 'gemini-3.8-flash-lite-tts' | 'gemini-3.8-flash-tts',
  text: string,
  voiceName: string,
  style: string,
): Promise<CachedAudio> {
  const ai = createGeminiClient('v1alpha');
  const response = await ai.models.generateContent({
    model,
    contents: [
      {
        role: 'user',
        parts: [{ text, speechMetadata: { style } }],
      },
    ],
    config: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName },
        },
      },
    },
  });

  const part = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
  if (!part?.data) {
    throw new Error(`Model ${model} mengembalikan respons audio kosong.`);
  }

  return normalizeToPlayableWav(part.data, part.mimeType);
}

async function requestGemini25Tts(text: string, voiceName: string): Promise<CachedAudio> {
  const ai = createGeminiClient('v1beta');
  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash-preview-tts',
    contents: [{ role: 'user', parts: [{ text }] }],
    config: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName },
        },
      },
    },
  });

  const part = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
  if (!part?.data) {
    throw new Error('Model cadangan 2.5 TTS mengembalikan respons audio kosong.');
  }

  return normalizeToPlayableWav(part.data, part.mimeType);
}

async function requestGeminiLiveTts(text: string, voiceName: string): Promise<CachedAudio> {
  const ai = createGeminiClient('v1alpha');

  return new Promise<CachedAudio>((resolve, reject) => {
    const pcmChunks: Buffer[] = [];
    let settled = false;
    let sessionRef: Awaited<ReturnType<typeof ai.live.connect>> | null = null;

    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      try {
        sessionRef?.close();
      } catch {
        // Ignore close error
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const finishSuccess = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      try {
        sessionRef?.close();
      } catch {
        // Ignore close error
      }
      if (pcmChunks.length === 0) {
        reject(new Error('Gemini Live tidak mengembalikan audio.'));
        return;
      }
      const wavBuf = wrapPcmWithWavHeader(Buffer.concat(pcmChunks), 24000, 1, 16);
      resolve({ audioBase64: wavBuf.toString('base64'), mimeType: 'audio/wav' });
    };

    const timeoutId = setTimeout(() => {
      finishError(new Error('Batas waktu pembuatan audio Live API tercapai.'));
    }, 20000);

    ai.live
      .connect({
        model: 'gemini-3.8-live',
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
          systemInstruction:
            'You are Joni, a warm, cheerful Indonesian male tour guide. Read ONLY the exact Indonesian text provided by the user aloud verbatim, with natural friendly pacing and zero extra commentary.',
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            for (const part of message.serverContent?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                pcmChunks.push(Buffer.from(part.inlineData.data, 'base64'));
              }
            }
            if (message.serverContent?.turnComplete) {
              finishSuccess();
            }
          },
          onerror: (err) => {
            finishError(err);
          },
          onclose: () => {
            if (!settled) {
              if (pcmChunks.length > 0) finishSuccess();
              else finishError(new Error('Koneksi Live API tertutup sebelum audio selesai.'));
            }
          },
        },
      })
      .then((session) => {
        if (settled) {
          try {
            session.close();
          } catch {
            // Ignore
          }
          return;
        }
        sessionRef = session;
        session.sendClientContent({
          turns: [{ role: 'user', parts: [{ text }] }],
          turnComplete: true,
        });
      })
      .catch(finishError);
  });
}

async function generateTtsAudio(
  text: string,
  voiceName: string,
  style: string,
): Promise<CachedAudio> {
  const cacheKey = `${voiceName}::${style}::${text}`;
  const memCached = ttsCache.get(cacheKey);
  if (memCached) {
    return memCached;
  }

  const hash = getCacheHash(cacheKey);
  const diskCached = await readDiskCache(hash);
  if (diskCached) {
    ttsCache.set(cacheKey, diskCached);
    return diskCached;
  }

  const pending = inFlightRequests.get(cacheKey);
  if (pending) {
    return pending;
  }

  const job = (async () => {
    const runners: { name: string; run: () => Promise<CachedAudio> }[] = [
      {
        name: 'gemini-3.8-flash-lite-tts',
        run: () => requestGeminiTtsV1Alpha('gemini-3.8-flash-lite-tts', text, voiceName, style),
      },
      {
        name: 'gemini-3.8-flash-tts',
        run: () => requestGeminiTtsV1Alpha('gemini-3.8-flash-tts', text, voiceName, style),
      },
      {
        name: 'gemini-2.5-flash-preview-tts',
        run: () => requestGemini25Tts(text, voiceName),
      },
      {
        name: 'gemini-3.8-live',
        run: () => requestGeminiLiveTts(text, voiceName),
      },
    ];

    let lastErr: unknown;

    for (const runner of runners) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const result = await runner.run();
          if (ttsCache.size >= MAX_CACHE_ENTRIES) {
            const oldestKey = ttsCache.keys().next().value;
            if (oldestKey) ttsCache.delete(oldestKey);
          }
          ttsCache.set(cacheKey, result);
          await writeDiskCache(hash, result);
          return result;
        } catch (err) {
          lastErr = err;
          if (isAuthError(err)) {
            throw err;
          }
          // Do not retry daily quota exhaustion on the same model — move immediately to backup model
          if (isQuotaError(err)) {
            break;
          }
          if (attempt === 0) {
            await sleep(450);
          }
        }
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error('Gagal menghasilkan suara AI.');
  })();

  inFlightRequests.set(cacheKey, job);
  try {
    return await job;
  } finally {
    inFlightRequests.delete(cacheKey);
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  app.post('/api/tts', async (req, res) => {
    const rawText = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const voiceName =
      typeof req.body?.voiceName === 'string' && req.body.voiceName.trim()
        ? req.body.voiceName.trim()
        : DEFAULT_VOICE;
    const style =
      typeof req.body?.style === 'string' && req.body.style.trim()
        ? req.body.style.trim()
        : DEFAULT_STYLE;

    if (!rawText) {
      res.status(400).json({ error: 'Teks narasi tidak boleh kosong.' });
      return;
    }

    if (rawText.length > 1500) {
      res.status(400).json({ error: 'Teks narasi terlalu panjang.' });
      return;
    }

    try {
      const result = await generateTtsAudio(rawText, voiceName, style);
      res.json(result);
    } catch (err) {
      if (isQuotaError(err)) {
        res.status(429).json({
          error:
            'Kuota harian suara AI Free Tier habis. Pilih kunci API berbayar di panel Settings > Secrets untuk suara penuh.',
        });
        return;
      }
      if (isAuthError(err)) {
        res.status(401).json({
          error:
            'Kunci API Gemini belum valid. Periksa pengaturan kunci di panel Settings > Secrets.',
        });
        return;
      }
      const message = err instanceof Error ? err.message : 'Gagal menghasilkan audio AI.';
      res.status(502).json({ error: message });
    }
  });

  // --- Server-side FFmpeg MP4 assembly routes (fallback when WebCodecs H.264/AAC is unavailable) ---
  const MP4_TMP_ROOT = path.join(os.tmpdir(), 'kendal-mp4-jobs');
  const JOB_ID_RE = /^[a-f0-9-]{36}$/;

  const getValidJobDir = (jobId: string): string | null => {
    if (!JOB_ID_RE.test(jobId)) return null;
    return path.join(MP4_TMP_ROOT, jobId);
  };

  app.post('/api/mp4/start', async (_req, res) => {
    try {
      await fs.mkdir(MP4_TMP_ROOT, { recursive: true });
      // Prune stale job folders older than 20 minutes
      const entries = await fs.readdir(MP4_TMP_ROOT, { withFileTypes: true }).catch(() => []);
      const cutoff = Date.now() - 20 * 60 * 1000;
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dirPath = path.join(MP4_TMP_ROOT, entry.name);
        const stat = await fs.stat(dirPath).catch(() => null);
        if (stat && stat.mtimeMs < cutoff) {
          await fs.rm(dirPath, { recursive: true, force: true }).catch(() => {});
        }
      }

      const jobId = crypto.randomUUID();
      await fs.mkdir(path.join(MP4_TMP_ROOT, jobId), { recursive: true });
      res.json({ jobId });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Gagal menyiapkan sesi ekspor MP4.';
      res.status(500).json({ error: message });
    }
  });

  app.post(
    '/api/mp4/frames/:jobId',
    express.raw({ type: 'application/octet-stream', limit: '30mb' }),
    async (req, res) => {
      const jobDir = getValidJobDir(req.params.jobId);
      if (!jobDir) {
        res.status(400).json({ error: 'ID sesi tidak valid.' });
        return;
      }

      const startIndex = Number(req.query.startIndex ?? 0);
      if (!Number.isInteger(startIndex) || startIndex < 0) {
        res.status(400).json({ error: 'Indeks frame tidak valid.' });
        return;
      }

      const payload = req.body as Buffer;
      if (!Buffer.isBuffer(payload) || payload.length < 4) {
        res.status(400).json({ error: 'Payload frame kosong.' });
        return;
      }

      try {
        let offset = 0;
        const count = payload.readUInt32LE(offset);
        offset += 4;
        if (count > 240) {
          res.status(400).json({ error: 'Terlalu banyak frame dalam satu batch.' });
          return;
        }

        for (let i = 0; i < count; i++) {
          if (offset + 4 > payload.length) {
            throw new Error('Header ukuran frame rusak.');
          }
          const byteLen = payload.readUInt32LE(offset);
          offset += 4;
          if (offset + byteLen > payload.length) {
            throw new Error('Data frame terpotong.');
          }
          const frameBuf = payload.subarray(offset, offset + byteLen);
          offset += byteLen;
          const fileName = `frame_${String(startIndex + i).padStart(6, '0')}.jpg`;
          await fs.writeFile(path.join(jobDir, fileName), frameBuf);
        }

        res.json({ saved: count });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Gagal menyimpan batch frame.';
        res.status(400).json({ error: message });
      }
    },
  );

  app.post(
    '/api/mp4/audio/:jobId',
    express.raw({ type: 'audio/wav', limit: '60mb' }),
    async (req, res) => {
      const jobDir = getValidJobDir(req.params.jobId);
      if (!jobDir) {
        res.status(400).json({ error: 'ID sesi tidak valid.' });
        return;
      }
      const audioBuf = req.body as Buffer;
      if (!Buffer.isBuffer(audioBuf) || audioBuf.length < 44) {
        res.status(400).json({ error: 'File audio WAV tidak valid.' });
        return;
      }
      try {
        await fs.writeFile(path.join(jobDir, 'audio.wav'), audioBuf);
        res.json({ ok: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Gagal menyimpan audio.';
        res.status(500).json({ error: message });
      }
    },
  );

  app.post('/api/mp4/encode/:jobId', async (req, res) => {
    const jobDir = getValidJobDir(req.params.jobId);
    if (!jobDir) {
      res.status(400).json({ error: 'ID sesi tidak valid.' });
      return;
    }

    const rawFps = Number(req.query.fps ?? 30);
    const fps = Number.isFinite(rawFps) ? Math.min(60, Math.max(15, Math.round(rawFps))) : 30;
    const outputPath = path.join(jobDir, 'output.mp4');
    const audioPath = path.join(jobDir, 'audio.wav');

    try {
      const hasAudio = await fs
        .access(audioPath)
        .then(() => true)
        .catch(() => false);

      const args = [
        '-y',
        '-framerate',
        String(fps),
        '-i',
        path.join(jobDir, 'frame_%06d.jpg'),
        ...(hasAudio ? ['-i', audioPath] : []),
        '-c:v',
        'libx264',
        '-preset',
        'fast',
        '-crf',
        '20',
        '-pix_fmt',
        'yuv420p',
        ...(hasAudio ? ['-c:a', 'aac', '-b:a', '160k', '-shortest'] : []),
        '-movflags',
        '+faststart',
        outputPath,
      ];

      await new Promise<void>((resolve, reject) => {
        const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        proc.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
          if (stderr.length > 4000) stderr = stderr.slice(-4000);
        });
        proc.on('error', (err) => reject(err));
        proc.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`FFmpeg gagal (kode ${code}): ${stderr.slice(-300)}`));
        });
      });

      const rawFilename =
        typeof req.query.filename === 'string' ? req.query.filename : 'petualangan-peta-pemalang.mp4';
      const safeFilename =
        rawFilename.replace(/[^a-zA-Z0-9._-]/g, '') || 'petualangan-peta-pemalang.mp4';
      const stat = await fs.stat(outputPath);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);

      await new Promise<void>((resolve, reject) => {
        const stream = createReadStream(outputPath);
        stream.on('error', reject);
        res.on('finish', resolve);
        res.on('close', resolve);
        stream.pipe(res);
      });
    } catch (err) {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : 'Gagal menyusun video MP4.';
        res.status(500).json({ error: message });
      }
    } finally {
      await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  app.delete('/api/mp4/:jobId', async (req, res) => {
    const jobDir = getValidJobDir(req.params.jobId);
    if (jobDir) {
      await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    }
    res.json({ ok: true });
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
