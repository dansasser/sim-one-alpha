# SIM-ONE mobile transport pilot

This is the emulator portion of [D20](../../../doc/decisions/d20-remote-access.md). It uses the Pi Kit 1.1.0 Android remote client, its Angular entry screen, Capacitor bridge and app lock. The desktop transport runs as a separate development process alongside the SIM-ONE gateway. The installed Electron launcher does not start it.

## What the phone can do

**Connect SIM-ONE** starts an embedded Tailscale node. The emulator receives a two-minute, single-use invitation through its private debug files. It submits the coordinator's approval URL to the desktop. The desktop calls Tailscale's test coordinator to approve the device. Both nodes use temporary state. The application connection uses TLS 1.3 with the certificate supplied by the invitation.

The desktop identifies the peer with Tailscale WhoIs, checks a separate application proof, and binds the first accepted request to that peer's node key. Each read checks the grant with the real SIM-ONE gateway. The only response data is the ID of one authorized session. The desktop retains the SIM-ONE grant and owner credentials. Revoking the grant blocks the next read, even while the device remains enrolled.

The coordinator and relay run locally. ADB reverse maps their ports for the emulator. The application listener and SIM-ONE gateway have no ADB port mapping. The bootstrap uses local HTTP and a test-only DERP configuration. Keep this fixture out of release builds.

## Check existing evidence offline

This check reads files only. It does not start Windows networking, a gateway, ADB or an emulator. With Python 3.11 or newer, run from the SIM-ONE worktree that contains the local graph evidence.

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
       .\gradlew.bat --no-daemon --max-workers=3 :app:assembleDebug
       if ($LASTEXITCODE) { throw 'Android build failed' }
   } finally {
       Pop-Location
   }
   ```

The APK is at `apps/remote-client/android/app/build/outputs/apk/debug/app-debug.apk` in the staged Pi Kit checkout. This pilot packages only the x86_64 transport.

## Repeat isolated emulator trials

These steps start development processes. Windows can display a firewall prompt when a new native networking executable runs. The offline check above avoids that entirely. The Windows trials completed with inbound public-network access denied. The host executable is a test fixture and has no reason to receive a public firewall exception.

Use a disposable x86_64 emulator. Install the debug APK there with `adb -s "$serial" install -r -t "$apk"`. The driver clears only the pilot package `com.gorombo.simone.pilot` on the named emulator before each trial. In WSL, point `build` to a Linux SIM-ONE build directory containing `gorombo.config.json` and `sim-one-alpha/app.mjs`. Use the WSL path to the Windows SDK's ADB executable for `adb`. Run from the SIM-ONE repository with Node 22.

```sh
for scenario in first second parallel-reader; do
  node clients/pi-kit/mobile/trial.mjs "$build" "$out/host" "$adb" "$serial" "$scenario" || exit 1
done
```

Each trial creates a fresh gateway, two sessions, a read-only grant, a test coordinator, a relay, two network identities and a new certificate. The driver taps the actual Android button and checks the receipt and final screen. The first two trials grant opposite sessions. The third also verifies that a separate reader can still read after the phone loses access. Invalid invitations, reuse and invalid application proofs must fail in each run.

## Remaining G7 work

The pilot has no production enrollment service, QR scan, persistent device identity, remote transcript or chat UI. The test coordinator's approval method is available only in the fixture. A production design still needs to establish how each owner authorizes devices and renews or removes their identities. Internet routing through NAT, physical Android hardware, desktop packaging and three live Astra handoffs remain unverified. See the [acceptance matrix](../../../doc/pi-kit/acceptance.md) before expanding the scope.
