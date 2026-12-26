package ai.soverius.pikit.remote;

import android.app.Activity;
import android.app.Application;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import androidx.webkit.ProxyConfig;
import androidx.webkit.ProxyController;
import androidx.webkit.WebViewFeature;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.net.NetworkInterface;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONArray;
import org.json.JSONObject;

public final class SimOnePilot extends Application implements Application.ActivityLifecycleCallbacks {
    private static final AtomicBoolean used = new AtomicBoolean();
    private static native String runNative(String dir, String interfaces);

    // Android restricts netlink. Supply the real app-visible interface snapshot to netmon.
    private String snapshot() throws Exception {
        JSONArray result = new JSONArray();
        for (NetworkInterface link : Collections.list(NetworkInterface.getNetworkInterfaces())) {
            if (!link.isUp()) continue;
            JSONArray addresses = new JSONArray();
            for (var address : link.getInterfaceAddresses()) {
                String host = address.getAddress().getHostAddress().split("%")[0];
                addresses.put(host + "/" + address.getNetworkPrefixLength());
            }
            result.put(new JSONObject().put("Name", link.getName()).put("Index", link.getIndex())
                .put("MTU", link.getMTU()).put("Loopback", link.isLoopback()).put("Addresses", addresses));
        }
        return result.toString();
    }

    @Override public void onCreate() {
        super.onCreate();
        registerActivityLifecycleCallbacks(this);
    }

    @Override public void onActivityResumed(Activity activity) {
        if (!(activity instanceof MainActivity) || used.get()) return;
        File invitation = new File(getFilesDir(), "invitation");
        if (!invitation.isFile()) return;
        ((MainActivity) activity).appLock().whenUnlocked(() -> {
            if (invitation.isFile() && used.compareAndSet(false, true)) {
                new Thread(this::runPilot, "sim-one-transport").start();
            }
        });
    }

    private void runPilot() {
        String status;
        try {
            System.loadLibrary("simnet");
            status = runNative(getFilesDir().getPath(), snapshot());
            if (status.matches("127\\.0\\.0\\.1:[0-9]{1,5}")) {
                final String endpoint = status;
                new Handler(Looper.getMainLooper()).post(() -> connectWorkbench(endpoint));
                return;
            }
        } catch (Exception | LinkageError error) {
            status = "Android transport failed " + error.getClass().getSimpleName();
        }
        record(status);
    }

    // The stock DirectRemotePlugin still opens the pairing URL and verifies its TLS certificate.
    private void connectWorkbench(String endpoint) {
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
                ProxyConfig config = new ProxyConfig.Builder().addProxyRule("http://" + endpoint).build();
                ProxyController.getInstance().setProxyOverride(config, Runnable::run,
                    () -> record("Private workbench ready"));
                return;
            }
        } catch (RuntimeException | LinkageError error) {
            record("Private workbench unavailable");
            return;
        }
        record("WebView proxy unsupported");
    }

    private void record(String status) {
        try (FileOutputStream out = openFileOutput("pilot-result", MODE_PRIVATE)) {
            out.write(status.getBytes(StandardCharsets.UTF_8));
        } catch (IOException error) {
            android.util.Log.e("SimOnePilot", "Could not write pilot result", error);
        }
    }

    @Override public void onActivityCreated(Activity activity, Bundle state) {}
    @Override public void onActivityStarted(Activity activity) {}
    @Override public void onActivityPaused(Activity activity) {}
    @Override public void onActivityStopped(Activity activity) {}
    @Override public void onActivitySaveInstanceState(Activity activity, Bundle state) {}
    @Override public void onActivityDestroyed(Activity activity) {}
}
