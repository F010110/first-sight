package com.firstsight.assistant;

import android.Manifest;
import android.content.pm.PackageManager;
import android.media.AudioManager;
import android.os.Bundle;
import android.view.WindowManager;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final int REQ_RECORD_AUDIO = 1001;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(FirstSightAudioPlugin.class);
        super.onCreate(savedInstanceState);
        // Keep screen awake for eyes-free blind interaction
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        // Ensure hardware volume rocker always controls media/TTS playback volume normally
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
        // Ensure RECORD_AUDIO is granted so WebView getUserMedia works smoothly for qwen3-asr-flash
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(
                this,
                new String[]{Manifest.permission.RECORD_AUDIO},
                REQ_RECORD_AUDIO
            );
        }
    }
}
