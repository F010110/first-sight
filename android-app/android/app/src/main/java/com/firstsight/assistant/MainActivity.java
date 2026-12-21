package com.firstsight.assistant;

import android.Manifest;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.AudioManager;
import android.os.Bundle;
import android.view.WindowManager;
import android.webkit.WebView;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final int REQ_RECORD_AUDIO = 1001;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(FirstSightAudioPlugin.class);
        super.onCreate(savedInstanceState);
        // Enable Chrome DevTools WebView inspection over USB ADB (`webview_devtools_remote_<pid>`)
        WebView.setWebContentsDebuggingEnabled(true);
        // Match system status & navigation bar color to First-Sight deep dark background (#080E17)
        int darkBg = Color.parseColor("#080E17");
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        getWindow().setStatusBarColor(darkBg);
        getWindow().setNavigationBarColor(darkBg);
        // Keep screen awake for eyes-free blind interaction
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        // Ensure hardware volume rocker always controls media/TTS playback volume normally
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
        // Ensure RECORD_AUDIO is granted so native/WebView mic works smoothly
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
