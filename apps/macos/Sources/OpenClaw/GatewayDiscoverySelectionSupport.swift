import Foundation
import OpenClawDiscovery
import OpenClawKit

@MainActor
enum GatewayDiscoverySelectionSupport {
    private static let defaultSshTunnelGatewayUrl = "ws://127.0.0.1:18789"
    private static let tailscaleServeStableIDPrefix = "tailscale-serve|"

    static func applyRemoteSelection(
        gateway: GatewayDiscoveryModel.DiscoveredGateway,
        state: AppState)
    {
        let previousRoute = Self.routeBinding(state: state)
        let preferredTransport = self.preferredTransport(
            for: gateway,
            current: state.remoteTransport)
        if preferredTransport != state.remoteTransport {
            state.remoteTransport = preferredTransport
        }

        if preferredTransport == .direct {
            state.remoteUrl = GatewayDiscoveryHelpers.directUrl(for: gateway) ?? ""
        } else {
            state.remoteUrl = self.sshTunnelGatewayUrl(current: state.remoteUrl)
        }
        state.remoteTarget = GatewayDiscoveryHelpers.sshTarget(for: gateway) ?? ""
        guard let selectedRoute = Self.routeBinding(state: state), selectedRoute != previousRoute else { return }
        // Bonjour can change endpoint data while keeping a copied stable id.
        // Credentials belong to the prior route and cannot cross this boundary.
        GatewayDiscoveryPreferences.setDiscoveryCredentialRouteContext(selectedRoute)
        GatewayDiscoveryPreferences.requireCredentialReauth(for: selectedRoute)
        state.clearRemoteCredentialsForDiscoverySelection()
    }

    private static func routeBinding(state: AppState) -> String? {
        GatewayDiscoveryPreferences.routeBinding(
            connectionMode: .remote,
            remoteTransport: state.remoteTransport,
            remoteURL: state.remoteUrl,
            remoteTarget: state.remoteTarget)
    }

    private static func sshTunnelGatewayUrl(current: String) -> String {
        let trimmed = current.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let url = URL(string: trimmed),
              let host = url.host?.trimmingCharacters(in: .whitespacesAndNewlines),
              !host.isEmpty,
              LoopbackHost.isLoopbackHost(host)
        else {
            return self.defaultSshTunnelGatewayUrl
        }

        return "ws://127.0.0.1:\(url.port ?? 18789)"
    }

    static func preferredTransport(
        for gateway: GatewayDiscoveryModel.DiscoveredGateway,
        current: AppState.RemoteTransport) -> AppState.RemoteTransport
    {
        if self.shouldPreferDirectTransport(for: gateway) {
            return .direct
        }
        return .ssh
    }

    static func shouldPreferDirectTransport(
        for gateway: GatewayDiscoveryModel.DiscoveredGateway) -> Bool
    {
        // Bonjour TXT never decides routing. Only Tailscale Serve's dedicated
        // discovery source can establish the secure direct-route contract.
        guard gateway.stableID.hasPrefix(self.tailscaleServeStableIDPrefix),
              let url = GatewayDiscoveryHelpers.directUrl(for: gateway)
        else { return false }
        return url.hasPrefix("wss://")
    }
}
