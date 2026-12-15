package com.firstsight.assistant;

import android.os.Bundle;
import android.view.KeyEvent;
import android.view.WindowManager;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Keep screen awake for eyes-free blind interaction
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    private void dispatchJsEvent(String eventName) {
        if (this.bridge != null && this.bridge.getWebView() != null) {
            this.bridge.getWebView().post(() ->
                this.bridge.getWebView().evaluateJavascript(
                    "window.dispatchEvent(new Event('" + eventName + "'));",
                    null
                )
            );
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (event.getRepeatCount() == 0) {
            // Physical Volume-Down: start listening or immediately interrupt TTS
            if (keyCode == KeyEvent.KEYCODE_VOLUME_DOWN) {
                dispatchJsEvent("first-sight-volume-trigger");
                return true;
            }
            // Physical Volume-Up: one-press eyes-free 3-cam panoramic briefing
            if (keyCode == KeyEvent.KEYCODE_VOLUME_UP) {
                dispatchJsEvent("first-sight-quick-scan");
                return true;
            }
        }
        return super.onKeyDown(keyCode, event);
    }
}
