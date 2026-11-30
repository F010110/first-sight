import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

export interface AsrResult {
  text: string;
  latencyMs: number;
}

interface PendingJob {
  resolve: (result: AsrResult) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class LocalAsrWorker {
  private readonly scriptPath: string;
  private readonly tmpDir: string;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private readyPromise: Promise<void> | null = null;
  private readonly pending = new Map<string, PendingJob>();

  constructor(dataRoot: string, scriptPath = resolve('scripts', 'asr-worker.py')) {
    this.scriptPath = scriptPath;
    this.tmpDir = join(dataRoot, 'tmp-asr');
  }

  private rejectAll(reason: string): void {
    for (const [id, job] of this.pending.entries()) {
      clearTimeout(job.timer);
      job.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private ensureStarted(): Promise<void> {
    if (this.proc && this.readyPromise) {
      return this.readyPromise;
    }

    const proc = spawn('python', [this.scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
      },
    });
    this.proc = proc;

    this.readyPromise = new Promise<void>((resolveReady, rejectReady) => {
      let readySettled = false;
      const readyTimer = setTimeout(() => {
        if (!readySettled) {
          readySettled = true;
          rejectReady(new Error('本地语音识别引擎启动超时'));
        }
      }, 90_000);

      const rl = createInterface({ input: proc.stdout });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.ready === true) {
          if (!readySettled) {
            readySettled = true;
            clearTimeout(readyTimer);
            resolveReady();
          }
          return;
        }
        const id = typeof msg.id === 'string' ? msg.id : '';
        const job = this.pending.get(id);
        if (!job) return;
        clearTimeout(job.timer);
        this.pending.delete(id);
        if (msg.ok === true) {
          job.resolve({
            text: typeof msg.text === 'string' ? msg.text.trim() : '',
            latencyMs: typeof msg.latencyMs === 'number' ? msg.latencyMs : 0,
          });
        } else {
          job.reject(new Error(typeof msg.error === 'string' ? msg.error : '语音识别失败'));
        }
      });

      let stderrTail = '';
      proc.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-800);
      });

      proc.on('error', (err) => {
        if (!readySettled) {
          readySettled = true;
          clearTimeout(readyTimer);
          rejectReady(new Error(`无法启动本地语音识别: ${err.message}`));
        }
        if (this.proc === proc) {
          this.proc = null;
          this.readyPromise = null;
        }
        this.rejectAll(`语音识别进程异常: ${err.message}`);
      });

      proc.on('exit', (code) => {
        if (!readySettled) {
          readySettled = true;
          clearTimeout(readyTimer);
          rejectReady(new Error(`本地语音识别启动退出 (${code}): ${stderrTail.trim()}`));
        }
        if (this.proc === proc) {
          this.proc = null;
          this.readyPromise = null;
        }
        this.rejectAll(`语音识别进程已退出 (${code})`);
      });
    });

    return this.readyPromise;
  }

  warmup(): void {
    this.ensureStarted().catch(() => {});
  }

  async transcribe(audioBytes: Buffer, ext = 'mp4'): Promise<AsrResult> {
    if (!audioBytes.length) {
      return { text: '', latencyMs: 0 };
    }
    await this.ensureStarted();
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error('本地语音识别服务未就绪');
    }

    await mkdir(this.tmpDir, { recursive: true });
    const id = randomUUID();
    const safeExt = ext.replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'mp4';
    const filePath = join(this.tmpDir, `${id}.${safeExt}`);
    await writeFile(filePath, audioBytes);

    try {
      return await new Promise<AsrResult>((resolveJob, rejectJob) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          rejectJob(new Error('语音识别超时，请重试'));
        }, 25_000);
        this.pending.set(id, { resolve: resolveJob, reject: rejectJob, timer });
        this.proc!.stdin.write(`${JSON.stringify({ id, path: filePath })}\n`);
      });
    } finally {
      await unlink(filePath).catch(() => {});
    }
  }

  close(): void {
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
      this.readyPromise = null;
    }
    this.rejectAll('语音识别服务已停止');
  }
}
