package com.firstsight.assistant;

import android.Manifest;
import android.annotation.SuppressLint;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Base64;
import android.util.Log;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/**
 * Native 16kHz 16-bit mono PCM AudioRecord plugin for First-Sight.
 * Bypasses Android WebView getUserMedia permission & ROM quirks completely,
 * streams real-time RMS amplitude to JS, and returns standard RIFF WAV base64 for qwen3-asr-flash.
 */
@CapacitorPlugin(
    name = "FirstSightAudio",
    permissions = {
        @Permission(
            alias = "microphone",
            strings = { Manifest.permission.RECORD_AUDIO }
        )
    }
)
public class FirstSightAudioPlugin extends Plugin {
    private static final int SAMPLE_RATE = 16000;
    private static final int MAX_RECORD_BYTES = SAMPLE_RATE * 2 * 65; // ~65s hard memory cap (~2.08 MB)

    private final Object lock = new Object();
    private AudioRecord audioRecord = null;
    private Thread recordThread = null;
    private volatile boolean isRecording = false;
    private ByteArrayOutputStream pcmBuffer = null;
    private long startedAtMs = 0L;

    @PluginMethod
    public void startRecording(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "micPermissionCallback");
            return;
        }
        startInternal(call);
    }

    @PermissionCallback
    private void micPermissionCallback(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            startInternal(call);
        } else {
            call.reject("未授予麦克风录音权限，请在系统设置中允许同视使用麦克风");
        }
    }

    @SuppressLint("MissingPermission")
    private AudioRecord createRecorder(int minBufSize) {
        int bufSize = Math.max(minBufSize * 2, 4096);
        int[] sources = new int[] {
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.MIC
        };
        for (int src : sources) {
            try {
                AudioRecord rec = new AudioRecord(
                    src,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufSize
                );
                if (rec.getState() == AudioRecord.STATE_INITIALIZED) {
                    return rec;
                }
                rec.release();
            } catch (Exception ignored) {
                // Try fallback source
            }
        }
        return null;
    }

    private void startInternal(PluginCall call) {
        synchronized (lock) {
            if (isRecording) {
                JSObject already = new JSObject();
                already.put("started", true);
                already.put("sampleRate", SAMPLE_RATE);
                call.resolve(already);
                return;
            }

            int minBuf = AudioRecord.getMinBufferSize(
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            );
            if (minBuf <= 0) {
                minBuf = 2048;
            }

            AudioRecord rec = createRecorder(minBuf);
            if (rec == null) {
                call.reject("麦克风正被其他应用占用或设备暂不支持 16kHz 录音");
                return;
            }

            try {
                rec.startRecording();
            } catch (Exception e) {
                rec.release();
                call.reject("无法启动麦克风录音：" + e.getMessage());
                return;
            }

            this.audioRecord = rec;
            this.pcmBuffer = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 10);
            this.startedAtMs = System.currentTimeMillis();
            this.isRecording = true;

            final AudioRecord activeRec = rec;
            final ByteArrayOutputStream activeBuf = this.pcmBuffer;
            final long startTs = this.startedAtMs;

            this.recordThread = new Thread(() -> {
                short[] frame = new short[1024]; // 64ms per read at 16kHz
                byte[] leBytes = new byte[frame.length * 2];
                while (isRecording) {
                    int read = activeRec.read(frame, 0, frame.length);
                    if (read <= 0) {
                        continue;
                    }
                    double sumSq = 0.0;
                    for (int i = 0; i < read; i++) {
                        short s = frame[i];
                        double norm = s / 32768.0;
                        sumSq += norm * norm;
                        leBytes[i * 2] = (byte) (s & 0xff);
                        leBytes[i * 2 + 1] = (byte) ((s >> 8) & 0xff);
                    }
                    synchronized (activeBuf) {
                        if (activeBuf.size() + read * 2 <= MAX_RECORD_BYTES) {
                            activeBuf.write(leBytes, 0, read * 2);
                        }
                    }

                    double rms = Math.sqrt(sumSq / read);
                    double level = Math.min(1.0, rms * 6.5);
                    JSObject evt = new JSObject();
                    evt.put("rms", rms);
                    evt.put("level", level);
                    evt.put("elapsedMs", System.currentTimeMillis() - startTs);
                    notifyListeners("amplitude", evt);
                }
            }, "FirstSightAudioRecord");
            this.recordThread.start();
            Log.i("FirstSightAudio", "startRecording ok sampleRate=" + SAMPLE_RATE);

            JSObject ret = new JSObject();
            ret.put("started", true);
            ret.put("sampleRate", SAMPLE_RATE);
            call.resolve(ret);
        }
    }

    private byte[] stopAndCollectPcm() {
        AudioRecord recToStop;
        Thread threadToJoin;
        ByteArrayOutputStream bufToRead;

        synchronized (lock) {
            isRecording = false;
            recToStop = audioRecord;
            threadToJoin = recordThread;
            bufToRead = pcmBuffer;
            audioRecord = null;
            recordThread = null;
            pcmBuffer = null;
        }

        if (recToStop != null) {
            try {
                recToStop.stop();
            } catch (Exception ignored) {}
        }
        if (threadToJoin != null) {
            try {
                threadToJoin.join(500);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
        if (recToStop != null) {
            try {
                recToStop.release();
            } catch (Exception ignored) {}
        }

        if (bufToRead == null) {
            return new byte[0];
        }
        synchronized (bufToRead) {
            return bufToRead.toByteArray();
        }
    }

    @PluginMethod
    public void stopRecording(PluginCall call) {
        long durationMs = startedAtMs > 0 ? Math.max(0L, System.currentTimeMillis() - startedAtMs) : 0L;
        byte[] pcm = stopAndCollectPcm();
        if (pcm.length == 0) {
            JSObject empty = new JSObject();
            empty.put("wavBase64", "");
            empty.put("durationMs", durationMs);
            empty.put("byteLength", 0);
            call.resolve(empty);
            return;
        }

        byte[] wav = wrapPcmAsWav16k(pcm);
        String b64 = Base64.encodeToString(wav, Base64.NO_WRAP);
        Log.i("FirstSightAudio", "stopRecording ok durationMs=" + durationMs + " wavBytes=" + wav.length);
        JSObject ret = new JSObject();
        ret.put("wavBase64", b64);
        ret.put("durationMs", durationMs);
        ret.put("byteLength", wav.length);
        call.resolve(ret);
    }

    @PluginMethod
    public void cancelRecording(PluginCall call) {
        stopAndCollectPcm();
        Log.i("FirstSightAudio", "cancelRecording");
        JSObject ret = new JSObject();
        ret.put("cancelled", true);
        call.resolve(ret);
    }

    @Override
    protected void handleOnDestroy() {
        stopAndCollectPcm();
        super.handleOnDestroy();
    }

    private static byte[] wrapPcmAsWav16k(byte[] pcm) {
        int dataLen = pcm.length;
        ByteBuffer header = ByteBuffer.allocate(44 + dataLen).order(ByteOrder.LITTLE_ENDIAN);
        header.put(new byte[] { 'R', 'I', 'F', 'F' });
        header.putInt(36 + dataLen);
        header.put(new byte[] { 'W', 'A', 'V', 'E' });
        header.put(new byte[] { 'f', 'm', 't', ' ' });
        header.putInt(16); // PCM chunk size
        header.putShort((short) 1); // PCM format
        header.putShort((short) 1); // mono
        header.putInt(SAMPLE_RATE);
        header.putInt(SAMPLE_RATE * 2); // byte rate
        header.putShort((short) 2); // block align
        header.putShort((short) 16); // bits per sample
        header.put(new byte[] { 'd', 'a', 't', 'a' });
        header.putInt(dataLen);
        header.put(pcm);
        return header.array();
    }
}
