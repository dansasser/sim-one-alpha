# SIM-ONE mobile transport pilot

This is the emulator portion of [D20](../../../doc/decisions/d20-remote-access.md). It uses the Pi Kit 1.1.0 Android remote client, its Angular entry screen, Capacitor bridge and app lock. The paired trial runs the desktop service host without an Electron window. The installed launcher stays unchanged.

## What the phone can do

The normal Android build keeps Pi Kit's DirectRemotePlugin, pairing form, app lock and workbench. It uses the Android network connection. It does not start an embedded network node. Run `node clients/pi-kit/mobile/prepare.mjs $pi` without a library and follow the build steps below starting at Push-Location. Choose **Open a SIM-ONE Alpha computer** to reach **Computer address or pairing link**.

Supplying the library adds an Android Application, manifest and JNI library only under src/debug. On MainActivity resume, the Application checks for files/invitation and waits for app unlock. It starts the embedded Tailscale node once per process on a background thread and writes the final status to private files/pilot-result. The original read-only trial runs independently of the pairing form. The [workbench trial](#paired-workbench) additionally carries the existing WebView through that node. Both use the upstream Capacitor plugins. The emulator receives a two-minute, single-use invitation through its private debug files. It submits the coordinator's approval URL to the desktop. The desktop calls Tailscale's test coordinator to approve the device. Both nodes use temporary state. The application connection uses TLS 1.3 with the certificate supplied by the invitation.

The desktop identifies the peer with Tailscale WhoIs, checks a separate application proof, and binds the first accepted request to that peer's node key. In the read-only trial each read checks the grant with the real SIM-ONE gateway and returns only the ID of one authorized session. The desktop retains the SIM-ONE grant and owner credentials. Revoking the grant blocks the next read, even while the device remains enrolled.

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

## Paired workbench

The original phone-sized tests paired successfully but all three SIM-ONE attempts to create a new chat returned HTTP 403. Creation remains unavailable to phones. The desktop owner separately shares an existing chat. The phone opens that same chat.

Use a fresh Pi Kit 1.1.0 staging checkout at `3eca54c859bb0b4de4f381ce4ccb8cc271a1182d`. Follow the [desktop build](../build.ps1) through the desktop patch and engine copy. Before building, run the following in PowerShell from the SIM-ONE worktree.

```powershell
git -C $pi apply --check --ignore-space-change "$PWD\clients\pi-kit\mobile\mobile-host.patch"
if ($LASTEXITCODE) { throw 'Unexpected desktop overlay' }
git -C $pi apply --ignore-space-change "$PWD\clients\pi-kit\mobile\mobile-host.patch"
Copy-Item clients\pi-kit\mobile\mobile-scope.ts "$pi\apps\backend\src\agui\engines\"
git -C $pi apply --check "$PWD\clients\pi-kit\mobile\embedded-host.patch"
if ($LASTEXITCODE) { throw 'Unexpected paired workbench overlay' }
git -C $pi apply "$PWD\clients\pi-kit\mobile\embedded-host.patch"
if ($LASTEXITCODE) { throw 'Embedded host overlay failed' }
```

Keep this extra overlay in the disposable checkout. Use Pi Kit's pinned Node 24+ toolchain and pnpm 11.28.11. Install the frozen dependencies, run `node clients/pi-kit/brand.mjs $pi` from the SIM-ONE root, then run the following build and headless checks.

```powershell
$env:NX_DAEMON = 'false'
$env:NX_TUI = 'false'
$env:NX_NO_CLOUD = 'true'
Push-Location $pi
try {
    .\node_modules\.bin\nx.cmd run-many -t build -p desktop backend renderer -c production --parallel=3 --output-style=static
    if ($LASTEXITCODE) { throw 'Pilot build failed' }
} finally { Pop-Location }
$env:PI_KIT_MOBILE_TEST_ROOT = (Resolve-Path $pi).Path
node --test clients/pi-kit/mobile/prepare.test.mjs clients/pi-kit/mobile/mobile-shares.test.mjs clients/pi-kit/mobile/embedded-transport.test.mjs clients/pi-kit/mobile/pilot-host.test.mjs
```

The [extra overlay](embedded-host.patch) shares the desktop's host construction with the [private trial](pilot-host.mjs). Pi Kit's `ServiceHost` owns the backend and its `RemoteAccess` controller manages native pairing, rejection, device removal and shutdown. For the pilot, explicit Start binds the workbench to the embedded node on port 443. It never looks for a system Tailscale install or restores a previous network. Only the driver receives the temporary enrollment invitation. Disabling access, losing the transport or locking direct access disconnects the gateway and revokes the short-lived shares. A new Start needs a fresh invitation and separate session review.

The Windows tests use three disposable profiles with the actual service host, RemoteGateway, NestJS and AG-UI runner. The test controls transport readiness and SIM-ONE responses. It checks pairing, device cookies and CSRF, cross-session denial, shell and control denial, submission, replay, reply attribution, revocation and uninterrupted desktop access. The host cases skip without `PI_KIT_MOBILE_TEST_ROOT`. The Go process case runs separately below.

### Check the embedded process without a desktop or phone

From this directory in WSL with Go 1.27.5, the pinned dependencies and Node 24+, start the real [host](cmd/host/main.go) in a disposable network namespace. The local test coordinator and relay use loopback. The dummy interface lets tsnet detect a network without a route to the internet.

```sh
export TMPDIR="$(mktemp -d)"
export SIM_ONE_EMBEDDED_HOST="$TMPDIR/host"
go mod verify
go build -mod=readonly -tags ts_omit_logtail -o "$SIM_ONE_EMBEDDED_HOST" ./cmd/host
unshare -Urn bash -ec '
  ip link set lo up
  ip link add simpilot type dummy
  ip address add 192.0.2.1/24 dev simpilot
  ip link set simpilot up
  node --test embedded-transport.test.mjs
'
```

This checks the private workbench invitation and process shutdown. A full Android handoff still needs the separate trial below.

To exercise the same grant controller against a real Linux gateway, set `SIM_ONE_MOBILE_BUILD` to the absolute path of a disposable build containing `sim-one-alpha/app.mjs` and `gorombo.config.json` on the Linux temporary filesystem. Use Node 22 from the repository root. The test requires only loopback inside a private namespace.

```sh
export SIM_ONE_MOBILE_BUILD=/tmp/your-build/.gorombo
unshare -Urn bash -c 'ip link set lo up && node --test clients/pi-kit/mobile/pilot-gateway.test.mjs'
```

Each run starts a private SIM-ONE gateway with fresh storage and the project's deterministic local chat provider. It uses a synthetic device identity in place of Pi Kit pairing. It checks one selected chat, original knowledge scope, a desktop turn, a mobile turn, visibility after revocation and denial of another chat, rename and creation. It starts no emulator or desktop UI.

The [pilot host](pilot-host.mjs) runs in its own process profile. Only its private owner callback can preview a SIM-ONE grant scope and confirm the exact device ID, session, collection and revision. [MobileShares](mobile-shares.mjs) requests a five-minute grant with only the additional send permission. Pi Kit verifies the device cookie, CSRF and origin before attaching the private device authorization to its loopback backend request. Client-provided identity and proof headers are stripped. The backend checks the host proof, current grant, selected thread and permitted operation for each request, with a separate engine for that request. The desktop grant remains local. The phone receives a virtual workspace, the selected conversation and its original knowledge through SIM-ONE. The host handles no phone requests for file access, shell, Stop, approvals, model settings or new chats. Device removal tears down streams and revokes the gateway grant. Closing the pilot forgets all shares. A failed gateway revocation must be reconciled on the owner side before the five-minute grant expires.

At expiry, the paired phone loses chat access. The owner can review the current session and collection and confirm a fresh share for the same device without first unpairing it. The host rechecks the scope and permits only one pending share per device. A reconnect alone never renews access. Run `node --test clients/pi-kit/mobile/mobile-shares.test.mjs` for the isolated controller checks.

To prepare a separate Android workbench APK, create a private TLS directory using `"$out/host" --prepare-tls "$out/tls"` before the debug build. Pass `cert.pem` as a third argument after the checkout and library in the prepare command. Keep `key.pem` on the test host. The test certificate expires after 12 hours. Only the public leaf is trusted for `simone.fixture.ts.net` in this debug variant. The stock DirectRemotePlugin keeps TLS validation. AndroidX WebKit sends CONNECT for that exact destination to the embedded tsnet node. The tunnel cannot connect to other destinations. The desktop transport checks the enrolled node key on every workbench request and forwards only to the private Pi Kit gateway on loopback.

Run `go test -mod=readonly -tags ts_omit_logtail ./...` inside this directory for the limited transport checks. The ordinary APK has no proxy, test trust or invitation handling.

### Repeat the paired Android handoff

Use the existing disposable x86_64 AVD named `simone_pilot`, started with `-no-window`, and install the debug workbench APK there. The trial refuses physical devices, other AVD names and emulators containing the Tailscale app. It clears only the pilot app and removes only the two reverse mappings it creates. Use the Windows Android CLI and ADB on PATH. No Electron launcher or browser is required.

Use the same private certificate directory as the APK build. From WSL, build a Windows host executable with `GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -mod=readonly -tags ts_omit_logtail -o "$out/host.exe" ./cmd/host` inside this directory. Use the same host across trials. New executables can trigger a Windows firewall dialog. No public firewall access is needed. The Pi Kit backend, coordinator, relay and tsnet host run on Windows. The SIM-ONE gateway and deterministic chat provider run on Linux. This trial requires normal WSL localhost forwarding and a disposable Linux build on the same temporary filesystem as the gateway test.

From the SIM-ONE worktree in Windows PowerShell, set `$node` to Pi Kit's Windows Node executable, `$pi` to the staged Pi Kit checkout, `$hostExe` and `$tls` to Windows paths and `$serial` to the named headless emulator serial. Supply Linux paths for the Linux Node 22 executable and package directory.

```powershell
$env:SIM_ONE_LINUX_NODE = '/absolute/linux/path/to/node'
$build = '/tmp/your-build/.gorombo'
foreach ($scenario in 'first','second','third') {
    $arguments = @('clients\pi-kit\mobile\emulator-trial.mjs', $pi, $build, $hostExe, $tls, $serial, $scenario)
    $quoted = $arguments | ForEach-Object { '"' + $_ + '"' }
    $trial = Start-Process -FilePath $node -WorkingDirectory $PWD.Path -ArgumentList $quoted -WindowStyle Hidden -PassThru -Wait `
        -RedirectStandardOutput "$env:TEMP\simone-$scenario.out" -RedirectStandardError "$env:TEMP\simone-$scenario.err"
    if ($trial.ExitCode) { throw "Check the $scenario trial log" }
    Get-Content "$env:TEMP\simone-$scenario.out"
}
```

Each run creates two sessions, seeds one with a desktop reply, opens Pi Kit's native pairing screen, matches the confirmation code and shares the selected chat through a separate five-minute grant. The second run chooses the opposite session. The trial verifies both replies on the device, checks the original conversation on the desktop, removes the device and verifies gateway revocation and continued desktop access. The owner actions are automated in this private fixture. They are not a production enrollment or approval user interface.

## Remaining G7 work

The original transport trials verified a session ID only. The host tests alone do not demonstrate that an Android WebView used the embedded node. The isolated transport has no production enrollment service or persistent network identity. The test coordinator's approval method is available only in the fixture. A production design still needs to establish how each owner authorizes devices and renews or removes their identities. Internet routing through NAT, physical Android hardware, desktop packaging and three live Astra handoffs remain unverified. See the [acceptance matrix](../../../doc/pi-kit/acceptance.md) before expanding the scope.
