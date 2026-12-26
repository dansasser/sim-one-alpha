package ai.soverius.pikit.remote;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.net.NetworkInterface;
import java.util.Collections;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "SimOnePilot")
public final class SimOnePilot extends Plugin {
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

    @PluginMethod
    public void enroll(PluginCall call) {
        MainActivity owner = (MainActivity) getActivity();
        owner.runOnUiThread(() -> owner.appLock().whenUnlocked(() -> {
            if (!used.compareAndSet(false, true)) {
                call.reject("Restart for another isolated trial.");
                return;
            }
            new Thread(() -> {
                try {
                    System.loadLibrary("simnet");
                    String status = runNative(owner.getFilesDir().getPath(), snapshot());
                    call.resolve(new JSObject().put("status", status));
                } catch (Exception | LinkageError error) {
                    call.reject("Android transport failed " + error.getClass().getSimpleName());
                }
            }, "sim-one-transport").start();
        }));
    }
}
