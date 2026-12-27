# SIM-ONE mobile transport pilot

This is the emulator portion of [D20](../../../doc/decisions/d20-remote-access.md). It uses the Pi Kit 1.1.0 Android remote client, its Angular entry screen, Capacitor bridge and app lock. The desktop transport runs as a separate development process alongside the SIM-ONE gateway. The installed Electron launcher does not start it.

## What the phone can do

The normal Android build keeps Pi Kit's DirectRemotePlugin, pairing form, app lock and workbench. It uses the Android network connection. It does not start an embedded network node. Run `node clients/pi-kit/mobile/prepare.mjs $pi` without a library and follow the build steps below starting at Push-Location. Choose **Open a SIM-ONE Alpha computer** to reach **Computer address or pairing link**.

Supplying the library adds an Android Application, manifest and JNI library only under src/debug. On MainActivity resume, the Application checks for files/invitation and waits for app unlock. It starts the embedded Tailscale node once per process on a background thread and writes the final status to private files/pilot-result. This isolated test runs independently of the pairing form. No pilot traffic passes through the WebView and no custom Capacitor plugin is registered. The emulator receives a two-minute, single-use invitation through its private debug files. It submits the coordinator's approval URL to the desktop. The desktop calls Tailscale's test coordinator to approve the device. Both nodes use temporary state. The application connection uses TLS 1.3 with the certificate supplied by the invitation.

The desktop identifies the peer with Tailscale WhoIs, checks a separate application proof, and binds the first accepted request to that peer's node key. Each read checks the grant with the real SIM-ONE gateway. The only response data is the ID of one authorized session. The desktop retains the SIM-ONE grant and owner credentials. Revoking the grant blocks the next read, even while the device remains enrolled.

The coordinator and relay run locally. ADB reverse maps their ports for the emulator. The application listener and SIM-ONE gateway have no ADB port mapping. The bootstrap uses local HTTP and a test-only DERP configuration. Keep this fixture out of release builds.

## Check existing evidence offline

This verifier covers historical mobile97 records and their original connect screen. Current trial receipts distinguish pairing UI from transport evidence and use different check names. This check reads files only. It does not start Windows networking, a gateway, ADB or an emulator. With Python 3.11 or newer, run from the SIM-ONE worktree that contains the local graph evidence.

```sh
python3 -B clients/pi-kit/mobile/verify_pilot.py \
  .development-graph/evidence/pi-phone/embedded-pilot.json
```

To compare the original trial receipts, logs and build artifacts, add `--records "$records" --wsl-host "$wslHost" --windows-host "$winHost" --windows-trials-apk "$apk"`. Those files belong to the original development run. A rebuild can have a different digest. The report records the APK digest for the Windows trials only.

## Build the debug package

Use a disposable copy of the [branded Pi Kit development checkout](../README.md#build-the-windows-application) with its installed dependencies. The overlay changes that copy's remote client and shared entry component. Keep it separate from installations and release builds.

1. Build the transport from the SIM-ONE worktree in WSL. The tested toolchain used Go 1.27.5, Tailscale 1.106.8 and Android NDK r28c. Set `ANDROID_NDK_HOME` to the Linux NDK and `out` to a private absolute build directory. The script emits a Linux host executable, an x86_64 Android library and its header. It does not run the host.

   ```sh
   bash clients/pi-kit/mobile/build.sh "$out"
   ```

2. In Windows PowerShell, set `$pi` to the disposable checkout and `$library` to the Windows-readable path of the resulting `libsimnet.so`. Use JDK 21 with Gradle 8.14.3, Android SDK platform 36 and build tools 35. The local JDK 25 failed with class file version 69. Start from the SIM-ONE worktree.

   ```powershell
   node .\clients\pi-kit\mobile\prepare.mjs $pi $library
   if ($LASTEXITCODE) { throw 'Android overlay failed' }
   Push-Location $pi
   try {
       $env:NX_NO_CLOUD = 'true'
       $env:NX_DAEMON = 'false'
       .\node_modules\.bin\nx.cmd run remote-client:build:production --output-style=static
       if ($LASTEXITCODE) { throw 'Remote client build failed' }
       Set-Location apps\remote-client
       ..\..\node_modules\.bin\cap.cmd sync android
       if ($LASTEXITCODE) { throw 'Capacitor sync failed' }
       Set-Location android
       .\gradlew.bat --no-daemon --max-workers=3 :app:clean :app:assembleDebug --rerun-tasks
       if ($LASTEXITCODE) { throw 'Android build failed' }
   } finally {
       Pop-Location
   }
   ```

The APK is at `apps/remote-client/android/app/build/outputs/apk/debug/app-debug.apk` in the staged Pi Kit checkout. Only the fixture build includes the x86_64 transport. Use a fresh checkout per variant and a clean build. During qualification Gradle reused stale Java output and omitted the debug Application class even though the manifest named it. Verify the debug APK contains both SimOnePilot and DirectRemotePlugin before running a transport trial. The ordinary APK must contain DirectRemotePlugin and exclude the debug Application and libsimnet.so.

## Repeat isolated emulator trials

These steps start development processes. Windows can display a firewall prompt when a new native networking executable runs. The offline check above avoids that entirely. The Windows trials completed with inbound public-network access denied. The host executable is a test fixture and has no reason to receive a public firewall exception.

Use a disposable x86_64 emulator. Install the debug APK there with `adb -s "$serial" install -r -t "$apk"`. The driver clears only the pilot package `com.gorombo.simone.pilot` on the named emulator before each trial. In WSL, point `build` to a Linux SIM-ONE build directory containing `gorombo.config.json` and `sim-one-alpha/app.mjs`. Use the WSL path to the Windows SDK's ADB executable for `adb`. Run from the SIM-ONE repository with Node 22.

```sh
for scenario in first second parallel-reader; do
  node clients/pi-kit/mobile/trial.mjs "$build" "$out/host" "$adb" "$serial" "$scenario" || exit 1
done
```

Each trial creates a fresh gateway, two sessions, a read-only grant, a test coordinator, a relay, two network identities and a new certificate. The driver opens the native pairing form and separately checks the transport receipt and private revocation result. Opening the form does not prove a paired session or a WebView connection to the gateway. The first two trials grant opposite sessions. The third also verifies that a separate reader can still read after the phone loses access. Invalid invitations, reuse and invalid application proofs must fail in each run.

## Remaining G7 work

Pi Kit already handles pairing, device approval, chat presentation and revocation. Its Android WebView and desktop service host still need a connection over the embedded network. The isolated transport has no production enrollment service or persistent network identity. Its tests verify a session ID only. A successful desktop pairing test does not demonstrate that an Android WebView used the embedded node. The test coordinator's approval method is available only in the fixture. A production design still needs to establish how each owner authorizes devices and renews or removes their identities. Internet routing through NAT, physical Android hardware, desktop packaging and three live Astra handoffs remain unverified. See the [acceptance matrix](../../../doc/pi-kit/acceptance.md) before expanding the scope.

### Pairing and session access

Three isolated runs of Pi Kit's phone workbench passed QR pairing, restart and device revocation with a local test model. In three additional runs with a SIM-ONE desktop binding, Pi Kit approved the device but creating a chat returned HTTP 403. The phone could not use the desktop grant.

The Pi Kit gateway forwards the paired device identity. The [SIM-ONE adapter](../sim-one-engine.ts) uses a desktop-only grant and checks local access for each operation. Keep that check for the desktop grant. Under [D18](../../../doc/decisions/d18-identity-migration.md), each paired device needs explicit authorization for the selected session and its knowledge. Pairing alone must never inherit desktop permissions. These checks used isolated phone-sized windows. A physical Android handoff remains open.
