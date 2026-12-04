import CoreLocation
import Observation
import SwiftUI

struct LocationReport: Encodable, Sendable {
    let latitude: Double
    let longitude: Double
    let accuracy: Double
}

@MainActor @Observable
final class LocationShare: NSObject, CLLocationManagerDelegate {
    private let manager = CLLocationManager()
    private var isRequested = false
    private(set) var busy = false
    var report: LocationReport?
    var error: String?

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
    }

    func start() {
        guard !busy else { return }
        busy = true
        error = nil
        resolveAuthorization()
    }

    func stop() {
        if isRequested { manager.stopUpdatingLocation() }
        isRequested = false
        busy = false
    }

    private func resolveAuthorization() {
        guard busy, !isRequested else { return }
        switch manager.authorizationStatus {
        case .notDetermined: manager.requestWhenInUseAuthorization()
        case .authorizedAlways, .authorizedWhenInUse:
            isRequested = true
            manager.requestLocation()
        default:
            busy = false
            error = "Allow location access in Settings to share your current location."
        }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in resolveAuthorization() }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        let location = locations.last
        let report = location.flatMap { fix -> LocationReport? in
            guard abs(fix.timestamp.timeIntervalSinceNow) < 60, fix.horizontalAccuracy >= 0 else { return nil }
            return .init(latitude: fix.coordinate.latitude, longitude: fix.coordinate.longitude,
                         accuracy: fix.horizontalAccuracy)
        }
        Task { @MainActor in
            guard isRequested else { return }
            stop()
            self.report = report
            if report == nil { error = "No recent location could be found. Try again." }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        Task { @MainActor in
            guard isRequested else { return }
            stop()
            self.error = "Couldn’t get your location. Try again when Location Services are available."
        }
    }
}

struct LocationShareTile: View {
    let model: AgentModel
    let lastShared: Date?
    @State private var location = LocationShare()
    @State private var confirm = false
    @State private var isSending = false
    @State private var failure: String?

    var body: some View {
        Tile {
            VStack(alignment: .leading, spacing: 9) {
                HStack(spacing: 10) {
                    TileIcon(name: "location.circle")
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Share location with IT").font(.headline).foregroundStyle(Palette.ink)
                        Text(lastShared.map { "Last shared " + $0.formatted(date: .abbreviated, time: .shortened) }
                             ?? "Send your current location once.")
                            .font(.subheadline).foregroundStyle(Palette.secondary)
                    }
                }
                Button(location.busy || isSending ? "Sharing location" : "Share location") { confirm = true }
                    .buttonStyle(PillStyle())
                    .disabled(location.busy || isSending)
                if let error = failure ?? location.error { InlineError(text: error) }
            }
        }
        .confirmationDialog("Share your current location with IT?", isPresented: $confirm, titleVisibility: .visible) {
            Button("Share once") {
                failure = nil
                location.start()
            }
        } message: {
            Text("Your organization will receive the device’s current coordinates and their accuracy.")
        }
        .task(id: location.report != nil) {
            guard let report = location.report else { return }
            isSending = true
            defer { isSending = false; location.report = nil }
            do { try await model.share(report) }
            catch is CancellationError {}
            catch { failure = error.localizedDescription }
        }
        .onDisappear { location.stop() }
    }
}
