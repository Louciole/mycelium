package dev.carbonlab.mycelium.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(DownloadPlugin.class);
        super.onCreate(savedInstanceState);
    }

    // Logged out or switched account in the app: the previous account's conversation
    // shortcuts and notifications go (NotificationHelper.forgetOtherAccount)
    @Override
    public void onResume() {
        super.onResume();
        NotificationHelper.forgetOtherAccount(getApplicationContext(), null);
    }

    @Override
    public void onPause() {
        NotificationHelper.forgetOtherAccount(getApplicationContext(), null);
        super.onPause();
    }
}
