package com.junyao.ktv.tv;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.EditText;
import android.widget.Toast;

public class SetupActivity extends Activity {
    public static final String EXTRA_FORCE_SETUP = "force_setup";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        SharedPreferences prefs = getSharedPreferences(ServerUrl.PREFS, MODE_PRIVATE);
        String saved = prefs.getString(ServerUrl.KEY_URL, "");
        boolean forceSetup = getIntent() != null && getIntent().getBooleanExtra(EXTRA_FORCE_SETUP, false);
        if (!forceSetup && saved != null && !saved.trim().isEmpty()) {
            openPlayer();
            return;
        }

        setContentView(R.layout.activity_setup);
        final EditText input = findViewById(R.id.server_url);
        Button connect = findViewById(R.id.connect_button);
        if (saved != null && !saved.isEmpty()) {
            input.setText(saved);
            input.setSelection(saved.length());
        }
        input.requestFocus();

        connect.setOnClickListener(v -> saveAndOpen(input.getText().toString()));
        input.setOnEditorActionListener((v, actionId, event) -> {
            boolean go = actionId == EditorInfo.IME_ACTION_GO
                    || actionId == EditorInfo.IME_ACTION_DONE
                    || (event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER
                    && event.getAction() == KeyEvent.ACTION_DOWN);
            if (go) {
                saveAndOpen(input.getText().toString());
                return true;
            }
            return false;
        });
    }

    private void saveAndOpen(String raw) {
        String url = ServerUrl.normalize(raw);
        if (url.isEmpty()) {
            Toast.makeText(this, R.string.setup_empty, Toast.LENGTH_SHORT).show();
            return;
        }
        getSharedPreferences(ServerUrl.PREFS, MODE_PRIVATE)
                .edit()
                .putString(ServerUrl.KEY_URL, url)
                .apply();
        openPlayer();
    }

    private void openPlayer() {
        startActivity(new Intent(this, MainActivity.class));
        finish();
    }
}
