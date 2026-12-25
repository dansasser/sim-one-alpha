# D20 Remote device access

## Status

Resolved

## Decision

On 23 December 2026 UTC Daniel T Sasser II authorized an isolated pilot using Pi Kit's Android Capacitor interface, a local desktop host and embedded Tailscale on both ends. Test only with an emulator and Tailscale's test coordinator. The phone presents SIM-ONE sessions. The desktop retains execution, provider settings and grants. No separate VPN app, public listener, customer router configuration or Pi Kit Cloud account.

## Trust and evidence

Android interface → embedded device identity → private HTTPS → desktop transport → scoped SIM-ONE gateway. Keep pairing invitations single-use and short lived. Pairing authenticates a device and does not grant arbitrary sessions. Bind access to an owner-selected session, support revocation, and deny control and shell routes. Exercise three fresh pairings and retain sanitized evidence. Use the existing [client design](../pi-kit/client.md) and [acceptance matrix](../pi-kit/acceptance.md).

[Pi Kit direct access](https://github.com/Soverius-AI/pi-kit/blob/3eca54c859bb0b4de4f381ce4ccb8cc271a1182d/doc/docs/remote-access.md) normally relies on a separate client. [Tailscale tsnet](https://tailscale.com/docs/features/tsnet) embeds a node. Neither a customer-operated relay nor public port forwarding was selected. Keep test enrollment material ephemeral. Production device identity issuance, commercial isolation, quotas, costs, host startup and certificate lifecycle need independent review before shipping. No shared provisioning credential may ship in the app.

## Affected nodes

`pi-phone` may start the emulator experiment. Its physical-device evidence, three Astra handoffs and public release gates remain outstanding. On rollback stop the test nodes, clear test app data and revoke temporary grants. Keep the existing local desktop usable. The earlier mobile deferral is superseded only for this pilot.
